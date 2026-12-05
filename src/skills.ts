// `superman skills sync [--copy] | lock --pocock <sha> | verify [--ci]`
// (spec §5.2, §5.3, §5.6, §12.1). Keeps Pocock's 12 configured flow skills
// pinned at their reviewed SHA without `implement-spec`, never edits any skill
// file, preserves `superman.lock.json` runtime/tool/profile identities and
// canonical overlay hashes, warns locally on plugin-cache drift, and fails G7
// in CI whenever lock, catalog, and config disagree.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadConfigOrFail, type SkillsConfig, type SupermanConfig } from "./config.ts";
import { type ExecHost, exec } from "./exec.ts";
import { asObject, text } from "./json.ts";
import { formatLockError, type Lock, loadLock } from "./lock.ts";

const FORBIDDEN_SKILL = "implement-spec";
const POCOCK_REPO = "mattpocock/skills";
const POCOCK_GIT_URL = "https://github.com/mattpocock/skills.git";
const SHA_PATTERN = /^[a-f0-9]{40}$/u;
const SKILL_NAME_PATTERN = /^[A-Za-z0-9._-]+$/u;
const GIT_TIMEOUT_MS = 30_000;
const LOCAL_DRIFT_NOTE = "skills verify: note: local drift warning does not waive full pre-PR/CI gate G7";

type SkillsOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
};

export type SkillsSyncOptions = SkillsOptions & { copy: boolean };
export type SkillsLockOptions = SkillsOptions & { pocockSha: string };
export type SkillsVerifyOptions = SkillsOptions & { ci: boolean };
export type SkillsResult = { code: 0 | 1 | 2; stdout: string; stderr: string };

class SkillsFailure extends Error {
  constructor(
    message: string,
    readonly code: 1 | 2 = 1,
  ) {
    super(message);
    this.name = "SkillsFailure";
  }
}

type MarketplacePlugin = {
  name: string;
  source?: unknown;
  strict?: unknown;
  skills?: unknown;
  [key: string]: unknown;
};

type Marketplace = {
  name: string;
  plugins: MarketplacePlugin[];
  raw: Record<string, unknown>;
};

function sha256Bytes(bytes: Buffer | string): string {
  return `sha256-${createHash("sha256").update(bytes).digest("hex")}`;
}

function sha256File(path: string): string {
  return sha256Bytes(readFileSync(path));
}

function writeJsonFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function sortedRecord(entries: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of Object.keys(entries).sort()) result[key] = entries[key] as string;
  return result;
}

function homeDir(env: Record<string, string | undefined>): string {
  if (env.HOME) return env.HOME;
  if (env.USERPROFILE) return env.USERPROFILE;
  try {
    return homedir();
  } catch {
    return "";
  }
}

function normalizePocockUrl(url: string): string {
  return url
    .trim()
    .replace(/^https?:\/\/github\.com\//u, "")
    .replace(/\.git$/u, "")
    .toLowerCase();
}

function defaultMarketplaceName(repo: string): string {
  return repo.split("/")[1] || "superman";
}

function requireSkillsConfig(cwd: string): { config: SupermanConfig; skills: SkillsConfig } {
  const loaded = loadConfigOrFail(cwd);
  if (!loaded.ok) throw new SkillsFailure(loaded.failure.stderr.trimEnd(), 2);
  if (!loaded.config.skills) throw new SkillsFailure("superman.config.json has no skills configuration", 2);
  return { config: loaded.config, skills: loaded.config.skills };
}

function validateSkillList(names: string[], label: string): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (name === FORBIDDEN_SKILL) {
      throw new SkillsFailure(`${FORBIDDEN_SKILL} is forbidden by spec §5.6`, 1);
    }
    if (!SKILL_NAME_PATTERN.test(name) || name === "." || name === "..") {
      throw new SkillsFailure(`invalid skill name in ${label}: ${name}`, 2);
    }
    if (seen.has(name)) {
      throw new SkillsFailure(`duplicate skill in ${label}: ${name}`, 1);
    }
    seen.add(name);
  }
}

function readJsonObject(path: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new SkillsFailure(`${label} is invalid JSON`, 2);
  }
  const object = asObject(parsed);
  if (!object) throw new SkillsFailure(`${label} must be a JSON object`, 2);
  return object;
}

