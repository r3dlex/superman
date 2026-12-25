import { APM_MANIFEST_PATH, validateApmManifest } from "./apmManifest.ts";
import { canonicalJson } from "./core/canonicalJson.ts";
import { asObject } from "./core/json.ts";
import { validateClaudePluginManifest, validateCodexPluginManifest } from "./harness.ts";
import { VERSION_BUMP_CLASSES, type VersionBumpClass, type VersionBumpDeclarationResult } from "./prBody.ts";
import type { VersionBumpReceiptRecord } from "./receipt.ts";
import { parseStrictSemver, validateRootPluginManifest } from "./releaseVersion.ts";

export const CANONICAL_RELEASE_MANIFEST_PATH = "plugin.json";
export const DERIVED_RELEASE_VERSION_PATHS = [
  "package.json",
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  "superman.lock.json",
  "src/version.ts",
] as const;
export const ALL_RELEASE_VERSION_PATHS = [CANONICAL_RELEASE_MANIFEST_PATH, ...DERIVED_RELEASE_VERSION_PATHS] as const;

export type RevisionTreeView = {
  entries: ReadonlyMap<string, { mode: string }>;
  readBlob: (path: string) => Promise<string | undefined>;
};

export function createRevisionTreeView(
  entries: readonly { path: string; mode: string }[],
  readBlob: (path: string) => Promise<string | undefined>,
): RevisionTreeView {
  const map = new Map<string, { mode: string }>();
  for (const entry of entries) map.set(entry.path, { mode: entry.mode });
  return { entries: map, readBlob };
}

export type RevisionReleaseInspection = {
  canonicalVersion?: string;
  issues: string[];
  jsonDocs: Map<string, Record<string, unknown>>;
  constantRaw?: string;
  apmDoc?: Record<string, unknown>;
};

export type ReleaseVersionTransitionResult =
  | { applicable: false }
  | {
      applicable: true;
      ok: boolean;
      issues: string[];
      derivedSynced: boolean;
      baseVersion?: string;
      headVersion?: string;
      expectedHeadVersion?: string;
      bumpClass?: VersionBumpClass;
      rationale?: string;
      declarationDigest?: string;
      inferredClass?: VersionBumpClass;
    };

export type AtomicVersionFieldFinding = {
  file?: string;
  message: string;
};

type StableSemver = {
  major: number;
  minor: number;
  patch: number;
};

type DerivedJsonSpec = {
  relPath: string;
  nestedKey?: "overlay";
  validator?: (raw: unknown) => string[];
};

const REGULAR_VERSION_FILE_MODE = "100644";
const EXPORTED_VERSION_LINE = /^export const RELEASE_VERSION = "([^"]+)";(\r?)$/gmu;
const TICKET_FIELD_ONLY_JSON_PATHS = [
  "plugin.json",
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
] as const;
const DERIVED_JSON_SPECS: readonly DerivedJsonSpec[] = [
  { relPath: "package.json" },
  { relPath: ".claude-plugin/plugin.json", validator: validateClaudePluginManifest },
  { relPath: ".codex-plugin/plugin.json", validator: validateCodexPluginManifest },
  { relPath: "superman.lock.json", nestedKey: "overlay" },
];

function parseStableSemver(value: string): StableSemver | undefined {
  const parsed = parseStrictSemver(value);
  return parsed && parsed.prerelease === undefined
    ? { major: parsed.major, minor: parsed.minor, patch: parsed.patch }
    : undefined;
}

