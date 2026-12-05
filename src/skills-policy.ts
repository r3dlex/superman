// Policy, catalog, lock, canonical overlay-tree, and local drift checks for
// `superman skills` (spec §5.2, §5.3, §5.6, §12.1).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { SkillsConfig } from "./config.ts";
import { asObject, text } from "./json.ts";
import { formatLockError, type Lock, loadLock } from "./lock.ts";

export type { SkillsConfig };

const FORBIDDEN_SKILL = "implement-spec";
export const POCOCK_REPO = "mattpocock/skills";
const SKILL_NAME_PATTERN = /^[A-Za-z0-9._-]+$/u;
const SHA256_DIGEST = /^sha256-[a-f0-9]{64}$/u;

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

function normalizePocockUrl(url: string): string {
  return url
    .trim()
    .replace(/^https?:\/\/github\.com\//u, "")
    .replace(/\.git$/u, "")
    .toLowerCase();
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

export function inspectDirectoryRoot(
  root: string,
  label: string,
): { state: "missing" } | { state: "directory" } | { state: "invalid"; issue: string } {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
    throw error;
  }
  if (stat.isSymbolicLink()) return { state: "invalid", issue: `symlink is not allowed at ${label}` };
  if (!stat.isDirectory()) return { state: "invalid", issue: `${label} is not a directory` };
  return { state: "directory" };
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

export function readExistingLock(cwd: string): Lock | undefined {
  if (!existsSync(resolve(cwd, "superman.lock.json"))) return undefined;
  const { lock, errors } = loadLock(cwd);
  if (errors.length) {
    throw new SkillsFailure(errors.map(formatLockError).join("\n"), 2);
  }
  return lock;
}

function isSafeRelativeSkillPath(path: string): boolean {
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

function recordLockedSkillDoc(
  path: string,
  configured: Set<string>,
  skillDirs: Map<string, string>,
  issues: string[],
): void {
  if (!path.endsWith("/SKILL.md")) return;
  const dir = path.slice(0, -"/SKILL.md".length);
  const name = dir.split("/").at(-1) ?? "";
  if (!configured.has(name)) issues.push(`superman.lock.json includes unconfigured Pocock skill: ${name}`);
  else if (skillDirs.has(name)) issues.push(`superman.lock.json has duplicate directories for skill: ${name}`);
  else skillDirs.set(name, dir);
}

function inspectLockedPocockFiles(
  files: Record<string, string>,
  configured: Set<string>,
): { issues: string[]; skillDirs: Map<string, string> } {
  const issues: string[] = [];
  const skillDirs = new Map<string, string>();
  const validPaths: string[] = [];
  for (const [path, digest] of Object.entries(files)) {
    if (path.split("/").includes(FORBIDDEN_SKILL)) {
      issues.push(`superman.lock.json must not include ${FORBIDDEN_SKILL}`);
      continue;
    }
    if (!isSafeRelativeSkillPath(path)) {
      issues.push(`superman.lock.json has invalid pocock file path: ${path}`);
      continue;
    }
    if (!SHA256_DIGEST.test(digest)) issues.push(`superman.lock.json has invalid digest for ${path}`);
    validPaths.push(path);
    recordLockedSkillDoc(path, configured, skillDirs, issues);
  }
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
  const issues: string[] = [];
  for (const [path, digest] of Object.entries(files)) {
    if (path.split("/").includes(FORBIDDEN_SKILL)) {
      issues.push(`superman.lock.json overlay must not include ${FORBIDDEN_SKILL}`);
      continue;
    }
    if (!isSafeRelativeSkillPath(path)) {
      issues.push(`superman.lock.json has invalid overlay file path: ${path}`);
      continue;
    }
    if (!SHA256_DIGEST.test(digest)) issues.push(`superman.lock.json has invalid digest for ${path}`);
    const overlayName = path.split("/")[1] ?? "";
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

function walkRegularFiles(directory: string, baseRelative: string): { files: string[]; issues: string[] } {
  const files: string[] = [];
  const issues: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    const relative = `${baseRelative}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      issues.push(`symlink is not allowed in skill tree: ${relative}`);
      continue;
    }
    if (entry.isDirectory()) {
      const nested = walkRegularFiles(full, relative);
      files.push(...nested.files);
      issues.push(...nested.issues);
    } else if (entry.isFile()) {
      files.push(relative);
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

function collectPluginEntryDrift(rawEntry: unknown, lock: Lock, marketplaceName: string): string[] {
  const entry = asObject(rawEntry);
  const warnings: string[] = [];
  const installPath = text(entry?.installPath);
  const commitSha = text(entry?.gitCommitSha);
  if (!commitSha) {
    warnings.push(`installed plugin pocock@${marketplaceName} is missing gitCommitSha`);
  } else if (commitSha !== lock.pocock.sha) {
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
    if (!existsSync(candidate)) warnings.push(`plugin cache is missing locked skill file: ${repoPath}`);
    else if (sha256RegularFile(candidate) !== expected) warnings.push(`plugin cache differs from lock: ${repoPath}`);
  }
  return warnings;
}

export function collectPluginCacheDrift(
  lock: Lock,
  marketplaceName: string,
  env: Record<string, string | undefined>,
  getHome: () => string = homedir,
): string[] {
  const home = homeDir(env, getHome);
  const claudeDir = env.CLAUDE_CONFIG_DIR || (home ? join(home, ".claude") : "");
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
  const rawEntries = plugins[`pocock@${marketplaceName}`];
  if (rawEntries === undefined) return [];
  if (!Array.isArray(rawEntries)) return [`${installedPath} has invalid entry for pocock@${marketplaceName}`];
  return rawEntries.flatMap((entry) => collectPluginEntryDrift(entry, lock, marketplaceName));
}

function mapLockedPathToCopy(path: string, lockedPocockDirs: Map<string, string>): string | undefined {
  for (const [name, dir] of lockedPocockDirs.entries()) {
    const prefix = `${dir}/`;
    if (path.startsWith(prefix)) return `${name}/${path.slice(prefix.length)}`;
  }
  return undefined;
}

function collectUnexpectedCopyEntries(
  copyRoot: string,
  allowed: Set<string>,
  lockedPocockDirs: Map<string, string>,
  expectedCopyFiles: Set<string>,
): string[] {
  const warnings: string[] = [];
  for (const entry of readdirSync(copyRoot, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !allowed.has(entry.name)) {
      warnings.push(`.agents/skills contains unconfigured skill: ${entry.name}`);
      continue;
    }
    if (!entry.isDirectory() || !lockedPocockDirs.has(entry.name)) continue;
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
  const copyRoot = resolve(cwd, ".agents", "skills");
  const rootState = inspectDirectoryRoot(copyRoot, ".agents/skills");
  if (rootState.state === "missing") return [];
  if (rootState.state === "invalid") return [rootState.issue];
  const warnings: string[] = [];
  const expectedCopyFiles = new Set<string>();
  for (const [repoPath, expected] of Object.entries(lock.pocock.files)) {
    const rel = mapLockedPathToCopy(repoPath, lockedPocockDirs);
    if (!rel) continue;
    expectedCopyFiles.add(rel);
    const full = join(copyRoot, rel);
    if (!existsSync(full)) warnings.push(`.agents/skills is missing locked file: ${rel}`);
    else if (sha256RegularFile(full) !== expected) warnings.push(`.agents/skills differs from lock: ${rel}`);
  }
  const allowed = new Set([...skills.pocock, ...skills.overlay]);
  return [...warnings, ...collectUnexpectedCopyEntries(copyRoot, allowed, lockedPocockDirs, expectedCopyFiles)];
}