function loadMarketplace(cwd: string): Marketplace | undefined {
  const path = resolve(cwd, ".claude-plugin", "marketplace.json");
  if (!existsSync(path)) return undefined;
  const raw = readJsonObject(path, ".claude-plugin/marketplace.json");
  const name = text(raw.name);
  if (!name || !Array.isArray(raw.plugins)) {
    throw new SkillsFailure(".claude-plugin/marketplace.json is missing name or plugins", 1);
  }
  const plugins: MarketplacePlugin[] = [];
  for (const entry of raw.plugins) {
    const obj = asObject(entry);
    const pluginName = text(obj?.name);
    if (!obj || !pluginName) {
      throw new SkillsFailure(".claude-plugin/marketplace.json has an invalid plugin entry", 1);
    }
    plugins.push({ ...obj, name: pluginName });
  }
  return { name, plugins, raw };
}

function catalogSkillName(entry: string): string | undefined {
  if (!entry.startsWith("./")) return undefined;
  const parts = entry.slice(2).split("/").filter(Boolean);
  if (!parts.length || parts.some((part) => part === "." || part === "..")) return undefined;
  return parts.at(-1);
}

function collectCatalogSourceIssues(pocock: MarketplacePlugin, expectedSha: string): string[] {
  const issues: string[] = [];
  const source = asObject(pocock.source);
  if (source?.source !== "git-subdir") {
    issues.push("marketplace.json pocock plugin must use git-subdir source");
  } else {
    const url = text(source.url);
    if (!url || normalizePocockUrl(url) !== POCOCK_REPO) {
      issues.push(`marketplace.json pocock url must point to ${POCOCK_REPO}`);
    }
    if (source.path !== "skills") issues.push('marketplace.json pocock source.path must be "skills"');
    if (source.sha !== expectedSha) {
      issues.push(`marketplace.json pocock sha (${String(source.sha)}) disagrees with ${expectedSha}`);
    }
  }
  if (pocock.strict !== false) issues.push("marketplace.json pocock entry must set strict: false");
  return issues;
}

function diffSkillSets(declared: Set<string>, configured: string[]): string[] {
  const issues: string[] = [];
  const configuredSet = new Set(configured);
  for (const name of configuredSet) {
    if (!declared.has(name)) issues.push(`marketplace.json pocock is missing configured skill: ${name}`);
  }
  for (const name of declared) {
    if (!configuredSet.has(name)) issues.push(`marketplace.json pocock includes unconfigured skill: ${name}`);
  }
  return issues;
}

function collectCatalogSkillListIssues(rawSkills: unknown, configured: string[]): string[] {
  if (!Array.isArray(rawSkills)) return ["marketplace.json pocock entry must declare an explicit skills array"];
  const issues: string[] = [];
  const declared = new Set<string>();
  for (const rawPath of rawSkills) {
    const skillName = typeof rawPath === "string" ? catalogSkillName(rawPath) : undefined;
    if (!skillName) {
      issues.push(`marketplace.json pocock has invalid skill path: ${String(rawPath)}`);
      continue;
    }
    if (skillName === FORBIDDEN_SKILL) issues.push(`marketplace.json must not include ${FORBIDDEN_SKILL}`);
    if (declared.has(skillName)) issues.push(`marketplace.json pocock lists duplicate skill: ${skillName}`);
    declared.add(skillName);
  }
  return [...issues, ...diffSkillSets(declared, configured)];
}

function collectCatalogIssues(marketplace: Marketplace, skills: SkillsConfig, expectedSha: string): string[] {
  const pocock = marketplace.plugins.find((plugin) => plugin.name === "pocock");
  if (!pocock) return ["marketplace.json is missing the pocock plugin entry"];
  return [
    ...collectCatalogSourceIssues(pocock, expectedSha),
    ...collectCatalogSkillListIssues(pocock.skills, skills.pocock),
  ];
}

type GitContext = { cwd: string; env: Record<string, string | undefined>; host: ExecHost };

async function runGit(args: readonly string[], context: GitContext, message: string): Promise<string> {
  const result = await exec(
    ["git", ...args],
    { cwd: context.cwd, env: context.env, timeoutMs: GIT_TIMEOUT_MS },
    context.host,
  );
  if (result.error || result.status !== 0) throw new SkillsFailure(message, 2);
  return result.stdout;
}

type UpstreamSnapshot = {
  files: Record<string, string>;
  hashes: Record<string, string>;
  skillDirs: Map<string, string>;
};

