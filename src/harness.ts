import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseStrictSemver } from "./apmManifest.ts";
import type { SkillsConfig } from "./config.ts";
import { inspectDirectoryRoot, inspectNestedDirectory, inspectOptionalRegularFile } from "./core/fsSafe.ts";
import { asObject, nonEmptyText, text } from "./core/json.ts";
import { escapeTomlString, scanTomlLines } from "./core/syntax/toml.ts";
import type { HostRuntimeIdentity } from "./exec.ts";
import { FORBIDDEN_SKILL, normalizePocockUrl, POCOCK_REPO, readJsonObject, SkillsFailure } from "./skills-policy.ts";

export type Harness = "claude" | "codex" | "opencode" | "copilot";

const OVERLAY_DESCRIPTION = "Superman overlay skills for human-in-the-loop agent guardrails.";
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const OPENCODE_SCHEMA_URL = "https://opencode.ai/config.json";
const CONTROL_CHARS = /[\p{Cc}]/u;
const CODEX_MARKETPLACE_LABEL = ".agents/plugins/marketplace.json";
const COPILOT_MARKETPLACE_LABEL = ".github/plugin/marketplace.json";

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

export type CodexMarketplaceValidationOptions = {
  expectedName?: string;
  expectedSource?: string;
};

export type CopilotMarketplaceInput = {
  name?: string;
  owner?: string;
  description?: string;
  pluginPath?: string;
  version?: string;
};

