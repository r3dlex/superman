import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SkillsConfig } from "./config.ts";
import { inspectDirectoryRoot, inspectOptionalRegularFile } from "./core/fsSafe.ts";
import { asObject, text } from "./core/json.ts";
import { escapeTomlString, scanTomlLines } from "./core/syntax/toml.ts";
import type { HostRuntimeIdentity } from "./exec.ts";
import { FORBIDDEN_SKILL, normalizePocockUrl, POCOCK_REPO, readJsonObject, SkillsFailure } from "./skills-policy.ts";

export type Harness = "claude" | "codex" | "opencode";

const OVERLAY_DESCRIPTION = "Superman overlay skills for human-in-the-loop agent guardrails.";
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const OPENCODE_SCHEMA_URL = "https://opencode.ai/config.json";
const CONTROL_CHARS = /[\p{Cc}]/u;

export type ClaudePluginManifestInput = {
  version: string;
  repo: string;
  owner: string;
  description?: string;
};

export type CodexPluginManifestInput = {
  version: string;
  description?: string;
};

export type CodexMarketplaceInput = {
  name?: string;
  displayName?: string;
  pluginPath?: string;
};

export type ReleaseRootOptions = {
  releaseRoot?: string;
  baseCwd?: string;
  moduleUrl?: string;
  runtime?: HostRuntimeIdentity;
};

export type OnDiskSkillsOptions = ReleaseRootOptions & {
  requiredSkills?: readonly string[];
};

export type CodexConfigInput = {
  marketplaceName: string;
  catalogRepo: string;
};

export function parseHarness(value: string): Harness | undefined {
  if (value === "claude" || value === "codex" || value === "opencode") return value;
  return undefined;
}

function containsForbiddenSkill(path: string): boolean {
  return path.split("/").some((segment) => segment.toLowerCase() === FORBIDDEN_SKILL);
}

function hasNodeModulesSegment(path: string): boolean {
  return path.split("/").some((segment) => segment.toLowerCase() === "node_modules");
}

function isSafeDotRelativePath(value: string): boolean {
  if (!value.startsWith("./") || value.includes("\\") || CONTROL_CHARS.test(value)) return false;
  const parts = value.slice(2).split("/");
  const trimmed = parts.at(-1) === "" ? parts.slice(0, -1) : parts;
  return trimmed.every((part) => part.length > 0 && part !== "." && part !== "..");
}

function isSafeMarketplaceName(marketplaceName: string): boolean {
  return /^[A-Za-z0-9_-]+$/u.test(marketplaceName) && !FORBIDDEN_KEYS.has(marketplaceName);
}

function assertSafeMarketplaceName(marketplaceName: string): void {
  if (!isSafeMarketplaceName(marketplaceName)) {
    throw new SkillsFailure(`invalid marketplace name: ${marketplaceName}`, 2);
  }
}

function assertSafeLocalPluginPath(pluginPath: string, label: string): void {
  if (!isSafeDotRelativePath(pluginPath)) {
    throw new SkillsFailure(`${label} must be a safe relative ./ path: ${pluginPath}`, 2);
  }
  if (hasNodeModulesSegment(pluginPath)) {
    throw new SkillsFailure(`${label} must not use node_modules: ${pluginPath}`, 2);
  }
  if (containsForbiddenSkill(pluginPath)) {
    throw new SkillsFailure(`${label} must not include ${FORBIDDEN_SKILL}: ${pluginPath}`, 1);
  }
}

export function renderClaudePluginManifest(input: ClaudePluginManifestInput): Record<string, unknown> {
  return {
    name: "superman",
    version: input.version,
    description: input.description ?? OVERLAY_DESCRIPTION,
    author: { name: input.owner },
    repository: `https://github.com/${input.repo}`,
    license: "MIT",
  };
}

function collectSkillPathIssues(rawSkills: unknown, label: string): string[] {
  if (rawSkills === undefined) return [];
  const entries = Array.isArray(rawSkills) ? rawSkills : [rawSkills];
  const issues: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string") {
      issues.push(`${label} has invalid skills entry: ${String(entry)}`);
      continue;
    }
    if (containsForbiddenSkill(entry)) {
      issues.push(`${label} must not include ${FORBIDDEN_SKILL}`);
      continue;
    }
    if (!isSafeDotRelativePath(entry) || hasNodeModulesSegment(entry)) {
      issues.push(`${label} has invalid skills entry: ${entry}`);
    }
  }
  return issues;
}

