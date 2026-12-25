import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadConfigOrFail, type SkillsConfig, type SupermanConfig } from "./config.ts";
import { sortedRecord } from "./core/canonicalJson.ts";
import {
  type DirectoryRootState,
  inspectDirectoryRoot,
  inspectNestedDirectory,
  inspectOptionalRegularFile,
  type RegularFileState,
  walkRegularFiles,
} from "./core/fsSafe.ts";
import { isCommitSha, sha256Bytes } from "./core/hash.ts";
import { asObject } from "./core/json.ts";
import { type ExecHost, exec, hostRuntimeIdentity } from "./exec.ts";
import { parseLsTreeZ, type TreeEntry } from "./git.ts";
import {
  buildClaudeSettings,
  buildCodexConfigToml,
  buildCopilotSettings,
  buildOpenCodeConfig,
  type Harness,
  resolveOnDiskSkillsDir,
  validateCopilotMarketplace,
} from "./harness.ts";
import type { Lock } from "./lock.ts";
import {
  collectCanonicalOverlayIssues,
  collectCatalogIssues,
  collectCopyDirDrift,
  collectLockIssues,
  collectPluginCacheDrift,
  defaultMarketplaceName,
  FORBIDDEN_SKILL,
  isSafeRelativeSkillPath,
  loadMarketplace,
  type Marketplace,
  POCOCK_REPO,
  readExistingLock,
  readJsonObject,
  SkillsFailure,
  scanCanonicalOverlayTree,
  validateSkillsConfig,
} from "./skills-policy.ts";
import { RELEASE_VERSION } from "./version.ts";

const POCOCK_GIT_URL = "https://github.com/mattpocock/skills.git";
const GIT_TIMEOUT_MS = 30_000;
const ALLOWED_TREE_MODES = new Set(["100644", "100755"]);
const LOCAL_DRIFT_NOTE = "skills verify: note: local drift warning does not waive full pre-PR/CI gate G7";

type SkillsOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
};

export type SkillsSyncOptions = SkillsOptions & {
  copy: boolean;
  harness?: Harness;
  releaseRoot?: string;
  moduleUrl?: string;
};
export type SkillsLockOptions = SkillsOptions & { pocockSha: string };
export type SkillsVerifyOptions = SkillsOptions & { ci: boolean };
export type SkillsResult = { code: 0 | 1 | 2; stdout: string; stderr: string };

type GitContext = { cwd: string; env: Record<string, string | undefined>; host: ExecHost };
type UpstreamSnapshot = {
  files: Record<string, Buffer>;
  hashes: Record<string, string>;
  skillDirs: Map<string, string>;
};

function isCatalogRepository(config: SupermanConfig, skills: SkillsConfig): boolean {
  return skills.catalog.repo.toLowerCase() === config.forge.repo.toLowerCase();
}

function assertValidRoot(state: DirectoryRootState | RegularFileState): void {
  if (state.state === "invalid") throw new SkillsFailure(state.issue, 1);
}

async function runSkillsCommand(label: string, action: () => Promise<SkillsResult>): Promise<SkillsResult> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof SkillsFailure) {
      return { code: error.code, stdout: "", stderr: `${label}: ${error.message}\n` };
    }
    throw error;
  }
}

function writeTextFileIfChanged(path: string, next: string): void {
  if (existsSync(path) && readFileSync(path, "utf8") === next) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, next);
}

