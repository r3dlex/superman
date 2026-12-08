// Policy, catalog, lock, canonical overlay-tree, and local drift checks for
// `superman skills` (spec §5.2, §5.3, §5.6, §12.1).
import { createHash } from "node:crypto";
import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { SkillsConfig } from "./config.ts";
import { asObject, text } from "./json.ts";
import { formatLockError, type Lock, loadLock } from "./lock.ts";

export type { SkillsConfig };

export const FORBIDDEN_SKILL = "implement-spec";
export const POCOCK_REPO = "mattpocock/skills";
const SKILL_NAME_PATTERN = /^[A-Za-z0-9._-]+$/u;
const SHA256_DIGEST = /^sha256-[a-f0-9]{64}$/u;

export function isCommitSha(value: string): boolean {
  return /^[a-f0-9]{40}$/u.test(value);
}

export class SkillsFailure extends Error {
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

export type Marketplace = {
  name: string;
  plugins: MarketplacePlugin[];
  raw: Record<string, unknown>;
};

export type DirectoryRootState = { state: "missing" } | { state: "directory" } | { state: "invalid"; issue: string };
export type RegularFileState = { state: "missing" } | { state: "file" } | { state: "invalid"; issue: string };

export function sha256Bytes(bytes: Buffer | string): string {
  return `sha256-${createHash("sha256").update(bytes).digest("hex")}`;
}

function sha256RegularFile(path: string): string | undefined {
  try {
    if (!lstatSync(path).isFile()) return undefined;
    return sha256Bytes(readFileSync(path));
  } catch {
    // Missing or unreadable files are reported by callers as drift or hash failures.
  }
  return undefined;
}

export function sortedRecord(entries: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of Object.keys(entries).sort()) {
    result[key] = entries[key] as string;
  }
  return result;
}

export function homeDir(env: Record<string, string | undefined>, getHome: () => string = homedir): string {
  if (env.HOME) return env.HOME;
  if (env.USERPROFILE) return env.USERPROFILE;
  try {
    return getHome();
  } catch {
    return "";
  }
}

export function resolveClaudeConfigDir(
  env: Record<string, string | undefined>,
  getHome: () => string = homedir,
): string | undefined {
  if (env.CLAUDE_CONFIG_DIR) return env.CLAUDE_CONFIG_DIR;
  const home = homeDir(env, getHome);
  return home ? join(home, ".claude") : undefined;
}

export function normalizePocockUrl(url: string): string {
  return url
    .trim()
    .toLowerCase()
    .replace(/^https:\/\/github\.com\//u, "")
    .replace(/\.git$/u, "");
}

export function defaultMarketplaceName(repo: string): string {
  return repo.split("/")[1] || "superman";
}

export function validateSkillList(names: string[], label: string): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (name === FORBIDDEN_SKILL) throw new SkillsFailure(`${FORBIDDEN_SKILL} is forbidden by spec §5.6`, 1);
    if (!SKILL_NAME_PATTERN.test(name) || name === "." || name === "..") {
      throw new SkillsFailure(`invalid skill name in ${label}: ${name}`, 2);
    }
    if (seen.has(name)) throw new SkillsFailure(`duplicate skill in ${label}: ${name}`, 1);
    seen.add(name);
  }
}

export function validateSkillsConfig(skills: SkillsConfig): void {
  validateSkillList(skills.pocock, "skills.pocock");
  validateSkillList(skills.overlay, "skills.overlay");
  const pocockSet = new Set(skills.pocock);
  for (const name of skills.overlay) {
    if (pocockSet.has(name)) {
      throw new SkillsFailure(`skill appears in both skills.pocock and skills.overlay: ${name}`, 1);
    }
  }
}

function inspectPathState(
  path: string,
  label: string,
  expected: "directory" | "file",
): { state: "missing" } | { state: "ok" } | { state: "invalid"; issue: string } {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
    throw error;
  }
  if (stat.isSymbolicLink()) return { state: "invalid", issue: `symlink is not allowed at ${label}` };
  if (expected === "directory" && !stat.isDirectory())
    return { state: "invalid", issue: `${label} is not a directory` };
  if (expected === "file" && !stat.isFile()) return { state: "invalid", issue: `${label} is not a regular file` };
  return { state: "ok" };
}

