import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  APM_MANIFEST_PATH,
  parseStrictSemver,
  renderApmManifest,
  replaceApmManifestVersion,
  validateApmManifest,
} from "./apmManifest.ts";
import { canonicalJson } from "./canonicalJson.ts";
import { inspectDirectoryRoot, inspectNestedDirectory, inspectOptionalRegularFile } from "./core/fsSafe.ts";
import { asObject, nonEmptyText } from "./core/json.ts";
import { type ExecHost, exec } from "./exec.ts";
import {
  renderClaudePluginManifest,
  renderCodexPluginManifest,
  validateClaudePluginManifest,
  validateCodexMarketplace,
  validateCodexPluginManifest,
  validateCopilotMarketplace,
} from "./harness.ts";
import { scanCanonicalOverlayTree, validateSkillList } from "./skills-policy.ts";
import { RELEASE_VERSION, RELEASE_VERSION_LINE } from "./version.ts";

export { parseStrictSemver, RELEASE_VERSION, RELEASE_VERSION_LINE };

export const AGENT_PLUGINS_SCHEMA_URL = "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json";

const RELEASE_VERSION_EXPORT_PATTERN = /^export const RELEASE_VERSION = "([^"]+)";\r?$/gmu;
const URL_DISALLOWED_CHARS = /[\s\\\p{Cc}]/u;

const DEFAULT_DESCRIPTION = "Superman overlay skills for human-in-the-loop agent guardrails.";

const DEFAULT_KEYWORDS = [
  "ai-agents",
  "code-review",
  "guardrails",
  "claude-code-plugin",
  "codex-plugin",
  "opencode",
  "archgate",
] as const;

const ALLOWED_ROOT_MANIFEST_KEYS = new Set([
  "$schema",
  "name",
  "displayName",
  "version",
  "description",
  "author",
  "homepage",
  "repository",
  "license",
  "privacyPolicyUrl",
  "termsOfServiceUrl",
  "keywords",
  "extensions",
]);

const ALLOWED_AUTHOR_KEYS = new Set(["name", "email", "url"]);

const GIT_REPO_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
] as const;

type RootPluginManifestInput = {
  version: string;
  repo?: string;
  owner?: string;
  description?: string;
  keywords?: readonly string[];
};

type CanonicalVersionResult =
  { ok: true; version: string; manifest: Record<string, unknown> } | { ok: false; issues: string[] };

type RepoReleaseVersionCheck = {
  ok: boolean;
  canonicalVersion?: string;
  checked: string[];
  issues: string[];
};

type SyncRepoReleaseVersionsOptions = {
  repoRoot: string;
  targetVersion?: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
};

type SyncRepoReleaseVersionsResult = {
  ok: boolean;
  version?: string;
  changed: string[];
  issues: string[];
};

type SourceTreeVersionResult = {
  ok: boolean;
  issues: string[];
};

type FileReadResult =
  | { ok: true; raw: string }
  | { ok: false; missing: true; issue: string }
  | { ok: false; missing: false; issue: string };

type JsonFileCheck = {
  relPath: string;
  nestedKey?: "overlay";
  validator?: (raw: unknown) => string[];
};

type InspectedJsonFile = {
  relPath: string;
  nestedKey?: "overlay";
  raw: string;
  obj: Record<string, unknown>;
  version: string;
};

type InspectedConstantFile = {
  raw: string;
  version: string;
};

type InspectedApmFile = {
  raw: string;
  version: string;
};

type InspectedRepoFiles = {
  issues: string[];
  checked: string[];
  canonical?: InspectedJsonFile;
  derivedJson: InspectedJsonFile[];
  constantFile?: InspectedConstantFile;
  apmFile?: InspectedApmFile;
};

const COMPATIBILITY_MANIFEST_CHECKS: readonly JsonFileCheck[] = [
  { relPath: ".claude-plugin/plugin.json", validator: validateClaudePluginManifest },
  { relPath: ".codex-plugin/plugin.json", validator: validateCodexPluginManifest },
];