export function validateClaudePluginManifest(raw: unknown): string[] {
  const obj = asObject(raw);
  if (!obj) return [".claude-plugin/plugin.json must be a JSON object"];
  const issues: string[] = [];
  if (obj.name !== "superman") issues.push('.claude-plugin/plugin.json name must be "superman"');
  if (!text(obj.version)) issues.push(".claude-plugin/plugin.json version must be a non-empty string");
  if (!text(obj.description)) issues.push(".claude-plugin/plugin.json description must be a non-empty string");
  if (obj.license !== "MIT") issues.push('.claude-plugin/plugin.json license must be "MIT"');
  if (obj.hooks !== undefined) issues.push(".claude-plugin/plugin.json must not declare hooks in v0");
  if (obj.mcpServers !== undefined) issues.push(".claude-plugin/plugin.json must not declare mcpServers");
  issues.push(...collectSkillPathIssues(obj.skills, ".claude-plugin/plugin.json"));
  return issues;
}

export function renderClaudeLocalMarketplace(pluginPath: string, name = "superman"): Record<string, unknown> {
  assertSafeMarketplaceName(name);
  assertSafeLocalPluginPath(pluginPath, "local marketplace source");
  return {
    name,
    owner: { name: "r3dlex" },
    description: "Superman overlay skills from an extracted release tree",
    plugins: [
      {
        name: "superman",
        description: OVERLAY_DESCRIPTION,
        source: pluginPath,
      },
    ],
  };
}

export function renderCodexPluginManifest(input: CodexPluginManifestInput): Record<string, unknown> {
  return {
    name: "superman",
    version: input.version,
    description: input.description ?? OVERLAY_DESCRIPTION,
    skills: "./skills/",
  };
}

export function validateCodexPluginManifest(raw: unknown): string[] {
  const obj = asObject(raw);
  if (!obj) return [".codex-plugin/plugin.json must be a JSON object"];
  const issues: string[] = [];
  if (obj.name !== "superman") issues.push('.codex-plugin/plugin.json name must be "superman"');
  if (!text(obj.version)) issues.push(".codex-plugin/plugin.json version must be a non-empty string");
  if (!text(obj.description)) issues.push(".codex-plugin/plugin.json description must be a non-empty string");
  if (obj.skills !== "./skills/" && obj.skills !== "./skills") {
    issues.push('.codex-plugin/plugin.json skills must point to "./skills/" or "./skills"');
  }
  if (obj.hooks !== undefined) issues.push(".codex-plugin/plugin.json must not declare hooks in v0");
  if (obj.mcpServers !== undefined) issues.push(".codex-plugin/plugin.json must not declare mcpServers");
  return issues;
}

export function renderCodexMarketplace(input: CodexMarketplaceInput): Record<string, unknown> {
  const name = input.name ?? "superman";
  const pluginPath = input.pluginPath ?? "./";
  assertSafeMarketplaceName(name);
  assertSafeLocalPluginPath(pluginPath, "Codex marketplace source");
  return {
    name,
    interface: { displayName: input.displayName ?? "Superman" },
    plugins: [
      {
        name: "superman",
        source: { source: "local", path: pluginPath },
        policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
        category: "Development",
      },
    ],
  };
}

function collectCodexPluginSourceIssues(pluginName: string, rawSource: unknown): string[] {
  const source = asObject(rawSource);
  if (!source) return [];
  const issues: string[] = [];
  const url = text(source.url);
  if (url && normalizePocockUrl(url) === POCOCK_REPO) {
    issues.push(
      `.agents/plugins/marketplace.json plugin ${pluginName} must not pull unfiltered ${POCOCK_REPO} via git-subdir`,
    );
  }
  const sourcePath = text(source.path);
  if (sourcePath && containsForbiddenSkill(sourcePath)) {
    issues.push(`.agents/plugins/marketplace.json plugin ${pluginName} must not include ${FORBIDDEN_SKILL}`);
  }
  return issues;
}

