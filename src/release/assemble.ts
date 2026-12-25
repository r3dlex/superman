import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { APM_MANIFEST_PATH, validateApmManifest } from "../apmManifest.ts";
import { sortedRecord } from "../core/canonicalJson.ts";
import {
  inspectDirectoryRoot,
  inspectNestedDirectory,
  inspectOptionalRegularFile,
  walkRegularFiles,
} from "../core/fsSafe.ts";
import { sha256Bytes, sha256Hex } from "../core/hash.ts";
import { matchesAny } from "../glob.ts";
import {
  renderClaudePluginManifest,
  renderCodexPluginManifest,
  resolveReleaseRoot,
  validateClaudePluginManifest,
  validateCodexPluginManifest,
} from "../harness.ts";
import { validateRootPluginManifest, validateSourceTreeReleaseVersion } from "../releaseVersion.ts";
import { embeddedSchemaDigests, verifyEmbeddedSchemaParity } from "../schema.ts";
import { RELEASE_VERSION } from "../version.ts";
import { assertSafeRelPath, assertValidVersion, failPolicy } from "./common.ts";
import type { LoadedReleasePolicy, ReleasePlatform } from "./manifest.ts";
import { decodeTarGz, encodeTarGz, type TarEntry } from "./tar.ts";

export { formatSha256Sums, verifySha256Sums } from "./checksums.ts";
export { embeddedSchemaDigests, verifyEmbeddedSchemaParity };

const SCHEMA_FILE_PATTERN = /^schema\/[a-z0-9-]+\.v1\.json$/u;

export type BundleKind = "source" | "platform";

export type AssembleSourceBundleInput = {
  policy: LoadedReleasePolicy;
  version: string;
  sourceRoot?: string;
  overlaySkills: readonly string[];
  outputDir?: string;
};

export type AssemblePlatformBundleInput = {
  policy: LoadedReleasePolicy;
  version: string;
  platform: ReleasePlatform;
  sourceRoot?: string;
  binaryPath: string;
  overlaySkills: readonly string[];
  expectedEmbeddedSchemaDigests: Record<string, string>;
  outputDir?: string;
};

export type AssembledArchive = {
  kind: BundleKind;
  version: string;
  archiveFile: string;
  archiveSha256: string;
  archiveBytes: number;
  treeSha256: string;
  tarGz: Buffer;
  fileDigests: Record<string, string>;
  schemaDigests: Record<string, string>;
  overlayHashes: Record<string, string>;
  writtenPath?: string;
};

export type AssembledPlatformArchive = AssembledArchive & {
  kind: "platform";
  platform: ReleasePlatform;
  denoTarget: string;
  binaryPathInArchive: string;
  binarySha256: string;
  binaryBytes: number;
};

export type VerifyBundleOptions = {
  policy: LoadedReleasePolicy;
  kind: BundleKind;
  overlaySkills: readonly string[];
  expectedOverlayHashes?: Record<string, string>;
  expectedEmbeddedSchemaDigests?: Record<string, string>;
  maxTarBytes?: number;
};

export type VerifiedExtractedBundle = {
  ok: boolean;
  extractedRoot: string;
  files: Record<string, string>;
  schemaDigests: Record<string, string>;
  overlayHashes: Record<string, string>;
  issues: string[];
};

function validateOverlaySelection(policy: LoadedReleasePolicy, overlaySkills: readonly string[]): string[] {
  if (!overlaySkills.length) failPolicy("release overlaySkills must be non-empty", 2);
  const allowed = new Set(policy.manifest.allowlist.overlaySkills.allowedNames);
  const forbidden = new Set(policy.manifest.allowlist.overlaySkills.forbiddenSkills.map((s) => s.toLowerCase()));
  const seen = new Set<string>();
  for (const name of overlaySkills) {
    if (forbidden.has(name.toLowerCase()) || !allowed.has(name)) {
      failPolicy(`overlay skill is not permitted by release manifest: ${name}`);
    }
    if (seen.has(name)) failPolicy(`duplicate overlay skill in release bundle: ${name}`);
    seen.add(name);
  }
  return [...overlaySkills];
}