const DERIVED_JSON_CHECKS: readonly JsonFileCheck[] = [
  { relPath: "package.json" },
  ...COMPATIBILITY_MANIFEST_CHECKS,
  { relPath: "superman.lock.json", nestedKey: "overlay" },
];

export type PluginTreeInspectionOptions = {
  expectedMarketplaceName?: string;
  expectedSource?: string;
  expectedVersion?: string;
  requiredSkills?: readonly string[];
};

export type PluginTreeInspectionResult = {
  ok: boolean;
  marketplaceName?: string;
  pluginName?: string;
  pluginSource?: string;
  primaryManifest?: "plugin.json";
  version?: string;
  skills: string[];
  issues: string[];
};

export function renderRootPluginManifest(input: RootPluginManifestInput): Record<string, unknown> {
  const repo = input.repo ?? "r3dlex/superman";
  const owner = input.owner ?? repo.split("/")[0];
  return {
    $schema: AGENT_PLUGINS_SCHEMA_URL,
    name: "superman",
    version: input.version,
    description: input.description ?? DEFAULT_DESCRIPTION,
    author: { name: owner },
    homepage: `https://github.com/${repo}#readme`,
    repository: `https://github.com/${repo}`,
    license: "MIT",
    keywords: [...(input.keywords ?? DEFAULT_KEYWORDS)],
  };
}

function isHttpsUrl(value: unknown): boolean {
  if (
    typeof value !== "string" ||
    !value.startsWith("https://") ||
    value.startsWith("https:///") ||
    URL_DISALLOWED_CHARS.test(value)
  ) {
    return false;
  }
  try {
    new URL(value);
    return true;
  } catch {}
  return false;
}

function validateAuthorField(author: unknown): string[] {
  const authorObj = asObject(author);
  if (!authorObj) return ["plugin.json author must be an object"];
  const issues: string[] = [];
  for (const key of Object.keys(authorObj)) {
    if (!ALLOWED_AUTHOR_KEYS.has(key)) issues.push(`plugin.json author has unsupported field "${key}"`);
  }
  if (!nonEmptyText(authorObj.name)) issues.push("plugin.json author.name must be a non-empty string");
  if (authorObj.email !== undefined && !nonEmptyText(authorObj.email)) {
    issues.push("plugin.json author.email must be a non-empty string");
  }
  if (authorObj.url !== undefined && !isHttpsUrl(authorObj.url)) {
    issues.push("plugin.json author.url must be a valid https URL");
  }
  return issues;
}

function validateExtensionsField(extensions: unknown): string[] {
  const extObj = asObject(extensions);
  if (!extObj) return ["plugin.json extensions must be an object"];
  const issues: string[] = [];
  for (const [namespace, value] of Object.entries(extObj)) {
    if (!asObject(value)) issues.push(`plugin.json extensions.${namespace} must be an object`);
  }
  return issues;
}

function validateOptionalRootFields(obj: Record<string, unknown>): string[] {
  const issues: string[] = [];
  if (obj.displayName !== undefined && !nonEmptyText(obj.displayName)) {
    issues.push("plugin.json displayName must be a non-empty string");
  }
  if (obj.privacyPolicyUrl !== undefined && !isHttpsUrl(obj.privacyPolicyUrl)) {
    issues.push("plugin.json privacyPolicyUrl must be a valid https URL");
  }
  if (obj.termsOfServiceUrl !== undefined && !isHttpsUrl(obj.termsOfServiceUrl)) {
    issues.push("plugin.json termsOfServiceUrl must be a valid https URL");
  }
  if (obj.extensions !== undefined) issues.push(...validateExtensionsField(obj.extensions));
  return issues;
}

