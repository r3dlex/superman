import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, posix, relative, resolve, sep } from "node:path";
import { verifyCompilerProjects } from "./affected/compilerProjects.ts";
import type { SafetyLedgerSummary } from "./affected/types.ts";
import { readLockouts } from "./cache/eligibility.ts";
import type { LatestTrustedAuditIdentity } from "./cache/safetyLedgerEnvelope.ts";
import { resolveRepoSafetyLedger } from "./cache/stageContext.ts";
import type { LocalCacheLocation } from "./cache/store.ts";
import {
  type AffectedProviderName,
  type AffectedTypecheckProject,
  type SupermanConfig,
  typecheckArgvs,
} from "./config.ts";
import { asObject, nonEmptyText } from "./json.ts";
import type { Lock } from "./lock.ts";
import { evaluateMutationAudit } from "./mergeReady/mutationAudit.ts";
import type { PolicyLoadResult, ProtectedPolicyBundle } from "./mergeReady/policyLoader.ts";
import type { ReceiptInput } from "./receipt.ts";
import { hasControlChar, isSafeRepoPath } from "./templates/config.ts";
import { findSymlinkSegment } from "./vault.ts";

const DEFAULT_SAFETY_LEDGER_REL = ".superman-ci/safety-ledger.json";
const DEFAULT_LOCKOUTS_REL = ".git/superman/cache/lockouts.json";
const RUNTIME_CONFIG_REL = ".superman/runtime.json";
const MAX_POLICY_FILE_BYTES = 1_048_576;
const REQUIRED_DENO_LAUNCH_FLAGS = ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"] as const;
const SHORT_ALLOW_ALL = "-A";
const LONG_ALLOW_ALL = "--allow-all";
const SKIP_TS_SCAN_DIRS = new Set([".git", "node_modules", "dist", "target", "_build", "deps", ".superman-ci"]);
const CANDIDATE_SKIP_DIRS = new Set([".git", "node_modules"]);

const PROVIDERS_BEFORE_CSHARP: readonly [AffectedProviderName, readonly string[]][] = [
  ["moon", [".moon/workspace.yml", ".moon/workspace.yaml"]],
  ["nx", ["nx.json"]],
  ["turbo", ["turbo.json", "turbo.jsonc"]],
  ["ts", ["tsconfig.json", "package.json"]],
  ["rust", ["Cargo.toml"]],
  ["elixir", ["mix.exs"]],
];

const PROVIDERS_AFTER_CSHARP: readonly [AffectedProviderName, readonly string[]][] = [
  ["python", ["pyproject.toml", "setup.cfg", "pytest.ini", ".pytest.ini", "pytest.toml", ".pytest.toml"]],
  ["haskell", ["cabal.project", "stack.yaml"]],
];

function isBlanketDenoGrant(flag: string): boolean {
  return flag === SHORT_ALLOW_ALL || flag === LONG_ALLOW_ALL;
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function cleanSingleLine(value: unknown): string | undefined {
  const txt = nonEmptyText(value);
  return txt && !hasControlChar(txt) ? txt : undefined;
}

function safeFindSymlink(root: string, relPath: string): { ok: true; link?: string } | { ok: false } {
  try {
    return { ok: true, link: findSymlinkSegment(root, relPath) };
  } catch {
    return { ok: false };
  }
}

function hasNestedTsMarker(dir: string, depth: number): boolean {
  if (depth <= 0) return false;
  let entries: { name: string; isDirectory: () => boolean; isFile: () => boolean }[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isFile() && (entry.name === "package.json" || entry.name === "tsconfig.json")) return true;
    if (
      entry.isDirectory() &&
      !SKIP_TS_SCAN_DIRS.has(entry.name) &&
      hasNestedTsMarker(join(dir, entry.name), depth - 1)
    ) {
      return true;
    }
  }
  return false;
}