function hasUnsafePathSegment(relPath: string, policy: LoadedReleasePolicy): boolean {
  if (relPath.includes("\\") || /[\p{Cc}]/u.test(relPath)) return true;
  const forbidden = new Set(policy.manifest.allowlist.pathSafety.forbiddenSegments.map((s) => s.toLowerCase()));
  return relPath
    .split("/")
    .some((segment) => !segment || segment === "." || segment === ".." || forbidden.has(segment.toLowerCase()));
}

function matchesForbiddenExclusion(relPath: string, policy: LoadedReleasePolicy): boolean {
  return matchesAny(policy.manifest.allowlist.forbiddenExclusions, relPath, { caseInsensitive: true });
}

export function isAllowlistedBundlePath(
  relPath: string,
  kind: BundleKind,
  policy: LoadedReleasePolicy,
  overlaySkills: readonly string[],
): boolean {
  if (hasUnsafePathSegment(relPath, policy)) return false;
  if (matchesForbiddenExclusion(relPath, policy)) return false;
  if (
    kind === "source" &&
    matchesAny(policy.manifest.allowlist.sourceArchive.excludePatterns, relPath, { caseInsensitive: true })
  ) {
    return false;
  }
  const spec = kind === "source" ? policy.manifest.allowlist.sourceArchive : policy.manifest.allowlist.platformArchive;
  if (spec.exact.includes(relPath)) return true;
  if (kind === "platform" && relPath === policy.manifest.allowlist.platformArchive.binaryPath) return true;
  if (kind === "source" && relPath.startsWith("src/") && relPath.endsWith(".ts")) {
    return true;
  }
  if (SCHEMA_FILE_PATTERN.test(relPath)) return true;
  if (relPath.startsWith("skills/")) {
    const parts = relPath.split("/");
    const skillName = parts[1] as string;
    return parts.length >= 3 && overlaySkills.includes(skillName);
  }
  return false;
}

function readRequiredRegularFile(root: string, relPath: string): Buffer {
  const segments = assertSafeRelPath(relPath, relPath);
  const dirState = inspectNestedDirectory(root, segments.slice(0, -1));
  if (dirState.state !== "directory") {
    failPolicy(dirState.state === "invalid" ? dirState.issue : `missing required release directory for ${relPath}`);
  }
  const full = join(root, relPath);
  const state = inspectOptionalRegularFile(full, relPath);
  if (state.state === "missing") failPolicy(`missing required release file: ${relPath}`);
  if (state.state === "invalid") failPolicy(state.issue);
  return readFileSync(full);
}

function isAdoptedMitLicense(licenseBytes: Buffer): boolean {
  const content = licenseBytes.toString("utf8");
  return /^MIT License\n/u.test(content) && content.includes("Permission is hereby granted, free of charge");
}

function assertAdoptedMitLicense(licenseBytes: Buffer): void {
  if (!isAdoptedMitLicense(licenseBytes)) {
    failPolicy("adopted root LICENSE must contain MIT license text");
  }
}

function collectWalkedFiles(
  sourceRoot: string,
  subdir: string,
  predicate: (rel: string) => boolean,
  entries: Map<string, TarEntry>,
): void {
  const dirState = inspectDirectoryRoot(join(sourceRoot, subdir), subdir);
  if (dirState.state !== "directory") {
    failPolicy(dirState.state === "invalid" ? dirState.issue : `missing required release directory: ${subdir}`);
  }
  const walked = walkRegularFiles(join(sourceRoot, subdir), subdir, "release bundle");
  if (walked.issues.length) failPolicy(walked.issues.join("\n"));
  for (const rel of walked.files) {
    if (predicate(rel)) entries.set(rel, { path: rel, content: readFileSync(join(sourceRoot, rel)), mode: 0o644 });
  }
}