export function validateRootPluginManifest(raw: unknown): string[] {
  const obj = asObject(raw);
  if (!obj) return ["plugin.json must be a JSON object"];
  const issues: string[] = [];
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_ROOT_MANIFEST_KEYS.has(key)) issues.push(`plugin.json has unsupported top-level field "${key}"`);
  }
  if (obj.$schema !== AGENT_PLUGINS_SCHEMA_URL) {
    issues.push(`plugin.json $schema must be "${AGENT_PLUGINS_SCHEMA_URL}"`);
  }
  if (obj.name !== "superman") issues.push('plugin.json name must be "superman"');
  if (typeof obj.version !== "string" || !parseStrictSemver(obj.version)) {
    issues.push("plugin.json version must be a valid SemVer string");
  }
  if (!nonEmptyText(obj.description)) issues.push("plugin.json description must be a non-empty string");
  issues.push(...validateAuthorField(obj.author));
  if (!isHttpsUrl(obj.homepage)) issues.push("plugin.json homepage must be a valid https URL");
  if (!isHttpsUrl(obj.repository)) issues.push("plugin.json repository must be a valid https URL");
  if (obj.license !== "MIT") issues.push('plugin.json license must be "MIT"');
  if (!Array.isArray(obj.keywords) || obj.keywords.length === 0 || !obj.keywords.every((k) => nonEmptyText(k))) {
    issues.push("plugin.json keywords must be a non-empty array of non-empty strings");
  }
  issues.push(...validateOptionalRootFields(obj));
  return issues;
}

function readRegularUtf8File(repoRoot: string, relPath: string): FileReadResult {
  const resolvedRoot = resolve(repoRoot);
  const segments = relPath.split("/");
  const parentState = inspectNestedDirectory(resolvedRoot, segments.slice(0, -1));
  if (parentState.state === "invalid") return { ok: false, missing: false, issue: parentState.issue };
  const full = join(resolvedRoot, ...segments);
  const fileState = inspectOptionalRegularFile(full, relPath);
  if (fileState.state === "missing") return { ok: false, missing: true, issue: `${relPath} is missing` };
  if (fileState.state === "invalid") return { ok: false, missing: false, issue: fileState.issue };
  return { ok: true, raw: readFileSync(full, "utf8") };
}

function loadJsonObjectFile(
  repoRoot: string,
  relPath: string,
): { ok: true; raw: string; obj: Record<string, unknown> } | { ok: false; issue: string } {
  const file = readRegularUtf8File(repoRoot, relPath);
  if (!file.ok) return { ok: false, issue: file.issue };
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.raw);
  } catch {
    return { ok: false, issue: `${relPath} is invalid JSON` };
  }
  const obj = asObject(parsed);
  if (!obj) return { ok: false, issue: `${relPath} must be a JSON object` };
  return { ok: true, raw: file.raw, obj };
}

function parseReleaseVersionConstant(raw: string): { ok: true; version: string } | { ok: false; issue: string } {
  const matches = [...raw.matchAll(RELEASE_VERSION_EXPORT_PATTERN)];
  if (matches.length !== 1) {
    return { ok: false, issue: "src/version.ts must declare exactly one RELEASE_VERSION export" };
  }
  const version = (matches[0] as RegExpExecArray)[1] as string;
  if (!parseStrictSemver(version)) {
    return { ok: false, issue: `src/version.ts RELEASE_VERSION "${version}" is not valid SemVer` };
  }
  return { ok: true, version };
}

export function readCanonicalReleaseVersion(repoRoot: string): CanonicalVersionResult {
  const resolvedRoot = resolve(repoRoot);
  const rootState = inspectDirectoryRoot(resolvedRoot, resolvedRoot);
  if (rootState.state === "invalid") return { ok: false, issues: [rootState.issue] };
  const loaded = loadJsonObjectFile(resolvedRoot, "plugin.json");
  if (!loaded.ok) return { ok: false, issues: [loaded.issue] };
  const issues = validateRootPluginManifest(loaded.obj);
  if (issues.length) return { ok: false, issues };
  return { ok: true, version: loaded.obj.version as string, manifest: loaded.obj };
}

