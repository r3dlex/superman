/**
 * Built-in force-full trigger classification, ignore precedence, and runtime
 * asset protection for the shared change model (spec §5.7, §5.10, ADR 0010,
 * ADR 0016).
 */
import { posix } from "node:path";
import { isBlanketMarkdownIgnore, type SupermanConfig } from "../config.ts";
import { matchesAny } from "../glob.ts";
import { LEFTHOOK_PATHS } from "../lefthookPaths.ts";
import type { ChangedFile, ForceFullGroup, ForceFullRecord, ForceFullTrigger } from "./types.ts";

/** Default documentation ignores. Never emits blanket `**\/*.md`. */
export const DEFAULT_AFFECTED_IGNORE: readonly string[] = ["docs/**", ".scratch/**"];

/** §5.10 deno runtime, launch, config, lock, import-map, declaration, capability, env, compile, denort and build inputs. */
const DENO_RUNTIME_PATTERNS: readonly string[] = [
  ".deno-version",
  "**/deno.json",
  "**/deno.jsonc",
  "**/deno.lock",
  "**/import_map*.json",
  "**/import-map*.json",
  ".superman/runtime.json",
  ".superman/deno.json",
  ".superman/deno.jsonc",
  ".superman/hooks/**",
  ".superman/permissions*.json",
  ".superman/capabilities*.json",
  ".superman/launch*.json",
  ".superman/env*.json",
  ".superman/compile*.json",
  ".superman/denort*.json",
  ".superman/build*.json",
  ".superman/release*.json",
  ".superman/ci/tool-assets.json",
  ".superman/**/*.d.ts",
  "**/deno*.d.ts",
  "**/lib.deno*.d.ts",
  "**/denort*",
  "**/build-manifest*.json",
  "**/release-assets*.json",
];

/** Detected-language lockfiles and toolchain version pins (spec §5.7). */
const LOCK_TOOLCHAIN_PATTERNS: readonly string[] = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "mix.lock",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "pdm.lock",
  "requirements*.txt",
  "packages.lock.json",
  "*.freeze",
  "stack.yaml.lock",
  ".nvmrc",
  ".node-version",
  ".tool-versions",
  ".python-version",
  "rust-toolchain",
  "rust-toolchain.toml",
  "global.json",
];

const BUILD_CONFIG_PATTERNS: readonly string[] = [
  "tsconfig.json",
  "**/tsconfig*.json",
  "jsconfig.json",
  "package.json",
  "pnpm-workspace.yaml",
  "Cargo.toml",
  ".cargo/config.toml",
  ".cargo/config",
  "mix.exs",
  "config/config.exs",
  "config/*.exs",
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "pytest.ini",
  ".pytest.ini",
  "pytest.toml",
  ".pytest.toml",
  "tox.ini",
  "Directory.Packages.props",
  "*.sln",
  "*.slnx",
  "*.slnf",
  "NuGet.config",
  "cabal.project*",
  "stack.yaml",
  "hie.yaml",
];

export const DIRECTORY_BUILD_FILES: readonly string[] = ["Directory.Build.props", "Directory.Build.targets"];

export function isRootPath(path: string): boolean {
  return !path.includes("/");
}

/** Provider configuration files that alter the whole workspace graph (spec §5.7). */
const PROVIDER_CONFIG_PATTERNS: readonly string[] = [".moon/**", "nx.json", "turbo.json", "turbo.jsonc"];

/** Built-in protected policy inputs (spec §5.3, §5.7). */
const BUILT_IN_POLICY_PATTERNS: readonly string[] = [
  "superman.config.json",
  "superman.lock.json",
  "superman.*.json",
  ".archgate/**",
  "docs/adr/**",
  ".github/workflows/**",
  ".github/hooks/**",
  "CODEOWNERS",
  ".superman/ci/**",
  ".superman/vault/vault.json",
  ".superman/vault/raw/**",
  "biome.json",
  "biome.jsonc",
  ...LEFTHOOK_PATHS,
  ".npmrc",
  "**/.pnpmfile.*",
  ".claude/settings.json",
  ".claude-plugin/**",
  ".codex-plugin/**",
  ".agents/plugins/**",
  ".mcp.json",
  ".codex/config.toml",
  "opencode.json",
  "opencode.jsonc",
  "**/vitest.config.*",
  "**/stryker.config.*",
  "**/knip.json",
  "**/knip.jsonc",
  "**/.jscpd.json",
];

