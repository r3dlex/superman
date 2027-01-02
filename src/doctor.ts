import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseElixirVersion, supportsXrefJson } from "./affected/elixir.ts";
import { inspectRemoteCacheDoctor } from "./cache/remoteDoctor.ts";
import type { LatestTrustedAuditIdentity } from "./cache/safetyLedgerEnvelope.ts";
import { resolveLocalCacheDirectory } from "./cache/store.ts";
import { inspectCodegraphDoctor } from "./codegraphProbe.ts";
import { loadConfigOrFail } from "./config.ts";
import { parseJsonObject } from "./core/json.ts";
import { recordAffectedSafetyDoctorChecks } from "./doctorAffected.ts";
import { type ExecHost, type ExecResult, exec } from "./exec.ts";
import { CARGO_MUTANTS_ENGINE_NAME, readCargoMutantsInstalledVersion } from "./gates/cargoMutantsEngine.ts";
import { MUEX_ENGINE_NAME, readMuexInstalledVersion } from "./gates/muexEngine.ts";
import {
  type EngineVersionResult,
  isEngineDeclaration,
  type MutationEngineConfigEntry,
} from "./gates/mutationEngine.ts";
import {
  declarationHasDecisionCitation,
  evaluateGateStatus,
  type GateStatusDeclaration,
  normalizePlatformLeg,
  type PolicyStage,
} from "./gates/qualityPolicy.ts";
import { loadBootstrapPolicy } from "./gates/stageQuality.ts";
import {
  readStrykerInstalledVersion,
  readStrykerPackagePin,
  STRYKER_ENGINE_NAME,
  verifyStrykerRunnerPin,
} from "./gates/strykerEngine.ts";
import { appKeyProblem, createIdentity, defaultHttp, type Http, IdentityError } from "./identity.ts";
import { formatLockError, type Lock, loadLock } from "./lock.ts";
import { isWazaGateEnabled, parseWazaCliVersion } from "./policy/waza.ts";
import { type ReceiptInput, receiptDirectory, writeReceipt } from "./receipt.ts";
import { escapeRegex, normalizeRemote, parseHttpsRemoteUrl } from "./remote.ts";
import { probeRuntime, RuntimeProbeError } from "./runtime.ts";
import { archgateNpmShimMessage, findArchgateNpmShim, resolveCommandPath, toolEnvironment } from "./toolEnv.ts";
import { RELEASE_VERSION } from "./version.ts";

export type DoctorOptions = {
  cwd: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  http?: Http;
  now?: () => number;
  latestTrustedAudit?: LatestTrustedAuditIdentity;
};

export type DoctorResult = { code: 0 | 1 | 2; stdout: string; stderr: string; receipt?: string };

function approverIn(output: string, approvers: string[]): string | undefined {
  return approvers.find((approver) => new RegExp(`(^|[^\\w-])${escapeRegex(approver)}([^\\w-]|$)`, "mu").test(output));
}

