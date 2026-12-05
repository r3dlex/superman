// `superman skills sync [--copy] | lock --pocock <sha> | verify [--ci]`
// (spec §5.2, §5.3, §5.6, §12.1). Orchestrates upstream fetch, settings/lock
// writes, copy fallback, and local/CI verification while delegating policy and
// drift checks to `src/skills-policy.ts`.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadConfigOrFail, type SkillsConfig, type SupermanConfig } from "./config.ts";
import { type ExecHost, exec } from "./exec.ts";
import { asObject } from "./json.ts";
import type { Lock } from "./lock.ts";
import {
  collectCanonicalOverlayIssues,
  collectCatalogIssues,
  collectCopyDirDrift,
  collectLockIssues,
  collectPluginCacheDrift,
  defaultMarketplaceName,
  inspectDirectoryRoot,
  loadMarketplace,
  type Marketplace,
  POCOCK_REPO,
  readExistingLock,
  readJsonObject,
  SkillsFailure,
  scanCanonicalOverlayTree,
  sha256Bytes,
  sortedRecord,
  validateSkillsConfig,
} from "./skills-policy.ts";

const POCOCK_GIT_URL = "https://github.com/mattpocock/skills.git";
const SHA_PATTERN = /^[a-f0-9]{40}$/u;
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

type GitContext = { cwd: string; env: Record<string, string | undefined>; host: ExecHost };
type UpstreamSnapshot = {
  files: Record<string, string>;
  hashes: Record<string, string>;
  skillDirs: Map<string, string>;
};

function writeJsonFileIfChanged(path: string, value: unknown): void {
  const next = `${JSON.stringify(value, null, 2)}\n`;
  if (existsSync(path) && readFileSync(path, "utf8") === next) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, next);
}

function requireSkillsConfig(cwd: string): { config: SupermanConfig; skills: SkillsConfig } {
  const loaded = loadConfigOrFail(cwd);
  if (!loaded.ok) throw new SkillsFailure(loaded.failure.stderr.trimEnd(), 2);
  if (!loaded.config.skills) throw new SkillsFailure("superman.config.json has no skills configuration", 2);
  return { config: loaded.config, skills: loaded.config.skills };
}

async function runGit(args: readonly string[], context: GitContext, message: string): Promise<string> {
  const result = await exec(
    ["git", ...args],
    { cwd: context.cwd, env: context.env, timeoutMs: GIT_TIMEOUT_MS },
    context.host,
  );
  if (result.error || result.status !== 0) throw new SkillsFailure(message, 2);
  return result.stdout;
}

function discoverUpstreamSkillDirs(treePaths: string[], configured: string[]): Map<string, string> {
  const byName = new Map<string, string[]>();
  for (const path of treePaths) {
    if (!path.startsWith("skills/") || !path.endsWith("/SKILL.md")) continue;
    const dir = path.slice(0, -"/SKILL.md".length);
    const name = dir.split("/").at(-1) as string;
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
    ).split(/\r?\n/u);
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
    rmSync(temp, { recursive: true });
  }
}

function buildClaudeSettings(cwd: string, skills: SkillsConfig, marketplaceName: string): Record<string, unknown> {
  const settingsPath = resolve(cwd, ".claude", "settings.json");
  const existing = existsSync(settingsPath) ? readJsonObject(settingsPath, ".claude/settings.json") : {};
  const marketplaces = { ...(asObject(existing.extraKnownMarketplaces) ?? {}) };
  marketplaces[marketplaceName] = { source: { source: "github", repo: skills.catalog.repo } };
  const enabledPlugins = { ...(asObject(existing.enabledPlugins) ?? {}) };
  enabledPlugins[`pocock@${marketplaceName}`] = true;
  enabledPlugins[`superman@${marketplaceName}`] = true;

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
  return updated;
}