export function detectInitProviders(root: string): "auto" | AffectedProviderName[] {
  let rootEntries: string[];
  try {
    rootEntries = readdirSync(root);
  } catch {
    return "auto";
  }
  const detected: AffectedProviderName[] = [];
  const add = (provider: AffectedProviderName): void => {
    if (!detected.includes(provider)) detected.push(provider);
  };
  for (const [provider, candidates] of PROVIDERS_BEFORE_CSHARP) {
    if (candidates.some((rel) => isRegularFile(join(root, rel)))) add(provider);
  }
  if (!detected.includes("ts") && hasNestedTsMarker(root, 5)) {
    const insertAt = detected.findIndex((p) => p === "rust" || p === "elixir");
    if (insertAt >= 0) detected.splice(insertAt, 0, "ts");
    else add("ts");
  }
  if (rootEntries.some((entry) => /\.(?:sln|slnx|slnf)$/iu.test(entry) && isRegularFile(join(root, entry)))) {
    add("csharp");
  }
  for (const [provider, candidates] of PROVIDERS_AFTER_CSHARP) {
    if (candidates.some((rel) => isRegularFile(join(root, rel)))) add(provider);
  }
  if (rootEntries.some((entry) => entry.endsWith(".cabal") && isRegularFile(join(root, entry)))) add("haskell");
  return detected.length ? detected : "auto";
}

function loadDiskPolicyJson(cwd: string, relPath: string): PolicyLoadResult {
  const sym = safeFindSymlink(cwd, relPath);
  if (!sym.ok) return { status: "invalid", source: "forge", reason: `${relPath} is unreadable` };
  if (sym.link) return { status: "invalid", source: "forge", reason: `${relPath} contains a symlink (${sym.link})` };
  const fullPath = resolve(cwd, relPath);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(fullPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { status: "absent" }
      : { status: "invalid", source: "forge", reason: `${relPath} is unreadable` };
  }
  if (!stat.isFile()) return { status: "invalid", source: "forge", reason: `${relPath} must be a regular file` };
  if (stat.size > MAX_POLICY_FILE_BYTES) {
    return { status: "invalid", source: "forge", reason: `${relPath} exceeds maximum size limit` };
  }
  try {
    const realRoot = realpathSync(cwd);
    const realTarget = realpathSync(fullPath);
    if (!realTarget.startsWith(`${realRoot}${sep}`)) {
      return { status: "invalid", source: "forge", reason: `${relPath} escapes repository root` };
    }
    const parsed = asObject(JSON.parse(readFileSync(fullPath, "utf8")));
    if (!parsed) return { status: "invalid", source: "forge", reason: `${relPath} must be a JSON object` };
    return { status: "ok", source: "forge", data: parsed };
  } catch {
    return { status: "invalid", source: "forge", reason: `${relPath} is not valid JSON` };
  }
}

function hasReferenceCycle(projects: readonly AffectedTypecheckProject[]): boolean {
  const remaining = new Map(projects.map((p) => [p.id, p.references ?? []]));
  for (const _ of projects) {
    let removed = false;
    for (const [id, refs] of remaining) {
      if (refs.every((ref) => !remaining.has(ref))) {
        remaining.delete(id);
        removed = true;
      }
    }
    if (!removed) break;
  }
  return remaining.size > 0;
}

function readConfinedTextFile(cwd: string, relPath: string): string | undefined {
  if (!isSafeRepoPath(relPath)) return undefined;
  const sym = safeFindSymlink(cwd, relPath);
  if (!sym.ok || sym.link) return undefined;
  const fullPath = resolve(cwd, relPath);
  try {
    const stat = lstatSync(fullPath);
    if (!stat.isFile() || stat.size > MAX_POLICY_FILE_BYTES) return undefined;
    const realRoot = realpathSync(cwd);
    const realTarget = realpathSync(fullPath);
    if (!realTarget.startsWith(`${realRoot}${sep}`)) return undefined;
    return readFileSync(fullPath, "utf8");
  } catch {
    return undefined;
  }
}