function discoverUpstreamSkillDirs(treePaths: string[], configured: string[]): Map<string, string> {
  const byName = new Map<string, string[]>();
  for (const path of treePaths) {
    if (!path.startsWith("skills/") || !path.endsWith("/SKILL.md")) continue;
    const dir = path.slice(0, -"/SKILL.md".length);
    const name = dir.split("/").at(-1);
    if (!name) continue;
    const list = byName.get(name) ?? [];
    list.push(dir);
    byName.set(name, list);
  }
  const resolved = new Map<string, string>();
  for (const name of configured) {
    const matches = byName.get(name) ?? [];
    if (matches.length === 0) throw new SkillsFailure(`missing Pocock skill ${name} at pinned commit`, 1);
    if (matches.length > 1) throw new SkillsFailure(`ambiguous Pocock skill ${name}: ${matches.join(", ")}`, 1);
    resolved.set(name, matches[0] as string);
  }
  return resolved;
}

async function fetchUpstreamPocock(
  sha: string,
  configured: string[],
  env: Record<string, string | undefined>,
  host: ExecHost,
): Promise<UpstreamSnapshot> {
  const temp = mkdtempSync(join(tmpdir(), "superman-pocock-"));
  const git: GitContext = { cwd: temp, env, host };
  try {
    await runGit(["init", "-q"], git, "cannot initialize temporary git directory");
    await runGit(["fetch", "--depth", "1", POCOCK_GIT_URL, sha], git, `cannot fetch ${POCOCK_REPO} at ${sha}`);
    const listed = (
      await runGit(["ls-tree", "-r", "--name-only", sha, "--", "skills"], git, `cannot read tree for ${sha}`)
    )
      .split(/\r?\n/u)
      .filter(Boolean);
    const skillDirs = discoverUpstreamSkillDirs(listed, configured);
    const selectedDirs = [...skillDirs.values()];
    const selectedPaths = listed.filter((path) => selectedDirs.some((dir) => path.startsWith(`${dir}/`))).sort();
    const files: Record<string, string> = {};
    const hashes: Record<string, string> = {};
    for (const path of selectedPaths) {
      const content = await runGit(["show", `${sha}:${path}`], git, `cannot read ${path} at ${sha}`);
      files[path] = content;
      hashes[path] = sha256Bytes(content);
    }
    return { files, hashes: sortedRecord(hashes), skillDirs };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function walkFiles(directory: string, baseRelative: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    const relative = `${baseRelative}/${entry.name}`;
    if (entry.isDirectory()) found.push(...walkFiles(full, relative));
    else if (entry.isFile()) found.push(relative);
  }
  return found.sort();
}

function readCanonicalOverlayTree(cwd: string, overlayNames: string[]): Record<string, string> | undefined {
  const root = resolve(cwd, "skills");
  if (!existsSync(root)) return undefined;
  const presentAny = overlayNames.some((name) => existsSync(join(root, name)));
  if (!presentAny) return undefined;
  const hashes: Record<string, string> = {};
  for (const name of overlayNames) {
    const skillDir = join(root, name);
    if (!existsSync(join(skillDir, "SKILL.md"))) {
      throw new SkillsFailure(`canonical overlay skill skills/${name}/SKILL.md is missing`, 1);
    }
    for (const rel of walkFiles(skillDir, `skills/${name}`)) {
      hashes[rel] = sha256File(resolve(cwd, rel));
    }
  }
  return sortedRecord(hashes);
}

function readExistingLock(cwd: string): Lock | undefined {
  if (!existsSync(resolve(cwd, "superman.lock.json"))) return undefined;
  const { lock, errors } = loadLock(cwd);
  if (errors.length || !lock) {
    throw new SkillsFailure(errors.map(formatLockError).join("\n") || "superman.lock.json is invalid", 2);
  }
  return lock;
}

function writeClaudeSettings(cwd: string, skills: SkillsConfig, marketplaceName: string): void {
  const settingsPath = resolve(cwd, ".claude", "settings.json");
  const existing = existsSync(settingsPath) ? readJsonObject(settingsPath, ".claude/settings.json") : {};
  const marketplaces = { ...(asObject(existing.extraKnownMarketplaces) ?? {}) };
  marketplaces[marketplaceName] = {
    source: { source: "github", repo: skills.catalog.repo },
  };
  const enabledPlugins = { ...(asObject(existing.enabledPlugins) ?? {}) };
  enabledPlugins[`pocock@${marketplaceName}`] = true;
  if (skills.overlay.length) enabledPlugins[`superman@${marketplaceName}`] = true;

  const updated: Record<string, unknown> = {
    ...existing,
    extraKnownMarketplaces: marketplaces,
    enabledPlugins,
  };
  if (skills.pocock.includes("code-review")) {
    const overrides = { ...(asObject(existing.skillOverrides) ?? {}) };
    overrides["code-review"] = "off";
    updated.skillOverrides = overrides;
  }
  writeJsonFile(settingsPath, updated);
}

function copySkillsTree(cwd: string, skills: SkillsConfig, snapshot: UpstreamSnapshot): void {
  const targetRoot = resolve(cwd, ".agents", "skills");
  mkdirSync(targetRoot, { recursive: true });
  const allowedNames = new Set([...skills.pocock, ...skills.overlay]);
  for (const entry of readdirSync(targetRoot, { withFileTypes: true })) {
    if (!allowedNames.has(entry.name)) {
      rmSync(join(targetRoot, entry.name), { recursive: true, force: true });
    }
  }
  for (const [name, sourceDir] of snapshot.skillDirs.entries()) {
    const destDir = join(targetRoot, name);
    rmSync(destDir, { recursive: true, force: true });
    const prefix = `${sourceDir}/`;
    for (const [repoPath, content] of Object.entries(snapshot.files)) {
      if (!repoPath.startsWith(prefix)) continue;
      const destFile = join(destDir, repoPath.slice(prefix.length));
      mkdirSync(dirname(destFile), { recursive: true });
      writeFileSync(destFile, content);
    }
  }
}

type LockBuildInput = {
  cwd: string;
  skills: SkillsConfig;
  sha: string;
  pocockHashes: Record<string, string>;
  existing: Lock | undefined;
};

function buildUpdatedLock(input: LockBuildInput): Lock {
  const canonicalOverlay = readCanonicalOverlayTree(input.cwd, input.skills.overlay);
  const overlay = canonicalOverlay
    ? {
        repo: input.existing?.overlay.repo ?? input.skills.catalog.repo,
        version: input.existing?.overlay.version ?? "0.0.0",
        files: canonicalOverlay,
      }
    : (input.existing?.overlay ?? { repo: input.skills.catalog.repo, version: "0.0.0", files: {} });
  return {
    version: 1,
    pocock: { repo: POCOCK_REPO, sha: input.sha, files: input.pocockHashes },
    overlay,
    tools: input.existing ? { ...input.existing.tools } : {},
  };
}

function extractSkillNameFromLockPath(path: string, configured: Set<string>): string | undefined {
  const parts = path.split("/");
  const skillIndex = parts.findIndex((part, index) => index > 0 && index < parts.length - 1 && configured.has(part));
  if (skillIndex !== -1) return parts[skillIndex];
  const fallback = parts[parts.length - 2];
  return fallback;
}

function lockPathToCopyRelative(path: string, configured: Set<string>): string | undefined {
  const parts = path.split("/");
  const skillIndex = parts.findIndex((part, index) => index > 0 && index < parts.length - 1 && configured.has(part));
  if (skillIndex === -1) return undefined;
  return parts.slice(skillIndex).join("/");
}

function collectLockIssues(lock: Lock, skills: SkillsConfig): string[] {
  const issues: string[] = [];
  if (lock.pocock.repo !== POCOCK_REPO) {
    issues.push(`superman.lock.json pocock.repo is ${lock.pocock.repo}, expected ${POCOCK_REPO}`);
  }
  if (lock.pocock.sha !== skills.catalog.pocockSha) {
    issues.push(
      `superman.lock.json pocock.sha (${lock.pocock.sha}) disagrees with config (${skills.catalog.pocockSha})`,
    );
  }
  const configured = new Set(skills.pocock);
  const lockedSkillDocs = new Set<string>();
  for (const path of Object.keys(lock.pocock.files)) {
    if (path.includes(`/${FORBIDDEN_SKILL}/`)) {
      issues.push(`superman.lock.json must not include ${FORBIDDEN_SKILL}`);
      continue;
    }
    const skillName = extractSkillNameFromLockPath(path, configured);
    if (!skillName || !configured.has(skillName)) {
      issues.push(`superman.lock.json includes unconfigured Pocock skill file: ${path}`);
      continue;
    }
    if (path.endsWith(`/${skillName}/SKILL.md`)) lockedSkillDocs.add(skillName);
  }
  for (const name of configured) {
    if (!lockedSkillDocs.has(name)) issues.push(`superman.lock.json is missing Pocock skill: ${name}`);
  }
  return issues;
}

function collectCanonicalOverlayIssues(cwd: string, lock: Lock, overlayNames: string[]): string[] {
  const root = resolve(cwd, "skills");
  if (!existsSync(root)) return [];
  const presentAny = overlayNames.some((name) => existsSync(join(root, name)));
  if (!presentAny) return [];
  const issues: string[] = [];
  const actual: Record<string, string> = {};
  for (const name of overlayNames) {
    const skillDir = join(root, name);
    if (!existsSync(join(skillDir, "SKILL.md"))) {
      issues.push(`canonical overlay skill skills/${name}/SKILL.md is missing`);
      continue;
    }
    for (const rel of walkFiles(skillDir, `skills/${name}`)) {
      actual[rel] = sha256File(resolve(cwd, rel));
    }
  }
  for (const [path, expected] of Object.entries(lock.overlay.files)) {
    const observed = actual[path];
    if (!observed) issues.push(`canonical overlay file missing: ${path}`);
    else if (observed !== expected) issues.push(`canonical overlay file differs from lock: ${path}`);
  }
  for (const path of Object.keys(actual)) {
    if (!(path in lock.overlay.files)) issues.push(`canonical overlay file not in lock: ${path}`);
  }
  return issues;
}

function collectPluginEntryDrift(rawEntry: unknown, lock: Lock, marketplaceName: string): string[] {
  const entry = asObject(rawEntry);
  const warnings: string[] = [];
  const installPath = text(entry?.installPath);
  const commitSha = text(entry?.gitCommitSha);
  if (commitSha && commitSha !== lock.pocock.sha) {
    warnings.push(`installed plugin pocock@${marketplaceName} is at ${commitSha}, lock pins ${lock.pocock.sha}`);
  }
  if (!installPath || !existsSync(installPath)) {
    warnings.push(`installed plugin cache path is missing: ${installPath ?? "(empty)"}`);
    return warnings;
  }
  for (const [repoPath, expected] of Object.entries(lock.pocock.files)) {
    const stripped = repoPath.startsWith("skills/") ? repoPath.slice("skills/".length) : repoPath;
    const candidate = existsSync(join(installPath, stripped))
      ? join(installPath, stripped)
      : join(installPath, repoPath);
    if (!existsSync(candidate)) {
      warnings.push(`plugin cache is missing locked skill file: ${repoPath}`);
    } else if (sha256File(candidate) !== expected) {
      warnings.push(`plugin cache differs from lock: ${repoPath}`);
    }
  }
  return warnings;
}

function collectPluginCacheDrift(
  lock: Lock,
  marketplaceName: string,
  env: Record<string, string | undefined>,
): string[] {
  const claudeDir = env.CLAUDE_CONFIG_DIR || join(homeDir(env), ".claude");
  const installedPath = join(claudeDir, "plugins", "installed_plugins.json");
  if (!existsSync(installedPath)) return [];
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asObject(JSON.parse(readFileSync(installedPath, "utf8")));
  } catch {
    return [`cannot parse ${installedPath}`];
  }
  const rawEntries = asObject(parsed?.plugins)?.[`pocock@${marketplaceName}`];
  if (!Array.isArray(rawEntries)) return [];
  return rawEntries.flatMap((entry) => collectPluginEntryDrift(entry, lock, marketplaceName));
}