const KNOWLEDGE_EXCEPTION_PATTERNS: readonly string[] = ["wiki/**/*.md", ".superman/vault/candidates/**/*.md"];
const PACKAGED_SKILL_PATTERNS: readonly string[] = ["skills/**/*.md", "skills/**"];

const GROUP_PRECEDENCE: Record<ForceFullGroup, number> = {
  "base-branch-push": 0,
  "affected-disabled": 1,
  "safety-ledger": 2,
  "shallow-clone": 3,
  "provider-error": 4,
  "deno-runtime": 5,
  policy: 6,
  "lock-toolchain": 7,
  "root-build": 8,
  "provider-global": 9,
  "configured-force-full": 10,
  "unknown-ownership": 11,
  unclaimed: 12,
};

export type PathTouch = { path: string; tag: "changed" | "deleted" | "renamed-from" | "renamed-to" };

/** Code-unit string comparator for locale-independent byte-stable sorting. */
export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function normalizeRepoPath(path: string): string {
  const normalized = posix.normalize(path.normalize("NFC").replaceAll("\\", "/"));
  return normalized === "." || normalized === "./" ? "" : normalized;
}

/** Expands each changed file into both old and new paths so base + candidate ownership merge cleanly. */
export function expandChangedPaths(changed: readonly ChangedFile[]): PathTouch[] {
  const touches: PathTouch[] = [];
  for (const entry of changed) {
    if (entry.oldPath) {
      touches.push({ path: normalizeRepoPath(entry.oldPath), tag: "renamed-from" });
      touches.push({ path: normalizeRepoPath(entry.path), tag: "renamed-to" });
    } else {
      touches.push({ path: normalizeRepoPath(entry.path), tag: entry.status === "D" ? "deleted" : "changed" });
    }
  }
  return touches;
}

function normalizePatterns(patterns: readonly string[]): string[] {
  return patterns.map(normalizeRepoPath);
}

function configuredPolicyDirs(config: SupermanConfig): string[] {
  return [config.paths.whyAdrs, config.paths.rules].map(
    (rawDir) => `${normalizeRepoPath(rawDir).replace(/\/$/u, "")}/**`,
  );
}

function matchesConfigProtected(path: string, config: SupermanConfig): boolean {
  if (matchesAny(KNOWLEDGE_EXCEPTION_PATTERNS, path)) return false;
  if (matchesAny(BUILT_IN_POLICY_PATTERNS, path, { caseInsensitive: true })) return true;
  if (matchesAny(configuredPolicyDirs(config), path, { caseInsensitive: true })) return true;
  if (matchesAny(normalizePatterns(config.paths.protected), path, { caseInsensitive: true })) return true;
  const lower = path.toLowerCase();
  return config.paths.protectedFields.some((entry) => normalizeRepoPath(entry.file).toLowerCase() === lower);
}

/** Classifies a single repository path into its highest-specificity force-full trigger, if any. */
export function classifyForceFullPath(rawPath: string, config: SupermanConfig): ForceFullTrigger | undefined {
  const path = normalizeRepoPath(rawPath);
  if (!path || path === ".." || path.startsWith("../") || path.startsWith("/")) {
    return { group: "policy", file: path || rawPath || ".", reason: `unsafe path outside repository root: ${rawPath}` };
  }
  if (matchesAny(DENO_RUNTIME_PATTERNS, path, { caseInsensitive: true })) {
    return { group: "deno-runtime", file: path, reason: `deno runtime/profile input changed: ${path}` };
  }
  if (matchesAny(LOCK_TOOLCHAIN_PATTERNS, path, { caseInsensitive: true })) {
    return { group: "lock-toolchain", file: path, reason: `lockfile or toolchain pin changed: ${path}` };
  }
  if (
    matchesAny(BUILD_CONFIG_PATTERNS, path, { caseInsensitive: true }) ||
    (isRootPath(path) && matchesAny(DIRECTORY_BUILD_FILES, path, { caseInsensitive: true }))
  ) {
    return { group: "root-build", file: path, reason: `build or compiler config changed: ${path}` };
  }
  if (matchesAny(PROVIDER_CONFIG_PATTERNS, path, { caseInsensitive: true })) {
    return { group: "provider-global", file: path, reason: `provider workspace config changed: ${path}` };
  }
  const configuredGlobal = config.affected?.global ?? [];
  if (matchesAny(normalizePatterns(configuredGlobal), path, { caseInsensitive: true })) {
    return { group: "provider-global", file: path, reason: `configured affected.global input changed: ${path}` };
  }
  const configuredForceFull = config.affected?.forceFull ?? [];
  if (matchesAny(normalizePatterns(configuredForceFull), path, { caseInsensitive: true })) {
    return {
      group: "configured-force-full",
      file: path,
      reason: `configured affected.forceFull input changed: ${path}`,
    };
  }
  if (matchesConfigProtected(path, config)) {
    return { group: "policy", file: path, reason: `protected policy path changed: ${path}` };
  }
  return undefined;
}