function inspectCodexMarketplacePlugins(rawPlugins: unknown[]): {
  supermanEntries: Record<string, unknown>[];
  issues: string[];
} {
  const supermanEntries: Record<string, unknown>[] = [];
  const issues: string[] = [];
  for (const rawEntry of rawPlugins) {
    const entry = asObject(rawEntry);
    const pluginName = text(entry?.name);
    if (!entry || !pluginName) {
      issues.push(".agents/plugins/marketplace.json has an invalid plugin entry");
      continue;
    }
    const lowerName = pluginName.toLowerCase();
    if (lowerName === FORBIDDEN_SKILL) {
      issues.push(`.agents/plugins/marketplace.json must not include ${FORBIDDEN_SKILL}`);
      continue;
    }
    if (lowerName === "pocock") {
      issues.push(
        `.agents/plugins/marketplace.json must not include pocock plugin (Codex git-subdir cannot exclude ${FORBIDDEN_SKILL})`,
      );
      continue;
    }
    issues.push(...collectSkillPathIssues(entry.skills, `.agents/plugins/marketplace.json plugin ${pluginName}`));
    issues.push(...collectCodexPluginSourceIssues(pluginName, entry.source));
    if (pluginName === "superman") supermanEntries.push(entry);
  }
  return { supermanEntries, issues };
}

function isSafeCodexLocalSource(rawSource: unknown): boolean {
  const src = asObject(rawSource);
  const localPath = text(src?.path);
  return (
    src?.source === "local" &&
    localPath !== undefined &&
    isSafeDotRelativePath(localPath) &&
    !hasNodeModulesSegment(localPath) &&
    !containsForbiddenSkill(localPath)
  );
}

export function validateCodexMarketplace(raw: unknown): string[] {
  const obj = asObject(raw);
  if (!obj) return [".agents/plugins/marketplace.json must be a JSON object"];
  const name = text(obj.name);
  if (!name || !Array.isArray(obj.plugins)) {
    return [".agents/plugins/marketplace.json is missing name or plugins"];
  }
  const issues: string[] = [];
  if (!isSafeMarketplaceName(name)) {
    issues.push(`.agents/plugins/marketplace.json has invalid marketplace name: ${name}`);
  }
  const inspected = inspectCodexMarketplacePlugins(obj.plugins);
  issues.push(...inspected.issues);
  if (inspected.supermanEntries.length !== 1) {
    issues.push(".agents/plugins/marketplace.json must have exactly one superman plugin entry");
  } else if (!isSafeCodexLocalSource((inspected.supermanEntries[0] as Record<string, unknown>).source)) {
    issues.push(".agents/plugins/marketplace.json superman plugin must use a safe local ./ source");
  }
  return issues;
}

function assertOnDiskReleasePath(candidate: string, baseCwd?: string): string {
  if (CONTROL_CHARS.test(candidate)) {
    throw new SkillsFailure("release root must not contain control characters", 1);
  }
  const normalized = baseCwd ? resolve(baseCwd, candidate) : resolve(candidate);
  const posixPath = normalized.replaceAll("\\", "/");
  if (hasNodeModulesSegment(posixPath)) {
    throw new SkillsFailure(`release root must not resolve inside node_modules: ${normalized}`, 1);
  }
  if (/\/(?:\$deno\$?|deno-dir|deno-compile-[^/]+)(?:\/|$)/iu.test(posixPath)) {
    throw new SkillsFailure(`embedded binary assets are not discoverable on disk: ${normalized}`, 1);
  }
  const state = inspectDirectoryRoot(normalized, normalized);
  if (state.state === "missing") throw new SkillsFailure(`release root is missing: ${normalized}`, 1);
  if (state.state === "invalid") throw new SkillsFailure(state.issue, 1);
  return normalized;
}

export function resolveReleaseRoot(options: ReleaseRootOptions = {}): string {
  if (options.releaseRoot) return assertOnDiskReleasePath(options.releaseRoot, options.baseCwd);
  if (options.runtime?.standalone) {
    if (!options.runtime.execPath) {
      throw new SkillsFailure("embedded binary assets are not discoverable without an on-disk release root", 1);
    }
    return assertOnDiskReleasePath(dirname(options.runtime.execPath));
  }
  const url = options.moduleUrl ?? import.meta.url;
  if (!url.startsWith("file:")) {
    throw new SkillsFailure(`embedded binary assets are not discoverable from ${url}`, 1);
  }
  return assertOnDiskReleasePath(fileURLToPath(new URL("..", url)));
}

