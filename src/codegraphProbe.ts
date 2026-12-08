// Warning-only CodeGraph diagnostics and bounded MCP stdio session probe
// (spec §5.2, §5.9, ADR 0013). Never installs, repairs, modifies files, or
// fails a gate; every subprocess goes through `src/exec.ts`.
import { lstatSync, readdirSync, readFileSync, type Stats } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildCodegraphLaunchSpec,
  buildCodegraphProbeEnv,
  CODEGRAPH_OPT_OUT_ENV,
  CODEGRAPH_PIN,
  type HostMcpInspection,
  inspectCodegraphGitignore,
  inspectHostMcpConfig,
} from "./codegraph.ts";
import { type ExecHost, type ExecResult, exec, runOwned } from "./exec.ts";
import type { Harness } from "./harness.ts";
import { asObject } from "./json.ts";
import type { Lock } from "./lock.ts";
import { findSymlinkSegment } from "./vault.ts";

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_PROBE_MAX_BYTES = 262_144;
const INDEX_MAX_AGE_MS = 604_800_000; // 7 days
const MAX_INDEX_META_BYTES = 65_536;
const INDEX_DIRS = [".codegraph", ".codegraph-wsl"] as const;
const DAEMON_MARKERS = new Set(["daemon.pid", "daemon.sock", "daemon.lock", "writer.pid", "rebuild.pid"]);
const IGNORED_INDEX_FILES = new Set([".gitignore"]);
const INDEX_META_FILES = new Set(["meta.json", "metadata.json", "index.json"]);
const CONFLICT_ENV_OVERRIDES = [
  "CODEGRAPH_DAEMON_SOCKET",
  "CODEGRAPH_DAEMON_HOST",
  "CODEGRAPH_DAEMON_INTERNAL",
  "CODEGRAPH_FORCE_WATCH",
] as const;
const HOST_CONFIG_TARGETS: ReadonlyArray<{ harness: Harness; file: string }> = [
  { harness: "claude", file: ".mcp.json" },
  { harness: "codex", file: ".codex/config.toml" },
  { harness: "opencode", file: "opencode.json" },
  { harness: "opencode", file: "opencode.jsonc" },
];

const MCP_INITIALIZE_REQUEST = `${JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "superman-doctor", version: "0.0.0" },
  },
})}\n`;

export type CodegraphSessionProbeOptions = {
  executable?: string;
  repoPath: string;
  env?: Record<string, string | undefined>;
  host?: ExecHost;
  timeoutMs?: number;
  maxBytes?: number;
  owned?: boolean;
};

export type CodegraphSessionProbeResult = {
  ok: boolean;
  argv: string[];
  env: Record<string, string>;
  reason?: string;
  timedOut?: boolean;
  protocolVersion?: string;
  serverInfo?: Record<string, unknown>;
  instructionsIgnored: boolean;
  instructionsSubordinate: true;
  exitStatus: number | null;
  signal: string | null;
};

export type CodegraphDoctorOptions = {
  cwd: string;
  headSha?: string;
  lock?: Lock;
  env: Record<string, string | undefined>;
  host: ExecHost;
  now: () => number;
  timeoutMs?: number;
  readDir?: (dirPath: string) => string[];
};

export type CodegraphDoctorReport = {
  configured: boolean;
  version?: string;
  warnings: string[];
  probeOk?: boolean;
  instructionsIgnored?: boolean;
};