function collectSharedReleaseEntries(
  sourceRoot: string,
  version: string,
  policy: LoadedReleasePolicy,
  overlaySkills: readonly string[],
  entries: Map<string, TarEntry>,
): void {
  collectWalkedFiles(sourceRoot, "schema", (rel) => SCHEMA_FILE_PATTERN.test(rel), entries);
  const skillsState = inspectDirectoryRoot(join(sourceRoot, "skills"), "skills/");
  if (skillsState.state !== "directory") failPolicy("canonical skills/ directory is missing or invalid");
  for (const skill of overlaySkills) {
    collectWalkedFiles(sourceRoot, `skills/${skill}`, () => true, entries);
  }
  entries.set("README.md", {
    path: "README.md",
    content: readRequiredRegularFile(sourceRoot, "README.md"),
    mode: 0o644,
  });
  const licenseBytes = readRequiredRegularFile(sourceRoot, policy.manifest.product.licenseFile);
  assertAdoptedMitLicense(licenseBytes);
  entries.set("LICENSE", { path: "LICENSE", content: licenseBytes, mode: 0o644 });
  entries.set(".superman/runtime.json", {
    path: ".superman/runtime.json",
    content: readRequiredRegularFile(sourceRoot, ".superman/runtime.json"),
    mode: 0o644,
  });
  entries.set(".superman/deno.json", {
    path: ".superman/deno.json",
    content: readRequiredRegularFile(sourceRoot, ".superman/deno.json"),
    mode: 0o644,
  });
  const repo = policy.manifest.product.repository;
  const owner = repo.split("/")[0] as string;
  const claude = renderClaudePluginManifest({ version, repo, owner });
  const codex = renderCodexPluginManifest({ version });
  entries.set(".claude-plugin/plugin.json", {
    path: ".claude-plugin/plugin.json",
    content: Buffer.from(`${JSON.stringify(claude, null, 2)}\n`, "utf8"),
    mode: 0o644,
  });
  entries.set(".codex-plugin/plugin.json", {
    path: ".codex-plugin/plugin.json",
    content: Buffer.from(`${JSON.stringify(codex, null, 2)}\n`, "utf8"),
    mode: 0o644,
  });
}

function computeTreeSummary(
  entries: readonly TarEntry[],
  kind: BundleKind,
  policy: LoadedReleasePolicy,
  overlaySkills: readonly string[],
): {
  fileDigests: Record<string, string>;
  schemaDigests: Record<string, string>;
  overlayHashes: Record<string, string>;
  treeSha256: string;
} {
  const fileDigests: Record<string, string> = {};
  const schemaDigests: Record<string, string> = {};
  const overlayHashes: Record<string, string> = {};
  const required =
    kind === "source"
      ? policy.manifest.allowlist.sourceArchive.required
      : policy.manifest.allowlist.platformArchive.required;
  const expectedSkillDocs = new Set(overlaySkills.map((name) => `skills/${name}/SKILL.md`));
  for (const entry of entries) {
    if (!isAllowlistedBundlePath(entry.path, kind, policy, overlaySkills)) {
      failPolicy(`file is not permitted in ${kind} release archive: ${entry.path}`);
    }
    if (entry.path.endsWith("/SKILL.md") && !expectedSkillDocs.has(entry.path)) {
      failPolicy(`unexpected or duplicate SKILL.md in ${kind} release archive: ${entry.path}`);
    }
    const hex = sha256Hex(entry.content);
    fileDigests[entry.path] = hex;
    if (SCHEMA_FILE_PATTERN.test(entry.path)) schemaDigests[entry.path] = hex;
    if (entry.path.startsWith("skills/")) overlayHashes[entry.path] = sha256Bytes(entry.content);
  }
  for (const req of required) {
    if (!Object.hasOwn(fileDigests, req)) failPolicy(`${kind} release archive is missing required file: ${req}`);
  }
  for (const skill of overlaySkills) {
    const skillDoc = `skills/${skill}/SKILL.md`;
    if (!Object.hasOwn(fileDigests, skillDoc))
      failPolicy(`release archive is missing canonical overlay skill: ${skillDoc}`);
  }
  const sortedFiles = sortedRecord(fileDigests);
  const manifestLines = Object.entries(sortedFiles)
    .map(([rel, digest]) => `${rel}\t${digest}\n`)
    .join("");
  return {
    fileDigests: sortedFiles,
    schemaDigests: sortedRecord(schemaDigests),
    overlayHashes: sortedRecord(overlayHashes),
    treeSha256: sha256Hex(manifestLines),
  };
}

function writeOptionalArchive(outputDir: string | undefined, archiveFile: string, tarGz: Buffer): string | undefined {
  if (!outputDir) return undefined;
  const resolvedOut = resolve(outputDir);
  const state = inspectDirectoryRoot(resolvedOut, resolvedOut);
  if (state.state === "invalid") failPolicy(state.issue);
  mkdirSync(resolvedOut, { recursive: true });
  const dest = join(resolvedOut, archiveFile);
  const destState = inspectOptionalRegularFile(dest, archiveFile);
  if (destState.state === "invalid") failPolicy(destState.issue);
  writeFileSync(dest, tarGz);
  return dest;
}