function tokenScopes(output: string): string[] | undefined {
  const line = /Token scopes:\s*(.+)/u.exec(output)?.[1];
  if (!line) return undefined;
  return line
    .split(",")
    .map((scope) => scope.trim().replace(/^['"]|['"]$/gu, ""))
    .filter(Boolean);
}

function firstVersion(output: string): string | undefined {
  return /(?:^|\s)(?:Version:\s*)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/mu.exec(output)?.[1];
}

function tsrsVersion(output: string): string | undefined {
  const tagged = /\btsrs\s+(\S+)/u.exec(output);
  return tagged ? firstVersion(tagged[1]) : firstVersion(output);
}

const PINNED_TOOLS: readonly {
  name: string;
  bin: string;
  envVar?: "ARCHGATE_BIN";
  parse: (output: string) => string | undefined;
}[] = [
  { name: "pnpm", bin: "pnpm", parse: firstVersion },
  { name: "archgate", bin: "archgate", envVar: "ARCHGATE_BIN", parse: firstVersion },
  { name: "tsrs", bin: "tsrs", parse: tsrsVersion },
  { name: "biome", bin: "biome", parse: firstVersion },
  { name: "waza", bin: "waza", parse: parseWazaCliVersion },
];

const TOOL_TIMEOUT_MS = 30_000;
const CREDENTIAL_HELPER_PATTERN = "^credential(\\..+)?\\.helper$";
const ALLOWED_CREDENTIAL_HELPER = /^!(?:[A-Za-z0-9._/@:-]+\/)?gh[ \t]+auth[ \t]+git-credential$/u;

function hostMatches(patternHost: string, targetHost: string): boolean {
  const patternLabels = patternHost.toLowerCase().split(".");
  const targetLabels = targetHost.toLowerCase().split(".");
  if (patternLabels.length !== targetLabels.length) return false;
  return patternLabels.every((label, index) => label === "*" || label === targetLabels[index]);
}

function decodePathSegments(pathname: string): string[] {
  return pathname
    .replace(/\/+$/u, "")
    .split("/")
    .map((segment) => decodeURIComponent(segment));
}

function pathMatches(patternPath: string, targetPath: string): boolean {
  const targetSegments = decodePathSegments(targetPath);
  return decodePathSegments(patternPath).every((segment, index) => segment === targetSegments[index]);
}

function credentialPatternMatch(pattern: string, target: URL): "match" | "no-match" | "invalid" {
  if (!pattern) return "invalid";
  const schemeEnd = pattern.indexOf("://");
  if (schemeEnd === -1) return pattern === target.hostname ? "match" : "no-match";
  try {
    const parsed = new URL(pattern);
    const rawAuthority = pattern.slice(schemeEnd + 3).split("/")[0];
    if (parsed.protocol !== target.protocol) return "no-match";
    if (rawAuthority.includes("@") || pattern.includes("?") || pattern.includes("#")) return "no-match";
    if (!hostMatches(parsed.hostname, target.hostname)) return "no-match";
    if (parsed.port !== target.port) return "no-match";
    return pathMatches(parsed.pathname, target.pathname) ? "match" : "no-match";
  } catch {
    return "invalid";
  }
}

function matchHelperKey(key: string, target: URL): "match" | "no-match" | "invalid" {
  if (key === "credential.helper") return "match";
  const matched = /^credential\.(.*)\.helper$/u.exec(key);
  if (!matched) return "no-match";
  return credentialPatternMatch(matched[1], target);
}

function effectiveCredentialHelpers(output: string, target: URL): string[] {
  const helpers: string[] = [];
  for (const entry of output.split("\0")) {
    if (!entry) continue;
    const newline = entry.indexOf("\n");
    if (newline === -1) {
      helpers.push(entry);
      continue;
    }
    const key = entry.slice(0, newline);
    const value = entry.slice(newline + 1);
    const match = matchHelperKey(key, target);
    if (match === "no-match") continue;
    if (match === "invalid") {
      if (value) helpers.push(value);
      continue;
    }
    if (!value) helpers.length = 0;
    else helpers.push(value);
  }
  return helpers;
}

async function checkPushCredential(options: {
  remoteName: string;
  remoteUrl: string;
  cwd: string;
  env: Record<string, string | undefined>;
  host: ExecHost;
}): Promise<{ status: "pass" } | { status: "fail"; reason: string; tool: boolean }> {
  const target = parseHttpsRemoteUrl(options.remoteUrl);
  if (!target) {
    return {
      status: "fail",
      reason: `push remote ${options.remoteName} must use HTTPS without embedded credentials so Git authenticates with the agent token`,
      tool: false,
    };
  }
  const config = await exec(
    ["git", "config", "--null", "--get-regexp", CREDENTIAL_HELPER_PATTERN],
    { cwd: options.cwd, env: options.env, timeoutMs: TOOL_TIMEOUT_MS },
    options.host,
  );
  if (config.error || (config.status !== 0 && config.status !== 1)) {
    return { status: "fail", reason: "cannot read git credential helpers", tool: true };
  }
  const effective = effectiveCredentialHelpers(config.stdout, target);
  const disallowed = effective.filter((helper) => !ALLOWED_CREDENTIAL_HELPER.test(helper));
  if (disallowed.length) {
    return {
      status: "fail",
      reason: `push remote ${options.remoteName} uses credential helper ${disallowed.join(", ")}`,
      tool: false,
    };
  }
  return { status: "pass" };
}

type PinFailure = { line: string; tool: boolean };

function spawnErrorDetail(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code || error.message;
  }
  return String(error);
}

function formatPinVersionFailure(params: {
  toolName: string;
  program: string;
  pathValue: string | undefined;
  cwd: string;
  detail: string;
}): string {
  const resolved = resolveCommandPath(params.program, params.pathValue, params.cwd) ?? params.program;
  return `${params.toolName} --version failed (${resolved}: ${params.detail})`;
}

function formatExecFailureDetail(result: ExecResult): string {
  if (result.error) return result.error.code;
  if (result.signal) return `signal ${result.signal}`;
  return `exit ${String(result.status)}`;
}

type PinCheckOutcome = { ok: true; version: string } | { ok: false; failure: PinFailure };
type PinCheckContext = { cwd: string; env: Record<string, string | undefined>; host: ExecHost };

async function checkSinglePin(
  tool: (typeof PINNED_TOOLS)[number],
  expected: string,
  ctx: PinCheckContext,
): Promise<PinCheckOutcome> {
  const { cwd, env, host } = ctx;
  const program = (tool.envVar && env[tool.envVar]?.trim()) || tool.bin;
  if (tool.name === "archgate") {
    const shimPath = findArchgateNpmShim(program, env.PATH, cwd);
    if (shimPath) return { ok: false, failure: { line: archgateNpmShimMessage(shimPath), tool: true } };
  }
  let result: ExecResult;
  try {
    result = await exec([program, "--version"], { cwd, env, timeoutMs: TOOL_TIMEOUT_MS }, host);
  } catch (error) {
    return {
      ok: false,
      failure: {
        line: formatPinVersionFailure({
          toolName: tool.name,
          program,
          pathValue: env.PATH,
          cwd,
          detail: spawnErrorDetail(error),
        }),
        tool: true,
      },
    };
  }
  if (result.error?.code === "ENOENT") {
    return { ok: false, failure: { line: `${tool.name} is not installed`, tool: true } };
  }
  if (result.error || result.status !== 0) {
    return {
      ok: false,
      failure: {
        line: formatPinVersionFailure({
          toolName: tool.name,
          program,
          pathValue: env.PATH,
          cwd,
          detail: formatExecFailureDetail(result),
        }),
        tool: true,
      },
    };
  }
  const actual = tool.parse(result.stdout);
  if (!actual) return { ok: false, failure: { line: `${tool.name} version is missing`, tool: false } };
  if (actual !== expected) {
    return {
      ok: false,
      failure: { line: `${tool.name} ${actual} does not match the lock pin ${expected}`, tool: false },
    };
  }
  return { ok: true, version: actual };
}

async function checkPins(
  lock: Lock | undefined,
  cwd: string,
  env: Record<string, string | undefined>,
  host: ExecHost,
): Promise<{ failures: PinFailure[]; versions: Record<string, string> }> {
  const failures: PinFailure[] = [];
  const versions: Record<string, string> = {};
  if (!lock) return { failures, versions };
  const ctx: PinCheckContext = { cwd, env: toolEnvironment(cwd, env), host };
  for (const tool of PINNED_TOOLS) {
    const expected = lock.tools[tool.name];
    if (!expected) continue;
    const outcome = await checkSinglePin(tool, expected, ctx);
    if (outcome.ok) versions[tool.name] = outcome.version;
    else failures.push(outcome.failure);
  }
  return { failures, versions };
}

function matchEngineVersionResult(
  tool: string,
  installed: EngineVersionResult,
  expected: string,
  pinSource: string,
): { ok: true; version: string } | { ok: false; failure: PinFailure } {
  if (!installed.ok) {
    return { ok: false, failure: { line: installed.reason, tool: installed.kind !== "policy-refusal" } };
  }
  if (installed.version !== expected) {
    return {
      ok: false,
      failure: { line: `${tool} ${installed.version} does not match the ${pinSource} pin ${expected}`, tool: false },
    };
  }
  return { ok: true, version: installed.version };
}

async function checkSingleMutationEnginePin(params: {
  tool: string;
  lock: Lock | undefined;
  cwd: string;
  env: Record<string, string | undefined>;
  host: ExecHost;
}): Promise<{ ok: true; version: string } | { ok: false; failure: PinFailure }> {
  const { tool, lock, cwd, env, host } = params;
  if (tool === STRYKER_ENGINE_NAME) {
    const pkgPin = readStrykerPackagePin(cwd);
    const expected = pkgPin ?? lock?.tools.stryker;
    const pinSource = pkgPin !== undefined ? "package.json" : "superman.lock.json";
    if (!expected) return { ok: false, failure: { line: "stryker pin is missing from package.json", tool: false } };
    const matched = matchEngineVersionResult(
      tool,
      await readStrykerInstalledVersion({ cwd, env, host }),
      expected,
      pinSource,
    );
    if (!matched.ok) return matched;
    const runnerCheck = verifyStrykerRunnerPin(cwd);
    if (!runnerCheck.ok) {
      return {
        ok: false,
        failure: { line: runnerCheck.reason, tool: runnerCheck.kind !== "policy-refusal" },
      };
    }
    return matched;
  }
  const expected = lock?.tools[tool];
  if (!expected) return { ok: false, failure: { line: `${tool} pin is missing from superman.lock.json`, tool: false } };
  if (tool === CARGO_MUTANTS_ENGINE_NAME) {
    return matchEngineVersionResult(tool, await readCargoMutantsInstalledVersion({ cwd, env, host }), expected, "lock");
  }
  if (tool === MUEX_ENGINE_NAME) {
    return matchEngineVersionResult(tool, readMuexInstalledVersion(cwd), expected, "lock");
  }
  const probe = { cwd, env: toolEnvironment(cwd, env), timeoutMs: TOOL_TIMEOUT_MS };
  const probed = await exec([tool, "--version"], probe, host);
  if (probed.error?.code === "ENOENT") {
    return { ok: false, failure: { line: `${tool} is not installed`, tool: true } };
  }
  if (probed.status !== 0) {
    return { ok: false, failure: { line: `${tool} --version failed`, tool: true } };
  }
  const actual = firstVersion(probed.stdout);
  if (!actual) return { ok: false, failure: { line: `${tool} version is missing`, tool: false } };
  if (actual !== expected) {
    return { ok: false, failure: { line: `${tool} ${actual} does not match the lock pin ${expected}`, tool: false } };
  }
  return { ok: true, version: actual };
}

type UnmeasuredDoctorDeclaration = {
  languages: string[];
  declarations: GateStatusDeclaration[];
};

const REQUIRED_UNMEASURED_STAGES: readonly PolicyStage[] = ["pre-pr", "ci", "nightly"];
const REQUIRED_UNMEASURED_GATES = ["G5", "G6"] as const;

function findUnmeasuredContradictions(declarations: readonly GateStatusDeclaration[]): PinFailure[] {
  const failures: PinFailure[] = [];
  const seen = new Set<string>();
  for (const decl of declarations) {
    if (decl.gate !== "G5" && decl.gate !== "G6") continue;
    if (decl.status !== "n/a") {
      failures.push({
        line: `contradictory ${decl.gate} declaration (${decl.status}) for ${decl.stage}/${decl.leg}`,
        tool: false,
      });
    }
    if (decl.engine !== undefined || decl.delegatedTo !== undefined) {
      failures.push({
        line: `contradictory ${decl.gate} declaration for ${decl.stage}/${decl.leg}: engine/delegatedTo not allowed when gates.mutation.enabled is false`,
        tool: false,
      });
    }
    const key = `${decl.gate}|${decl.stage}|${normalizePlatformLeg(decl.leg)}`;
    if (seen.has(key)) {
      failures.push({
        line: `contradictory duplicate ${decl.gate} declaration for ${decl.stage}/${decl.leg}`,
        tool: false,
      });
    }
    seen.add(key);
  }
  return failures;
}

function collectRequiredUnmeasuredDeclarations(
  declarations: readonly GateStatusDeclaration[],
  currentLeg: string,
): { failures: PinFailure[]; matched: GateStatusDeclaration[] } {
  const failures: PinFailure[] = [];
  const matched: GateStatusDeclaration[] = [];
  for (const stage of REQUIRED_UNMEASURED_STAGES) {
    for (const gate of REQUIRED_UNMEASURED_GATES) {
      const verdict = evaluateGateStatus({ gate, status: "n/a", reason: "declared unmeasured" }, declarations, {
        stage,
        leg: currentLeg,
      });
      if (!verdict.ok) {
        failures.push({
          line: verdict.reason as string,
          tool: false,
        });
      } else {
        const decl = verdict.declaration as GateStatusDeclaration;
        if (!declarationHasDecisionCitation(decl)) {
          failures.push({
            line: `${gate}: declared unmeasured n/a for ${stage}/${currentLeg} requires a decision citation (<record>#<number>)`,
            tool: false,
          });
        } else {
          matched.push(decl);
        }
      }
    }
  }
  return { failures, matched };
}

function checkUnmeasuredMutationDeclarations(params: {
  mutation: { enabled: boolean; tool?: string; engines?: MutationEngineConfigEntry[] };
  cwd: string;
  env: Record<string, string | undefined>;
}): { failures: PinFailure[]; unmeasured?: UnmeasuredDoctorDeclaration } {
  const { mutation, cwd, env } = params;
  const fail = (line: string): { failures: PinFailure[] } => ({ failures: [{ line, tool: false }] });
  if (!mutation.engines || mutation.engines.length === 0) {
    return fail(
      "gates.mutation.enabled is false without declared N/A engine entries; declared unmeasured requires at least one N/A engine entry",
    );
  }
  if (existsSync(join(cwd, "superman.ratchet.json"))) {
    return fail("declared unmeasured state forbids superman.ratchet.json");
  }
  const bootstrapPath = join(cwd, ".superman", "ci", "bootstrap.json");
  if (!existsSync(bootstrapPath)) {
    return fail("declared unmeasured requires .superman/ci/bootstrap.json");
  }
  try {
    readFileSync(bootstrapPath, "utf8");
  } catch {
    return fail("declared unmeasured cannot read .superman/ci/bootstrap.json");
  }
  const currentLeg = env.SUPERMAN_LEG?.trim() || `${process.platform}-${process.arch}`;
  const loaded = loadBootstrapPolicy(cwd, currentLeg);
  if (!loaded.ok) return fail(loaded.reason);
  const contradictions = findUnmeasuredContradictions(loaded.policy.gateDeclarations);
  const required = collectRequiredUnmeasuredDeclarations(loaded.policy.gateDeclarations, currentLeg);
  const failures = [...contradictions, ...required.failures];
  if (failures.length > 0) return { failures };
  return {
    failures: [],
    unmeasured: {
      languages: mutation.engines.map((entry) => entry.language),
      declarations: required.matched,
    },
  };
}

async function checkMutationEnginePins(params: {
  mutation: { enabled: boolean; tool?: string; engines?: MutationEngineConfigEntry[] } | undefined;
  lock: Lock | undefined;
  cwd: string;
  env: Record<string, string | undefined>;
  host: ExecHost;
}): Promise<{
  checked: number;
  failures: PinFailure[];
  versions: Record<string, string>;
  unmeasured?: UnmeasuredDoctorDeclaration;
}> {
  const failures: PinFailure[] = [];
  const versions: Record<string, string> = {};
  const { mutation, lock, cwd, env, host } = params;
  if (mutation === undefined) return { checked: 0, failures, versions };
  if (!mutation.enabled) {
    const reviewed = checkUnmeasuredMutationDeclarations({ mutation, cwd, env });
    return { checked: 0, failures: reviewed.failures, versions, unmeasured: reviewed.unmeasured };
  }
  const toolsToCheck: string[] = [];
  if (mutation.engines !== undefined) {
    for (const entry of mutation.engines) {
      if (isEngineDeclaration(entry)) toolsToCheck.push(entry.tool);
    }
  } else if (existsSync(join(cwd, "package.json")) || lock?.tools.stryker !== undefined) {
    toolsToCheck.push(STRYKER_ENGINE_NAME);
  }
  for (const tool of toolsToCheck) {
    const res = await checkSingleMutationEnginePin({ tool, lock, cwd, env, host });
    if (res.ok) versions[tool] = res.version;
    else failures.push(res.failure);
  }
  return { checked: toolsToCheck.length, failures, versions };
}

function checkAssetPins(lock: Lock, assetVersions: Record<string, string>): { checked: number; failures: string[] } {
  const failures: string[] = [];
  let checked = 0;
  for (const [name, assetVersion] of Object.entries(assetVersions)) {
    const lockVersion = Object.hasOwn(lock.tools, name) ? lock.tools[name] : undefined;
    if (!lockVersion) continue;
    checked++;
    if (lockVersion !== assetVersion) {
      failures.push(`${name} lock pin ${lockVersion} does not match tool-assets.json ${assetVersion}`);
    }
  }
  return { checked, failures };
}

const CI_AGENT_PREFLIGHT_NA_REASON = "agent-only preflight check skipped in GitHub Actions CI (spec §8.5/§9.3)";
const CI_FORBIDDEN_APP_KEY_REASON = "GitHub App private key must not be present in CI jobs (spec §8.5/§9.3)";

function recordCiAgentPreflightChecks(
  env: Record<string, string | undefined>,
  results: ReceiptInput["results"],
  fail: (gate: string, reason: string, tool?: boolean) => void,
): void {
  for (const gate of ["auth-status", "push-remote", "push-credential"] as const) {
    results.push({ gate, status: "n/a", reason: CI_AGENT_PREFLIGHT_NA_REASON });
  }
  if (env.SUPERMAN_APP_KEY_PATH) {
    fail("identity", CI_FORBIDDEN_APP_KEY_REASON);
  } else {
    results.push({ gate: "identity", status: "n/a", reason: CI_AGENT_PREFLIGHT_NA_REASON });
  }
}

export async function runDoctor(options: DoctorOptions): Promise<DoctorResult> {
  const loaded = loadConfigOrFail(options.cwd);
  if (!loaded.ok) return loaded.failure;
  if (!options.host) return { code: 0, stdout: "doctor: ok\n", stderr: "" };

  const typed = loaded.config;
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const started = now();
  const host = options.host;
  const cwd = options.cwd;
  const failures: string[] = [];
  const diagnostics: string[] = [];
  const results: ReceiptInput["results"] = [];
  const tools: Record<string, unknown> = { superman: RELEASE_VERSION };
  let toolError = false;

  const pass = (gate: string) => results.push({ gate, status: "pass" });
  const fail = (gate: string, reason: string, tool = false) => {
    failures.push(`doctor: ${reason}`);
    results.push({ gate, status: "fail", reason });
    if (tool) toolError = true;
  };
  const unarmed = (gate: string, reason: string, evidence?: Record<string, unknown>) => {
    diagnostics.push(`doctor: ${reason}`);
    results.push({ gate, status: "unarmed", reason, ...(evidence ? { evidence } : {}) });
  };

  pass("config");

  if (env.TSRS_FAST !== undefined) fail("tsrs", "TSRS_FAST is set; the pinned tsrs run is not reproducible");
  else pass("tsrs");

  if (env.ARCHGATE_TELEMETRY !== "0") {
    const value = env.ARCHGATE_TELEMETRY === undefined ? "not set" : JSON.stringify(env.ARCHGATE_TELEMETRY);
    fail("archgate", `ARCHGATE_TELEMETRY is ${value}; expected "0"`);
  } else pass("archgate");

  if (env.GITHUB_ACTIONS === "true") {
    recordCiAgentPreflightChecks(env, results, fail);
  } else {
    const auth = await exec(["gh", "auth", "status"], { cwd, env, timeoutMs: TOOL_TIMEOUT_MS }, host);
    const authOutput = `${auth.stdout}\n${auth.stderr}`;
    if (auth.error?.code === "ENOENT") fail("auth-status", "gh is not installed", true);
    else if (auth.error) fail("auth-status", "gh auth status failed", true);
    else {
      const approver = approverIn(authOutput, typed.identity.approvers);
      if (approver) fail("auth-status", `gh auth status names an approver: ${approver}`);
      else pass("auth-status");
    }

    const identity = createIdentity(typed, {
      cwd,
      env,
      http: options.http ?? defaultHttp,
      now,
    });

    const remote = identity.pushRemote();
    const push = await exec(
      ["git", "remote", "get-url", "--push", "--all", remote.name],
      { cwd, env, timeoutMs: TOOL_TIMEOUT_MS },
      host,
    );
    if (push.error || push.status !== 0) {
      fail("push-remote", `push remote ${remote.name} is not configured`, Boolean(push.error));
    } else if (normalizeRemote(push.stdout) !== remote.repo.toLowerCase()) {
      fail("push-remote", `push remote ${remote.name} is ${normalizeRemote(push.stdout)}, expected ${remote.repo}`);
    } else {
      pass("push-remote");
      const credential = await checkPushCredential({
        remoteName: remote.name,
        remoteUrl: push.stdout,
        cwd,
        env,
        host,
      });
      if (credential.status === "pass") pass("push-credential");
      else fail("push-credential", credential.reason, credential.tool);
    }

    let machineLogin: string | undefined;
    if (typed.identity.agent.mode === "app") {
      const suppliedKey = env.GH_TOKEN ? "GH_TOKEN" : env.GITHUB_TOKEN ? "GITHUB_TOKEN" : undefined;
      if (suppliedKey) fail("identity", `independently supplied ${suppliedKey} cannot be verified as the agent`);
      else {
        const keyProblem = appKeyProblem(env);
        if (keyProblem) fail("identity", keyProblem);
        else {
          try {
            await identity.token();
            pass("identity");
          } catch (error) {
            if (!(error instanceof IdentityError)) throw error;
            fail("identity", error.message, error.tool);
          }
        }
      }
    } else {
      const user = await exec(["gh", "api", "/user"], { cwd, env, timeoutMs: TOOL_TIMEOUT_MS }, host);
      if (user.error || user.status !== 0) fail("identity", "identity check failed", true);
      else {
        const login = parseJsonObject(user.stdout)?.login;
        if (typeof login !== "string") fail("identity", "identity check failed", true);
        else if (typed.identity.approvers.includes(login)) fail("identity", `agent identity is an approver: ${login}`);
        else if (login !== identity.expectedAuthor()) {
          fail("identity", `agent login is ${login}, expected ${identity.expectedAuthor()}`);
        } else {
          machineLogin = login;
          pass("identity");
        }
      }
      const scopes = tokenScopes(authOutput);
      if (!scopes) unarmed("scopes", "machine-user token scopes are not reported by gh auth status");
      else if (!scopes.includes("repo") || !scopes.includes("workflow")) {
        fail("scopes", `machine-user token lacks the repo/workflow scopes: ${scopes.join(", ")}`);
      } else pass("scopes");
      if (machineLogin) {
        const permission = await exec(
          ["gh", "api", `repos/${typed.forge.repo}/collaborators/${machineLogin}/permission`],
          { cwd, env, timeoutMs: TOOL_TIMEOUT_MS },
          host,
        );
        if (permission.error || permission.status !== 0) {
          fail("permission", "cannot read the machine-user collaborator permission", true);
        } else {
          const value = parseJsonObject(permission.stdout)?.permission;
          if (typeof value !== "string") {
            fail("permission", "cannot read the machine-user collaborator permission", true);
          } else if (value !== "read") fail("permission", `machine-user permission is ${value}, expected read`);
          else pass("permission");
        }
      }
    }
  }

  const { lock, errors: lockErrors } = loadLock(cwd);
  if (lockErrors.length) for (const error of lockErrors) fail("lock", formatLockError(error));
  else pass("lock");

  const pins = await checkPins(lock, cwd, env, host);
  for (const failure of pins.failures) fail("pins", failure.line, failure.tool);
  const missingWazaPin = Boolean(lock && isWazaGateEnabled(typed.gates.waza) && !lock.tools.waza);
  if (missingWazaPin) {
    fail("pins", "waza pin is missing from superman.lock.json");
  }
  if (lock && !pins.failures.length && !missingWazaPin && Object.keys(pins.versions).length) {
    pass("pins");
  }
  for (const [name, version] of Object.entries(pins.versions)) tools[name] = version;

  const enginePins = await checkMutationEnginePins({ mutation: typed.gates.mutation, lock, cwd, env, host });
  for (const failure of enginePins.failures) fail("mutation-engines", failure.line, failure.tool);
  if (enginePins.unmeasured) {
    const summary = `declared unmeasured (G5/G6 n/a for ${enginePins.unmeasured.languages.join(", ")})`;
    diagnostics.push(`doctor: mutation-engines: ${summary}`);
    results.push({
      gate: "mutation-engines",
      status: "pass",
      reason: summary,
      evidence: {
        mode: "declared-unmeasured",
        languages: enginePins.unmeasured.languages,
        declarations: enginePins.unmeasured.declarations,
      },
    });
    tools.mutation = { mode: "declared-unmeasured", languages: enginePins.unmeasured.languages };
  } else if (enginePins.checked > 0 && !enginePins.failures.length) {
    pass("mutation-engines");
  }
  for (const [name, version] of Object.entries(enginePins.versions)) tools[name] = version;

  const trivyBin = env.TRIVY_BIN || "trivy";
  const trivyProbe = { cwd, env: toolEnvironment(cwd, env, { also: "trivy" }), timeoutMs: TOOL_TIMEOUT_MS };
  const trivy = await exec([trivyBin, "--version"], trivyProbe, host);
  if (trivy.error?.code === "ENOENT") {
    unarmed("trivy", "trivy not found; full local pre-PR/CI is blocked without the required scan");
  } else if (trivy.error || trivy.status !== 0) {
    fail("trivy", "trivy --version failed", true);
  } else {
    const actual = firstVersion(trivy.stdout);
    const expected = lock?.tools.trivy;
    if (!actual) fail("trivy", "trivy version is missing");
    else if (lock && !expected) fail("trivy", "trivy pin is missing from superman.lock.json");
    else if (expected && actual !== expected) fail("trivy", `trivy ${actual} does not match the lock pin ${expected}`);
    else {
      tools.trivy = actual;
      pass("trivy");
    }
  }

  if (statSync(resolve(cwd, "mix.exs"), { throwIfNoEntry: false })?.isFile()) {
    const elixirProbe = { cwd, env: toolEnvironment(cwd, env), timeoutMs: TOOL_TIMEOUT_MS };
    const elixir = await exec(["elixir", "--version"], elixirProbe, host);
    if (elixir.error?.code === "ENOENT") {
      unarmed(
        "elixir",
        "elixir not found; Elixir affected analysis requires Elixir >= 1.19 for mix xref graph --format json",
      );
    } else if (elixir.error || elixir.status !== 0) {
      fail("elixir", "elixir --version failed", true);
    } else {
      const parsed = parseElixirVersion(elixir.stdout);
      if (!parsed) fail("elixir", "elixir version is missing");
      else {
        tools.elixir = parsed.raw;
        if (!supportsXrefJson(parsed)) {
          unarmed(
            "elixir",
            `elixir ${parsed.raw} is older than 1.19; mix xref graph --format json is unavailable, so affected selection degrades to app-level package precision`,
          );
        } else pass("elixir");
      }
    }
  }

  const nodeMajor = lock?.tools.node;
  if (!lock) {
  } else if (!nodeMajor) fail("runtime", "Node pin is missing from superman.lock.json");
  else {
    try {
      const probe = await probeRuntime({ cwd, env: toolEnvironment(cwd, env), host, nodeMajor });
      for (const failure of probe.check.failures) fail("runtime", failure);
      if (!probe.check.failures.length) pass("runtime");
      for (const item of probe.check.unarmed) unarmed(item.check, item.reason);
      const assetPins = checkAssetPins(lock, probe.assetVersions);
      for (const failure of assetPins.failures) fail("tool-assets", failure);
      if (assetPins.checked > 0 && !assetPins.failures.length) pass("tool-assets");
      if (probe.observed.denoVersion) tools.deno = probe.observed.denoVersion;
      if (probe.observed.nodeVersion) tools.node = probe.observed.nodeVersion;
      tools.runtime = {
        form: probe.observed.form,
        entrypoint: probe.observed.mainModule,
        executable: probe.observed.execPath,
        executableSha256: probe.observed.executableSha256,
        v8: probe.observed.v8,
        typescript: probe.observed.typescript,
        nodeDenoGlobal: probe.observed.nodeDenoGlobal,
        digests: probe.observed.digests,
      };
    } catch (error) {
      if (!(error instanceof RuntimeProbeError)) throw error;
      fail("runtime", error.message, true);
    }
  }

  const gitPath = await exec(
    ["git", "rev-parse", "--git-path", "superman/receipts"],
    { cwd, env, timeoutMs: TOOL_TIMEOUT_MS },
    host,
  );
  const head = await exec(["git", "rev-parse", "HEAD"], { cwd, env, timeoutMs: TOOL_TIMEOUT_MS }, host);
  const headSha = !head.error && head.status === 0 ? head.stdout.trim() : undefined;

  const codegraph = await inspectCodegraphDoctor({
    cwd,
    headSha,
    lock,
    env,
    host,
    now,
    timeoutMs: TOOL_TIMEOUT_MS,
  });
  if (codegraph.configured) {
    if (codegraph.warnings.length > 0) {
      for (const warning of codegraph.warnings) unarmed("codegraph", warning);
    } else {
      tools.codegraph = codegraph.version as string;
      pass("codegraph");
    }
  }

  const remoteCache = inspectRemoteCacheDoctor(typed.affected?.cache?.remote, env, typed.forge.baseBranch);
  tools.remoteCache = remoteCache.mode;
  if (remoteCache.mode === "read-only" || remoteCache.mode === "read-write") {
    diagnostics.push(`doctor: remote cache tier: ${remoteCache.mode}`);
    results.push({
      gate: "remote-cache",
      status: "pass",
      reason: `remote cache tier: ${remoteCache.mode}`,
      evidence: { mode: remoteCache.mode, detail: remoteCache.detail },
    });
  } else if (remoteCache.configured) {
    unarmed("remote-cache", `remote cache tier: off (${remoteCache.detail})`);
  } else {
    results.push({
      gate: "remote-cache",
      status: "pass",
      reason: "remote cache tier: off",
      evidence: { mode: "off", detail: remoteCache.detail },
    });
  }

  const localCache = await resolveLocalCacheDirectory(cwd, { host, env });
  await recordAffectedSafetyDoctorChecks({
    cwd,
    config: typed,
    lock,
    env,
    now,
    localCache,
    latestTrustedAudit: options.latestTrustedAudit,
    tools,
    results,
    pass,
    fail,
    unarmed,
  });

  let receiptPath: string | undefined;
  if (gitPath.error || gitPath.status !== 0 || !headSha) {
    fail("receipt", "cannot resolve the receipt location", true);
  } else {
    const directory = receiptDirectory(cwd, gitPath.stdout.trim());
    receiptPath = resolve(directory, `doctor-${headSha}-${started}.json`);
    try {
      writeReceipt(receiptPath, {
        kind: "doctor",
        repo: typed.forge.repo,
        headSha,
        results,
        verdict: failures.length ? "fail" : undefined,
        tools,
        startedAt: new Date(started).toISOString(),
        durationMs: Math.max(0, Math.round(now() - started)),
      });
    } catch (error) {
      receiptPath = undefined;
      fail("receipt", `cannot write the doctor receipt: ${(error as Error).message}`, true);
    }
  }

  const diagnostic = diagnostics.length ? `${diagnostics.join("\n")}\n` : "";
  if (failures.length) {
    return {
      code: toolError ? 2 : 1,
      stdout: "",
      stderr: `${failures.join("\n")}\n${diagnostic}`,
      receipt: receiptPath,
    };
  }
  return { code: 0, stdout: `doctor: ok\n${diagnostic}`, stderr: "", receipt: receiptPath };
}