function extractDerivedJsonVersion(
  check: JsonFileCheck,
  obj: Record<string, unknown>,
): { ok: true; version: string } | { ok: false; issues: string[] } {
  const issues: string[] = [];
  if (check.validator) issues.push(...check.validator(obj));
  const fieldName = check.nestedKey ? `${check.nestedKey}.version` : "version";
  const container = check.nestedKey ? asObject(obj[check.nestedKey]) : obj;
  if (!container) {
    issues.push(`${check.relPath} ${check.nestedKey} must be an object`);
    return { ok: false, issues };
  }
  const version = container.version;
  if (typeof version !== "string" || !parseStrictSemver(version)) {
    issues.push(`${check.relPath} ${fieldName} must be a valid SemVer string`);
  }
  if (issues.length) return { ok: false, issues };
  return { ok: true, version: version as string };
}

function inspectCanonicalFile(repoRoot: string, checked: string[], issues: string[]): InspectedJsonFile | undefined {
  const loaded = loadJsonObjectFile(repoRoot, "plugin.json");
  if (!loaded.ok) {
    issues.push(loaded.issue);
    return undefined;
  }
  checked.push("plugin.json");
  const rootIssues = validateRootPluginManifest(loaded.obj);
  if (rootIssues.length) {
    issues.push(...rootIssues);
    return undefined;
  }
  return { relPath: "plugin.json", raw: loaded.raw, obj: loaded.obj, version: loaded.obj.version as string };
}

function inspectConstantFile(repoRoot: string, checked: string[], issues: string[]): InspectedConstantFile | undefined {
  const constRead = readRegularUtf8File(repoRoot, "src/version.ts");
  if (!constRead.ok) {
    issues.push(constRead.issue);
    return undefined;
  }
  checked.push("src/version.ts");
  const parsed = parseReleaseVersionConstant(constRead.raw);
  if (!parsed.ok) {
    issues.push(parsed.issue);
    return undefined;
  }
  return { raw: constRead.raw, version: parsed.version };
}

function inspectOptionalApmFile(
  repoRoot: string,
  canonical: InspectedJsonFile | undefined,
  issues: string[],
): InspectedApmFile | undefined {
  const apmRead = readRegularUtf8File(repoRoot, APM_MANIFEST_PATH);
  if (!apmRead.ok) {
    if (!apmRead.missing) issues.push(apmRead.issue);
    return undefined;
  }
  const validated = validateApmManifest(apmRead.raw);
  if (!validated.ok) {
    issues.push(...validated.issues);
    return undefined;
  }
  if (canonical) {
    const canonicalAuthor = (canonical.obj.author as { name: string }).name;
    if (validated.manifest.description !== canonical.obj.description) {
      issues.push("apm.yml description disagrees with plugin.json description");
    }
    if (validated.manifest.author !== canonicalAuthor) {
      issues.push("apm.yml author disagrees with plugin.json author.name");
    }
  }
  return { raw: apmRead.raw, version: validated.version };
}

function inspectRepoVersionFiles(repoRoot: string): InspectedRepoFiles {
  const resolvedRoot = resolve(repoRoot);
  const rootState = inspectDirectoryRoot(resolvedRoot, resolvedRoot);
  if (rootState.state === "invalid") return { issues: [rootState.issue], checked: [], derivedJson: [] };
  const issues: string[] = [];
  const checked: string[] = [];
  const canonical = inspectCanonicalFile(resolvedRoot, checked, issues);
  const derivedJson: InspectedJsonFile[] = [];
  for (const check of DERIVED_JSON_CHECKS) {
    const loaded = loadJsonObjectFile(resolvedRoot, check.relPath);
    if (!loaded.ok) {
      issues.push(loaded.issue);
      continue;
    }
    checked.push(check.relPath);
    const extracted = extractDerivedJsonVersion(check, loaded.obj);
    if (!extracted.ok) issues.push(...extracted.issues);
    else {
      derivedJson.push({
        relPath: check.relPath,
        nestedKey: check.nestedKey,
        raw: loaded.raw,
        obj: loaded.obj,
        version: extracted.version,
      });
    }
  }
  const constantFile = inspectConstantFile(resolvedRoot, checked, issues);
  const apmFile = inspectOptionalApmFile(resolvedRoot, canonical, issues);
  return { issues, checked, canonical, derivedJson, constantFile, apmFile };
}