function collectExtraExactEntries(
  sourceRoot: string,
  exactPaths: readonly string[],
  entries: Map<string, TarEntry>,
): void {
  for (const rel of exactPaths)
    if (!entries.has(rel)) {
      entries.set(rel, { path: rel, content: readRequiredRegularFile(sourceRoot, rel), mode: 0o644 });
    }
}

function assertCanonicalReleaseVersion(sourceRoot: string, version: string, policy: LoadedReleasePolicy): void {
  const repo = policy.manifest.product.repository;
  const owner = repo.split("/")[0] as string;
  const checked = validateSourceTreeReleaseVersion(sourceRoot, version, repo, owner);
  if (!checked.ok) failPolicy(checked.issues.join("; "));
}

export function assembleSourceBundle(input: AssembleSourceBundleInput): AssembledArchive {
  assertValidVersion(input.version);
  const overlaySkills = validateOverlaySelection(input.policy, input.overlaySkills);
  const sourceRoot = resolveReleaseRoot({ releaseRoot: input.sourceRoot });
  assertCanonicalReleaseVersion(sourceRoot, input.version, input.policy);
  const entriesMap = new Map<string, TarEntry>();
  collectWalkedFiles(sourceRoot, "src", (rel) => rel.endsWith(".ts") && !rel.endsWith(".test.ts"), entriesMap);
  collectSharedReleaseEntries(sourceRoot, input.version, input.policy, overlaySkills, entriesMap);
  collectExtraExactEntries(sourceRoot, input.policy.manifest.allowlist.sourceArchive.exact, entriesMap);
  const entries = [...entriesMap.values()];
  const summary = computeTreeSummary(entries, "source", input.policy, overlaySkills);
  const tarGz = encodeTarGz(entries);
  const archiveFile = input.policy.manifest.allowlist.sourceArchive.archiveNameTemplate.replace(
    "{version}",
    input.version,
  );
  const writtenPath = writeOptionalArchive(input.outputDir, archiveFile, tarGz);
  return {
    kind: "source",
    version: input.version,
    archiveFile,
    archiveSha256: sha256Hex(tarGz),
    archiveBytes: tarGz.length,
    treeSha256: summary.treeSha256,
    tarGz,
    fileDigests: summary.fileDigests,
    schemaDigests: summary.schemaDigests,
    overlayHashes: summary.overlayHashes,
    ...(writtenPath ? { writtenPath } : {}),
  };
}

export function assemblePlatformBundle(input: AssemblePlatformBundleInput): AssembledPlatformArchive {
  assertValidVersion(input.version);
  const target = input.policy.targetsByPlatform[input.platform];
  if (!target) failPolicy(`unknown release platform: ${String(input.platform)}`);
  const overlaySkills = validateOverlaySelection(input.policy, input.overlaySkills);
  const sourceRoot = resolveReleaseRoot({ releaseRoot: input.sourceRoot });
  assertCanonicalReleaseVersion(sourceRoot, input.version, input.policy);
  const schemaParity = verifyEmbeddedSchemaParity(sourceRoot, input.expectedEmbeddedSchemaDigests);
  if (!schemaParity.ok) failPolicy(schemaParity.issues.join("\n"));

  const binState = inspectOptionalRegularFile(input.binaryPath, input.binaryPath);
  if (binState.state !== "file") {
    failPolicy(binState.state === "invalid" ? binState.issue : `compiled binary is missing: ${input.binaryPath}`);
  }
  const binaryBytes = readFileSync(input.binaryPath);
  if (!binaryBytes.length) failPolicy(`compiled binary is empty: ${input.binaryPath}`);

  const binaryPathInArchive = input.policy.manifest.allowlist.platformArchive.binaryPath;
  const entriesMap = new Map<string, TarEntry>();
  entriesMap.set(binaryPathInArchive, { path: binaryPathInArchive, content: binaryBytes, mode: 0o755 });
  collectSharedReleaseEntries(sourceRoot, input.version, input.policy, overlaySkills, entriesMap);
  collectExtraExactEntries(sourceRoot, input.policy.manifest.allowlist.platformArchive.exact, entriesMap);
  const entries = [...entriesMap.values()];
  const summary = computeTreeSummary(entries, "platform", input.policy, overlaySkills);
  const tarGz = encodeTarGz(entries);
  const archiveFile = target.archiveNameTemplate.replace("{version}", input.version);
  const writtenPath = writeOptionalArchive(input.outputDir, archiveFile, tarGz);
  return {
    kind: "platform",
    platform: input.platform,
    denoTarget: target.denoTarget,
    version: input.version,
    archiveFile,
    archiveSha256: sha256Hex(tarGz),
    archiveBytes: tarGz.length,
    treeSha256: summary.treeSha256,
    tarGz,
    binaryPathInArchive,
    binarySha256: sha256Hex(binaryBytes),
    binaryBytes: binaryBytes.length,
    fileDigests: summary.fileDigests,
    schemaDigests: summary.schemaDigests,
    overlayHashes: summary.overlayHashes,
    ...(writtenPath ? { writtenPath } : {}),
  };
}