function assertSafeSkillName(name: string): void {
  if (!/^[A-Za-z0-9._-]+$/u.test(name) || name === "." || name === "..") {
    throw new SkillsFailure(`invalid skill name: ${name}`, 2);
  }
  if (name.toLowerCase() === FORBIDDEN_SKILL) {
    throw new SkillsFailure(`${FORBIDDEN_SKILL} is forbidden by spec §5.6`, 1);
  }
}

function verifyOnDiskSkill(skillsDir: string, root: string, name: string): void {
  assertSafeSkillName(name);
  const skillDir = join(skillsDir, name);
  const dirState = inspectDirectoryRoot(skillDir, `skills/${name}`);
  if (dirState.state === "invalid") throw new SkillsFailure(dirState.issue, 1);
  const doc = inspectOptionalRegularFile(join(skillDir, "SKILL.md"), `skills/${name}/SKILL.md`);
  if (doc.state === "missing") {
    throw new SkillsFailure(`on-disk overlay skill skills/${name}/SKILL.md is missing under ${root}`, 1);
  }
  if (doc.state === "invalid") throw new SkillsFailure(doc.issue, 1);
}

export function resolveOnDiskSkillsDir(options: OnDiskSkillsOptions = {}): string {
  const root = resolveReleaseRoot(options);
  const skillsDir = join(root, "skills");
  const dirState = inspectDirectoryRoot(skillsDir, "skills/");
  if (dirState.state === "missing") {
    throw new SkillsFailure(`on-disk skills/ directory is missing under release root: ${root}`, 1);
  }
  if (dirState.state === "invalid") throw new SkillsFailure(dirState.issue, 1);
  for (const name of options.requiredSkills ?? []) {
    verifyOnDiskSkill(skillsDir, root, name);
  }
  return skillsDir;
}

function optionalObjectField(
  container: Record<string, unknown>,
  field: string,
  label: string,
): Record<string, unknown> {
  const raw = container[field];
  if (raw === undefined) return {};
  const obj = asObject(raw);
  if (!obj) throw new SkillsFailure(`${label} ${field} must be a JSON object`, 2);
  return { ...obj };
}

export function buildClaudeSettings(
  cwd: string,
  skills: SkillsConfig,
  marketplaceName: string,
): Record<string, unknown> {
  assertSafeMarketplaceName(marketplaceName);
  const claudeDir = inspectDirectoryRoot(resolve(cwd, ".claude"), ".claude");
  if (claudeDir.state === "invalid") throw new SkillsFailure(claudeDir.issue, 1);
  const settingsPath = resolve(cwd, ".claude", "settings.json");
  const settingsState = inspectOptionalRegularFile(settingsPath, ".claude/settings.json");
  if (settingsState.state === "invalid") throw new SkillsFailure(settingsState.issue, 1);
  const existing = settingsState.state === "file" ? readJsonObject(settingsPath, ".claude/settings.json") : {};
  const marketplaces = optionalObjectField(existing, "extraKnownMarketplaces", ".claude/settings.json");
  marketplaces[marketplaceName] = { source: { source: "github", repo: skills.catalog.repo } };
  const enabledPlugins = optionalObjectField(existing, "enabledPlugins", ".claude/settings.json");
  enabledPlugins[`pocock@${marketplaceName}`] = true;
  enabledPlugins[`superman@${marketplaceName}`] = true;
  return {
    ...existing,
    extraKnownMarketplaces: marketplaces,
    enabledPlugins,
  };
}

function isExactManagedKey(segments: readonly string[], targets: readonly (readonly string[])[]): boolean {
  return targets.some(
    (target) => segments.length === target.length && target.every((seg, idx) => segments[idx] === seg),
  );
}

function keyOverlapsManaged(segments: readonly string[], targets: readonly (readonly string[])[]): boolean {
  return targets.some((target) => {
    const len = Math.min(segments.length, target.length);
    return target.slice(0, len).every((seg, idx) => segments[idx] === seg);
  });
}

function opensManagedTable(
  { isArray, segments }: { isArray: boolean; segments: readonly string[] },
  managedTargets: readonly (readonly string[])[],
): boolean {
  if (!isArray && isExactManagedKey(segments, managedTargets)) return true;
  if ((isArray || segments.length > 1) && keyOverlapsManaged(segments, managedTargets)) {
    throw new SkillsFailure(`conflicting Codex config.toml table for managed section: ${segments.join(".")}`, 2);
  }
  return false;
}