export function validateRepoReleaseVersions(repoRoot: string): RepoReleaseVersionCheck {
  const inspected = inspectRepoVersionFiles(repoRoot);
  const issues = [...inspected.issues];
  const canonicalVersion = inspected.canonical?.version;
  if (canonicalVersion) {
    for (const file of inspected.derivedJson) {
      if (file.version !== canonicalVersion) {
        const fieldName = file.nestedKey ? `${file.nestedKey}.version` : "version";
        issues.push(`${file.relPath} ${fieldName} "${file.version}" disagrees with plugin.json "${canonicalVersion}"`);
      }
    }
    if (inspected.constantFile && inspected.constantFile.version !== canonicalVersion) {
      issues.push(
        `src/version.ts RELEASE_VERSION "${inspected.constantFile.version}" disagrees with plugin.json "${canonicalVersion}"`,
      );
    }
    if (inspected.apmFile && inspected.apmFile.version !== canonicalVersion) {
      issues.push(`apm.yml version "${inspected.apmFile.version}" disagrees with plugin.json "${canonicalVersion}"`);
    }
  }
  return {
    ok: issues.length === 0,
    ...(canonicalVersion ? { canonicalVersion } : {}),
    checked: inspected.checked,
    issues,
  };
}

function validateOptionalConstantFile(sourceRoot: string, version: string): string[] {
  const constFile = readRegularUtf8File(sourceRoot, "src/version.ts");
  if (!constFile.ok) return constFile.missing ? [] : [constFile.issue];
  const parsed = parseReleaseVersionConstant(constFile.raw);
  if (!parsed.ok) return [parsed.issue];
  if (parsed.version !== version) {
    return [`src/version.ts RELEASE_VERSION "${parsed.version}" disagrees with plugin.json "${version}"`];
  }
  return [];
}

export function validateSourceTreeReleaseVersion(
  sourceRoot: string,
  version: string,
  repo: string,
  owner: string,
): SourceTreeVersionResult {
  const canonical = readCanonicalReleaseVersion(sourceRoot);
  if (!canonical.ok) return { ok: false, issues: canonical.issues };
  if (canonical.version !== version) {
    return {
      ok: false,
      issues: [`release version "${version}" disagrees with canonical plugin.json version "${canonical.version}"`],
    };
  }
  const issues: string[] = [];
  const expectedManifests: readonly [string, string][] = [
    [
      ".claude-plugin/plugin.json",
      `${JSON.stringify(renderClaudePluginManifest({ version, repo, owner }), null, 2)}\n`,
    ],
    [".codex-plugin/plugin.json", `${JSON.stringify(renderCodexPluginManifest({ version }), null, 2)}\n`],
    [
      APM_MANIFEST_PATH,
      renderApmManifest({
        version,
        description: canonical.manifest.description as string,
        author: (canonical.manifest.author as { name: string }).name,
      }),
    ],
  ];
  for (const [relPath, expectedBytes] of expectedManifests) {
    const file = readRegularUtf8File(sourceRoot, relPath);
    if (!file.ok) {
      if (!file.missing) issues.push(file.issue);
      continue;
    }
    if (file.raw !== expectedBytes) {
      issues.push(`${relPath} does not match rendered manifest for version "${version}"`);
    }
  }
  issues.push(...validateOptionalConstantFile(sourceRoot, version));
  return { ok: issues.length === 0, issues };
}