/** Collects force-full triggers across changed files (including renamed old paths). */
export function collectFileForceFullTriggers(
  changedFiles: readonly ChangedFile[],
  config: SupermanConfig,
): ForceFullTrigger[] {
  const triggers: ForceFullTrigger[] = [];
  for (const entry of changedFiles) {
    const current = classifyForceFullPath(entry.path, config);
    if (current) triggers.push(current);
    if (entry.oldPath) {
      const prior = classifyForceFullPath(entry.oldPath, config);
      if (prior) triggers.push(prior);
    }
  }
  return triggers;
}

/** Checks whether a path is a declared runtime asset or packaged skill that doc ignores must never suppress. */
function isDeclaredRuntimeAsset(
  path: string,
  config: SupermanConfig,
  declaredAssets: ReadonlySet<string> = new Set(),
): boolean {
  const lower = path.toLowerCase();
  for (const asset of declaredAssets) {
    if (normalizeRepoPath(asset).toLowerCase() === lower) return true;
  }
  if (matchesAny(PACKAGED_SKILL_PATTERNS, path, { caseInsensitive: true })) return true;
  for (const rule of config.affected?.globs ?? []) {
    if (
      rule.runtimeAssets?.length &&
      matchesAny(normalizePatterns(rule.runtimeAssets), path, { caseInsensitive: true })
    ) {
      return true;
    }
    if (
      rule.nonImportInputs?.length &&
      matchesAny(normalizePatterns(rule.nonImportInputs), path, { caseInsensitive: true })
    ) {
      return true;
    }
  }
  for (const target of Object.values(config.affected?.targets ?? {})) {
    if (target.runtimeAssets?.length && matchesAny(target.runtimeAssets, path)) return true;
    if (target.nonImportInputs?.length && matchesAny(target.nonImportInputs, path)) return true;
  }
  for (const link of config.affected?.links ?? []) {
    if (matchesAny(normalizePatterns([link.from]), path, { caseInsensitive: true })) return true;
  }
  return false;
}

/** Returns true only when an unclaimed path is non-runtime documentation covered by `affected.ignore`. */
export function isIgnorableDocumentation(
  rawPath: string,
  config: SupermanConfig,
  declaredAssets: ReadonlySet<string> = new Set(),
): boolean {
  const path = normalizeRepoPath(rawPath);
  if (classifyForceFullPath(path, config)) return false;
  if (isDeclaredRuntimeAsset(path, config, declaredAssets)) return false;
  const ignorePatterns = (config.affected?.ignore ?? DEFAULT_AFFECTED_IGNORE).filter(
    (pattern) => !isBlanketMarkdownIgnore(pattern),
  );
  return matchesAny(normalizePatterns(ignorePatterns), path);
}

/** Deterministic deduplication and ordering of force-full triggers into a `ForceFullRecord`. */
export function buildForceFullRecord(triggers: readonly ForceFullTrigger[]): ForceFullRecord | null {
  if (triggers.length === 0) return null;
  const seen = new Set<string>();
  const unique: ForceFullTrigger[] = [];
  for (const trigger of triggers) {
    const key = `${trigger.group}\0${trigger.file ?? ""}\0${trigger.provider ?? ""}\0${trigger.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({
      group: trigger.group,
      ...(trigger.file ? { file: trigger.file } : {}),
      ...(trigger.provider ? { provider: trigger.provider } : {}),
      reason: trigger.reason,
    });
  }
  unique.sort((left, right) => {
    const rankDiff = GROUP_PRECEDENCE[left.group] - GROUP_PRECEDENCE[right.group];
    if (rankDiff !== 0) return rankDiff;
    const fileDiff = compareText(left.file ?? "", right.file ?? "");
    if (fileDiff !== 0) return fileDiff;
    const providerDiff = compareText(left.provider ?? "", right.provider ?? "");
    if (providerDiff !== 0) return providerDiff;
    return compareText(left.reason, right.reason);
  });
  const primary = unique[0] as ForceFullTrigger;
  return {
    group: primary.group,
    ...(primary.file ? { file: primary.file } : {}),
    ...(primary.provider ? { provider: primary.provider } : {}),
    reason: primary.reason,
    triggers: unique,
  };
}