function listCandidateDir(cwd: string, relDir: string) {
  try {
    return readdirSync(relDir ? resolve(cwd, relDir) : cwd, { withFileTypes: true });
  } catch {
    return [];
  }
}

function collectCandidateFiles(cwd: string): string[] {
  const files: string[] = [];
  const queue = [""];
  for (const relDir of queue) {
    for (const entry of listCandidateDir(cwd, relDir)) {
      if (CANDIDATE_SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
      const rel = relDir ? posix.join(relDir, entry.name) : entry.name;
      if (entry.isDirectory()) queue.push(rel);
      else files.push(rel);
    }
  }
  return files;
}

function validateProjectStructure(projects: readonly AffectedTypecheckProject[]): string | undefined {
  const ids = new Set<string>();
  for (const project of projects) {
    if (!cleanSingleLine(project.id)) return "declared typecheck project has empty id";
    if (ids.has(project.id)) return `duplicate verified typecheck project id: ${project.id}`;
    ids.add(project.id);
    if (!isSafeRepoPath(project.root)) return `unsafe typecheck project root for ${project.id}`;
    if (!Array.isArray(project.match) || project.match.length === 0 || !project.match.every(cleanSingleLine)) {
      return `invalid match globs for project ${project.id}`;
    }
  }
  const unknownRef = projects
    .flatMap((p) => (p.references ?? []).map((ref) => ({ id: p.id, ref })))
    .find((r) => !ids.has(r.ref));
  if (unknownRef) return `unknown project reference ${unknownRef.ref} in ${unknownRef.id}`;
  if (hasReferenceCycle(projects)) return "cyclic references in affected.typecheck.projects";
  return undefined;
}

async function validateDeclaredTypecheckProjects(
  cwd: string,
  config: SupermanConfig,
  projects: readonly AffectedTypecheckProject[],
): Promise<string | undefined> {
  const structErr = validateProjectStructure(projects);
  if (structErr) return structErr;
  const verdict = await verifyCompilerProjects({
    projects,
    changedPaths: [],
    typecheck: typecheckArgvs(config.gates.typecheck),
    readConfig: async (relPath) => readConfinedTextFile(cwd, relPath),
    checkout: { candidateFiles: collectCandidateFiles(cwd), root: cwd },
  });
  return verdict.ok ? undefined : verdict.reason;
}

async function resolveTypecheckDoctorSummary(
  cwd: string,
  config: SupermanConfig,
  projects: readonly AffectedTypecheckProject[],
): Promise<{
  typecheckMode: "verified-projects" | "full-typecheck-fallback";
  verifiedProjectCount: number;
  projectError?: string;
  detail: string;
}> {
  const projectError = projects.length > 0 ? await validateDeclaredTypecheckProjects(cwd, config, projects) : undefined;
  const verifiedProjectCount = projectError ? 0 : projects.length;
  const typecheckMode = verifiedProjectCount > 0 ? "verified-projects" : "full-typecheck-fallback";
  const hasEdges = verifiedProjectCount > 0 && projects.some((p) => (p.references?.length ?? 0) > 0);
  const detail = projectError
    ? `full typecheck fallback (${projectError})`
    : verifiedProjectCount > 0
      ? `verified-projects (${verifiedProjectCount}${hasEdges ? "; referenced edges fall back to full typecheck" : ""})`
      : "full typecheck fallback (no verified compiler projects declared)";
  return { typecheckMode, verifiedProjectCount, projectError, detail };
}

export type AffectedGraphDoctorStatus = {
  globOnly: boolean;
  activeProviders: string[];
  typecheckMode: "verified-projects" | "full-typecheck-fallback";
  verifiedProjectCount: number;
  warning?: string;
  detail: string;
};

export async function inspectAffectedGraphDoctor(
  cwd: string,
  config: SupermanConfig,
): Promise<AffectedGraphDoctorStatus> {
  const affected = config.affected;
  const configuredProviders = affected?.providers ?? "auto";
  const detected = configuredProviders === "auto" ? detectInitProviders(cwd) : configuredProviders;
  const activeProviders = detected === "auto" ? [] : [...detected];
  const hasGlobMappings = Boolean((affected?.globs?.length ?? 0) > 0 || (affected?.links?.length ?? 0) > 0);
  const explicitGlobOnly =
    Array.isArray(configuredProviders) &&
    configuredProviders.length > 0 &&
    configuredProviders.every((provider) => provider === "glob");
  const globOnly =
    explicitGlobOnly || (configuredProviders === "auto" && activeProviders.length === 0 && hasGlobMappings);
  const tc = await resolveTypecheckDoctorSummary(cwd, config, affected?.typecheck.projects ?? []);

  if (globOnly) {
    return {
      globOnly: true,
      activeProviders: ["glob"],
      typecheckMode: tc.typecheckMode,
      verifiedProjectCount: tc.verifiedProjectCount,
      warning: `affected graph uses only glob mappings without a language or monorepo provider; ${tc.detail}`,
      detail: `glob-only mappings; ${tc.detail}`,
    };
  }
  const providerSummary = activeProviders.length ? activeProviders.join(",") : "auto (none detected)";
  const warning = tc.projectError
    ? `verified compiler project graph invalid (${tc.projectError}); falling back to full typecheck`
    : undefined;
  return {
    globOnly: false,
    activeProviders,
    typecheckMode: tc.typecheckMode,
    verifiedProjectCount: tc.verifiedProjectCount,
    warning,
    detail: `providers=${providerSummary}; ${tc.detail}`,
  };
}

function inspectLedgerRelPath(cwd: string, relPath: string): "absent" | "present" | "symlink" | "unreadable" {
  const sym = safeFindSymlink(cwd, relPath);
  if (!sym.ok) return "unreadable";
  if (sym.link) return "symlink";
  try {
    lstatSync(resolve(cwd, relPath));
    return "present";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable";
  }
}

function untrustworthySafetyStatus(reason: string): OptimizationSafetyDoctorStatus {
  return {
    configured: true,
    state: "untrustworthy",
    warning: `optimization safety ledger is untrustworthy (${reason}); falling back to uncached full execution`,
    detail: `untrustworthy: ${reason}`,
  };
}

export type OptimizationSafetyDoctorStatus = {
  configured: boolean;
  state: "not-configured" | SafetyLedgerSummary["state"];
  ledger?: SafetyLedgerSummary;
  warning?: string;
  detail: string;
};

export function inspectOptimizationSafetyDoctor(params: {
  cwd: string;
  config: SupermanConfig;
  env: Record<string, string | undefined>;
  now: () => Date;
  activeProviders: readonly string[];
  latestTrustedAudit?: LatestTrustedAuditIdentity;
}): OptimizationSafetyDoctorStatus {
  const rawEnv = nonEmptyText(params.env.SUPERMAN_SAFETY_LEDGER);
  if (rawEnv && !isSafeRepoPath(rawEnv)) {
    return untrustworthySafetyStatus("SUPERMAN_SAFETY_LEDGER must be a safe repo-relative path");
  }
  const relPath = rawEnv ?? DEFAULT_SAFETY_LEDGER_REL;
  const pathState = inspectLedgerRelPath(params.cwd, relPath);
  if (pathState === "symlink") return untrustworthySafetyStatus(`safety ledger path contains a symlink: ${relPath}`);
  if (pathState === "unreadable") return untrustworthySafetyStatus(`safety ledger path is unreadable: ${relPath}`);
  const cacheCfg = params.config.affected?.cache;
  const cacheConfigured = Boolean(
    cacheCfg?.local ||
      cacheCfg?.actions ||
      nonEmptyText(cacheCfg?.remote.url) ||
      nonEmptyText(cacheCfg?.remote.publicKey),
  );
  const configured = Boolean(params.config.affected?.enabled || cacheConfigured || rawEnv || pathState === "present");
  if (!configured) {
    return { configured: false, state: "not-configured", detail: "optimization disabled; uncached full execution" };
  }
  const ledger = resolveRepoSafetyLedger({
    root: params.cwd,
    repo: params.config.forge.repo,
    baseBranch: params.config.forge.baseBranch,
    affected: params.config.affected,
    activeProviders: params.activeProviders,
    latestTrustedAudit: params.latestTrustedAudit,
    now: params.now,
    env: params.env,
  });
  const detail = ledger.reason ? `${ledger.state}: ${ledger.reason}` : ledger.state;
  const warning =
    ledger.state === "on"
      ? undefined
      : `optimization safety ledger is ${ledger.state} (${ledger.reason ?? "untrusted"}); falling back to uncached full execution`;
  return { configured: true, state: ledger.state, ledger, warning, detail };
}

export type CacheQuarantineDoctorStatus = {
  quarantined: boolean;
  localActiveLockouts: number;
  ledgerCacheQuarantines: number;
  unreadable?: string;
  warning?: string;
  detail: string;
};

function checkLockoutSymlink(
  root: string,
  relPath: string,
  absPath: string,
): { ok: true; path: string } | { ok: false; reason: string } {
  const sym = safeFindSymlink(root, relPath);
  if (!sym.ok) return { ok: false, reason: "cannot inspect stale-pass lockout path" };
  if (sym.link) return { ok: false, reason: `stale-pass lockout path contains symlink: ${sym.link}` };
  return { ok: true, path: absPath };
}

function resolveDoctorLockoutsPath(params: {
  cwd: string;
  env: Record<string, string | undefined>;
  localCache?: LocalCacheLocation;
}): { ok: true; path: string } | { ok: false; reason: string } {
  const envPath = nonEmptyText(params.env.SUPERMAN_LOCKOUTS_PATH);
  if (envPath !== undefined) {
    if (!isSafeRepoPath(envPath)) {
      return { ok: false, reason: "SUPERMAN_LOCKOUTS_PATH must be a safe repo-relative path" };
    }
    return checkLockoutSymlink(params.cwd, envPath, resolve(params.cwd, envPath));
  }
  if (!params.localCache) {
    return checkLockoutSymlink(params.cwd, DEFAULT_LOCKOUTS_REL, resolve(params.cwd, DEFAULT_LOCKOUTS_REL));
  }
  if (!params.localCache.ok) return { ok: false, reason: params.localCache.reason };
  const rel = relative(params.localCache.commonGitDir, params.localCache.lockoutsPath);
  return checkLockoutSymlink(params.localCache.commonGitDir, rel, params.localCache.lockoutsPath);
}

export function inspectCacheQuarantineDoctor(params: {
  cwd: string;
  env: Record<string, string | undefined>;
  localCache?: LocalCacheLocation;
  safetyLedger?: SafetyLedgerSummary;
}): CacheQuarantineDoctorStatus {
  const ledgerQuarantines = params.safetyLedger?.cacheQuarantines.length ?? 0;
  const target = resolveDoctorLockoutsPath(params);
  if (!target.ok) {
    return {
      quarantined: true,
      localActiveLockouts: 0,
      ledgerCacheQuarantines: ledgerQuarantines,
      unreadable: target.reason,
      warning: `cache quarantine store unreadable (${target.reason}); remote/local cache reuse disabled`,
      detail: target.reason,
    };
  }
  const loaded = readLockouts(target.path);
  if (!loaded.ok) {
    return {
      quarantined: true,
      localActiveLockouts: 0,
      ledgerCacheQuarantines: ledgerQuarantines,
      unreadable: loaded.reason,
      warning: `cache quarantine store unreadable (${loaded.reason}); remote/local cache reuse disabled`,
      detail: loaded.reason,
    };
  }
  const localActive = loaded.records.filter((record) => record.status === "locked").length;
  const quarantined = localActive > 0 || ledgerQuarantines > 0;
  const detail = quarantined
    ? `quarantined (localLockouts=${localActive}, ledgerCacheQuarantines=${ledgerQuarantines})`
    : "clear";
  const warning = quarantined ? `cache quarantine active: ${detail}` : undefined;
  return {
    quarantined,
    localActiveLockouts: localActive,
    ledgerCacheQuarantines: ledgerQuarantines,
    warning,
    detail,
  };
}

export type MutationAuditDoctorStatus = {
  status: "n/a" | "pass" | "degraded";
  reasons: string[];
  warning?: string;
  detail: string;
};

export function inspectMutationAuditDoctor(params: {
  cwd: string;
  config: SupermanConfig;
  nowMs: number;
}): MutationAuditDoctorStatus {
  const bootstrap = loadDiskPolicyJson(params.cwd, ".superman/ci/bootstrap.json");
  const executionProfiles = loadDiskPolicyJson(params.cwd, ".superman/ci/execution-profiles.json");
  const broadAuditState = loadDiskPolicyJson(params.cwd, ".superman/ci/broad-audit-state.json");
  const invalidReasons: string[] = [];
  if (bootstrap.status === "invalid") invalidReasons.push(bootstrap.reason);
  if (executionProfiles.status === "invalid") invalidReasons.push(executionProfiles.reason);
  if (invalidReasons.length > 0) {
    const detail = invalidReasons.join("; ");
    return { status: "degraded", reasons: invalidReasons, warning: `mutation audit degraded: ${detail}`, detail };
  }
  const bundle: ProtectedPolicyBundle = {
    bootstrap,
    toolAssets: { status: "absent" },
    executionProfiles,
    coverage: { status: "absent" },
    broadAuditState,
  };
  const outcome = evaluateMutationAudit({
    bundle,
    approvers: params.config.identity.approvers,
    nowMs: params.nowMs,
    changedFiles: [],
  });
  if (outcome.status === "n/a") return { status: "n/a", reasons: [], detail: outcome.reason };
  if (outcome.status === "pass") {
    if (outcome.warnings?.length) {
      const detail = outcome.warnings.join("; ");
      return {
        status: "degraded",
        reasons: outcome.warnings,
        warning: `mutation audit overdue: ${detail}`,
        detail,
      };
    }
    return { status: "pass", reasons: [], detail: "mutation audit current and clean" };
  }
  const detail = outcome.reasons.join("; ");
  return { status: "degraded", reasons: outcome.reasons, warning: `mutation audit degraded: ${detail}`, detail };
}

export type RuntimeConfigDoctorStatus = {
  present: boolean;
  ok: boolean;
  issues: string[];
  denoVersion?: string;
  configPath?: string;
};

function validateRuntimeDenoBlock(
  deno: Record<string, unknown> | undefined,
  lock: Lock | undefined,
  issues: string[],
): string | undefined {
  const denoVersion = cleanSingleLine(deno?.version);
  if (!denoVersion) issues.push(`${RUNTIME_CONFIG_REL} deno.version must be a non-empty single-line string`);
  else if (lock !== undefined && !lock.tools.deno) {
    issues.push("deno pin is missing from superman.lock.json");
  } else if (lock?.tools.deno && denoVersion !== lock.tools.deno) {
    issues.push(`${RUNTIME_CONFIG_REL} deno.version ${denoVersion} disagrees with lock pin ${lock.tools.deno}`);
  }
  if (deno?.channel !== "stable") issues.push(`${RUNTIME_CONFIG_REL} deno.channel must be stable`);
  if (!cleanSingleLine(deno?.executable)) {
    issues.push(`${RUNTIME_CONFIG_REL} deno.executable must be a non-empty single-line string`);
  }
  return denoVersion;
}

function validateRuntimeLaunchAndPerms(doc: Record<string, unknown>, issues: string[]): void {
  if (!Array.isArray(doc.launch) || doc.launch.length === 0 || !doc.launch.every((v) => cleanSingleLine(v))) {
    issues.push(`${RUNTIME_CONFIG_REL} launch must be a non-empty single-line string array`);
  } else {
    const flags = doc.launch as string[];
    for (const flag of flags) {
      if (isBlanketDenoGrant(flag)) issues.push(`${RUNTIME_CONFIG_REL} launch forbids ${flag}`);
    }
    for (const required of REQUIRED_DENO_LAUNCH_FLAGS) {
      if (!flags.includes(required)) issues.push(`${RUNTIME_CONFIG_REL} launch must include ${required}`);
    }
  }
  const perms = asObject(doc.permissions);
  if (!perms) issues.push(`${RUNTIME_CONFIG_REL} permissions must be an object`);
  else if (perms.all === true) issues.push(`${RUNTIME_CONFIG_REL} permissions.all is forbidden`);
}

function validateRuntimePaths(cwd: string, doc: Record<string, unknown>, issues: string[]): string | undefined {
  const configPath = cleanSingleLine(doc.config);
  if (!configPath || !isSafeRepoPath(configPath)) {
    issues.push(`${RUNTIME_CONFIG_REL} config must be a safe repo-relative path`);
  } else {
    const sym = safeFindSymlink(cwd, configPath);
    if (!sym.ok) issues.push(`${RUNTIME_CONFIG_REL} config cannot be inspected: ${configPath}`);
    else if (sym.link) issues.push(`${RUNTIME_CONFIG_REL} config contains symlink: ${sym.link}`);
    else if (!isRegularFile(resolve(cwd, configPath))) {
      issues.push(`${RUNTIME_CONFIG_REL} config file does not exist: ${configPath}`);
    }
  }
  if (
    !Array.isArray(doc.inputs) ||
    doc.inputs.length === 0 ||
    !doc.inputs.every((v) => {
      const cleaned = cleanSingleLine(v);
      return cleaned !== undefined && isSafeRepoPath(cleaned);
    })
  ) {
    issues.push(`${RUNTIME_CONFIG_REL} inputs must be a non-empty array of safe repo-relative paths`);
  }
  return configPath;
}

export function inspectRuntimeConfigDoctor(params: { cwd: string; lock: Lock | undefined }): RuntimeConfigDoctorStatus {
  const loaded = loadDiskPolicyJson(params.cwd, RUNTIME_CONFIG_REL);
  if (loaded.status === "absent") return { present: false, ok: true, issues: [] };
  if (loaded.status === "invalid") return { present: true, ok: false, issues: [loaded.reason] };
  const doc = loaded.data;
  const issues: string[] = [];
  if (doc.version !== 1) issues.push(`${RUNTIME_CONFIG_REL} version must be 1`);
  const denoVersion = validateRuntimeDenoBlock(asObject(doc.deno), params.lock, issues);
  validateRuntimeLaunchAndPerms(doc, issues);
  const configPath = validateRuntimePaths(params.cwd, doc, issues);
  return { present: true, ok: issues.length === 0, issues, denoVersion, configPath };
}

type DoctorRecorder = {
  tools: Record<string, unknown>;
  results: ReceiptInput["results"];
  pass: (gate: string) => void;
  fail: (gate: string, reason: string, tool?: boolean) => void;
  unarmed: (gate: string, reason: string, evidence?: Record<string, unknown>) => void;
};

type StatusEntry = {
  gate: string;
  warning: string | undefined;
  status: "pass" | "n/a";
  reason: string;
  evidence: Record<string, unknown>;
};

function recordStatus(rec: DoctorRecorder, entry: StatusEntry): void {
  if (entry.warning) rec.unarmed(entry.gate, entry.warning, entry.evidence);
  else rec.results.push({ gate: entry.gate, status: entry.status, reason: entry.reason, evidence: entry.evidence });
}

export type AffectedSafetyDoctorParams = DoctorRecorder & {
  cwd: string;
  config: SupermanConfig;
  lock: Lock | undefined;
  env: Record<string, string | undefined>;
  now: () => number;
  localCache?: LocalCacheLocation;
  latestTrustedAudit?: LatestTrustedAuditIdentity;
};

function recordSafetyAndQuarantine(params: AffectedSafetyDoctorParams, activeProviders: readonly string[]): void {
  const { cwd, config, env, now, tools, localCache, latestTrustedAudit } = params;
  const optSafety = inspectOptimizationSafetyDoctor({
    cwd,
    config,
    env,
    now: () => new Date(now()),
    activeProviders,
    latestTrustedAudit,
  });
  tools.optimizationSafety = optSafety.state;
  recordStatus(params, {
    gate: "optimization-safety",
    warning: optSafety.warning,
    status: "pass",
    reason: optSafety.detail,
    evidence: {
      configured: optSafety.configured,
      state: optSafety.state,
      uncachedFullFallback: optSafety.state !== "on",
      selectionMissRate: optSafety.ledger?.selectionMissRate ?? null,
    },
  });

  const cacheQuarantine = inspectCacheQuarantineDoctor({ cwd, env, localCache, safetyLedger: optSafety.ledger });
  tools.cacheQuarantine = cacheQuarantine.quarantined ? "quarantined" : "clear";
  recordStatus(params, {
    gate: "cache-quarantine",
    warning: cacheQuarantine.warning,
    status: "pass",
    reason: cacheQuarantine.detail,
    evidence: {
      quarantined: cacheQuarantine.quarantined,
      localActiveLockouts: cacheQuarantine.localActiveLockouts,
      ledgerCacheQuarantines: cacheQuarantine.ledgerCacheQuarantines,
      ...(cacheQuarantine.unreadable ? { unreadable: cacheQuarantine.unreadable } : {}),
    },
  });
}

export async function recordAffectedSafetyDoctorChecks(params: AffectedSafetyDoctorParams): Promise<void> {
  const { cwd, config, lock, now, tools } = params;
  const affectedGraph = await inspectAffectedGraphDoctor(cwd, config);
  tools.affectedGraph = affectedGraph.typecheckMode;
  recordStatus(params, {
    gate: "affected-graph",
    warning: affectedGraph.warning,
    status: "pass",
    reason: affectedGraph.detail,
    evidence: {
      globOnly: affectedGraph.globOnly,
      activeProviders: affectedGraph.activeProviders,
      typecheckMode: affectedGraph.typecheckMode,
      verifiedProjectCount: affectedGraph.verifiedProjectCount,
    },
  });

  recordSafetyAndQuarantine(params, affectedGraph.activeProviders);

  const mutationAudit = inspectMutationAuditDoctor({ cwd, config, nowMs: now() });
  tools.mutationAudit = mutationAudit.status;
  recordStatus(params, {
    gate: "mutation-audit",
    warning: mutationAudit.warning,
    status: mutationAudit.status === "n/a" ? "n/a" : "pass",
    reason: mutationAudit.detail,
    evidence: {
      status: mutationAudit.status,
      ...(mutationAudit.reasons.length ? { reasons: mutationAudit.reasons } : {}),
    },
  });

  const runtimeConfig = inspectRuntimeConfigDoctor({ cwd, lock });
  if (runtimeConfig.present) {
    if (runtimeConfig.ok) {
      tools.runtimeConfig = { denoVersion: runtimeConfig.denoVersion, config: runtimeConfig.configPath };
      params.pass("runtime-config");
    } else {
      for (const issue of runtimeConfig.issues) params.fail("runtime-config", issue);
    }
  }
}