function readAndValidateManifest(
  root: string,
  relPath: string,
  validator: (raw: unknown) => string[],
): { issues: string[]; version?: string; manifest?: Record<string, unknown> } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(root, relPath), "utf8"));
  } catch {
    return { issues: [`${relPath} is invalid JSON`] };
  }
  const issues = validator(parsed);
  if (issues.length > 0) return { issues };
  const manifest = parsed as Record<string, unknown>;
  return { issues, version: manifest.version as string, manifest };
}

function compareOverlayDigests(observed: Record<string, string>, expected: Record<string, string>): string[] {
  const issues: string[] = [];
  for (const [rel, digest] of Object.entries(expected)) {
    const actual = Object.hasOwn(observed, rel) ? observed[rel] : undefined;
    if (!actual) issues.push(`canonical overlay file missing: ${rel}`);
    else if (actual !== digest) issues.push(`canonical overlay file hash differs: ${rel}`);
  }
  for (const rel of Object.keys(observed)) {
    if (!Object.hasOwn(expected, rel)) issues.push(`canonical overlay contains unexpected file: ${rel}`);
  }
  return issues;
}

export function extractVerifiedTarGz(
  archiveBytes: Buffer,
  targetDir: string,
  options: VerifyBundleOptions,
): VerifiedExtractedBundle {
  const overlaySkills = validateOverlaySelection(options.policy, options.overlaySkills);
  const maxTarBytes = options.maxTarBytes;
  if (maxTarBytes !== undefined && (!Number.isSafeInteger(maxTarBytes) || maxTarBytes <= 0)) {
    failPolicy("maxTarBytes must be a positive safe integer");
  }
  const entries = decodeTarGz(archiveBytes, maxTarBytes);
  computeTreeSummary(entries, options.kind, options.policy, overlaySkills);
  const root = resolve(targetDir);
  const rootState = inspectDirectoryRoot(root, root);
  if (rootState.state === "invalid") failPolicy(rootState.issue);
  mkdirSync(root, { recursive: true });
  for (const entry of entries) {
    const parentState = inspectNestedDirectory(root, entry.path.split("/").slice(0, -1));
    if (parentState.state === "invalid") failPolicy(parentState.issue);
    const dest = join(root, entry.path);
    const destState = inspectOptionalRegularFile(dest, entry.path);
    if (destState.state === "invalid") failPolicy(destState.issue);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, entry.content);
    if ((entry.mode & 0o111) !== 0) chmodSync(dest, 0o755);
  }
  return verifyExtractedBundleTree(root, options);
}

function validateExtractedApmManifest(
  root: string,
  files: Record<string, string>,
  rootManifestObj: Record<string, unknown> | undefined,
): string[] {
  if (!Object.hasOwn(files, APM_MANIFEST_PATH)) return [];
  const apmExpected = rootManifestObj
    ? {
        version: rootManifestObj.version as string,
        description: rootManifestObj.description as string,
        author: (rootManifestObj.author as { name: string }).name,
      }
    : undefined;
  const apmManifest = validateApmManifest(readFileSync(join(root, APM_MANIFEST_PATH), "utf8"), apmExpected);
  return apmManifest.ok ? [] : [...apmManifest.issues];
}