function collectCopyDirDrift(cwd: string, lock: Lock, skills: SkillsConfig): string[] {
  const copyRoot = resolve(cwd, ".agents", "skills");
  if (!existsSync(copyRoot)) return [];
  const warnings: string[] = [];
  const allowed = new Set([...skills.pocock, ...skills.overlay]);
  for (const entry of readdirSync(copyRoot, { withFileTypes: true })) {
    if (!allowed.has(entry.name)) {
      warnings.push(`.agents/skills contains unconfigured skill: ${entry.name}`);
    }
  }
  const pocockSet = new Set(skills.pocock);
  for (const [repoPath, expected] of Object.entries(lock.pocock.files)) {
    const rel = lockPathToCopyRelative(repoPath, pocockSet);
    if (!rel) continue;
    const full = join(copyRoot, rel);
    if (!existsSync(full)) warnings.push(`.agents/skills is missing locked file: ${rel}`);
    else if (sha256File(full) !== expected) warnings.push(`.agents/skills differs from lock: ${rel}`);
  }
  return warnings;
}

export async function runSkillsSync(options: SkillsSyncOptions): Promise<SkillsResult> {
  try {
    if (!options.host) return { code: 2, stdout: "", stderr: "skills sync: no exec host\n" };
    const env = options.env ?? process.env;
    const { skills } = requireSkillsConfig(options.cwd);
    validateSkillList(skills.pocock, "skills.pocock");
    validateSkillList(skills.overlay, "skills.overlay");
    const marketplace = loadMarketplace(options.cwd);
    if (marketplace) {
      const catalogIssues = collectCatalogIssues(marketplace, skills, skills.catalog.pocockSha);
      if (catalogIssues.length) {
        return { code: 1, stdout: "", stderr: `${catalogIssues.map((line) => `skills sync: ${line}`).join("\n")}\n` };
      }
    }
    const existingLock = readExistingLock(options.cwd);
    const snapshot = await fetchUpstreamPocock(skills.catalog.pocockSha, skills.pocock, env, options.host);
    const marketplaceName = marketplace?.name ?? defaultMarketplaceName(skills.catalog.repo);
    const nextLock = buildUpdatedLock({
      cwd: options.cwd,
      skills,
      sha: skills.catalog.pocockSha,
      pocockHashes: snapshot.hashes,
      existing: existingLock,
    });
    writeClaudeSettings(options.cwd, skills, marketplaceName);
    writeJsonFile(resolve(options.cwd, "superman.lock.json"), nextLock);
    if (options.copy) copySkillsTree(options.cwd, skills, snapshot);
    const count = Object.keys(snapshot.hashes).length;
    return {
      code: 0,
      stdout: `skills sync: locked ${skills.pocock.length} pocock skills (${count} files) at ${skills.catalog.pocockSha}\n`,
      stderr: "",
    };
  } catch (error) {
    if (error instanceof SkillsFailure)
      return { code: error.code, stdout: "", stderr: `skills sync: ${error.message}\n` };
    throw error;
  }
}