function assertUnmanagedKey(segments: readonly string[], managedTargets: readonly (readonly string[])[]): void {
  if (!keyOverlapsManaged(segments, managedTargets)) return;
  throw new SkillsFailure(`conflicting Codex config.toml definition for managed section: ${segments.join(".")}`, 2);
}

export function stripManagedTomlSections(
  existingText: string,
  managedTargets: readonly (readonly string[])[],
): string[] {
  const kept: string[] = [];
  let currentTable: string[] = [];
  let skipping = false;
  const { lines, error } = scanTomlLines(existingText);
  for (const { source, statement } of lines) {
    if (statement?.kind === "table") {
      skipping = opensManagedTable(statement, managedTargets);
      currentTable = statement.segments;
    }
    if (skipping) continue;
    if (statement?.kind === "assignment") assertUnmanagedKey([...currentTable, ...statement.segments], managedTargets);
    kept.push(source);
  }
  if (error) throw new SkillsFailure(`malformed Codex config.toml: ${error}`, 2);
  return kept.slice(0, kept.findLastIndex((line) => line.trim() !== "") + 1);
}

export function buildCodexConfigToml(existingText: string | undefined, input: CodexConfigInput): string {
  assertSafeMarketplaceName(input.marketplaceName);
  if (CONTROL_CHARS.test(input.catalogRepo)) {
    throw new SkillsFailure("Codex catalog repo must not contain control characters", 2);
  }
  const managedTargets = [
    ["marketplaces", input.marketplaceName],
    ["plugins", `pocock@${input.marketplaceName}`],
    ["plugins", `superman@${input.marketplaceName}`],
  ] as const;
  const kept = existingText ? stripManagedTomlSections(existingText, managedTargets) : [];
  const sourceValue = `https://github.com/${input.catalogRepo}.git`;
  const blocks = [
    [
      `[marketplaces.${input.marketplaceName}]`,
      'source_type = "git"',
      `source = "${escapeTomlString(sourceValue)}"`,
    ].join("\n"),
    [`[plugins."superman@${input.marketplaceName}"]`, "enabled = true"].join("\n"),
  ];
  const prefix = kept.length > 0 ? `${kept.join("\n")}\n\n` : "";
  return `${prefix}${blocks.join("\n\n")}\n`;
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);
}

function parseOpenCodeSkillsField(
  rawSkills: unknown,
): { mode: "v2"; entries: string[] } | { mode: "v1"; container: Record<string, unknown>; entries: string[] } {
  const err = "opencode.json skills must be a string array or v1 { paths?: string[], urls?: string[] }";
  if (rawSkills === undefined) return { mode: "v2", entries: [] };
  if (Array.isArray(rawSkills)) {
    if (!isNonEmptyStringArray(rawSkills)) throw new SkillsFailure(err, 2);
    return { mode: "v2", entries: rawSkills };
  }
  const obj = asObject(rawSkills);
  if (!obj || (obj.paths === undefined && obj.urls === undefined)) throw new SkillsFailure(err, 2);
  if (obj.paths !== undefined && !isNonEmptyStringArray(obj.paths)) throw new SkillsFailure(err, 2);
  if (obj.urls !== undefined && !isNonEmptyStringArray(obj.urls)) throw new SkillsFailure(err, 2);
  return { mode: "v1", container: obj, entries: (obj.paths as string[] | undefined) ?? [] };
}

export function buildOpenCodeConfig(existing: Record<string, unknown>, skillsDir: string): Record<string, unknown> {
  if (CONTROL_CHARS.test(skillsDir)) {
    throw new SkillsFailure("opencode.json skills path must not contain control characters", 1);
  }
  if (!isAbsolute(skillsDir)) {
    throw new SkillsFailure(`opencode.json skills path must be absolute: ${skillsDir}`, 1);
  }
  const parsed = parseOpenCodeSkillsField(existing.skills);
  const nextEntries = parsed.entries.includes(skillsDir) ? [...parsed.entries] : [...parsed.entries, skillsDir];
  const nextSkills = parsed.mode === "v1" ? { ...parsed.container, paths: nextEntries } : nextEntries;
  const schema = text(existing.$schema) ?? OPENCODE_SCHEMA_URL;
  return {
    ...existing,
    $schema: schema,
    skills: nextSkills,
  };
}