function warn(message: string): string {
  return `codegraph warning: ${message}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function firstVersion(output: string): string | undefined {
  return /(?:^|\s)(?:Version:)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=$|[\s,;)])/mu.exec(output)?.[1];
}

function parseInitializeReply(stdout: string): {
  result?: Record<string, unknown>;
  errorMessage?: string;
} {
  for (const rawLine of stdout.split(/\r?\n/u)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      // Ignore non-JSON stdout lines.
    }
    const obj = asObject(parsed);
    if (obj?.jsonrpc !== "2.0" || obj.id !== 1) continue;
    const rpcError = asObject(obj.error);
    if (rpcError) {
      const msg = typeof rpcError.message === "string" ? rpcError.message : JSON.stringify(rpcError);
      return { errorMessage: `MCP JSON-RPC error: ${msg}` };
    }
    const resultObj = asObject(obj.result);
    if (resultObj) return { result: resultObj };
  }
  return {};
}

function classifyProbeOutcome(
  command: string,
  argv: string[],
  env: Record<string, string>,
  runResult: ExecResult,
): CodegraphSessionProbeResult {
  const base = {
    argv,
    env,
    instructionsSubordinate: true as const,
    exitStatus: runResult.status,
    signal: runResult.signal,
  };
  if (runResult.error) {
    const timedOut = runResult.error.code === "ETIMEDOUT";
    const reason =
      runResult.error.code === "ENOENT"
        ? `executable "${command}" not found`
        : timedOut
          ? "MCP stdio initialize timed out (process group terminated)"
          : runResult.error.message;
    return { ...base, ok: false, timedOut, reason, instructionsIgnored: false };
  }
  const reply = parseInitializeReply(runResult.stdout);
  if (reply.errorMessage) return { ...base, ok: false, reason: reply.errorMessage, instructionsIgnored: false };
  if (!reply.result) {
    const reason =
      runResult.status !== 0
        ? `MCP stdio process exited with status ${String(runResult.status)}`
        : "MCP stdio server returned no valid JSON-RPC initialize response";
    return { ...base, ok: false, reason, instructionsIgnored: false };
  }
  const instructionsIgnored = typeof reply.result.instructions === "string";
  if (runResult.status !== 0) {
    return {
      ...base,
      ok: false,
      reason: `MCP stdio process did not shut down cleanly (status=${String(runResult.status)}, signal=${String(runResult.signal)})`,
      instructionsIgnored,
    };
  }
  return {
    ...base,
    ok: true,
    protocolVersion: typeof reply.result.protocolVersion === "string" ? reply.result.protocolVersion : undefined,
    serverInfo: asObject(reply.result.serverInfo),
    instructionsIgnored,
  };
}

/**
 * Starts one session-scoped stdio MCP `initialize` probe with exact spec §5.9
 * argv and opt-outs, closes stdin for explicit shutdown, and cleans up the
 * child process group via `src/exec.ts`.
 */
export async function probeCodegraphMcpSession(
  options: CodegraphSessionProbeOptions,
): Promise<CodegraphSessionProbeResult> {
  const spec = buildCodegraphLaunchSpec(options.repoPath, options.executable);
  const argv = [spec.command, ...spec.args];
  const probeEnv = buildCodegraphProbeEnv(options.env ?? process.env);
  const runner = options.owned === false ? exec : runOwned;
  let runResult: ExecResult;
  try {
    runResult = await runner(
      argv,
      {
        cwd: resolve(options.repoPath),
        env: probeEnv,
        input: MCP_INITIALIZE_REQUEST,
        timeoutMs: options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
        maxBytes: options.maxBytes ?? DEFAULT_PROBE_MAX_BYTES,
      },
      options.host,
    );
  } catch (error) {
    return {
      ok: false,
      argv,
      env: probeEnv,
      reason: errorMessage(error),
      instructionsIgnored: false,
      instructionsSubordinate: true,
      exitStatus: null,
      signal: null,
    };
  }
  return classifyProbeOutcome(spec.command, argv, probeEnv, runResult);
}

type HostScan = {
  inspections: HostMcpInspection[];
  symlinks: string[];
};

type CheckedFile =
  | { state: "missing"; text?: undefined }
  | { state: "symlink"; link: string }
  | { state: "error"; message: string }
  | { state: "file"; text: string };

function readCheckedFile(root: string, rel: string): CheckedFile {
  try {
    const link = findSymlinkSegment(root, rel);
    if (link) return { state: "symlink", link };
  } catch (error) {
    return { state: "error", message: `${rel} could not be inspected: ${errorMessage(error)}` };
  }
  const fullPath = join(root, rel);
  const stat = tryLstat(fullPath);
  if (!stat) return { state: "missing" };
  if (!stat.isFile()) return { state: "error", message: `${rel} is not a regular file` };
  try {
    return { state: "file", text: readFileSync(fullPath, "utf8") };
  } catch (error) {
    return { state: "error", message: `${rel} could not be read: ${errorMessage(error)}` };
  }
}

function scanHostMcpConfigs(root: string): HostScan {
  const inspections: HostMcpInspection[] = [];
  const symlinks: string[] = [];
  for (const target of HOST_CONFIG_TARGETS) {
    const checked = readCheckedFile(root, target.file);
    if (checked.state === "missing") continue;
    if (checked.state === "symlink") {
      symlinks.push(checked.link);
      continue;
    }
    if (checked.state === "error") {
      inspections.push({ harness: target.harness, file: target.file, hasCodegraph: false, issues: [checked.message] });
      continue;
    }
    inspections.push(inspectHostMcpConfig(target.harness, target.file, checked.text, root));
  }
  return { inspections, symlinks };
}

function collectLockWarnings(lock: Lock | undefined, warnings: string[]): void {
  if (!lock) return;
  const pin = lock.tools.codegraph;
  if (!pin) {
    warnings.push(warn(`superman.lock.json is missing tools.codegraph pin ${CODEGRAPH_PIN.version}`));
    return;
  }
  if (pin !== CODEGRAPH_PIN.version) {
    warnings.push(
      warn(`lock pin ${pin} does not match reviewed pin ${CODEGRAPH_PIN.version} (commit ${CODEGRAPH_PIN.commit})`),
    );
  }
}

function collectScanIssueWarnings(scan: HostScan, warnings: string[]): void {
  for (const link of scan.symlinks) {
    warnings.push(warn(`${link} is a symlink; refusing to follow symlinked MCP configuration`));
  }
  for (const entry of scan.inspections) {
    for (const issue of entry.issues) warnings.push(warn(issue));
  }
}

function collectConfigWarnings(scan: HostScan, warnings: string[]): { configuredEntries: HostMcpInspection[] } {
  const configuredEntries = scan.inspections.filter((entry) => entry.hasCodegraph);
  if (configuredEntries.length === 0) {
    warnings.push(
      warn("no host MCP config (.mcp.json, .codex/config.toml, opencode.json, or opencode.jsonc) defines codegraph"),
    );
  } else if (configuredEntries.length > 1) {
    warnings.push(
      warn(
        `multiple host MCP configs define codegraph (${configuredEntries.map((e) => e.file).join(", ")}); expected only the selected host`,
      ),
    );
  }
  collectScanIssueWarnings(scan, warnings);
  return { configuredEntries };
}

function collectGitignoreWarnings(root: string, warnings: string[]): void {
  const checked = readCheckedFile(root, ".gitignore");
  if (checked.state === "symlink") {
    warnings.push(warn(`${checked.link} is a symlink; refusing to follow symlinked .gitignore`));
    return;
  }
  if (checked.state === "error") {
    warnings.push(warn(checked.message));
    return;
  }
  const missing = inspectCodegraphGitignore(checked.text);
  if (missing.length > 0) {
    warnings.push(warn(`.gitignore is missing required ignore entries (${missing.join(", ")})`));
  }
}

function collectEnvConflictWarnings(env: Record<string, string | undefined>, warnings: string[]): void {
  for (const [key, expected] of Object.entries(CODEGRAPH_OPT_OUT_ENV)) {
    const value = env[key];
    if (value !== undefined && value !== expected) {
      warnings.push(
        warn(
          `ambient environment sets ${key}=${JSON.stringify(value)} (expected "${expected}"); opt-outs are forced per session and do not provide OS isolation`,
        ),
      );
    }
  }
  for (const overrideKey of CONFLICT_ENV_OVERRIDES) {
    if (env[overrideKey]) {
      warnings.push(
        warn(
          `existing daemon/watch environment override ${overrideKey} is set; environment opt-outs do not shut down existing daemons or provide OS isolation`,
        ),
      );
    }
  }
}

type IndexWalk = {
  hasFiles: boolean;
  newestMtimeMs: number;
  daemonMarkers: string[];
  metaCommit?: string;
};

function inspectIndexMetadata(filePath: string, state: IndexWalk): void {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    // Unparseable optional metadata is ignored; mtime freshness still applies.
  }
  const parsed = asObject(raw);
  if (!parsed) return;
  const commit =
    typeof parsed.headSha === "string" ? parsed.headSha : typeof parsed.commit === "string" ? parsed.commit : undefined;
  if (commit) state.metaCommit = commit;
}

function walkIndexDir(
  dirPath: string,
  relPrefix: string,
  state: IndexWalk,
  readDir: (dir: string) => string[],
  depth = 0,
): void {
  if (depth > 4) return;
  let names: string[];
  try {
    names = [...readDir(dirPath)].sort();
  } catch {
    return;
  }
  for (const name of names) {
    const full = join(dirPath, name);
    const rel = `${relPrefix}/${name}`;
    const stat = tryLstat(full);
    if (!stat) continue;
    if ((stat.isFile() || stat.isSocket()) && DAEMON_MARKERS.has(name)) {
      state.daemonMarkers.push(rel);
    } else if (stat.isDirectory()) {
      walkIndexDir(full, rel, state, readDir, depth + 1);
    } else if (stat.isFile() && !IGNORED_INDEX_FILES.has(name)) {
      state.hasFiles = true;
      state.newestMtimeMs = Math.max(state.newestMtimeMs, stat.mtimeMs);
      if (INDEX_META_FILES.has(name) && stat.size <= MAX_INDEX_META_BYTES) inspectIndexMetadata(full, state);
    }
  }
}

function tryLstat(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    // Missing or inaccessible paths return undefined.
  }
  return undefined;
}

function collectIndexWarnings(
  root: string,
  headSha: string | undefined,
  nowMs: number,
  warnings: string[],
  readDir: (dir: string) => string[],
): void {
  const walk: IndexWalk = { hasFiles: false, newestMtimeMs: 0, daemonMarkers: [] };
  for (const dir of INDEX_DIRS) {
    const stat = tryLstat(join(root, dir));
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      warnings.push(warn(`${dir} is a symlink; refusing to treat external path as repo-local index`));
      continue;
    }
    if (!stat.isDirectory()) {
      warnings.push(warn(`${dir} is not a directory`));
      continue;
    }
    walkIndexDir(join(root, dir), dir, walk, readDir);
  }
  for (const marker of walk.daemonMarkers) {
    warnings.push(
      warn(
        `existing daemon artifact detected (${marker}); environment opt-outs do not shut down existing daemons or provide OS isolation`,
      ),
    );
  }
  if (!walk.hasFiles) {
    warnings.push(warn("local index missing under .codegraph/ or .codegraph-wsl/ (optional context only)"));
    return;
  }
  if (headSha && walk.metaCommit && walk.metaCommit !== headSha) {
    warnings.push(warn(`local index is stale (indexed ${walk.metaCommit}, HEAD is ${headSha})`));
    return;
  }
  if (nowMs - walk.newestMtimeMs > INDEX_MAX_AGE_MS) {
    warnings.push(warn("local index appears stale (older than 7 days)"));
    return;
  }
  const gitIndexStat = tryLstat(join(root, ".git", "index"));
  if (gitIndexStat?.isFile() && gitIndexStat.mtimeMs > walk.newestMtimeMs + 1000) {
    warnings.push(warn("local index appears stale (older than .git/index)"));
  }
}

function selectProbeExecutable(configuredEntries: readonly HostMcpInspection[]): string | null {
  if (configuredEntries.length === 0) return "codegraph";
  if (configuredEntries.some((entry) => entry.issues.length > 0)) return null;
  const unique = new Set(configuredEntries.map((entry) => entry.command as string));
  if (unique.size !== 1) return null;
  const [command] = unique;
  return command;
}

async function probeVersionAndSession(
  executable: string,
  options: CodegraphDoctorOptions,
  warnings: string[],
): Promise<{ version?: string; probeOk: boolean; instructionsIgnored?: boolean }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  let versionRun: ExecResult;
  try {
    versionRun = await runOwned(
      [executable, "--version"],
      {
        cwd: options.cwd,
        env: buildCodegraphProbeEnv(options.env),
        timeoutMs,
        maxBytes: DEFAULT_PROBE_MAX_BYTES,
      },
      options.host,
    );
  } catch (error) {
    warnings.push(warn(`"${executable} --version" failed: ${errorMessage(error)}`));
    return { probeOk: false };
  }
  if (versionRun.error?.code === "ENOENT") {
    warnings.push(
      warn(
        `executable "${executable}" not found; provision ${CODEGRAPH_PIN.package}@${CODEGRAPH_PIN.version} independently (optional context only; doctor never installs or repairs)`,
      ),
    );
    return { probeOk: false };
  }
  if (versionRun.error || versionRun.status !== 0) {
    warnings.push(warn(`"${executable} --version" failed`));
    return { probeOk: false };
  }
  const version = firstVersion(versionRun.stdout);
  if (!version) {
    warnings.push(warn(`unable to parse version from "${executable} --version"`));
    return { probeOk: false };
  }
  if (version !== CODEGRAPH_PIN.version) {
    warnings.push(warn(`executable version ${version} does not match pinned ${CODEGRAPH_PIN.version}`));
    return { version, probeOk: false };
  }
  const probe = await probeCodegraphMcpSession({
    executable,
    repoPath: options.cwd,
    env: options.env,
    host: options.host,
    timeoutMs,
  });
  if (!probe.ok) warnings.push(warn(`MCP stdio connection failed: ${probe.reason as string}`));
  return { version, probeOk: probe.ok, instructionsIgnored: probe.instructionsIgnored };
}

/** Runs all warning-only CodeGraph diagnostics for `superman doctor`. */
export async function inspectCodegraphDoctor(options: CodegraphDoctorOptions): Promise<CodegraphDoctorReport> {
  const root = resolve(options.cwd);
  const scan = scanHostMcpConfigs(root);
  const hasLockPin = Boolean(options.lock?.tools.codegraph);
  const hasHostEntry = scan.inspections.some((entry) => entry.hasCodegraph);
  if (!hasLockPin && !hasHostEntry) {
    const anomalyWarnings: string[] = [];
    collectScanIssueWarnings(scan, anomalyWarnings);
    if (anomalyWarnings.length === 0) return { configured: false, warnings: [] };
    return { configured: true, warnings: anomalyWarnings, probeOk: false };
  }
  const warnings: string[] = [];
  collectLockWarnings(options.lock, warnings);
  const { configuredEntries } = collectConfigWarnings(scan, warnings);
  collectGitignoreWarnings(root, warnings);
  collectEnvConflictWarnings(options.env, warnings);
  collectIndexWarnings(root, options.headSha, options.now(), warnings, options.readDir ?? readdirSync);

  const executable = selectProbeExecutable(configuredEntries);
  if (executable === null) return { configured: true, warnings, probeOk: false };
  const result = await probeVersionAndSession(executable, { ...options, cwd: root }, warnings);
  return { configured: true, warnings, ...result };
}