export function inspectDirectoryRoot(root: string, label: string): DirectoryRootState {
  const checked = inspectPathState(root, label, "directory");
  return checked.state === "ok" ? { state: "directory" } : checked;
}

export function inspectNestedDirectory(cwd: string, segments: readonly string[]): DirectoryRootState {
  let current = resolve(cwd);
  let label = "";
  for (const segment of segments) {
    current = join(current, segment);
    label = label ? `${label}/${segment}` : segment;
    const state = inspectDirectoryRoot(current, label);
    if (state.state !== "directory") return state;
  }
  return { state: "directory" };
}

export function inspectOptionalRegularFile(path: string, label: string): RegularFileState {
  const checked = inspectPathState(path, label, "file");
  return checked.state === "ok" ? { state: "file" } : checked;
}

export function readJsonObject(path: string, label: string): Record<string, unknown> {
  let rawText: string;
  try {
    rawText = readFileSync(path, "utf8");
  } catch {
    throw new SkillsFailure(`cannot read ${label}`, 2);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new SkillsFailure(`${label} is invalid JSON`, 2);
  }
  const object = asObject(parsed);
  if (!object) throw new SkillsFailure(`${label} must be a JSON object`, 2);
  return object;
}

export function loadMarketplace(cwd: string): Marketplace | undefined {
  const dirState = inspectDirectoryRoot(resolve(cwd, ".claude-plugin"), ".claude-plugin");
  if (dirState.state === "invalid") throw new SkillsFailure(dirState.issue, 1);
  const path = resolve(cwd, ".claude-plugin", "marketplace.json");
  const fileState = inspectOptionalRegularFile(path, ".claude-plugin/marketplace.json");
  if (fileState.state === "missing") return undefined;
  if (fileState.state === "invalid") throw new SkillsFailure(fileState.issue, 1);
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

export function readExistingLock(cwd: string): Lock | undefined {
  if (!existsSync(resolve(cwd, "superman.lock.json"))) return undefined;
  const { lock, errors } = loadLock(cwd);
  if (errors.length) {
    throw new SkillsFailure(errors.map(formatLockError).join("\n"), 2);
  }
  return lock;
}

export function isSafeRelativeSkillPath(path: string): boolean {
  if (!path.startsWith("skills/") || path.includes("\\")) return false;
  const parts = path.split("/");
  return parts.length >= 3 && parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

function parseCatalogSkillEntry(entry: string): { path: string; name: string } | undefined {
  if (!entry.startsWith("./") || entry.includes("\\")) return undefined;
  const parts = entry.slice(2).split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return undefined;
  return { path: `skills/${parts.join("/")}`, name: parts.at(-1) as string };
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

function diffCatalogSkillMap(
  declared: Map<string, string>,
  configured: string[],
  expectedDirs?: Map<string, string>,
): string[] {
  const issues: string[] = [];
  const configuredSet = new Set(configured);
  for (const name of configuredSet) {
    const catalogDir = declared.get(name);
    if (!catalogDir) {
      issues.push(`marketplace.json pocock is missing configured skill: ${name}`);
      continue;
    }
    const expectedDir = expectedDirs?.get(name);
    if (expectedDir && catalogDir !== expectedDir) {
      issues.push(`marketplace.json pocock path ${catalogDir} disagrees with ${expectedDir}`);
    }
  }
  for (const name of declared.keys()) {
    if (!configuredSet.has(name)) issues.push(`marketplace.json pocock includes unconfigured skill: ${name}`);
  }
  return issues;
}

function collectCatalogSkillListIssues(
  rawSkills: unknown,
  configured: string[],
  expectedDirs?: Map<string, string>,
): string[] {
  if (!Array.isArray(rawSkills)) return ["marketplace.json pocock entry must declare an explicit skills array"];
  const issues: string[] = [];
  const declared = new Map<string, string>();
  for (const rawPath of rawSkills) {
    const parsed = typeof rawPath === "string" ? parseCatalogSkillEntry(rawPath) : undefined;
    if (!parsed) {
      issues.push(`marketplace.json pocock has invalid skill path: ${String(rawPath)}`);
      continue;
    }
    if (parsed.path.split("/").includes(FORBIDDEN_SKILL)) {
      issues.push(`marketplace.json must not include ${FORBIDDEN_SKILL}`);
      continue;
    }
    if (declared.has(parsed.name)) issues.push(`marketplace.json pocock lists duplicate skill: ${parsed.name}`);
    declared.set(parsed.name, parsed.path);
  }
  return [...issues, ...diffCatalogSkillMap(declared, configured, expectedDirs)];
}

export function collectCatalogIssues(
  marketplace: Marketplace,
  skills: SkillsConfig,
  expectedSha: string,
  expectedDirs?: Map<string, string>,
): string[] {
  const issues: string[] = [];
  for (const plugin of marketplace.plugins) {
    if (plugin.name === "pocock" || !Array.isArray(plugin.skills)) continue;
    for (const raw of plugin.skills) {
      if (typeof raw === "string" && raw.split("/").includes(FORBIDDEN_SKILL)) {
        issues.push(`marketplace.json plugin ${plugin.name} must not include ${FORBIDDEN_SKILL}`);
      }
    }
  }
  const pocockEntries = marketplace.plugins.filter((plugin) => plugin.name === "pocock");
  if (pocockEntries.length === 0) return [...issues, "marketplace.json is missing the pocock plugin entry"];
  if (pocockEntries.length > 1) return [...issues, "marketplace.json has duplicate pocock plugin entries"];
  const pocock = pocockEntries[0] as MarketplacePlugin;
  return [
    ...issues,
    ...collectCatalogSourceIssues(pocock, expectedSha),
    ...collectCatalogSkillListIssues(pocock.skills, skills.pocock, expectedDirs),
  ];
}

function validateLockedEntries(
  files: Record<string, string>,
  kind: "pocock" | "overlay",
  forbiddenMessage: string,
): { validPaths: string[]; issues: string[] } {
  const validPaths: string[] = [];
  const issues: string[] = [];
  for (const [path, digest] of Object.entries(files)) {
    if (path.split("/").includes(FORBIDDEN_SKILL)) {
      issues.push(forbiddenMessage);
      continue;
    }
    if (!isSafeRelativeSkillPath(path)) {
      issues.push(`superman.lock.json has invalid ${kind} file path: ${path}`);
      continue;
    }
    if (!SHA256_DIGEST.test(digest)) issues.push(`superman.lock.json has invalid digest for ${path}`);
    validPaths.push(path);
  }
  return { validPaths, issues };
}

function recordLockedSkillDoc(
  path: string,
  configured: Set<string>,
  skillDirs: Map<string, string>,
  issues: string[],
): void {
  if (!path.endsWith("/SKILL.md")) return;
  const dir = path.slice(0, -"/SKILL.md".length);
  const name = dir.split("/").at(-1) as string;
  if (!configured.has(name)) issues.push(`superman.lock.json includes unconfigured Pocock skill: ${name}`);
  else if (skillDirs.has(name)) issues.push(`superman.lock.json has duplicate directories for skill: ${name}`);
  else skillDirs.set(name, dir);
}

function inspectLockedPocockFiles(
  files: Record<string, string>,
  configured: Set<string>,
): { issues: string[]; skillDirs: Map<string, string> } {
  const { validPaths, issues } = validateLockedEntries(
    files,
    "pocock",
    `superman.lock.json must not include ${FORBIDDEN_SKILL}`,
  );
  const skillDirs = new Map<string, string>();
  for (const path of validPaths) recordLockedSkillDoc(path, configured, skillDirs, issues);
  const allowedDirs = [...skillDirs.values()];
  for (const path of validPaths) {
    if (!allowedDirs.some((dir) => path.startsWith(`${dir}/`))) {
      issues.push(`superman.lock.json includes file outside configured skill directories: ${path}`);
    }
  }
  for (const name of configured) {
    if (!skillDirs.has(name)) issues.push(`superman.lock.json is missing Pocock skill: ${name}`);
  }
  return { issues, skillDirs };
}

function inspectLockedOverlayFiles(files: Record<string, string>, overlaySet: Set<string>): string[] {
  const { validPaths, issues } = validateLockedEntries(
    files,
    "overlay",
    `superman.lock.json overlay must not include ${FORBIDDEN_SKILL}`,
  );
  for (const path of validPaths) {
    const overlayName = path.split("/")[1] as string;
    if (!overlaySet.has(overlayName)) {
      issues.push(`superman.lock.json overlay includes unconfigured skill file: ${path}`);
    }
  }
  return issues;
}

export function collectLockIssues(
  lock: Lock,
  skills: SkillsConfig,
): { issues: string[]; lockedPocockDirs: Map<string, string> } {
  const issues: string[] = [];
  if (lock.pocock.repo !== POCOCK_REPO) {
    issues.push(`superman.lock.json pocock.repo is ${lock.pocock.repo}, expected ${POCOCK_REPO}`);
  }
  if (lock.pocock.sha !== skills.catalog.pocockSha) {
    issues.push(
      `superman.lock.json pocock.sha (${lock.pocock.sha}) disagrees with config (${skills.catalog.pocockSha})`,
    );
  }
  if (lock.overlay.repo.toLowerCase() !== skills.catalog.repo.toLowerCase()) {
    issues.push(`superman.lock.json overlay.repo is ${lock.overlay.repo}, expected ${skills.catalog.repo}`);
  }
  const pocock = inspectLockedPocockFiles(lock.pocock.files, new Set(skills.pocock));
  const overlayIssues = inspectLockedOverlayFiles(lock.overlay.files, new Set(skills.overlay));
  return { issues: [...issues, ...pocock.issues, ...overlayIssues], lockedPocockDirs: pocock.skillDirs };
}

export function walkRegularFiles(
  directory: string,
  baseRelative: string,
  treeLabel = "skill tree",
): { files: string[]; issues: string[] } {
  const files: string[] = [];
  const issues: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    const relative = baseRelative ? `${baseRelative}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) {
      issues.push(`symlink is not allowed in ${treeLabel}: ${relative}`);
      continue;
    }
    if (entry.isDirectory()) {
      const nested = walkRegularFiles(full, relative, treeLabel);
      files.push(...nested.files);
      issues.push(...nested.issues);
    } else if (entry.isFile()) {
      files.push(relative);
    } else {
      issues.push(`non-regular file is not allowed in ${treeLabel}: ${relative}`);
    }
  }
  return { files: files.sort(), issues };
}

function scanOverlaySkillDir(cwd: string, root: string, name: string, hashes: Record<string, string>): string[] {
  const skillDir = join(root, name);
  const skillDoc = join(skillDir, "SKILL.md");
  if (!existsSync(skillDoc) || !lstatSync(skillDoc).isFile()) {
    return [`canonical overlay skill skills/${name}/SKILL.md is missing or not a regular file`];
  }
  const walked = walkRegularFiles(skillDir, `skills/${name}`);
  const issues = [...walked.issues];
  for (const rel of walked.files) {
    const digest = sha256RegularFile(resolve(cwd, rel));
    if (digest) hashes[rel] = digest;
    else issues.push(`cannot hash canonical overlay file: ${rel}`);
  }
  return issues;
}

export function scanCanonicalOverlayTree(
  cwd: string,
  overlayNames: string[],
  requireWhenDirPresent: boolean,
): { present: boolean; hashes: Record<string, string>; issues: string[] } {
  const root = resolve(cwd, "skills");
  const rootState = inspectDirectoryRoot(root, "skills/");
  if (rootState.state === "missing") return { present: false, hashes: {}, issues: [] };
  if (rootState.state === "invalid") return { present: false, hashes: {}, issues: [rootState.issue] };
  const entries = readdirSync(root, { withFileTypes: true });
  const allowed = new Set(overlayNames);
  if (!requireWhenDirPresent && !entries.length) return { present: false, hashes: {}, issues: [] };

  const issues: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) issues.push(`symlink is not allowed in skills/: skills/${entry.name}`);
    else if (!allowed.has(entry.name)) issues.push(`unexpected entry in skills/: skills/${entry.name}`);
  }
  const hashes: Record<string, string> = {};
  for (const name of overlayNames) issues.push(...scanOverlaySkillDir(cwd, root, name, hashes));
  return { present: true, hashes: sortedRecord(hashes), issues };
}

export function collectCanonicalOverlayIssues(
  cwd: string,
  lock: Lock,
  overlayNames: string[],
  isCatalogRepo = false,
): string[] {
  const hasLockedOverlay = Object.keys(lock.overlay.files).length > 0;
  const scanned = scanCanonicalOverlayTree(cwd, overlayNames, hasLockedOverlay);
  if (!scanned.present) {
    if (scanned.issues.length) return scanned.issues;
    return isCatalogRepo && hasLockedOverlay ? ["canonical overlay skills/ directory is missing"] : [];
  }
  const issues = [...scanned.issues];
  for (const [path, expected] of Object.entries(lock.overlay.files)) {
    const observed = scanned.hashes[path];
    if (!observed) issues.push(`canonical overlay file missing: ${path}`);
    else if (observed !== expected) issues.push(`canonical overlay file differs from lock: ${path}`);
  }
  for (const path of Object.keys(scanned.hashes)) {
    if (!(path in lock.overlay.files)) issues.push(`canonical overlay file not in lock: ${path}`);
  }
  return issues;
}

const FORBIDDEN_POCOCK_CACHE_ROOTS = [
  ".claude-plugin",
  "hooks",
  "agents",
  "commands",
  ".mcp.json",
  ".lsp.json",
] as const;

function stripSkillsPrefix(repoPath: string): string | undefined {
  return repoPath.startsWith("skills/") ? repoPath.slice("skills/".length) : undefined;
}

function resolveCacheRelPath(repoPath: string, fullSkillsLayout: boolean): string {
  return fullSkillsLayout ? repoPath : (stripSkillsPrefix(repoPath) ?? repoPath);
}

function collectUnexpectedCacheFiles(walkedFiles: string[], expectedRelPaths: Set<string>): string[] {
  const warnings: string[] = [];
  for (const rel of walkedFiles) {
    if (rel.split("/").includes(FORBIDDEN_SKILL)) {
      warnings.push(`plugin cache must not include ${FORBIDDEN_SKILL}: ${rel}`);
    } else if (!expectedRelPaths.has(rel)) {
      warnings.push(`plugin cache contains unexpected file: ${rel}`);
    }
  }
  return warnings;
}

function deriveLockedSkillDirs(lockedFiles: Record<string, string>): string[] {
  const dirs = new Set<string>();
  for (const repoPath of Object.keys(lockedFiles)) {
    if (repoPath.endsWith("/SKILL.md")) dirs.add(repoPath.slice(0, -"/SKILL.md".length));
  }
  return [...dirs].sort();
}

function useFullSkillsLayout(installPath: string, skillDirs: readonly string[]): boolean {
  const hasStrippedDir = skillDirs.some((repoDir) => {
    const stripped = stripSkillsPrefix(repoDir);
    return stripped !== undefined && inspectNestedDirectory(installPath, stripped.split("/")).state !== "missing";
  });
  return !hasStrippedDir && inspectDirectoryRoot(join(installPath, "skills"), "skills").state === "directory";
}

function walkCacheCandidateDir(installPath: string, candidateDir: string, files: string[], issues: string[]): void {
  const state = inspectNestedDirectory(installPath, candidateDir.split("/"));
  if (state.state === "missing") return;
  if (state.state === "invalid") {
    if (!issues.includes(state.issue)) issues.push(state.issue);
    return;
  }
  const walked = walkRegularFiles(join(installPath, candidateDir), candidateDir);
  files.push(...walked.files);
  issues.push(...walked.issues);
}

function walkScopedPocockCache(
  installPath: string,
  skillDirs: readonly string[],
  fullSkillsLayout: boolean,
): { files: string[]; issues: string[] } {
  const files: string[] = [];
  const issues: string[] = [];
  const forbiddenRoots = fullSkillsLayout ? FORBIDDEN_POCOCK_CACHE_ROOTS : [...FORBIDDEN_POCOCK_CACHE_ROOTS, "skills"];
  for (const entry of forbiddenRoots) {
    if (inspectDirectoryRoot(join(installPath, entry), entry).state !== "missing") {
      issues.push(`plugin cache must not include ${entry}`);
    }
  }
  for (const repoDir of skillDirs) {
    walkCacheCandidateDir(installPath, resolveCacheRelPath(repoDir, fullSkillsLayout), files, issues);
  }
  return { files, issues };
}

function collectPluginCacheFilesDrift(
  installPath: string | undefined,
  lockedFiles: Record<string, string>,
  scope: "full" | "pocock-subdirs",
): string[] {
  if (!installPath) return ["installed plugin cache path is missing: (empty)"];
  const rootState = inspectDirectoryRoot(installPath, installPath);
  if (rootState.state === "missing") return [`installed plugin cache path is missing: ${installPath}`];
  if (rootState.state === "invalid") return [rootState.issue];

  const skillDirs = deriveLockedSkillDirs(lockedFiles);
  const fullSkillsLayout = useFullSkillsLayout(installPath, skillDirs);
  const walked =
    scope === "full"
      ? walkRegularFiles(installPath, "")
      : walkScopedPocockCache(installPath, skillDirs, fullSkillsLayout);
  const expectedRelPaths = new Set<string>();
  const warnings: string[] = [];
  for (const [repoPath, expected] of Object.entries(lockedFiles)) {
    const matchedRel = resolveCacheRelPath(repoPath, fullSkillsLayout);
    const candidate = join(installPath, matchedRel);
    if (!existsSync(candidate)) {
      warnings.push(`plugin cache is missing locked skill file: ${repoPath}`);
      continue;
    }
    expectedRelPaths.add(matchedRel);
    if (sha256RegularFile(candidate) !== expected) warnings.push(`plugin cache differs from lock: ${repoPath}`);
  }
  return [...warnings, ...walked.issues, ...collectUnexpectedCacheFiles(walked.files, expectedRelPaths)];
}

function collectPocockEntryDrift(rawEntry: unknown, lock: Lock, marketplaceName: string): string[] {
  const entry = asObject(rawEntry);
  const warnings: string[] = [];
  const commitSha = text(entry?.gitCommitSha);
  if (!commitSha) {
    warnings.push(`installed plugin pocock@${marketplaceName} is missing gitCommitSha`);
  } else if (commitSha !== lock.pocock.sha) {
    warnings.push(`installed plugin pocock@${marketplaceName} is at ${commitSha}, lock pins ${lock.pocock.sha}`);
  }
  warnings.push(...collectPluginCacheFilesDrift(text(entry?.installPath), lock.pocock.files, "pocock-subdirs"));
  return warnings;
}

function collectOverlayEntryDrift(rawEntry: unknown, lock: Lock, marketplaceName: string): string[] {
  const entry = asObject(rawEntry);
  const warnings: string[] = [];
  const version = text(entry?.version);
  if (version && version !== lock.overlay.version) {
    warnings.push(`installed plugin superman@${marketplaceName} is at ${version}, lock pins ${lock.overlay.version}`);
  }
  warnings.push(...collectPluginCacheFilesDrift(text(entry?.installPath), lock.overlay.files, "full"));
  return warnings;
}

function collectInstalledPluginList(
  plugins: Record<string, unknown>,
  installedPath: string,
  pluginId: string,
  inspectEntry: (entry: unknown) => string[],
): string[] {
  const rawEntries = plugins[pluginId];
  if (rawEntries === undefined) return [];
  if (!Array.isArray(rawEntries)) return [`${installedPath} has invalid entry for ${pluginId}`];
  return rawEntries.flatMap(inspectEntry);
}

export function collectPluginCacheDrift(
  lock: Lock,
  marketplaceName: string,
  env: Record<string, string | undefined>,
  getHome: () => string = homedir,
): string[] {
  const claudeDir = resolveClaudeConfigDir(env, getHome);
  if (!claudeDir) return [];
  const installedPath = join(claudeDir, "plugins", "installed_plugins.json");
  if (!existsSync(installedPath)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(installedPath, "utf8"));
  } catch {
    return [`cannot parse ${installedPath}`];
  }
  const rootObj = asObject(parsed);
  const plugins = asObject(rootObj?.plugins);
  if (!rootObj || !plugins) return [`${installedPath} has invalid plugins structure`];
  const warnings = collectInstalledPluginList(plugins, installedPath, `pocock@${marketplaceName}`, (entry) =>
    collectPocockEntryDrift(entry, lock, marketplaceName),
  );
  if (Object.keys(lock.overlay.files).length > 0) {
    warnings.push(
      ...collectInstalledPluginList(plugins, installedPath, `superman@${marketplaceName}`, (entry) =>
        collectOverlayEntryDrift(entry, lock, marketplaceName),
      ),
    );
  }
  return warnings;
}

function mapLockedPathToCopy(path: string, lockedPocockDirs: Map<string, string>): string | undefined {
  for (const [name, dir] of lockedPocockDirs.entries()) {
    const prefix = `${dir}/`;
    if (path.startsWith(prefix)) return `${name}/${path.slice(prefix.length)}`;
  }
  return undefined;
}

function mapLockedOverlayToCopy(path: string, overlaySet: Set<string>): string | undefined {
  const stripped = stripSkillsPrefix(path);
  if (!stripped) return undefined;
  const name = stripped.split("/")[0] as string;
  return overlaySet.has(name) ? stripped : undefined;
}

function verifyCopyFileMap(
  copyRoot: string,
  lockedFiles: Record<string, string>,
  mapRel: (repoPath: string) => string | undefined,
  expectedCopyFiles: Set<string>,
): string[] {
  const warnings: string[] = [];
  for (const [repoPath, expected] of Object.entries(lockedFiles)) {
    const rel = mapRel(repoPath);
    if (!rel) continue;
    expectedCopyFiles.add(rel);
    const full = join(copyRoot, rel);
    if (!existsSync(full)) warnings.push(`.agents/skills is missing locked file: ${rel}`);
    else if (sha256RegularFile(full) !== expected) warnings.push(`.agents/skills differs from lock: ${rel}`);
  }
  return warnings;
}

function collectUnexpectedCopyEntries(
  copyRoot: string,
  entries: readonly Dirent[],
  allowed: Set<string>,
  expectedCopyFiles: Set<string>,
): string[] {
  const warnings: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !allowed.has(entry.name)) {
      warnings.push(`.agents/skills contains unconfigured skill: ${entry.name}`);
      continue;
    }
    if (!entry.isDirectory()) {
      warnings.push(`.agents/skills/${entry.name} is not a directory`);
      continue;
    }
    const walked = walkRegularFiles(join(copyRoot, entry.name), entry.name);
    warnings.push(...walked.issues);
    for (const rel of walked.files) {
      if (!expectedCopyFiles.has(rel)) warnings.push(`.agents/skills contains unexpected file: ${rel}`);
    }
  }
  return warnings;
}

export function collectCopyDirDrift(
  cwd: string,
  lock: Lock,
  skills: SkillsConfig,
  lockedPocockDirs: Map<string, string>,
): string[] {
  const rootState = inspectNestedDirectory(cwd, [".agents", "skills"]);
  if (rootState.state === "missing") return [];
  if (rootState.state === "invalid") return [rootState.issue];
  const copyRoot = resolve(cwd, ".agents", "skills");
  const entries = readdirSync(copyRoot, { withFileTypes: true });
  const expectedCopyFiles = new Set<string>();
  const warnings = verifyCopyFileMap(
    copyRoot,
    lock.pocock.files,
    (repoPath) => mapLockedPathToCopy(repoPath, lockedPocockDirs),
    expectedCopyFiles,
  );
  const overlaySet = new Set(skills.overlay);
  if (entries.some((entry) => !entry.isSymbolicLink() && overlaySet.has(entry.name))) {
    warnings.push(
      ...verifyCopyFileMap(
        copyRoot,
        lock.overlay.files,
        (repoPath) => mapLockedOverlayToCopy(repoPath, overlaySet),
        expectedCopyFiles,
      ),
    );
  }
  const allowed = new Set([...skills.pocock, ...skills.overlay]);
  return [...warnings, ...collectUnexpectedCopyEntries(copyRoot, entries, allowed, expectedCopyFiles)];
}