function writeLockedConfigAndCatalog(
  cwd: string,
  skills: SkillsConfig,
  pocockSha: string,
  snapshot: UpstreamSnapshot,
): string {
  const configPath = resolve(cwd, "superman.config.json");
  const rawConfig = readJsonObject(configPath, "superman.config.json");
  const rawSkills = { ...(asObject(rawConfig.skills) ?? {}) };
  const rawCatalog = { ...(asObject(rawSkills.catalog) ?? {}) };
  rawCatalog.pocockSha = pocockSha;
  rawSkills.catalog = rawCatalog;
  rawConfig.skills = rawSkills;
  writeJsonFile(configPath, rawConfig);

  const marketplace = loadMarketplace(cwd);
  if (marketplace) {
    const skillSubdirs = skills.pocock.map((name) => {
      const dir = snapshot.skillDirs.get(name) as string;
      return `./${dir.slice("skills/".length)}`;
    });
    const updatedPlugins = marketplace.plugins.map((plugin) => {
      if (plugin.name !== "pocock") return plugin;
      const source = asObject(plugin.source) ?? {};
      return {
        ...plugin,
        source: { ...source, source: "git-subdir", url: POCOCK_REPO, path: "skills", sha: pocockSha },
        strict: false,
        skills: skillSubdirs,
      };
    });
    writeJsonFile(resolve(cwd, ".claude-plugin", "marketplace.json"), {
      ...marketplace.raw,
      plugins: updatedPlugins,
    });
  }
  return marketplace?.name ?? defaultMarketplaceName(skills.catalog.repo);
}