function validateBundleManifests(root: string, files: Record<string, string>): string[] {
  const issues: string[] = [];
  const rootManifest = Object.hasOwn(files, "plugin.json")
    ? readAndValidateManifest(root, "plugin.json", validateRootPluginManifest)
    : undefined;
  const claudeManifest = Object.hasOwn(files, ".claude-plugin/plugin.json")
    ? readAndValidateManifest(root, ".claude-plugin/plugin.json", validateClaudePluginManifest)
    : undefined;
  const codexManifest = Object.hasOwn(files, ".codex-plugin/plugin.json")
    ? readAndValidateManifest(root, ".codex-plugin/plugin.json", validateCodexPluginManifest)
    : undefined;
  if (rootManifest) issues.push(...rootManifest.issues);
  if (claudeManifest) issues.push(...claudeManifest.issues);
  if (codexManifest) issues.push(...codexManifest.issues);
  issues.push(...validateExtractedApmManifest(root, files, rootManifest?.manifest));
  const rootVersion = rootManifest?.version;
  if (rootVersion) {
    if (rootVersion !== RELEASE_VERSION) {
      issues.push(`plugin.json version "${rootVersion}" disagrees with release version "${RELEASE_VERSION}"`);
    }
    for (const [rel, manifest] of [
      [".claude-plugin/plugin.json", claudeManifest],
      [".codex-plugin/plugin.json", codexManifest],
    ] as const) {
      if (manifest?.version && manifest.version !== rootVersion) {
        issues.push(`${rel} version "${manifest.version}" disagrees with plugin.json version "${rootVersion}"`);
      }
    }
  }
  return issues;
}

export function verifyExtractedBundleTree(rootDir: string, options: VerifyBundleOptions): VerifiedExtractedBundle {
  const overlaySkills = validateOverlaySelection(options.policy, options.overlaySkills);
  const root = resolveReleaseRoot({ releaseRoot: rootDir });
  const walked = walkRegularFiles(root, "", "release bundle");
  const issues = [...walked.issues];
  const files: Record<string, string> = {};
  const schemaDigests: Record<string, string> = {};
  const overlayHashes: Record<string, string> = {};
  const expectedSkillDocs = new Set(overlaySkills.map((name) => `skills/${name}/SKILL.md`));

  for (const rel of walked.files) {
    const bytes = readFileSync(join(root, rel));
    const hex = sha256Hex(bytes);
    files[rel] = hex;
    if (SCHEMA_FILE_PATTERN.test(rel)) schemaDigests[rel] = hex;
    if (rel.startsWith("skills/")) overlayHashes[rel] = sha256Bytes(bytes);
    if (!isAllowlistedBundlePath(rel, options.kind, options.policy, overlaySkills)) {
      issues.push(`file is outside release allowlist: ${rel}`);
    }
    if ((rel === "SKILL.md" || rel.endsWith("/SKILL.md")) && !expectedSkillDocs.has(rel)) {
      issues.push(`unexpected or duplicate SKILL.md in release bundle: ${rel}`);
    }
  }
  const required =
    options.kind === "source"
      ? options.policy.manifest.allowlist.sourceArchive.required
      : options.policy.manifest.allowlist.platformArchive.required;
  for (const req of required) {
    if (!Object.hasOwn(files, req)) issues.push(`release bundle is missing required file: ${req}`);
  }
  for (const doc of expectedSkillDocs) {
    if (!Object.hasOwn(files, doc)) issues.push(`release bundle is missing canonical overlay skill: ${doc}`);
  }
  if (Object.hasOwn(files, "LICENSE") && !isAdoptedMitLicense(readFileSync(join(root, "LICENSE")))) {
    issues.push("adopted root LICENSE must contain MIT license text");
  }
  if (options.kind === "platform") {
    const binPath = options.policy.manifest.allowlist.platformArchive.binaryPath;
    if (Object.hasOwn(files, binPath) && (lstatSync(join(root, binPath)).mode & 0o111) === 0) {
      issues.push(`platform binary is not executable: ${binPath}`);
    }
  }
  issues.push(...validateBundleManifests(root, files));
  if (options.expectedOverlayHashes) {
    issues.push(...compareOverlayDigests(overlayHashes, options.expectedOverlayHashes));
  }
  if (options.expectedEmbeddedSchemaDigests) {
    const parity = verifyEmbeddedSchemaParity(root, options.expectedEmbeddedSchemaDigests);
    issues.push(...parity.issues);
  }
  return {
    ok: issues.length === 0,
    extractedRoot: root,
    files: sortedRecord(files),
    schemaDigests: sortedRecord(schemaDigests),
    overlayHashes: sortedRecord(overlayHashes),
    issues,
  };
}