export function nextReleaseVersion(baseVersion: string, bumpClass: VersionBumpClass): string | undefined {
  const parsed = parseStableSemver(baseVersion);
  if (!parsed) return undefined;
  if (bumpClass === "major") return `${parsed.major + 1}.0.0`;
  if (bumpClass === "minor") return `${parsed.major}.${parsed.minor + 1}.0`;
  if (bumpClass === "patch") return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
  if (bumpClass === "none") return `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  return undefined;
}

export function classifyReleaseVersionStep(baseVersion: string, headVersion: string): VersionBumpClass | undefined {
  for (const candidate of VERSION_BUMP_CLASSES) {
    if (nextReleaseVersion(baseVersion, candidate) === headVersion) return candidate;
  }
  return undefined;
}

const OPTIONAL_RECEIPT_VERSION_KEYS = [
  "bumpClass",
  "inferredClass",
  "rationale",
  "declarationDigest",
  "baseVersion",
  "headVersion",
  "expectedHeadVersion",
] as const;

export function buildVersionBumpReceiptRecord(
  transition: Extract<ReleaseVersionTransitionResult, { applicable: true }>,
  overrides: {
    derivedSynced?: boolean;
    requireBooleanMatches?: boolean;
    reviewedDeclarationMatches?: boolean;
  } = {},
): VersionBumpReceiptRecord {
  const hasComparison = transition.expectedHeadVersion !== undefined && transition.headVersion !== undefined;
  const matches = hasComparison
    ? transition.headVersion === transition.expectedHeadVersion
    : overrides.requireBooleanMatches
      ? false
      : undefined;
  const record: Record<string, unknown> = {
    derivedSynced: overrides.derivedSynced ?? transition.derivedSynced,
  };
  for (const key of OPTIONAL_RECEIPT_VERSION_KEYS) {
    if (transition[key] !== undefined) record[key] = transition[key];
  }
  if (matches !== undefined) record.matches = matches;
  if (overrides.reviewedDeclarationMatches !== undefined) {
    record.reviewedDeclarationMatches = overrides.reviewedDeclarationMatches;
  }
  return record as VersionBumpReceiptRecord;
}

function findManifestAliases(view: RevisionTreeView, expectedPath: string): string[] {
  const aliases: string[] = [];
  for (const key of view.entries.keys()) {
    if (key !== expectedPath && key.normalize("NFC").toLowerCase() === expectedPath) {
      aliases.push(key);
    }
  }
  return aliases.sort();
}

export function hasCanonicalReleaseManifest(base: RevisionTreeView, head: RevisionTreeView): boolean {
  return (
    base.entries.has(CANONICAL_RELEASE_MANIFEST_PATH) ||
    head.entries.has(CANONICAL_RELEASE_MANIFEST_PATH) ||
    findManifestAliases(base, CANONICAL_RELEASE_MANIFEST_PATH).length > 0 ||
    findManifestAliases(head, CANONICAL_RELEASE_MANIFEST_PATH).length > 0
  );
}

async function readViewRegularBlob(
  view: RevisionTreeView,
  relPath: string,
  label: string,
): Promise<{ ok: true; raw: string } | { ok: false; issue: string }> {
  const entry = view.entries.get(relPath);
  if (!entry) return { ok: false, issue: `${label} ${relPath} is missing` };
  if (entry.mode !== REGULAR_VERSION_FILE_MODE) {
    return { ok: false, issue: `${label} ${relPath} must be a regular file (mode 100644)` };
  }
  const raw = await view.readBlob(relPath);
  if (raw === undefined) return { ok: false, issue: `${label} ${relPath} cannot be read` };
  return { ok: true, raw };
}

async function readViewJsonObject(
  view: RevisionTreeView,
  relPath: string,
  label: string,
): Promise<{ ok: true; obj: Record<string, unknown> } | { ok: false; issue: string }> {
  const file = await readViewRegularBlob(view, relPath, label);
  if (!file.ok) return file;
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.raw);
  } catch {
    return { ok: false, issue: `${label} ${relPath} is invalid JSON` };
  }
  const obj = asObject(parsed);
  return obj ? { ok: true, obj } : { ok: false, issue: `${label} ${relPath} must be a JSON object` };
}

async function inspectViewCanonical(
  view: RevisionTreeView,
  label: string,
  state: RevisionReleaseInspection,
): Promise<void> {
  const loaded = await readViewJsonObject(view, CANONICAL_RELEASE_MANIFEST_PATH, label);
  if (!loaded.ok) {
    state.issues.push(loaded.issue);
    return;
  }
  const rootIssues = validateRootPluginManifest(loaded.obj);
  if (rootIssues.length) {
    for (const issue of rootIssues) state.issues.push(`${label} ${issue}`);
    return;
  }
  const version = loaded.obj.version as string;
  if (!parseStableSemver(version)) {
    state.issues.push(`${label} plugin.json version "${version}" must be a stable SemVer X.Y.Z release version`);
    return;
  }
  state.canonicalVersion = version;
  state.jsonDocs.set(CANONICAL_RELEASE_MANIFEST_PATH, loaded.obj);
}

async function inspectViewDerivedJson(
  view: RevisionTreeView,
  spec: DerivedJsonSpec,
  label: string,
  state: RevisionReleaseInspection,
): Promise<void> {
  const loaded = await readViewJsonObject(view, spec.relPath, label);
  if (!loaded.ok) {
    state.issues.push(loaded.issue);
    return;
  }
  const schemaIssues = spec.validator ? spec.validator(loaded.obj) : [];
  for (const issue of schemaIssues) state.issues.push(`${label} ${issue}`);
  const fieldName = spec.nestedKey ? `${spec.nestedKey}.version` : "version";
  const container = spec.nestedKey ? asObject(loaded.obj[spec.nestedKey]) : loaded.obj;
  if (!container) {
    state.issues.push(`${label} ${spec.relPath} ${spec.nestedKey} must be an object`);
    return;
  }
  const rawVersion = container.version;
  if (typeof rawVersion !== "string" || !parseStrictSemver(rawVersion)) {
    state.issues.push(`${label} ${spec.relPath} ${fieldName} must be a valid SemVer string`);
    return;
  }
  if (schemaIssues.length) return;
  if (!parseStableSemver(rawVersion)) {
    state.issues.push(
      `${label} ${spec.relPath} ${fieldName} "${rawVersion}" must be a stable SemVer X.Y.Z release version`,
    );
    return;
  }
  state.jsonDocs.set(spec.relPath, loaded.obj);
  if (state.canonicalVersion && rawVersion !== state.canonicalVersion) {
    state.issues.push(
      `${label} ${spec.relPath} ${fieldName} "${rawVersion}" disagrees with plugin.json "${state.canonicalVersion}"`,
    );
  }
}

async function inspectViewConstant(
  view: RevisionTreeView,
  label: string,
  state: RevisionReleaseInspection,
): Promise<void> {
  const file = await readViewRegularBlob(view, "src/version.ts", label);
  if (!file.ok) {
    state.issues.push(file.issue);
    return;
  }
  const matches = [...file.raw.matchAll(EXPORTED_VERSION_LINE)];
  if (matches.length !== 1) {
    state.issues.push(`${label} src/version.ts must declare exactly one RELEASE_VERSION export`);
    return;
  }
  const rawVersion = (matches[0] as RegExpExecArray)[1] as string;
  if (!parseStrictSemver(rawVersion)) {
    state.issues.push(`${label} src/version.ts RELEASE_VERSION "${rawVersion}" is not valid SemVer`);
    return;
  }
  if (!parseStableSemver(rawVersion)) {
    state.issues.push(
      `${label} src/version.ts RELEASE_VERSION "${rawVersion}" must be a stable SemVer X.Y.Z release version`,
    );
    return;
  }
  state.constantRaw = file.raw;
  if (state.canonicalVersion && rawVersion !== state.canonicalVersion) {
    state.issues.push(
      `${label} src/version.ts RELEASE_VERSION "${rawVersion}" disagrees with plugin.json "${state.canonicalVersion}"`,
    );
  }
}

async function inspectViewApm(view: RevisionTreeView, label: string, state: RevisionReleaseInspection): Promise<void> {
  if (!view.entries.has(APM_MANIFEST_PATH)) return;
  const file = await readViewRegularBlob(view, APM_MANIFEST_PATH, label);
  if (!file.ok) {
    state.issues.push(file.issue);
    return;
  }
  const canonicalDoc = state.jsonDocs.get(CANONICAL_RELEASE_MANIFEST_PATH);
  const expected = canonicalDoc
    ? {
        version: canonicalDoc.version as string,
        description: canonicalDoc.description as string,
        author: (canonicalDoc.author as { name: string }).name,
      }
    : undefined;
  const validated = validateApmManifest(file.raw, expected);
  if (!validated.ok) {
    for (const issue of validated.issues) state.issues.push(`${label} ${issue}`);
    return;
  }
  if (!parseStableSemver(validated.version)) {
    state.issues.push(`${label} apm.yml version "${validated.version}" must be a stable SemVer X.Y.Z release version`);
    return;
  }
  state.apmDoc = validated.manifest;
}

export async function inspectRevisionReleaseVersions(
  view: RevisionTreeView,
  label: "base" | "head" | "integration",
): Promise<RevisionReleaseInspection> {
  const state: RevisionReleaseInspection = {
    issues: [],
    jsonDocs: new Map(),
  };
  for (const alias of findManifestAliases(view, CANONICAL_RELEASE_MANIFEST_PATH)) {
    state.issues.push(`${label} ${alias} is a case/Unicode alias of canonical plugin.json`);
  }
  for (const alias of findManifestAliases(view, APM_MANIFEST_PATH)) {
    state.issues.push(`${label} ${alias} is a case/Unicode alias of apm.yml`);
  }
  await inspectViewCanonical(view, label, state);
  for (const spec of DERIVED_JSON_SPECS) {
    await inspectViewDerivedJson(view, spec, label, state);
  }
  await inspectViewConstant(view, label, state);
  await inspectViewApm(view, label, state);
  return state;
}

export async function evaluateReleaseVersionTransition(input: {
  base: RevisionTreeView;
  head: RevisionTreeView;
  declaration?: VersionBumpDeclarationResult;
}): Promise<ReleaseVersionTransitionResult> {
  if (!hasCanonicalReleaseManifest(input.base, input.head)) return { applicable: false };
  const [baseInspected, headInspected] = await Promise.all([
    inspectRevisionReleaseVersions(input.base, "base"),
    inspectRevisionReleaseVersions(input.head, "head"),
  ]);
  const issues = [...baseInspected.issues, ...headInspected.issues];
  if (input.base.entries.has(APM_MANIFEST_PATH) && !input.head.entries.has(APM_MANIFEST_PATH)) {
    issues.push("head apm.yml is missing");
  }
  const derivedSynced = issues.length === 0;
  const baseVersion = baseInspected.canonicalVersion;
  const headVersion = headInspected.canonicalVersion;
  const versions = {
    ...(baseVersion ? { baseVersion } : {}),
    ...(headVersion ? { headVersion } : {}),
  };

  if (input.declaration === undefined) {
    let inferredClass: VersionBumpClass | undefined;
    if (baseVersion && headVersion) {
      inferredClass = classifyReleaseVersionStep(baseVersion, headVersion);
      if (!inferredClass) {
        issues.push(
          `head plugin.json version "${headVersion}" is not a single valid forward SemVer step (major, minor, patch) or unchanged (none) from base "${baseVersion}"`,
        );
      }
    }
    return {
      applicable: true,
      ok: issues.length === 0,
      issues,
      derivedSynced,
      ...versions,
      ...(inferredClass ? { inferredClass } : {}),
    };
  }

  if (!input.declaration.ok) {
    issues.push(input.declaration.reason);
    return {
      applicable: true,
      ok: false,
      issues,
      derivedSynced,
      ...versions,
    };
  }

  const { bumpClass, rationale, declarationDigest } = input.declaration.declaration;
  const expectedHeadVersion = baseVersion ? nextReleaseVersion(baseVersion, bumpClass) : undefined;
  if (headVersion && expectedHeadVersion && headVersion !== expectedHeadVersion) {
    issues.push(
      `head plugin.json version "${headVersion}" does not match expected "${expectedHeadVersion}" for Version-Bump: ${bumpClass} from base "${baseVersion}"`,
    );
  }
  return {
    applicable: true,
    ok: issues.length === 0,
    issues,
    derivedSynced,
    bumpClass,
    rationale,
    declarationDigest,
    ...versions,
    ...(expectedHeadVersion ? { expectedHeadVersion } : {}),
  };
}

function onlyJsonVersionFieldChanged(
  baseDoc: Record<string, unknown>,
  headDoc: Record<string, unknown>,
  headVersion: string,
): boolean {
  return canonicalJson({ ...baseDoc, version: headVersion }) === canonicalJson(headDoc);
}

function onlyLockOverlayVersionChanged(
  baseDoc: Record<string, unknown>,
  headDoc: Record<string, unknown>,
  headVersion: string,
): boolean {
  const baseOverlay = baseDoc.overlay as Record<string, unknown>;
  return canonicalJson({ ...baseDoc, overlay: { ...baseOverlay, version: headVersion } }) === canonicalJson(headDoc);
}

function checkJsonVersionOnlyPaths(params: {
  baseInspected: RevisionReleaseInspection;
  headInspected: RevisionReleaseInspection;
  headVersion: string;
  relPaths: readonly string[];
  ownerLabel: string;
  findings: AtomicVersionFieldFinding[];
}): boolean {
  let ok = true;
  for (const relPath of params.relPaths) {
    const baseDoc = params.baseInspected.jsonDocs.get(relPath) as Record<string, unknown>;
    const headDoc = params.headInspected.jsonDocs.get(relPath) as Record<string, unknown>;
    if (!onlyJsonVersionFieldChanged(baseDoc, headDoc, params.headVersion)) {
      const message =
        relPath === "plugin.json"
          ? "G4: non-version plugin.json metadata changes require a spec-kind PR"
          : `G4: ${params.ownerLabel} may only change the version field of ${relPath}`;
      params.findings.push({ file: relPath, message });
      ok = false;
    }
  }
  return ok;
}

function checkApmVersionFieldIsolation(params: {
  baseInspected: RevisionReleaseInspection;
  headInspected: RevisionReleaseInspection;
  headVersion: string;
  ownerLabel: string;
  findings: AtomicVersionFieldFinding[];
}): void {
  const { baseInspected, headInspected, headVersion, ownerLabel, findings } = params;
  if (!baseInspected.apmDoc) return;
  if (
    !onlyJsonVersionFieldChanged(baseInspected.apmDoc, headInspected.apmDoc as Record<string, unknown>, headVersion)
  ) {
    findings.push({
      file: APM_MANIFEST_PATH,
      message: `G4: ${ownerLabel} may only change the version field of apm.yml`,
    });
  }
}

function checkTicketVersionFieldIsolation(
  baseInspected: RevisionReleaseInspection,
  headInspected: RevisionReleaseInspection,
  headVersion: string,
  findings: AtomicVersionFieldFinding[],
): boolean {
  let ok = checkJsonVersionOnlyPaths({
    baseInspected,
    headInspected,
    headVersion,
    relPaths: TICKET_FIELD_ONLY_JSON_PATHS,
    ownerLabel: "ticket PRs",
    findings,
  });
  const baseLock = baseInspected.jsonDocs.get("superman.lock.json") as Record<string, unknown>;
  const headLock = headInspected.jsonDocs.get("superman.lock.json") as Record<string, unknown>;
  if (!onlyLockOverlayVersionChanged(baseLock, headLock, headVersion)) {
    findings.push({
      file: "superman.lock.json",
      message: "G4: ticket PRs may only change overlay.version in superman.lock.json",
    });
    ok = false;
  }
  checkApmVersionFieldIsolation({ baseInspected, headInspected, headVersion, ownerLabel: "ticket PRs", findings });
  return ok;
}

function checkChoreSkillsVersionFieldIsolation(
  baseInspected: RevisionReleaseInspection,
  headInspected: RevisionReleaseInspection,
  headVersion: string,
  findings: AtomicVersionFieldFinding[],
): boolean {
  let ok = checkJsonVersionOnlyPaths({
    baseInspected,
    headInspected,
    headVersion,
    relPaths: ["plugin.json", "package.json"],
    ownerLabel: "chore/skills-* PRs",
    findings,
  });
  const baseRaw = baseInspected.constantRaw as string;
  const headRaw = headInspected.constantRaw as string;
  const expectedRaw = baseRaw.replace(EXPORTED_VERSION_LINE, `export const RELEASE_VERSION = "${headVersion}";$2`);
  if (expectedRaw !== headRaw) {
    findings.push({
      file: "src/version.ts",
      message: "G4: chore/skills-* PRs may only change RELEASE_VERSION in src/version.ts",
    });
    ok = false;
  }
  checkApmVersionFieldIsolation({
    baseInspected,
    headInspected,
    headVersion,
    ownerLabel: "chore/skills-* PRs",
    findings,
  });
  return ok;
}

function fileForVersionIssue(issue: string): string {
  if (issue.endsWith(` is a case/Unicode alias of ${APM_MANIFEST_PATH}`)) {
    return APM_MANIFEST_PATH;
  }
  for (const relPath of [...ALL_RELEASE_VERSION_PATHS, APM_MANIFEST_PATH]) {
    if (issue.startsWith(`base ${relPath} `) || issue.startsWith(`head ${relPath} `)) {
      return relPath;
    }
  }
  return CANONICAL_RELEASE_MANIFEST_PATH;
}

export async function evaluateAtomicVersionFieldAllowance(input: {
  base: RevisionTreeView;
  head: RevisionTreeView;
  changedFiles: readonly string[];
  prKind: "ticket" | "chore-skills";
}): Promise<{ exemptedPaths: Set<string>; findings: AtomicVersionFieldFinding[] }> {
  const exemptedPaths = new Set<string>();
  const findings: AtomicVersionFieldFinding[] = [];
  if (!hasCanonicalReleaseManifest(input.base, input.head)) return { exemptedPaths, findings };

  const versionPathSet = new Set<string>([...ALL_RELEASE_VERSION_PATHS, APM_MANIFEST_PATH]);
  const touchesVersionPath = input.changedFiles.some((file) => versionPathSet.has(file));
  const aliasPresent =
    findManifestAliases(input.base, CANONICAL_RELEASE_MANIFEST_PATH).length > 0 ||
    findManifestAliases(input.head, CANONICAL_RELEASE_MANIFEST_PATH).length > 0 ||
    findManifestAliases(input.base, APM_MANIFEST_PATH).length > 0 ||
    findManifestAliases(input.head, APM_MANIFEST_PATH).length > 0;
  const missingCanonical =
    !input.base.entries.has(CANONICAL_RELEASE_MANIFEST_PATH) ||
    !input.head.entries.has(CANONICAL_RELEASE_MANIFEST_PATH);

  if (!touchesVersionPath && !aliasPresent && !missingCanonical) return { exemptedPaths, findings };

  if (!input.base.entries.has(CANONICAL_RELEASE_MANIFEST_PATH)) {
    findings.push({
      file: CANONICAL_RELEASE_MANIFEST_PATH,
      message: "G4: canonical plugin.json can only be introduced in a spec-kind PR",
    });
    return { exemptedPaths, findings };
  }
  if (!input.head.entries.has(CANONICAL_RELEASE_MANIFEST_PATH)) {
    findings.push({
      file: CANONICAL_RELEASE_MANIFEST_PATH,
      message: "G4: canonical plugin.json cannot be deleted",
    });
    return { exemptedPaths, findings };
  }
  if (input.base.entries.has(APM_MANIFEST_PATH) && !input.head.entries.has(APM_MANIFEST_PATH)) {
    findings.push({
      file: APM_MANIFEST_PATH,
      message: "G4: apm.yml cannot be deleted",
    });
    return { exemptedPaths, findings };
  }

  const [baseInspected, headInspected] = await Promise.all([
    inspectRevisionReleaseVersions(input.base, "base"),
    inspectRevisionReleaseVersions(input.head, "head"),
  ]);
  for (const issue of [...baseInspected.issues, ...headInspected.issues]) {
    findings.push({ file: fileForVersionIssue(issue), message: `G4: ${issue}` });
  }
  if (findings.length > 0) return { exemptedPaths, findings };

  const baseVersion = baseInspected.canonicalVersion as string;
  const headVersion = headInspected.canonicalVersion as string;
  if (headVersion === baseVersion) {
    if (input.prKind === "ticket" && input.changedFiles.includes(CANONICAL_RELEASE_MANIFEST_PATH)) {
      findings.push({
        file: CANONICAL_RELEASE_MANIFEST_PATH,
        message: "G4: non-version plugin.json metadata changes require a spec-kind PR",
      });
    }
    return { exemptedPaths, findings };
  }

  const step = classifyReleaseVersionStep(baseVersion, headVersion);
  if (!step) {
    findings.push({
      file: CANONICAL_RELEASE_MANIFEST_PATH,
      message: `G4: head plugin.json version "${headVersion}" is not a single valid forward SemVer step (major, minor, patch) from base "${baseVersion}"`,
    });
    return { exemptedPaths, findings };
  }

  const apmPairPresent = Boolean(baseInspected.apmDoc);
  if (input.prKind === "ticket") {
    if (checkTicketVersionFieldIsolation(baseInspected, headInspected, headVersion, findings)) {
      for (const path of [...TICKET_FIELD_ONLY_JSON_PATHS, "superman.lock.json"]) exemptedPaths.add(path);
      if (apmPairPresent) exemptedPaths.add(APM_MANIFEST_PATH);
    }
    return { exemptedPaths, findings };
  }

  if (checkChoreSkillsVersionFieldIsolation(baseInspected, headInspected, headVersion, findings)) {
    for (const path of ["plugin.json", "package.json", "src/version.ts"]) exemptedPaths.add(path);
    if (apmPairPresent) exemptedPaths.add(APM_MANIFEST_PATH);
  }
  return { exemptedPaths, findings };
}