function replaceJsonVersion(file: InspectedJsonFile, nextVersion: string): string {
  const updated = structuredClone(file.obj);
  if (file.nestedKey) (updated[file.nestedKey] as Record<string, unknown>).version = nextVersion;
  else updated.version = nextVersion;
  const token = `"version": ${JSON.stringify(file.version)}`;
  const parts = file.raw.split(token);
  if (parts.length === 2) {
    const candidate = `${parts[0]}"version": ${JSON.stringify(nextVersion)}${parts[1]}`;
    if (canonicalJson(JSON.parse(candidate)) === canonicalJson(updated)) return candidate;
  }
  return `${JSON.stringify(updated, null, 2)}\n`;
}

function replaceConstantVersion(file: InspectedConstantFile, nextVersion: string): string {
  return file.raw.replace(
    `export const RELEASE_VERSION = "${file.version}";`,
    `export const RELEASE_VERSION = "${nextVersion}";`,
  );
}

function writeAtomicUtf8(repoRoot: string, relPath: string, content: string): void {
  const fullPath = join(resolve(repoRoot), ...relPath.split("/"));
  const tempPath = join(dirname(fullPath), `.release-version-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(tempPath, content, { encoding: "utf8", flag: "wx" });
  renameSync(tempPath, fullPath);
}

function isolatedGitEnv(env?: Record<string, string | undefined>): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = { ...(env ?? process.env) };
  for (const key of GIT_REPO_ENV_VARS) delete clean[key];
  clean.GIT_CONFIG_GLOBAL = "/dev/null";
  clean.GIT_CONFIG_SYSTEM = "/dev/null";
  clean.GIT_CONFIG_NOSYSTEM = "1";
  return clean;
}

async function assertCleanGitWorktree(options: SyncRepoReleaseVersionsOptions): Promise<string[]> {
  const root = resolve(options.repoRoot);
  const rootState = inspectDirectoryRoot(root, root);
  if (rootState.state !== "directory") {
    return [rootState.state === "invalid" ? rootState.issue : `repository directory is missing: ${root}`];
  }
  const env = isolatedGitEnv(options.env);
  const topRes = await exec(["git", "rev-parse", "--show-toplevel"], { cwd: root, env }, options.host);
  if (topRes.status !== 0) {
    return ["refusing version sync: unable to inspect git worktree status"];
  }
  const topOut = topRes.stdout.trim();
  if (!topOut || realpathSync(topOut) !== realpathSync(root)) {
    return ["refusing version sync: target directory is not the git repository root"];
  }
  const statusRes = await exec(
    ["git", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
    { cwd: root, env },
    options.host,
  );
  if (statusRes.status !== 0) {
    return ["refusing version sync: unable to inspect git worktree status"];
  }
  if (statusRes.stdout.length > 0) {
    return ["refusing version sync on dirty git worktree"];
  }
  return [];
}

function collectSyncWrites(
  inspected: InspectedRepoFiles,
  targetVersion: string,
  includeCanonical: boolean,
): { writes: { relPath: string; content: string }[]; issues: string[] } {
  const canonical = inspected.canonical as InspectedJsonFile;
  const constantFile = inspected.constantFile as InspectedConstantFile;
  const derivedVersions = new Set<string>([
    ...inspected.derivedJson.map((file) => file.version),
    constantFile.version,
    ...(inspected.apmFile ? [inspected.apmFile.version] : []),
  ]);
  if (includeCanonical) {
    if (derivedVersions.size > 1 || !derivedVersions.has(canonical.version)) {
      return {
        writes: [],
        issues: ["refusing version update: repository derived versions diverge from plugin.json"],
      };
    }
  } else if (derivedVersions.size > 1) {
    return {
      writes: [],
      issues: ["refusing version sync: derived files have divergent versions"],
    };
  }
  const writes: { relPath: string; content: string }[] = [];
  if (canonical.version !== targetVersion) {
    writes.push({ relPath: canonical.relPath, content: replaceJsonVersion(canonical, targetVersion) });
  }
  for (const file of inspected.derivedJson) {
    if (file.version !== targetVersion) {
      writes.push({ relPath: file.relPath, content: replaceJsonVersion(file, targetVersion) });
    }
  }
  if (constantFile.version !== targetVersion) {
    writes.push({ relPath: "src/version.ts", content: replaceConstantVersion(constantFile, targetVersion) });
  }
  if (inspected.apmFile && inspected.apmFile.version !== targetVersion) {
    writes.push({
      relPath: APM_MANIFEST_PATH,
      content: replaceApmManifestVersion(inspected.apmFile.raw, targetVersion),
    });
  }
  return { writes, issues: [] };
}

export async function syncRepoReleaseVersions(
  options: SyncRepoReleaseVersionsOptions,
): Promise<SyncRepoReleaseVersionsResult> {
  if (options.targetVersion !== undefined && !parseStrictSemver(options.targetVersion)) {
    return {
      ok: false,
      changed: [],
      issues: [`invalid target SemVer version: "${options.targetVersion}"`],
    };
  }
  const dirtyIssues = await assertCleanGitWorktree(options);
  if (dirtyIssues.length) return { ok: false, changed: [], issues: dirtyIssues };
  const inspected = inspectRepoVersionFiles(options.repoRoot);
  if (inspected.issues.length) return { ok: false, changed: [], issues: inspected.issues };
  const canonical = inspected.canonical as InspectedJsonFile;
  const target = options.targetVersion ?? canonical.version;
  const planned = collectSyncWrites(inspected, target, options.targetVersion !== undefined);
  if (planned.issues.length) return { ok: false, changed: [], issues: planned.issues };
  const changed: string[] = [];
  for (const write of planned.writes) {
    writeAtomicUtf8(options.repoRoot, write.relPath, write.content);
    changed.push(write.relPath);
  }
  return { ok: true, version: target, changed, issues: [] };
}

type LocalCatalogInspector = {
  relPath: string;
  validate: (
    raw: Record<string, unknown>,
    expectedName: string,
    expectedSource: string,
    expectedVersion?: string,
  ) => string[];
  readSource: (raw: Record<string, unknown>) => string;
};

function findSupermanPlugin(raw: Record<string, unknown>): Record<string, unknown> {
  return (raw.plugins as Record<string, unknown>[]).find((plugin) => plugin.name === "superman") as Record<
    string,
    unknown
  >;
}

const COPILOT_CATALOG_INSPECTOR: LocalCatalogInspector = {
  relPath: ".github/plugin/marketplace.json",
  validate: (raw, expectedName, expectedSource, expectedVersion) =>
    validateCopilotMarketplace(raw, { expectedName, expectedSource, expectedVersion }),
  readSource: (raw) => (findSupermanPlugin(raw) as { source: string }).source,
};

const CODEX_CATALOG_INSPECTOR: LocalCatalogInspector = {
  relPath: ".agents/plugins/marketplace.json",
  validate: (raw, expectedName, expectedSource) => validateCodexMarketplace(raw, { expectedName, expectedSource }),
  readSource: (raw) => (findSupermanPlugin(raw) as { source: { path: string } }).source.path,
};

function resolveCatalogPluginRoot(
  root: string,
  pluginSource: string,
): { ok: true; pluginRoot: string } | { ok: false; issue: string } {
  const segments = pluginSource.slice(2).split("/");
  const subState = inspectNestedDirectory(root, segments);
  if (subState.state === "missing") return { ok: false, issue: `plugin source directory is missing: ${pluginSource}` };
  if (subState.state === "invalid") return { ok: false, issue: subState.issue };
  return { ok: true, pluginRoot: join(root, ...segments) };
}

function collectCompatibilityManifestIssues(pluginRoot: string, canonicalVersion: string): string[] {
  const issues: string[] = [];
  for (const check of COMPATIBILITY_MANIFEST_CHECKS) {
    const loaded = loadJsonObjectFile(pluginRoot, check.relPath);
    if (!loaded.ok) {
      issues.push(loaded.issue);
      continue;
    }
    const extracted = extractDerivedJsonVersion(check, loaded.obj);
    if (!extracted.ok) {
      issues.push(...extracted.issues);
    } else if (extracted.version !== canonicalVersion) {
      issues.push(`${check.relPath} version "${extracted.version}" disagrees with plugin.json "${canonicalVersion}"`);
    }
  }
  return issues;
}

function collectPluginSkillsIssues(pluginRoot: string, requiredSkills: readonly string[]): string[] {
  if (requiredSkills.length === 0) return ["requiredSkills must be non-empty"];
  try {
    validateSkillList([...requiredSkills], "requiredSkills");
  } catch (error) {
    return [(error as Error).message];
  }
  const scanned = scanCanonicalOverlayTree(pluginRoot, [...requiredSkills], true);
  if (!scanned.present && scanned.issues.length === 0) {
    return ["canonical overlay skills/ directory is missing"];
  }
  return scanned.issues;
}

function inspectLocalMarketplacePluginTree(
  marketplaceRoot: string,
  inspector: LocalCatalogInspector,
  options: PluginTreeInspectionOptions = {},
): PluginTreeInspectionResult {
  const root = resolve(marketplaceRoot);
  const rootState = inspectDirectoryRoot(root, root);
  if (rootState.state !== "directory") {
    const issue = rootState.state === "invalid" ? rootState.issue : `marketplace directory is missing: ${root}`;
    return { ok: false, skills: [], issues: [issue] };
  }
  const catalogLoaded = loadJsonObjectFile(root, inspector.relPath);
  if (!catalogLoaded.ok) return { ok: false, skills: [], issues: [catalogLoaded.issue] };

  const expectedMarketplaceName = options.expectedMarketplaceName ?? "superman";
  const expectedSource = options.expectedSource ?? "./";
  const requiredSkills = options.requiredSkills ?? ["adr-rule", "ship"];
  const catalogIssues = inspector.validate(catalogLoaded.obj, expectedMarketplaceName, expectedSource);
  if (catalogIssues.length > 0) return { ok: false, skills: [], issues: catalogIssues };

  const pluginSource = inspector.readSource(catalogLoaded.obj);
  const resolvedPlugin = resolveCatalogPluginRoot(root, pluginSource);
  if (!resolvedPlugin.ok) return { ok: false, skills: [], issues: [resolvedPlugin.issue] };

  const canonical = readCanonicalReleaseVersion(resolvedPlugin.pluginRoot);
  if (!canonical.ok) return { ok: false, skills: [], issues: canonical.issues };

  const issues: string[] = [];
  if (options.expectedVersion !== undefined && canonical.version !== options.expectedVersion) {
    issues.push(`plugin.json version "${canonical.version}" disagrees with expected "${options.expectedVersion}"`);
  }
  issues.push(
    ...inspector.validate(catalogLoaded.obj, expectedMarketplaceName, expectedSource, canonical.version),
    ...collectCompatibilityManifestIssues(resolvedPlugin.pluginRoot, canonical.version),
    ...collectPluginSkillsIssues(resolvedPlugin.pluginRoot, requiredSkills),
  );
  if (issues.length > 0) return { ok: false, skills: [], issues };
  return {
    ok: true,
    marketplaceName: expectedMarketplaceName,
    pluginName: "superman",
    pluginSource,
    primaryManifest: "plugin.json",
    version: canonical.version,
    skills: [...requiredSkills].sort(),
    issues: [],
  };
}

export function inspectCopilotPluginTree(
  marketplaceRoot: string,
  options: PluginTreeInspectionOptions = {},
): PluginTreeInspectionResult {
  return inspectLocalMarketplacePluginTree(marketplaceRoot, COPILOT_CATALOG_INSPECTOR, options);
}

export function inspectCodexPluginTree(
  marketplaceRoot: string,
  options: PluginTreeInspectionOptions = {},
): PluginTreeInspectionResult {
  return inspectLocalMarketplacePluginTree(marketplaceRoot, CODEX_CATALOG_INSPECTOR, options);
}