function copySkillsTree(cwd: string, skills: SkillsConfig, snapshot: UpstreamSnapshot): void {
  const targetRoot = resolve(cwd, ".agents", "skills");
  mkdirSync(targetRoot, { recursive: true });
  const allowedNames = new Set([...skills.pocock, ...skills.overlay]);
  for (const entry of readdirSync(targetRoot, { withFileTypes: true })) {
    if (!allowedNames.has(entry.name)) {
      rmSync(join(targetRoot, entry.name), { recursive: true });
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
  const scanned = scanCanonicalOverlayTree(input.cwd, input.skills.overlay, false);
  if (scanned.issues.length) throw new SkillsFailure(scanned.issues.join("\n"), 1);
  const overlay = scanned.present
    ? {
        repo: input.existing?.overlay.repo ?? input.skills.catalog.repo,
        version: input.existing?.overlay.version ?? "0.0.0",
        files: scanned.hashes,
      }
    : (input.existing?.overlay ?? { repo: input.skills.catalog.repo, version: "0.0.0", files: {} });
  return {
    version: 1,
    pocock: { repo: POCOCK_REPO, sha: input.sha, files: input.pocockHashes },
    overlay,
    tools: input.existing ? { ...input.existing.tools } : {},
  };
}

function buildUpdatedCatalog(
  marketplace: Marketplace,
  skills: SkillsConfig,
  pocockSha: string,
  snapshot: UpstreamSnapshot,
): Record<string, unknown> {
  const pocockEntries = marketplace.plugins.filter((plugin) => plugin.name === "pocock");
  if (pocockEntries.length !== 1) {
    throw new SkillsFailure(".claude-plugin/marketplace.json must have exactly one pocock plugin entry", 1);
  }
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
  return { ...marketplace.raw, plugins: updatedPlugins };
}

export async function runSkillsSync(options: SkillsSyncOptions): Promise<SkillsResult> {
  try {
    if (!options.host) return { code: 2, stdout: "", stderr: "skills sync: no exec host\n" };
    const env = options.env ?? process.env;
    const { skills } = requireSkillsConfig(options.cwd);
    validateSkillsConfig(skills);
    const copyRootState = inspectDirectoryRoot(resolve(options.cwd, ".agents", "skills"), ".agents/skills");
    if (copyRootState.state === "invalid") throw new SkillsFailure(copyRootState.issue, 1);
    const marketplace = loadMarketplace(options.cwd);
    const existingLock = readExistingLock(options.cwd);
    const snapshot = await fetchUpstreamPocock(skills.catalog.pocockSha, skills.pocock, env, options.host);
    if (marketplace) {
      const catalogIssues = collectCatalogIssues(marketplace, skills, skills.catalog.pocockSha, snapshot.skillDirs);
      if (catalogIssues.length) {
        return { code: 1, stdout: "", stderr: `${catalogIssues.map((line) => `skills sync: ${line}`).join("\n")}\n` };
      }
    }
    const marketplaceName = marketplace?.name ?? defaultMarketplaceName(skills.catalog.repo);
    const nextLock = buildUpdatedLock({
      cwd: options.cwd,
      skills,
      sha: skills.catalog.pocockSha,
      pocockHashes: snapshot.hashes,
      existing: existingLock,
    });
    const nextSettings = buildClaudeSettings(options.cwd, skills, marketplaceName);
    writeJsonFileIfChanged(resolve(options.cwd, ".claude", "settings.json"), nextSettings);
    writeJsonFileIfChanged(resolve(options.cwd, "superman.lock.json"), nextLock);
    if (options.copy) copySkillsTree(options.cwd, skills, snapshot);
    const count = Object.keys(snapshot.hashes).length;
    return {
      code: 0,
      stdout: `skills sync: locked ${skills.pocock.length} pocock skills (${count} files) at ${skills.catalog.pocockSha}\n`,
      stderr: "",
    };
  } catch (error) {
    if (error instanceof SkillsFailure) {
      return { code: error.code, stdout: "", stderr: `skills sync: ${error.message}\n` };
    }
    throw error;
  }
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
    validateSkillsConfig(skills);
    const existingLock = readExistingLock(options.cwd);
    const marketplace = loadMarketplace(options.cwd);
    const snapshot = await fetchUpstreamPocock(options.pocockSha, skills.pocock, env, options.host);

    // Prepare every output in memory before writing so failures never leave partial state.
    const configPath = resolve(options.cwd, "superman.config.json");
    const rawConfig = readJsonObject(configPath, "superman.config.json");
    const rawSkills = { ...(asObject(rawConfig.skills) ?? {}) };
    const rawCatalog = { ...(asObject(rawSkills.catalog) ?? {}) };
    rawCatalog.pocockSha = options.pocockSha;
    rawSkills.catalog = rawCatalog;
    rawConfig.skills = rawSkills;

    const nextCatalog = marketplace ? buildUpdatedCatalog(marketplace, skills, options.pocockSha, snapshot) : undefined;
    const updatedSkills: SkillsConfig = { ...skills, catalog: { ...skills.catalog, pocockSha: options.pocockSha } };
    const marketplaceName = marketplace?.name ?? defaultMarketplaceName(skills.catalog.repo);
    const nextLock = buildUpdatedLock({
      cwd: options.cwd,
      skills: updatedSkills,
      sha: options.pocockSha,
      pocockHashes: snapshot.hashes,
      existing: existingLock,
    });
    const nextSettings = buildClaudeSettings(options.cwd, updatedSkills, marketplaceName);

    writeJsonFileIfChanged(configPath, rawConfig);
    if (nextCatalog) writeJsonFileIfChanged(resolve(options.cwd, ".claude-plugin", "marketplace.json"), nextCatalog);
    writeJsonFileIfChanged(resolve(options.cwd, ".claude", "settings.json"), nextSettings);
    writeJsonFileIfChanged(resolve(options.cwd, "superman.lock.json"), nextLock);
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
  skills: SkillsConfig,
  lock: Lock,
): { issues: string[]; marketplace: Marketplace | undefined; lockedPocockDirs: Map<string, string> } {
  const lockCheck = collectLockIssues(lock, skills);
  const marketplace = loadMarketplace(cwd);
  const isCatalogRepo = skills.catalog.repo.toLowerCase() === config.forge.repo.toLowerCase();
  const catalogMissing = !marketplace && isCatalogRepo;
  const copyRootState = inspectDirectoryRoot(resolve(cwd, ".agents", "skills"), ".agents/skills");
  const issues = [
    ...lockCheck.issues,
    ...(catalogMissing ? [".claude-plugin/marketplace.json is missing"] : []),
    ...(marketplace ? collectCatalogIssues(marketplace, skills, lock.pocock.sha, lockCheck.lockedPocockDirs) : []),
    ...collectCanonicalOverlayIssues(cwd, lock, skills.overlay, isCatalogRepo),
    ...(copyRootState.state === "invalid" ? [copyRootState.issue] : []),
  ];
  return { issues, marketplace, lockedPocockDirs: lockCheck.lockedPocockDirs };
}

export async function runSkillsVerify(options: SkillsVerifyOptions): Promise<SkillsResult> {
  try {
    const env = options.env ?? process.env;
    const ciMode = options.ci || env.CI === "true" || env.CI === "1";
    const { config, skills } = requireSkillsConfig(options.cwd);
    validateSkillsConfig(skills);

    const lock = readExistingLock(options.cwd);
    if (!lock) return { code: ciMode ? 1 : 2, stdout: "", stderr: "skills verify: superman.lock.json not found\n" };

    const { issues, marketplace, lockedPocockDirs } = collectRepoIntegrityIssues(options.cwd, config, skills, lock);
    if (issues.length) {
      const prefix = ciMode ? "skills verify (ci): " : "skills verify: ";
      return { code: 1, stdout: "", stderr: `${issues.map((line) => `${prefix}${line}`).join("\n")}\n` };
    }
    if (ciMode) return { code: 0, stdout: "skills verify: ok (ci)\n", stderr: "" };

    const marketplaceName = marketplace?.name ?? defaultMarketplaceName(skills.catalog.repo);
    const driftWarnings = [
      ...collectPluginCacheDrift(lock, marketplaceName, env),
      ...collectCopyDirDrift(options.cwd, lock, skills, lockedPocockDirs),
    ];
    return reportLocalDrift(driftWarnings, skills.onDrift);
  } catch (error) {
    if (error instanceof SkillsFailure) {
      return { code: error.code, stdout: "", stderr: `skills verify: ${error.message}\n` };
    }
    throw error;
  }
}