function writeJsonFileIfChanged(path: string, value: unknown): void {
  writeTextFileIfChanged(path, `${JSON.stringify(value, null, 2)}\n`);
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

function discoverUpstreamSkillDirs(entries: TreeEntry[], configured: string[]): Map<string, string> {
  const byName = new Map<string, string[]>();
  for (const entry of entries) {
    if (!isSafeRelativeSkillPath(entry.path) || !entry.path.endsWith("/SKILL.md")) continue;
    const dir = entry.path.slice(0, -"/SKILL.md".length);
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

function selectUpstreamPaths(entries: TreeEntry[], skillDirs: Map<string, string>): string[] {
  const selectedDirs = [...skillDirs.values()];
  const selectedPaths: string[] = [];
  for (const entry of entries) {
    if (!selectedDirs.some((dir) => entry.path.startsWith(`${dir}/`))) continue;
    if (entry.path.split("/").includes(FORBIDDEN_SKILL)) {
      throw new SkillsFailure(`upstream Pocock skill tree must not include ${FORBIDDEN_SKILL}: ${entry.path}`, 1);
    }
    if (!isSafeRelativeSkillPath(entry.path)) {
      throw new SkillsFailure(`invalid upstream Pocock file path: ${entry.path}`, 1);
    }
    if (!ALLOWED_TREE_MODES.has(entry.mode)) {
      throw new SkillsFailure(`upstream Pocock file has non-regular mode ${entry.mode}: ${entry.path}`, 1);
    }
    selectedPaths.push(entry.path);
  }
  return selectedPaths.sort();
}

async function fetchUpstreamPocock(
  sha: string,
  configured: string[],
  env: Record<string, string | undefined>,
  host: ExecHost,
): Promise<UpstreamSnapshot> {
  const temp = mkdtempSync(join(tmpdir(), "superman-pocock-"));
  const git: GitContext = { cwd: temp, env: { ...env, GIT_TERMINAL_PROMPT: "0" }, host };
  try {
    await runGit(["init", "-q"], git, "cannot initialize temporary git directory");
    await runGit(["fetch", "--depth", "1", POCOCK_GIT_URL, sha], git, `cannot fetch ${POCOCK_REPO} at ${sha}`);
    const rawTree = await runGit(["ls-tree", "-r", "-z", sha, "--", "skills"], git, `cannot read tree for ${sha}`);
    const entries = parseLsTreeZ(rawTree);
    if (!entries) throw new SkillsFailure("malformed git ls-tree output", 2);
    const skillDirs = discoverUpstreamSkillDirs(entries, configured);
    const selectedPaths = selectUpstreamPaths(entries, skillDirs);
    await runGit(
      ["-c", "core.symlinks=false", "-c", "core.autocrlf=false", "checkout", sha, "--", ...selectedPaths],
      git,
      `cannot checkout skills at ${sha}`,
    );
    const files: Record<string, Buffer> = {};
    const hashes: Record<string, string> = {};
    for (const path of selectedPaths) {
      const content = readFileSync(join(temp, path));
      files[path] = content;
      hashes[path] = sha256Bytes(content);
    }
    return { files, hashes: sortedRecord(hashes), skillDirs };
  } finally {
    rmSync(temp, { recursive: true });
  }
}

type BufferedOverlayCopy = {
  names: string[];
  files: Record<string, Buffer>;
  lockHashes: Record<string, string>;
};

type HarnessSyncPlan = {
  write?: { path: string; content: string };
  overlayCopy?: BufferedOverlayCopy;
};

function bufferOverlayCopy(skillsDir: string, names: readonly string[]): BufferedOverlayCopy {
  const files: Record<string, Buffer> = {};
  const lockHashes: Record<string, string> = {};
  for (const name of names) {
    const walked = walkRegularFiles(join(skillsDir, name), name);
    if (walked.issues.length) throw new SkillsFailure(walked.issues.join("\n"), 1);
    for (const rel of walked.files) {
      const bytes = readFileSync(join(skillsDir, rel));
      files[rel] = bytes;
      lockHashes[`skills/${rel}`] = sha256Bytes(bytes);
    }
  }
  return { names: [...names], files, lockHashes: sortedRecord(lockHashes) };
}

function prepareOpenCodeSyncPlan(options: SkillsSyncOptions, skills: SkillsConfig): HarnessSyncPlan {
  const required = [...skills.overlay];
  const skillsDir = resolveOnDiskSkillsDir({
    releaseRoot: options.releaseRoot,
    baseCwd: options.cwd,
    moduleUrl: options.moduleUrl,
    runtime: hostRuntimeIdentity(options.host),
    requiredSkills: required,
  });
  if (options.copy) {
    return { overlayCopy: bufferOverlayCopy(skillsDir, required) };
  }
  const jsoncState = inspectOptionalRegularFile(resolve(options.cwd, "opencode.jsonc"), "opencode.jsonc");
  if (jsoncState.state !== "missing") {
    throw new SkillsFailure(
      jsoncState.state === "invalid"
        ? jsoncState.issue
        : "opencode.jsonc exists; migrate to JSON opencode.json before running skills sync",
      1,
    );
  }
  const configPath = resolve(options.cwd, "opencode.json");
  const fileState = inspectOptionalRegularFile(configPath, "opencode.json");
  assertValidRoot(fileState);
  const existing = fileState.state === "file" ? readJsonObject(configPath, "opencode.json") : {};
  const nextConfig = buildOpenCodeConfig(existing, skillsDir);
  return { write: { path: configPath, content: `${JSON.stringify(nextConfig, null, 2)}\n` } };
}

function prepareHarnessSyncPlan(
  options: SkillsSyncOptions,
  skills: SkillsConfig,
  marketplaceName: string,
): HarnessSyncPlan {
  const harness = options.harness ?? "claude";
  if (harness === "claude") {
    const settings = buildClaudeSettings(options.cwd, skills, marketplaceName);
    return {
      write: {
        path: resolve(options.cwd, ".claude", "settings.json"),
        content: `${JSON.stringify(settings, null, 2)}\n`,
      },
    };
  }
  if (harness === "copilot") {
    const settings = buildCopilotSettings(options.cwd, skills, marketplaceName);
    return {
      write: {
        path: resolve(options.cwd, ".github", "copilot", "settings.json"),
        content: `${JSON.stringify(settings, null, 2)}\n`,
      },
    };
  }
  if (harness === "codex") {
    assertValidRoot(inspectDirectoryRoot(resolve(options.cwd, ".codex"), ".codex"));
    const configPath = resolve(options.cwd, ".codex", "config.toml");
    const fileState = inspectOptionalRegularFile(configPath, ".codex/config.toml");
    assertValidRoot(fileState);
    const existingText = fileState.state === "file" ? readFileSync(configPath, "utf8") : undefined;
    const content = buildCodexConfigToml(existingText, { marketplaceName, catalogRepo: skills.catalog.repo });
    return { write: { path: configPath, content } };
  }
  return prepareOpenCodeSyncPlan(options, skills);
}

function writeBufferedOverlaySkills(targetRoot: string, overlayCopy: BufferedOverlayCopy): void {
  for (const name of overlayCopy.names) {
    rmSync(join(targetRoot, name), { recursive: true, force: true });
  }
  for (const [rel, content] of Object.entries(overlayCopy.files)) {
    const destFile = join(targetRoot, rel);
    mkdirSync(dirname(destFile), { recursive: true });
    writeFileSync(destFile, content);
  }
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
  overlayCopyHashes?: Record<string, string>;
};

function buildUpdatedLock(input: LockBuildInput): Lock {
  const scanned = scanCanonicalOverlayTree(input.cwd, input.skills.overlay, false);
  if (scanned.issues.length) throw new SkillsFailure(scanned.issues.join("\n"), 1);
  const overlayFiles = scanned.present ? scanned.hashes : input.overlayCopyHashes;
  const overlay = overlayFiles
    ? {
        repo: input.existing?.overlay.repo ?? input.skills.catalog.repo,
        version: input.existing?.overlay.version ?? RELEASE_VERSION,
        files: overlayFiles,
      }
    : (input.existing?.overlay ?? { repo: input.skills.catalog.repo, version: RELEASE_VERSION, files: {} });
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

type PreparedSkills = {
  skills: SkillsConfig;
  marketplace: Marketplace | undefined;
  marketplaceName: string;
  existingLock: Lock | undefined;
  snapshot: UpstreamSnapshot;
};

async function prepareSkillsOutputs(
  options: SkillsOptions,
  targetSha: string | undefined,
  extraPrecheck?: () => void,
): Promise<PreparedSkills> {
  if (!options.host) throw new SkillsFailure("no exec host", 2);
  const env = options.env ?? process.env;
  const { config, skills } = requireSkillsConfig(options.cwd);
  validateSkillsConfig(skills);
  extraPrecheck?.();
  const marketplace = loadMarketplace(options.cwd);
  if (isCatalogRepository(config, skills) && !marketplace) {
    throw new SkillsFailure(".claude-plugin/marketplace.json is missing", 1);
  }
  const existingLock = readExistingLock(options.cwd);
  const sha = targetSha ?? skills.catalog.pocockSha;
  const snapshot = await fetchUpstreamPocock(sha, skills.pocock, env, options.host);
  const effectiveSkills: SkillsConfig = targetSha
    ? { ...skills, catalog: { ...skills.catalog, pocockSha: sha } }
    : skills;
  const marketplaceName = marketplace?.name ?? defaultMarketplaceName(effectiveSkills.catalog.repo);
  return { skills: effectiveSkills, marketplace, marketplaceName, existingLock, snapshot };
}

function collectCopilotCatalogIssues(
  cwd: string,
  marketplaceName: string,
  expectedVersion: string,
  expectedVersionSource: string,
): string[] {
  const dirState = inspectNestedDirectory(cwd, [".github", "plugin"]);
  if (dirState.state === "invalid") return [dirState.issue];
  const catalogPath = resolve(cwd, ".github", "plugin", "marketplace.json");
  const fileState = inspectOptionalRegularFile(catalogPath, ".github/plugin/marketplace.json");
  if (fileState.state === "missing") return [];
  if (fileState.state === "invalid") return [fileState.issue];
  const raw = readJsonObject(catalogPath, ".github/plugin/marketplace.json");
  return validateCopilotMarketplace(raw, {
    expectedName: marketplaceName,
    expectedSource: "./",
    expectedVersion,
    expectedVersionSource,
  });
}

function collectSettingsPathIssues(cwd: string, dirSegments: readonly string[]): string[] {
  const dirState = inspectNestedDirectory(cwd, dirSegments);
  if (dirState.state === "invalid") return [dirState.issue];
  const settingsLabel = `${dirSegments.join("/")}/settings.json`;
  const fileState = inspectOptionalRegularFile(resolve(cwd, ...dirSegments, "settings.json"), settingsLabel);
  return fileState.state === "invalid" ? [fileState.issue] : [];
}

export async function runSkillsSync(options: SkillsSyncOptions): Promise<SkillsResult> {
  return runSkillsCommand("skills sync", async () => {
    const prepared = await prepareSkillsOutputs(options, undefined, () => {
      assertValidRoot(inspectNestedDirectory(options.cwd, [".agents", "skills"]));
    });
    const catalogIssues = [
      ...(prepared.marketplace
        ? collectCatalogIssues(
            prepared.marketplace,
            prepared.skills,
            prepared.skills.catalog.pocockSha,
            prepared.snapshot.skillDirs,
          )
        : []),
      ...collectCopilotCatalogIssues(
        options.cwd,
        prepared.marketplaceName,
        prepared.existingLock?.overlay.version ?? RELEASE_VERSION,
        prepared.existingLock ? "superman.lock.json" : "release version",
      ),
    ];
    if (catalogIssues.length) {
      return { code: 1, stdout: "", stderr: `${catalogIssues.map((line) => `skills sync: ${line}`).join("\n")}\n` };
    }
    const plan = prepareHarnessSyncPlan(options, prepared.skills, prepared.marketplaceName);
    const nextLock = buildUpdatedLock({
      cwd: options.cwd,
      skills: prepared.skills,
      sha: prepared.skills.catalog.pocockSha,
      pocockHashes: prepared.snapshot.hashes,
      existing: prepared.existingLock,
      overlayCopyHashes: plan.overlayCopy?.lockHashes,
    });
    if (plan.write) writeTextFileIfChanged(plan.write.path, plan.write.content);
    writeJsonFileIfChanged(resolve(options.cwd, "superman.lock.json"), nextLock);
    if (options.copy) {
      copySkillsTree(options.cwd, prepared.skills, prepared.snapshot);
      if (plan.overlayCopy) {
        writeBufferedOverlaySkills(resolve(options.cwd, ".agents", "skills"), plan.overlayCopy);
      }
    }
    const count = Object.keys(prepared.snapshot.hashes).length;
    return {
      code: 0,
      stdout: `skills sync: locked ${prepared.skills.pocock.length} pocock skills (${count} files) at ${prepared.skills.catalog.pocockSha}\n`,
      stderr: "",
    };
  });
}

export async function runSkillsLock(options: SkillsLockOptions): Promise<SkillsResult> {
  return runSkillsCommand("skills lock", async () => {
    if (!isCommitSha(options.pocockSha)) {
      throw new SkillsFailure("--pocock must be a 40-character lowercase hex commit SHA", 2);
    }
    const prepared = await prepareSkillsOutputs(options, options.pocockSha);

    const nextLock = buildUpdatedLock({
      cwd: options.cwd,
      skills: prepared.skills,
      sha: options.pocockSha,
      pocockHashes: prepared.snapshot.hashes,
      existing: prepared.existingLock,
    });
    const nextSettings = buildClaudeSettings(options.cwd, prepared.skills, prepared.marketplaceName);
    const configPath = resolve(options.cwd, "superman.config.json");
    const rawConfig = readJsonObject(configPath, "superman.config.json");
    const rawSkills = { ...(rawConfig.skills as Record<string, unknown>) };
    const rawCatalog = { ...(rawSkills.catalog as Record<string, unknown>) };
    rawCatalog.pocockSha = options.pocockSha;
    rawSkills.catalog = rawCatalog;
    rawConfig.skills = rawSkills;

    const nextCatalog = prepared.marketplace
      ? buildUpdatedCatalog(prepared.marketplace, prepared.skills, options.pocockSha, prepared.snapshot)
      : undefined;

    writeJsonFileIfChanged(configPath, rawConfig);
    if (nextCatalog) writeJsonFileIfChanged(resolve(options.cwd, ".claude-plugin", "marketplace.json"), nextCatalog);
    writeJsonFileIfChanged(resolve(options.cwd, ".claude", "settings.json"), nextSettings);
    writeJsonFileIfChanged(resolve(options.cwd, "superman.lock.json"), nextLock);
    const count = Object.keys(prepared.snapshot.hashes).length;
    return { code: 0, stdout: `skills lock: pinned pocock ${options.pocockSha} (${count} files)\n`, stderr: "" };
  });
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
  const marketplaceName = marketplace?.name ?? defaultMarketplaceName(skills.catalog.repo);
  const isCatalogRepo = isCatalogRepository(config, skills);
  const catalogMissing = !marketplace && isCatalogRepo;
  const copyRootState = inspectNestedDirectory(cwd, [".agents", "skills"]);
  const issues = [
    ...lockCheck.issues,
    ...(catalogMissing ? [".claude-plugin/marketplace.json is missing"] : []),
    ...(marketplace ? collectCatalogIssues(marketplace, skills, lock.pocock.sha, lockCheck.lockedPocockDirs) : []),
    ...collectCopilotCatalogIssues(cwd, marketplaceName, lock.overlay.version, "superman.lock.json"),
    ...collectCanonicalOverlayIssues(cwd, lock, skills.overlay, isCatalogRepo),
    ...(copyRootState.state === "invalid" ? [copyRootState.issue] : []),
    ...collectSettingsPathIssues(cwd, [".claude"]),
    ...collectSettingsPathIssues(cwd, [".github", "copilot"]),
  ];
  return { issues, marketplace, lockedPocockDirs: lockCheck.lockedPocockDirs };
}

export async function runSkillsVerify(options: SkillsVerifyOptions): Promise<SkillsResult> {
  return runSkillsCommand("skills verify", async () => {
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
  });
}