export async function runSkillsLock(options: SkillsLockOptions): Promise<SkillsResult> {
  try {
    if (!SHA_PATTERN.test(options.pocockSha)) {
      return {
        code: 2,
        stdout: "",
        stderr: "skills lock: --pocock must be a 40-character lowercase hex commit SHA\n",
      };
    }
    if (!options.host) return { code: 2, stdout: "", stderr: "skills lock: no exec host\n" };
    const env = options.env ?? process.env;
    const { skills } = requireSkillsConfig(options.cwd);
    validateSkillList(skills.pocock, "skills.pocock");
    validateSkillList(skills.overlay, "skills.overlay");
    const existingLock = readExistingLock(options.cwd);
    const snapshot = await fetchUpstreamPocock(options.pocockSha, skills.pocock, env, options.host);

    const marketplaceName = writeLockedConfigAndCatalog(options.cwd, skills, options.pocockSha, snapshot);
    const updatedSkills: SkillsConfig = { ...skills, catalog: { ...skills.catalog, pocockSha: options.pocockSha } };
    const nextLock = buildUpdatedLock({
      cwd: options.cwd,
      skills: updatedSkills,
      sha: options.pocockSha,
      pocockHashes: snapshot.hashes,
      existing: existingLock,
    });
    writeClaudeSettings(options.cwd, updatedSkills, marketplaceName);
    writeJsonFile(resolve(options.cwd, "superman.lock.json"), nextLock);
    const count = Object.keys(snapshot.hashes).length;
    return { code: 0, stdout: `skills lock: pinned pocock ${options.pocockSha} (${count} files)\n`, stderr: "" };
  } catch (error) {
    if (error instanceof SkillsFailure) {
      return { code: error.code, stdout: "", stderr: `skills lock: ${error.message}\n` };
    }
    throw error;
  }
}