export type CopilotMarketplaceValidationOptions = {
  expectedName?: string;
  expectedSource?: string;
  expectedVersion?: string;
  expectedVersionSource?: string;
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
  if (value === "claude" || value === "codex" || value === "opencode" || value === "copilot") return value;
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

type LocalPluginCatalogOptions = {
  name: string;
  owner: string;
  description: string;
  pluginPath: string;
  pathLabel: string;
  version?: string;
};

function buildLocalPluginCatalog(options: LocalPluginCatalogOptions): Record<string, unknown> {
  assertSafeMarketplaceName(options.name);
  if (!nonEmptyText(options.owner)) {
    throw new SkillsFailure("marketplace owner name must be a non-empty string", 2);
  }
  if (!nonEmptyText(options.description)) {
    throw new SkillsFailure("marketplace description must be a non-empty string", 2);
  }
  assertSafeLocalPluginPath(options.pluginPath, options.pathLabel);
  if (options.version !== undefined && !parseStrictSemver(options.version)) {
    throw new SkillsFailure(`invalid marketplace plugin version: ${options.version}`, 2);
  }
  return {
    name: options.name,
    owner: { name: options.owner },
    description: options.description,
    plugins: [
      {
        name: "superman",
        description: OVERLAY_DESCRIPTION,
        source: options.pluginPath,
        ...(options.version === undefined ? {} : { version: options.version }),
      },
    ],
  };
}

export function renderClaudeLocalMarketplace(pluginPath: string, name = "superman"): Record<string, unknown> {
  return buildLocalPluginCatalog({
    name,
    owner: "r3dlex",
    description: "Superman overlay skills from an extracted release tree",
    pluginPath,
    pathLabel: "local marketplace source",
  });
}

export function renderCopilotMarketplace(input: CopilotMarketplaceInput = {}): Record<string, unknown> {
  return buildLocalPluginCatalog({
    name: input.name ?? "superman",
    owner: input.owner ?? "r3dlex",
    description: input.description ?? "Superman overlay skills for GitHub Copilot CLI",
    pluginPath: input.pluginPath ?? "./",
    pathLabel: "Copilot marketplace source",
    version: input.version,
  });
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

function isSafeLocalPathString(rawSource: unknown): rawSource is string {
  return (
    typeof rawSource === "string" &&
    isSafeDotRelativePath(rawSource) &&
    !hasNodeModulesSegment(rawSource) &&
    !containsForbiddenSkill(rawSource)
  );
}

function collectOverlayPluginSourceIssues(label: string, pluginName: string, rawSource: unknown): string[] {
  if (typeof rawSource === "string") {
    if (normalizePocockUrl(rawSource) === POCOCK_REPO) {
      return [`${label} plugin ${pluginName} must not pull unfiltered ${POCOCK_REPO}`];
    }
    if (containsForbiddenSkill(rawSource)) {
      return [`${label} plugin ${pluginName} must not include ${FORBIDDEN_SKILL}`];
    }
    return [];
  }
  const source = asObject(rawSource);
  if (!source) return [];
  const issues: string[] = [];
  const hasUnfilteredPocockRemote = [text(source.url), text(source.repo)].some(
    (remote) => remote !== undefined && normalizePocockUrl(remote) === POCOCK_REPO,
  );
  if (hasUnfilteredPocockRemote) {
    const suffix = label === CODEX_MARKETPLACE_LABEL ? " via git-subdir" : "";
    issues.push(`${label} plugin ${pluginName} must not pull unfiltered ${POCOCK_REPO}${suffix}`);
  }
  const sourcePath = text(source.path);
  if (sourcePath && containsForbiddenSkill(sourcePath)) {
    issues.push(`${label} plugin ${pluginName} must not include ${FORBIDDEN_SKILL}`);
  }
  return issues;
}

function inspectOverlayOnlyMarketplacePlugins(
  rawPlugins: unknown[],
  label: string,
  pocockReason: string,
): {
  supermanEntries: Record<string, unknown>[];
  issues: string[];
} {
  const supermanEntries: Record<string, unknown>[] = [];
  const issues: string[] = [];
  for (const rawEntry of rawPlugins) {
    const entry = asObject(rawEntry);
    const pluginName = text(entry?.name);
    if (!entry || !pluginName) {
      issues.push(`${label} has an invalid plugin entry`);
      continue;
    }
    const lowerName = pluginName.toLowerCase();
    if (lowerName === FORBIDDEN_SKILL) {
      issues.push(`${label} must not include ${FORBIDDEN_SKILL}`);
      continue;
    }
    if (lowerName === "pocock") {
      issues.push(`${label} must not include pocock plugin (${pocockReason})`);
      continue;
    }
    issues.push(...collectSkillPathIssues(entry.skills, `${label} plugin ${pluginName}`));
    issues.push(...collectOverlayPluginSourceIssues(label, pluginName, entry.source));
    if (pluginName === "superman") supermanEntries.push(entry);
  }
  return { supermanEntries, issues };
}

function isSafeCodexLocalSource(rawSource: unknown): boolean {
  const src = asObject(rawSource);
  return src?.source === "local" && isSafeLocalPathString(src.path);
}

function collectMarketplaceNameIssues(name: string, label: string, expectedName?: string): string[] {
  if (!isSafeMarketplaceName(name)) return [`${label} has invalid marketplace name: ${name}`];
  if (expectedName !== undefined && name !== expectedName) {
    return [`${label} name "${name}" disagrees with expected "${expectedName}"`];
  }
  return [];
}

function collectOptionalVersionIssues(
  rawVersion: unknown,
  fieldLabel: string,
  expectedVersion?: string,
  expectedVersionSource = "plugin.json",
): string[] {
  if (rawVersion === undefined) return [];
  if (!parseStrictSemver(rawVersion)) {
    return [`${fieldLabel} must be a valid SemVer string`];
  }
  if (expectedVersion !== undefined && rawVersion !== expectedVersion) {
    return [`${fieldLabel} "${rawVersion}" disagrees with ${expectedVersionSource} "${expectedVersion}"`];
  }
  return [];
}

export function validateCodexMarketplace(raw: unknown, options: CodexMarketplaceValidationOptions = {}): string[] {
  const obj = asObject(raw);
  if (!obj) return [`${CODEX_MARKETPLACE_LABEL} must be a JSON object`];
  const name = text(obj.name);
  if (!name || !Array.isArray(obj.plugins)) {
    return [`${CODEX_MARKETPLACE_LABEL} is missing name or plugins`];
  }
  const issues = collectMarketplaceNameIssues(name, CODEX_MARKETPLACE_LABEL, options.expectedName);
  const inspected = inspectOverlayOnlyMarketplacePlugins(
    obj.plugins,
    CODEX_MARKETPLACE_LABEL,
    `Codex git-subdir cannot exclude ${FORBIDDEN_SKILL}`,
  );
  issues.push(...inspected.issues);
  if (inspected.supermanEntries.length !== 1) {
    issues.push(`${CODEX_MARKETPLACE_LABEL} must have exactly one superman plugin entry`);
  } else {
    const rawSource = (inspected.supermanEntries[0] as Record<string, unknown>).source;
    if (!isSafeCodexLocalSource(rawSource)) {
      issues.push(`${CODEX_MARKETPLACE_LABEL} superman plugin must use a safe local ./ source`);
    } else {
      const sourcePath = (rawSource as { path: string }).path;
      if (options.expectedSource !== undefined && sourcePath !== options.expectedSource) {
        issues.push(
          `${CODEX_MARKETPLACE_LABEL} superman plugin source "${sourcePath}" disagrees with expected "${options.expectedSource}"`,
        );
      }
    }
  }
  return issues;
}

function collectCopilotMetadataIssues(
  obj: Record<string, unknown>,
  options: CopilotMarketplaceValidationOptions,
): string[] {
  const issues: string[] = [];
  const owner = asObject(obj.owner);
  if (!nonEmptyText(owner?.name)) issues.push(`${COPILOT_MARKETPLACE_LABEL} owner.name must be a non-empty string`);
  if (obj.description !== undefined && !nonEmptyText(obj.description)) {
    issues.push(`${COPILOT_MARKETPLACE_LABEL} description must be a non-empty string`);
  }
  if (obj.metadata !== undefined) {
    const metadata = asObject(obj.metadata);
    if (!metadata) issues.push(`${COPILOT_MARKETPLACE_LABEL} metadata must be a JSON object`);
    else {
      issues.push(
        ...collectOptionalVersionIssues(
          metadata.version,
          `${COPILOT_MARKETPLACE_LABEL} metadata.version`,
          options.expectedVersion,
          options.expectedVersionSource,
        ),
      );
    }
  }
  return issues;
}

function collectCopilotSupermanIssues(
  superman: Record<string, unknown>,
  options: CopilotMarketplaceValidationOptions,
): string[] {
  const issues: string[] = [];
  if (!nonEmptyText(superman.description)) {
    issues.push(`${COPILOT_MARKETPLACE_LABEL} superman plugin description must be a non-empty string`);
  }
  if (!isSafeLocalPathString(superman.source)) {
    issues.push(`${COPILOT_MARKETPLACE_LABEL} superman plugin must use a safe local ./ source`);
  } else if (options.expectedSource !== undefined && superman.source !== options.expectedSource) {
    issues.push(
      `${COPILOT_MARKETPLACE_LABEL} superman plugin source "${superman.source}" disagrees with expected "${options.expectedSource}"`,
    );
  }
  if (superman.hooks !== undefined) {
    issues.push(`${COPILOT_MARKETPLACE_LABEL} superman plugin must not declare hooks in v0`);
  }
  if (superman.mcpServers !== undefined) {
    issues.push(`${COPILOT_MARKETPLACE_LABEL} superman plugin must not declare mcpServers`);
  }
  issues.push(
    ...collectOptionalVersionIssues(
      superman.version,
      `${COPILOT_MARKETPLACE_LABEL} superman plugin version`,
      options.expectedVersion,
      options.expectedVersionSource,
    ),
  );
  return issues;
}

export function validateCopilotMarketplace(raw: unknown, options: CopilotMarketplaceValidationOptions = {}): string[] {
  const obj = asObject(raw);
  if (!obj) return [`${COPILOT_MARKETPLACE_LABEL} must be a JSON object`];
  const name = text(obj.name);
  if (!name || !Array.isArray(obj.plugins)) {
    return [`${COPILOT_MARKETPLACE_LABEL} is missing name or plugins`];
  }
  const issues = [
    ...collectMarketplaceNameIssues(name, COPILOT_MARKETPLACE_LABEL, options.expectedName),
    ...collectCopilotMetadataIssues(obj, options),
  ];
  const inspected = inspectOverlayOnlyMarketplacePlugins(
    obj.plugins,
    COPILOT_MARKETPLACE_LABEL,
    `Copilot CLI cannot filter ${FORBIDDEN_SKILL}`,
  );
  issues.push(...inspected.issues);
  if (inspected.supermanEntries.length !== 1) {
    issues.push(`${COPILOT_MARKETPLACE_LABEL} must have exactly one superman plugin entry`);
  } else {
    issues.push(...collectCopilotSupermanIssues(inspected.supermanEntries[0] as Record<string, unknown>, options));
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

type MarketplaceSettingsTarget = {
  dirSegments: readonly string[];
  enablePocockPlugin: boolean;
};

function buildMarketplaceSettings(
  cwd: string,
  skills: SkillsConfig,
  marketplaceName: string,
  target: MarketplaceSettingsTarget,
): Record<string, unknown> {
  assertSafeMarketplaceName(marketplaceName);
  if (CONTROL_CHARS.test(skills.catalog.repo)) {
    throw new SkillsFailure("catalog repo must not contain control characters", 2);
  }
  const dirState = inspectNestedDirectory(cwd, target.dirSegments);
  if (dirState.state === "invalid") throw new SkillsFailure(dirState.issue, 1);
  const settingsLabel = `${target.dirSegments.join("/")}/settings.json`;
  const settingsPath = resolve(cwd, ...target.dirSegments, "settings.json");
  const settingsState = inspectOptionalRegularFile(settingsPath, settingsLabel);
  if (settingsState.state === "invalid") throw new SkillsFailure(settingsState.issue, 1);
  const existing = settingsState.state === "file" ? readJsonObject(settingsPath, settingsLabel) : {};
  const marketplaces = optionalObjectField(existing, "extraKnownMarketplaces", settingsLabel);
  marketplaces[marketplaceName] = { source: { source: "github", repo: skills.catalog.repo } };
  const enabledPlugins = optionalObjectField(existing, "enabledPlugins", settingsLabel);
  if (target.enablePocockPlugin) enabledPlugins[`pocock@${marketplaceName}`] = true;
  else delete enabledPlugins[`pocock@${marketplaceName}`];
  enabledPlugins[`superman@${marketplaceName}`] = true;
  return {
    ...existing,
    extraKnownMarketplaces: marketplaces,
    enabledPlugins,
  };
}

export function buildClaudeSettings(
  cwd: string,
  skills: SkillsConfig,
  marketplaceName: string,
): Record<string, unknown> {
  return buildMarketplaceSettings(cwd, skills, marketplaceName, {
    dirSegments: [".claude"],
    enablePocockPlugin: true,
  });
}

export function buildCopilotSettings(
  cwd: string,
  skills: SkillsConfig,
  marketplaceName: string,
): Record<string, unknown> {
  return buildMarketplaceSettings(cwd, skills, marketplaceName, {
    dirSegments: [".github", "copilot"],
    enablePocockPlugin: false,
  });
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