function reportLocalDrift(driftWarnings: string[], onDrift: SkillsConfig["onDrift"]): SkillsResult {
  if (!driftWarnings.length) return { code: 0, stdout: "skills verify: ok\n", stderr: "" };
  if (onDrift === "fail") {
    return { code: 1, stdout: "", stderr: `${driftWarnings.map((line) => `skills verify: ${line}`).join("\n")}\n` };
  }
  const lines = driftWarnings.map((line) => `skills verify: warning: ${line}`);
  lines.push(LOCAL_DRIFT_NOTE);
  return { code: 0, stdout: "", stderr: `${lines.join("\n")}\n` };
}

function collectRepoIntegrityIssues(
  cwd: string,
  config: SupermanConfig,
  lock: Lock,
  ciMode: boolean,
): { issues: string[]; marketplace: Marketplace | undefined } {
  const skills = config.skills as SkillsConfig;
  const marketplace = loadMarketplace(cwd);
  const catalogMissing =
    !marketplace && ciMode && skills.catalog.repo.toLowerCase() === config.forge.repo.toLowerCase();
  const issues = [
    ...collectLockIssues(lock, skills),
    ...(catalogMissing ? [".claude-plugin/marketplace.json is missing"] : []),
    ...(marketplace ? collectCatalogIssues(marketplace, skills, lock.pocock.sha) : []),
    ...collectCanonicalOverlayIssues(cwd, lock, skills.overlay),
  ];
  return { issues, marketplace };
}

export async function runSkillsVerify(options: SkillsVerifyOptions): Promise<SkillsResult> {
  try {
    const env = options.env ?? process.env;
    const ciMode = options.ci || env.CI === "true" || env.CI === "1";
    const { config, skills } = requireSkillsConfig(options.cwd);
    validateSkillList(skills.pocock, "skills.pocock");
    validateSkillList(skills.overlay, "skills.overlay");

    const lock = readExistingLock(options.cwd);
    if (!lock) return { code: ciMode ? 1 : 2, stdout: "", stderr: "skills verify: superman.lock.json not found\n" };

    const { issues, marketplace } = collectRepoIntegrityIssues(options.cwd, config, lock, ciMode);
    if (issues.length) {
      const prefix = ciMode ? "skills verify (ci): " : "skills verify: ";
      return { code: 1, stdout: "", stderr: `${issues.map((line) => `${prefix}${line}`).join("\n")}\n` };
    }
    if (ciMode) return { code: 0, stdout: "skills verify: ok (ci)\n", stderr: "" };

    const marketplaceName = marketplace?.name ?? defaultMarketplaceName(skills.catalog.repo);
    const driftWarnings = [
      ...collectPluginCacheDrift(lock, marketplaceName, env),
      ...collectCopyDirDrift(options.cwd, lock, skills),
    ];
    return reportLocalDrift(driftWarnings, skills.onDrift);
  } catch (error) {
    if (error instanceof SkillsFailure) {
      return { code: error.code, stdout: "", stderr: `skills verify: ${error.message}\n` };
    }
    throw error;
  }
}
