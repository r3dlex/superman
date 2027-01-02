import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { type SupermanConfig, typecheckArgvs } from "../config.ts";
import { type ExecHost, type ExecResult, exec, runOwned } from "../exec.ts";
import { matchesAny } from "../glob.ts";
import type { BehaviorReplay, RefactorReplay, RefactorReplayCommit, ReplayOutcome } from "../receipt.ts";
import { runInTurn, type ToolRun } from "../runTool.ts";
import {
  countLeftOut,
  type LeftOut,
  linkSnapshotNodeModules,
  pickSet,
  toolEnvironment,
  withLeftOut,
} from "../toolEnv.ts";

export type BehaviorReplayInput = {
  cwd: string;
  baseSha: string;
  candidateSha: string;
  config: SupermanConfig;
  changedFiles: readonly string[];
  baseTree?: ReadonlyMap<string, string>;
  candidateTree?: ReadonlyMap<string, string>;
  policyInputs?: readonly string[];
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
};

export type BehaviorReplayResult = {
  ok: boolean;
  kind?: "unimplemented";
  reason?: string;
  behaviorReplay?: BehaviorReplay;
};

export type RefactorReplayInput = {
  cwd: string;
  baseSha: string;
  candidateSha: string;
  config: SupermanConfig;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
};

export type RefactorReplayResult = {
  ok: boolean;
  kind?: "unimplemented";
  reason?: string;
  refactorReplay?: RefactorReplay;
};

type TreeRecord = { raw: string; mode?: string };
type TreePair = { base: ReadonlyMap<string, TreeRecord>; candidate: ReadonlyMap<string, TreeRecord> };
type GitContext = { host?: ExecHost; env?: Record<string, string | undefined> };
type AssertionReport = {
  ancestorTitles: unknown;
  title: unknown;
  fullName: unknown;
  status: unknown;
  failureMessages: unknown;
};
type FileReport = {
  name: unknown;
  status: unknown;
  message: unknown;
  assertionResults: unknown;
};
type VitestJsonReport = {
  numTotalTestSuites: number;
  numPassedTestSuites: number;
  numFailedTestSuites: number;
  numPendingTestSuites: number;
  numTotalTests: number;
  numPassedTests: number;
  numFailedTests: number;
  numPendingTests: number;
  numTodoTests: number;
  success: boolean;
  testResults: FileReport[];
};
type CompletionTestEntry = { file: string; fullName: string; status: string };
type CompletionReport = {
  schema: unknown;
  modules: unknown;
  tests: CompletionTestEntry[];
  suiteErrors: unknown;
  unhandledErrors: unknown;
  hookFailures: unknown;
  unfinishedHooks: unknown;
  reason: unknown;
};
type SnapshotEval = LeftOut & {
  outcome: ReplayOutcome;
  total: number;
  failed: number;
  identities: string[];
  unloaded: string[];
};
type RunContext = {
  name: "base" | "candidate";
  snapshotPath: string;
  basePath: string;
  candidatePath: string;
  temporary: string;
  reporterPath: string;
  tests: readonly string[];
  candidateTree: ReadonlyMap<string, TreeRecord>;
  config: SupermanConfig;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  timeoutMs: number;
};
type ParsedSuiteData = {
  passed: number;
  failed: number;
  missingSymbols: { path: string; symbol: string }[];
  unloadedModules: { path: string; specifier: string }[];
  identities: string[];
  statuses: string[];
  reported: string[];
  suites: Map<string, boolean>;
};
type PreparedBehavior = {
  tests: string[];
  testInputs: string[];
  testInputsHash: string;
  candidateTree: ReadonlyMap<string, TreeRecord>;
};

const DEFAULT_REPLAY_TIMEOUT_MS = 90_000;
const DEFAULT_REFACTOR_REPLAY_TIMEOUT_MS = 600_000;
const TYPECHECK_TIMEOUT_MS = 20_000;
const REFACTOR_REPLAY_TEST_TIMEOUT_MS = 180_000;
const MAX_REPLAY_BYTES = 16 * 1024 * 1024;
const MAX_DIAGNOSTIC_DETAIL_LENGTH = 160;
const TREE_META = /^([0-7]{6}) \S+ [0-9a-f]{40,64}$/u;
const TREE_RECORD = /^(([0-7]{6}) \S+ [0-9a-f]{40,64})\t(.+)$/u;
const CANNOT_FIND_MODULE = /^Cannot find module '([^']+)' imported from /u;
const MISSING_SYMBOL_RUNTIME = /^TypeError: \(0 , __vite_ssr_import_\d+__\.(\w+)\) is not a function(?:\r?\n|$)/u;
const TS2305 = /^([^\s(]+)\(\d+,\d+\): error TS2305: Module '"([^"]+)"' has no exported member '([^']+)'\.$/u;
const TS2307 =
  /^([^\s(]+)\(\d+,\d+\): error TS2307: Cannot find module '([^']+)' or its corresponding type declarations\.$/u;

const REPORT_INT_FIELDS = [
  "numTotalTestSuites",
  "numPassedTestSuites",
  "numFailedTestSuites",
  "numPendingTestSuites",
  "numTotalTests",
  "numPassedTests",
  "numFailedTests",
  "numPendingTests",
  "numTodoTests",
] as const;

const COMPLETION_REPORTER_SOURCE = [
  'import { writeFileSync } from "node:fs";',
  "class ReplayCompletionReporter {",
  "  hooks = new Map();",
  "  hookFailures = 0;",
  "  onHookStart(hook) {",
  "    const entity = hook.entity;",
  "    this.hooks.set(entity, entity.errors?.().length ?? entity.result?.().errors?.length ?? 0);",
  "  }",
  "  onHookEnd(hook) {",
  "    const entity = hook.entity;",
  "    const count = entity.errors?.().length ?? entity.result?.().errors?.length ?? 0;",
  "    if (!this.hooks.has(entity) || count > (this.hooks.get(entity) ?? 0)) this.hookFailures++;",
  "    this.hooks.delete(entity);",
  "  }",
  "  onTestRunEnd(modules, errors, reason) {",
  "    const path = process.env.SUPERMAN_REPLAY_COMPLETION;",
  '    if (!path) throw new Error("Missing replay completion destination");',
  "    const tests = modules.flatMap((mod) =>",
  "      [...mod.children.allTests()].map((test) => {",
  "        const ancestors = [];",
  '        for (let parent = test.parent; parent?.type === "suite"; parent = parent.parent) {',
  "          ancestors.unshift(parent.name);",
  "        }",
  "        return {",
  "          file: mod.moduleId,",
  '          fullName: [...ancestors, test.name].join(" "),',
  "          status: test.result().state,",
  "        };",
  "      }),",
  "    );",
  "    const suiteErrors = modules.reduce(",
  "      (count, mod) =>",
  "        count +",
  "        mod.errors().length +",
  "        [...mod.children.allSuites()].reduce((sum, suite) => sum + suite.errors().length, 0),",
  "      0,",
  "    );",
  "    writeFileSync(",
  "      path,",
  "      JSON.stringify({",
  "        schema: 1,",
  "        modules: modules.length,",
  "        tests,",
  "        suiteErrors,",
  "        unhandledErrors: errors.length,",
  "        hookFailures: this.hookFailures,",
  "        unfinishedHooks: this.hooks.size,",
  "        reason,",
  "      }),",
  "    );",
  "  }",
  "}",
  "export default ReplayCompletionReporter;",
  "",
].join("\n");

function baseName(token: string): string {
  const normalized = token.replaceAll("\\", "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

function isVitestToken(token: string | undefined): boolean {
  if (!token) return false;
  const name = baseName(token);
  return name === "vitest" || name === "vitest.mjs";
}

function isVitestCommand(argv: readonly string[]): boolean {
  if (!argv.length || argv.includes("related")) return false;
  if (isVitestToken(argv[0])) return true;
  const first = baseName(argv[0]);
  if (first === "pnpm" && argv[1] === "exec" && isVitestToken(argv[2])) return true;
  return first === "node" && isVitestToken(argv[1]);
}

function isSafeRelativePath(path: string): boolean {
  return (
    !path.includes("\\") && !path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  );
}

function isRegularFileMode(mode: string): boolean {
  return mode === "100644" || mode === "100755";
}

function safeRealpath(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}

function gitEnv(baseEnv?: Record<string, string | undefined>): Record<string, string | undefined> {
  return {
    ...(baseEnv ?? process.env),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

type ReplayTool = {
  config: SupermanConfig;
  temporary: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  timeoutMs: number;
};

function runnerEnv(
  snapshotPath: string,
  { config, temporary, env }: ReplayTool,
  completionPath?: string,
): Record<string, string | undefined> {
  const declared = config.gates.env ?? [];
  const tool = toolEnvironment(snapshotPath, env, { declared });
  const archgateBin = tool.ARCHGATE_BIN?.trim();
  const denoBin = tool.SUPERMAN_DENO_BIN?.trim();
  return {
    ...pickSet(tool, declared),
    PATH: tool.PATH,
    ...(archgateBin ? { ARCHGATE_BIN: archgateBin } : {}),
    ...(denoBin ? { SUPERMAN_DENO_BIN: denoBin } : {}),
    HOME: join(temporary, "home"),
    TMPDIR: temporary,
    TEMP: temporary,
    TMP: temporary,
    CI: "true",
    NO_COLOR: "1",
    TSRS_FAST: undefined,
    ARCHGATE_TELEMETRY: "0",
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
    PNPM_CONFIG_IGNORE_SCRIPTS: "true",
    PNPM_CONFIG_IGNORE_PNPMFILE: "true",
    PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: "false",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    ...(completionPath ? { SUPERMAN_REPLAY_COMPLETION: completionPath } : {}),
  };
}

async function runReplayTool(
  cwd: string,
  argv: readonly string[],
  tool: ReplayTool,
  completionPath?: string,
): Promise<ToolRun> {
  const env = runnerEnv(cwd, tool, completionPath);
  const { timeoutMs, host } = tool;
  const limits = { timeoutMs, maxBytes: MAX_REPLAY_BYTES, killSignal: "SIGKILL" } as const;
  const result = await runOwned(argv, { cwd, env, ...limits }, host);
  return { ...result, leftOut: countLeftOut(tool.env, env) };
}

async function runGit(cwd: string, args: readonly string[], ctx: GitContext): Promise<ExecResult> {
  return exec(
    ["git", "-c", "core.hooksPath=/dev/null", "-c", "init.templateDir=", ...args],
    { cwd, env: gitEnv(ctx.env), maxBytes: MAX_REPLAY_BYTES },
    ctx.host,
  );
}

function wrapProvidedTree(provided: ReadonlyMap<string, string>): Map<string, TreeRecord> {
  const tree = new Map<string, TreeRecord>();
  for (const [file, raw] of provided) {
    tree.set(file, { raw, mode: TREE_META.exec(raw)?.[1] });
  }
  return tree;
}

async function loadTree(
  cwd: string,
  revision: string,
  provided: ReadonlyMap<string, string> | undefined,
  ctx: GitContext,
): Promise<Map<string, TreeRecord> | undefined> {
  if (provided) return wrapProvidedTree(provided);
  const res = await runGit(cwd, ["ls-tree", "-r", "-z", revision], ctx);
  if (res.error || res.status !== 0) return undefined;
  const tree = new Map<string, TreeRecord>();
  for (const record of res.stdout.split("\0")) {
    if (!record) continue;
    const match = TREE_RECORD.exec(record);
    if (!match) return undefined;
    tree.set(match[3], { raw: match[1], mode: match[2] });
  }
  return tree;
}

async function materializeSnapshot(
  spec: { sourceRoot: string; temporary: string; name: string; sha: string },
  ctx: GitContext,
): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
  const snapshotPath = join(spec.temporary, spec.name);
  const steps: readonly (readonly string[])[] = [
    ["clone", "--quiet", "--no-checkout", "--no-hardlinks", "--", spec.sourceRoot, snapshotPath],
    ["-C", snapshotPath, "read-tree", spec.sha],
    ["-C", snapshotPath, "checkout-index", "--all"],
    ["-C", snapshotPath, "update-ref", "--no-deref", "HEAD", spec.sha],
  ];
  for (const args of steps) {
    const res = await runGit(spec.temporary, args, ctx);
    if (res.error || res.status !== 0) {
      const detail = res.error?.message ?? (res.stderr.trim() || "git failed");
      return { ok: false, reason: `G9: failed to materialize ${spec.name} snapshot: ${detail}` };
    }
  }
  linkSnapshotNodeModules(spec.sourceRoot, snapshotPath);
  return { ok: true, path: snapshotPath };
}

function blocked(reason: string): SnapshotEval {
  return { outcome: { status: "blocked", reason }, total: 0, failed: 0, identities: [], unloaded: [] };
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {}
}

function parseVitestReport(raw: string): VitestJsonReport | undefined {
  const value = parseJson(raw);
  if (!value) return undefined;
  const obj = value as Record<string, unknown>;
  for (const key of REPORT_INT_FIELDS) {
    if (!Number.isInteger(obj[key]) || (obj[key] as number) < 0) return undefined;
  }
  if (typeof obj.success !== "boolean" || !Array.isArray(obj.testResults)) return undefined;
  return obj as unknown as VitestJsonReport;
}

function isCompletionTestEntry(value: unknown): value is CompletionTestEntry {
  if (!value) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.file === "string" && typeof entry.fullName === "string" && typeof entry.status === "string";
}

function parseCompletion(raw: string): CompletionReport | undefined {
  const value = parseJson(raw);
  if (!value) return undefined;
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.tests) || !obj.tests.every(isCompletionTestEntry)) return undefined;
  return obj as unknown as CompletionReport;
}

function checkTypeDiagnostics(
  ctx: RunContext,
  lines: readonly string[],
  missingSymbols: readonly { path: string; symbol: string }[],
  unloadedModules: readonly { path: string; specifier: string }[],
): boolean {
  const symbols = lines.map((line) => TS2305.exec(line));
  const modules = lines.map((line) => TS2307.exec(line));
  const targetOf = (item: RegExpExecArray) =>
    relative(ctx.basePath, resolve(ctx.basePath, dirname(item[1]), item[2])).replaceAll("\\", "/");
  const isProduct = (target: string) => target.startsWith("src/") && !matchesAny(ctx.config.paths.tests, target);
  if (lines.some((_, index) => !symbols[index] && !modules[index])) return false;
  if (
    symbols.some(
      (item) =>
        item &&
        (!missingSymbols.some((entry) => entry.path === item[1] && entry.symbol === item[3]) ||
          !isProduct(targetOf(item))),
    )
  ) {
    return false;
  }
  if (missingSymbols.some((entry) => !symbols.some((item) => item?.[1] === entry.path && item[3] === entry.symbol))) {
    return false;
  }
  if (
    modules.some((item) => {
      if (!item) return false;
      const target = targetOf(item);
      return !ctx.tests.includes(item[1]) || !isProduct(target) || !ctx.candidateTree.has(target);
    })
  ) {
    return false;
  }
  return !unloadedModules.some(
    (entry) => !modules.some((item) => item?.[1] === entry.path && item[2] === entry.specifier),
  );
}

async function confirmMissingWithTypecheck(
  ctx: RunContext,
  missingSymbols: readonly { path: string; symbol: string }[],
  unloadedModules: readonly { path: string; specifier: string }[],
): Promise<string | undefined> {
  if (!ctx.config.gates.typecheck.length) {
    return "G9: missing symbol or module compiler evidence unavailable";
  }
  const compile = (cwd: string) =>
    runInTurn(typecheckArgvs(ctx.config.gates.typecheck), (argv) =>
      runReplayTool(cwd, argv.includes("--pretty") ? argv : [...argv, "--pretty", "false"], {
        ...ctx,
        timeoutMs: Math.min(ctx.timeoutMs, TYPECHECK_TIMEOUT_MS),
      }),
    );
  const baseTypes = await compile(ctx.basePath);
  const candidateTypes = await compile(ctx.candidatePath);
  const baseErrors = baseTypes.filter((types) => types.status !== 0);
  const baseFailed =
    baseErrors.length === 0 ||
    baseErrors.some((types) => types.status !== 2 || !types.stdout.trim()) ||
    baseTypes.some((types) => Boolean(types.stderr.trim()));
  const candFailed = candidateTypes.some(
    (types) => types.status !== 0 || Boolean(types.stderr.trim()) || Boolean(types.stdout.trim()),
  );
  if (baseFailed || candFailed) {
    return "G9: missing symbol or module compiler evidence unavailable or candidate compilation failed";
  }
  const lines = baseErrors.flatMap((types) => types.stdout.trim().split(/\r?\n/u));
  return checkTypeDiagnostics(ctx, lines, missingSymbols, unloadedModules)
    ? undefined
    : "G9: failure is not a compiler-confirmed missing product symbol or module";
}

function readVerifiedEvidence(
  ctx: RunContext,
  result: ExecResult,
  reportPath: string,
  completionPath: string,
): { report: VitestJsonReport; completion: CompletionReport } | string {
  if (result.error || result.signal) {
    return `G9: ${ctx.name} tool failure: ${result.error?.message ?? `signal ${String(result.signal)}`}`;
  }
  if (!existsSync(reportPath)) return `G9: ${ctx.name} missing JSON report`;
  if (result.stderr.trim()) return `G9: ${ctx.name} stderr/unhandled error: ${result.stderr.trim()}`;
  const stdoutTrim = result.stdout.trim();
  const expectedOut = [reportPath, safeRealpath(reportPath)].map((p) => `JSON report written to ${p}`);
  if (!expectedOut.includes(stdoutTrim)) return `G9: ${ctx.name} unhandled error or unknown tool output`;
  if (!existsSync(completionPath)) return `G9: ${ctx.name} missing completion evidence`;
  const completion = parseCompletion(readFileSync(completionPath, "utf8"));
  if (!completion) return `G9: ${ctx.name} corrupt completion evidence`;
  if (completion.hookFailures !== 0 || completion.unfinishedHooks !== 0) {
    return `G9: ${ctx.name} fixture/hook failure`;
  }
  const expectedReason = result.status === 0 ? "passed" : "failed";
  if (
    completion.schema !== 1 ||
    completion.modules !== ctx.tests.length ||
    completion.unhandledErrors !== 0 ||
    typeof completion.suiteErrors !== "number" ||
    completion.reason !== expectedReason
  ) {
    return `G9: ${ctx.name} unhandled error or incomplete execution`;
  }
  const report = parseVitestReport(readFileSync(reportPath, "utf8"));
  if (!report || report.testResults.length !== ctx.tests.length) {
    return `G9: ${ctx.name} invalid report or incomplete test files`;
  }
  return { report, completion };
}

async function evaluateSnapshot(ctx: RunContext): Promise<SnapshotEval> {
  const reportPath = join(ctx.temporary, `${ctx.name}.json`);
  const completionPath = join(ctx.temporary, `${ctx.name}-completion.json`);
  const argv = [
    ...ctx.config.gates.test,
    ...ctx.tests.map((file) => `./${file}`),
    "--reporter=json",
    "--reporter",
    ctx.reporterPath,
    "--outputFile",
    reportPath,
    "--no-cache",
  ];
  const result = await runReplayTool(ctx.snapshotPath, argv, ctx, completionPath);
  const evidence = readVerifiedEvidence(ctx, result, reportPath, completionPath);
  const evaluated =
    typeof evidence === "string"
      ? blocked(evidence)
      : await validateAssertions(ctx, evidence.report, evidence.completion, result.status);
  return result.error || result.status !== 0 ? { ...evaluated, leftOut: result.leftOut } : evaluated;
}

function hasValidAssertionIdentity(assertion: AssertionReport): boolean {
  return (
    Array.isArray(assertion.ancestorTitles) &&
    assertion.ancestorTitles.every((title) => typeof title === "string") &&
    typeof assertion.title === "string" &&
    assertion.title.length > 0 &&
    assertion.fullName === [...assertion.ancestorTitles, assertion.title].join(" ")
  );
}

function recordSuiteAncestors(
  suites: Map<string, boolean>,
  relPath: string,
  ancestors: readonly string[],
  failed: boolean,
): void {
  suites.set(`${relPath}#[]`, suites.get(`${relPath}#[]`) === true || failed);
  const prefix: string[] = [];
  for (const ancestor of ancestors) {
    prefix.push(ancestor);
    const id = `${relPath}#${JSON.stringify(prefix)}`;
    suites.set(id, suites.get(id) === true || failed);
  }
}

function stripControlChars(line: string): string {
  let cleaned = "";
  for (const ch of line) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f) cleaned += ch;
    else if (code === 0x09) cleaned += " ";
  }
  return cleaned;
}

function sanitizeDiagnosticLine(raw: string): string {
  for (const line of raw.replaceAll("\r", "\n").split("\n")) {
    const single = stripControlChars(line).replace(/ +/gu, " ").trim();
    if (single) {
      return single.length > MAX_DIAGNOSTIC_DETAIL_LENGTH
        ? `${single.slice(0, MAX_DIAGNOSTIC_DETAIL_LENGTH - 3)}...`
        : single;
    }
  }
  return "";
}

function formatStatusLabel(status: unknown): string {
  if (typeof status !== "string") return "unknown";
  return sanitizeDiagnosticLine(status) || "<empty>";
}

function formatNonAssertionFailure(
  name: "base" | "candidate",
  relPath: string,
  status: unknown,
  messages: readonly unknown[],
): string {
  const prefix = `G9: ${name} failure is not a completed behavior assertion (${relPath})`;
  if (status !== "failed") {
    return `${prefix}: status=${formatStatusLabel(status)} [hint: expected failed status with AssertionError messages]`;
  }
  if (messages.length === 0) {
    return `${prefix}: status=failed (no failure messages) [hint: failed test reported no AssertionError messages]`;
  }
  if (messages.some((msg) => typeof msg !== "string")) {
    return `${prefix}: non-string failure message [hint: expected string failureMessages starting with "AssertionError:"]`;
  }
  const strings = messages as readonly string[];
  const hasAssertion = strings.some((msg) => msg.startsWith("AssertionError:"));
  const offending = strings.find((msg) => !msg.startsWith("AssertionError:")) as string;
  const detail = sanitizeDiagnosticLine(offending) || "status=failed";
  const hint = hasAssertion
    ? "AssertionError mixed with non-assertion failure"
    : strings.length > 1
      ? `multiple non-assertion failures (${strings.length})`
      : "runtime error instead of AssertionError";
  return `${prefix}: ${detail} [hint: ${hint}]`;
}

function formatFileSetupFailure(
  name: "base" | "candidate",
  relPath: string,
  knownTest: boolean,
  file: FileReport,
): string {
  const prefix = `G9: ${name} setup/import failure or unknown test file (${sanitizeDiagnosticLine(relPath)})`;
  if (!knownTest) {
    return `${prefix}: unexpected test file [hint: reported test file is not in changed tests]`;
  }
  const rawMessage = file.message as string;
  if (rawMessage.length > 0) {
    const detail = sanitizeDiagnosticLine(rawMessage) || "blank file message";
    return `${prefix}: ${detail} [hint: file-level import/transform/setup error]`;
  }
  return `${prefix}: status=${formatStatusLabel(file.status)}, no assertionResults [hint: test file produced no completed assertions]`;
}

function classifyAssertion(
  name: "base" | "candidate",
  relPath: string,
  assertion: AssertionReport,
  data: ParsedSuiteData,
): string | undefined {
  if (!hasValidAssertionIdentity(assertion)) return `G9: ${name} unknown report test identity`;
  const fullName = assertion.fullName as string;
  const status = assertion.status as string;
  const messages = Array.isArray(assertion.failureMessages) ? (assertion.failureMessages as unknown[]) : [];
  data.identities.push(`${relPath}#${fullName}`);
  data.statuses.push(`${relPath}#${fullName}#${status}`);
  if (status === "skipped" || status === "pending" || status === "todo") {
    return `G9: ${name} skipped/pending/todo tests are not allowed`;
  }
  if (status === "passed" && messages.length === 0) {
    data.passed += 1;
  } else if (
    status === "failed" &&
    messages.length > 0 &&
    messages.every((msg) => typeof msg === "string" && msg.startsWith("AssertionError:"))
  ) {
    data.failed += 1;
  } else if (name === "base" && status === "failed" && messages.length === 1 && typeof messages[0] === "string") {
    const symbolMatch = MISSING_SYMBOL_RUNTIME.exec(messages[0]);
    if (!symbolMatch) return formatNonAssertionFailure(name, relPath, assertion.status, messages);
    data.missingSymbols.push({ path: relPath, symbol: symbolMatch[1] });
    data.failed += 1;
  } else {
    return formatNonAssertionFailure(name, relPath, assertion.status, messages);
  }
  recordSuiteAncestors(data.suites, relPath, assertion.ancestorTitles as string[], status === "failed");
  return undefined;
}

function collectFileAssertions(
  name: "base" | "candidate",
  relPath: string,
  file: FileReport,
  data: ParsedSuiteData,
): string | undefined {
  const assertions = file.assertionResults as AssertionReport[];
  for (const assertion of assertions) {
    const error = classifyAssertion(name, relPath, assertion, data);
    if (error) return error;
  }
  const expectedFileStatus = assertions.some((a) => a.status === "failed") ? "failed" : "passed";
  return file.status !== expectedFileStatus ? `G9: ${name} inconsistent report file status` : undefined;
}

function collectSuiteData(ctx: RunContext, report: VitestJsonReport): ParsedSuiteData | string {
  const baseReal = safeRealpath(ctx.snapshotPath);
  const data: ParsedSuiteData = {
    passed: 0,
    failed: 0,
    missingSymbols: [],
    unloadedModules: [],
    identities: [],
    statuses: [],
    reported: [],
    suites: new Map<string, boolean>(),
  };
  for (const file of report.testResults) {
    if (typeof file.name !== "string" || typeof file.message !== "string") {
      return `G9: ${ctx.name} invalid report file entry`;
    }
    const relPath = relative(baseReal, safeRealpath(file.name)).replaceAll("\\", "/");
    data.reported.push(relPath);
    const knownTest = ctx.tests.includes(relPath);
    const loadMatch = CANNOT_FIND_MODULE.exec(file.message);
    if (
      ctx.name === "base" &&
      loadMatch &&
      knownTest &&
      file.status === "failed" &&
      Array.isArray(file.assertionResults) &&
      file.assertionResults.length === 0
    ) {
      data.unloadedModules.push({ path: relPath, specifier: loadMatch[1] });
      data.suites.set(`${relPath}#[]`, true);
      continue;
    }
    if (
      !knownTest ||
      file.message.length > 0 ||
      !Array.isArray(file.assertionResults) ||
      file.assertionResults.length === 0
    ) {
      return formatFileSetupFailure(ctx.name, relPath, knownTest, file);
    }
    const fileError = collectFileAssertions(ctx.name, relPath, file, data);
    if (fileError) return fileError;
  }
  return data;
}

function countersMatch(
  report: VitestJsonReport,
  parsed: ParsedSuiteData,
  testCount: number,
  exitStatus: number | null,
): boolean {
  const failedSuites = [...parsed.suites.values()].filter(Boolean).length;
  const passedSuites = parsed.suites.size - failedSuites;
  const red = parsed.failed > 0 || parsed.unloadedModules.length > 0;
  return (
    new Set(parsed.reported).size === testCount &&
    new Set(parsed.identities).size === parsed.identities.length &&
    report.numTotalTestSuites === parsed.suites.size &&
    report.numFailedTestSuites === failedSuites &&
    report.numPassedTestSuites === passedSuites &&
    report.numPendingTestSuites === 0 &&
    report.numTotalTests === parsed.passed + parsed.failed &&
    report.numPassedTests === parsed.passed &&
    report.numFailedTests === parsed.failed &&
    report.numPendingTests === 0 &&
    report.numTodoTests === 0 &&
    report.success === !red &&
    exitStatus === (red ? 1 : 0)
  );
}

async function validateAssertions(
  ctx: RunContext,
  report: VitestJsonReport,
  completion: CompletionReport,
  exitStatus: number | null,
): Promise<SnapshotEval> {
  const parsed = collectSuiteData(ctx, report);
  if (typeof parsed === "string") return blocked(parsed);

  const baseReal = safeRealpath(ctx.snapshotPath);
  const completionStatuses = completion.tests
    .map(
      (entry) =>
        `${relative(baseReal, safeRealpath(entry.file)).replaceAll("\\", "/")}#${entry.fullName}#${entry.status}`,
    )
    .sort();
  if (JSON.stringify([...parsed.statuses].sort()) !== JSON.stringify(completionStatuses)) {
    return blocked(`G9: ${ctx.name} test identities disagree with completion evidence`);
  }
  if (completion.suiteErrors !== parsed.unloadedModules.length) {
    return blocked(`G9: ${ctx.name} fixture/setup or import failure`);
  }
  if (parsed.missingSymbols.length > 0 || parsed.unloadedModules.length > 0) {
    const typeError = await confirmMissingWithTypecheck(ctx, parsed.missingSymbols, parsed.unloadedModules);
    if (typeError) return blocked(typeError);
  }
  if (!countersMatch(report, parsed, ctx.tests.length, exitStatus)) {
    return blocked(`G9: ${ctx.name} inconsistent report counters or process exit`);
  }

  const red = parsed.failed > 0 || parsed.unloadedModules.length > 0;
  const classification =
    parsed.unloadedModules.length > 0
      ? ("missing-module" as const)
      : parsed.missingSymbols.length > 0
        ? ("missing-symbol" as const)
        : ("assertion" as const);
  const total = parsed.passed + parsed.failed;
  return {
    outcome: {
      status: red ? "feature-red" : "pass",
      ...(red ? { classification } : {}),
      total,
      passed: parsed.passed,
      failed: parsed.failed,
      skipped: 0,
      pending: 0,
      todo: 0,
      suites: report.numTotalTestSuites,
      failedSuites: report.numFailedTestSuites,
    },
    total,
    failed: parsed.failed,
    identities: parsed.identities.sort(),
    unloaded: parsed.unloadedModules.map((entry) => entry.path),
  };
}

async function resolveRegularMode(
  spec: { cwd: string; revision: string; file: string; tree: ReadonlyMap<string, TreeRecord> },
  ctx: GitContext,
): Promise<boolean> {
  const record = spec.tree.get(spec.file);
  if (!record) return true;
  if (record.mode !== undefined) return isRegularFileMode(record.mode);
  const res = await runGit(spec.cwd, ["ls-tree", "-z", spec.revision, "--", spec.file], ctx);
  if (res.status !== 0) return false;
  for (const entry of res.stdout.split("\0")) {
    const match = TREE_RECORD.exec(entry);
    if (match?.[3] === spec.file) return isRegularFileMode(match[2]);
  }
  return false;
}

async function verifyPolicyInputs(
  input: BehaviorReplayInput,
  trees: TreePair,
  changedSet: ReadonlySet<string>,
  ctx: GitContext,
): Promise<string | undefined> {
  if (!input.policyInputs?.length) return undefined;
  for (const policyPath of input.policyInputs) {
    if (!isSafeRelativePath(policyPath) || changedSet.has(policyPath)) {
      return `G9: reviewed policy input missing, aliased or changed: ${policyPath}`;
    }
    const before = trees.base.get(policyPath);
    const after = trees.candidate.get(policyPath);
    if (!before || !after || before.raw !== after.raw) {
      return `G9: reviewed policy input missing, aliased or changed: ${policyPath}`;
    }
    const baseOk = await resolveRegularMode(
      { cwd: input.cwd, revision: input.baseSha, file: policyPath, tree: trees.base },
      ctx,
    );
    const candOk = await resolveRegularMode(
      { cwd: input.cwd, revision: input.candidateSha, file: policyPath, tree: trees.candidate },
      ctx,
    );
    if (!baseOk || !candOk) {
      return `G9: reviewed policy input missing, aliased or changed: ${policyPath}`;
    }
  }
  return undefined;
}

async function verifyTestInputModes(
  input: BehaviorReplayInput,
  testInputs: readonly string[],
  trees: TreePair,
  ctx: GitContext,
): Promise<string | undefined> {
  for (const file of testInputs) {
    if (!isSafeRelativePath(file)) return `G9: test-support inputs must be regular files: ${file}`;
    const baseOk = await resolveRegularMode({ cwd: input.cwd, revision: input.baseSha, file, tree: trees.base }, ctx);
    const candOk = await resolveRegularMode(
      { cwd: input.cwd, revision: input.candidateSha, file, tree: trees.candidate },
      ctx,
    );
    if (!baseOk || !candOk) return `G9: test-support inputs must be regular files: ${file}`;
  }
  return undefined;
}

async function prepareBehaviorReplay(
  input: BehaviorReplayInput,
  ctx: GitContext,
): Promise<{ ok: true; prep: PreparedBehavior } | { ok: false; result: BehaviorReplayResult }> {
  const [baseTree, candidateTree] = await Promise.all([
    loadTree(input.cwd, input.baseSha, input.baseTree, ctx),
    loadTree(input.cwd, input.candidateSha, input.candidateTree, ctx),
  ]);
  if (!baseTree) return { ok: false, result: { ok: false, reason: "G9: cannot read base tree" } };
  if (!candidateTree) return { ok: false, result: { ok: false, reason: "G9: cannot read candidate tree" } };
  const trees: TreePair = { base: baseTree, candidate: candidateTree };
  const uniqueChanged = [...new Set(input.changedFiles)].sort();
  const policyError = await verifyPolicyInputs(input, trees, new Set(uniqueChanged), ctx);
  if (policyError) return { ok: false, result: { ok: false, reason: policyError } };

  const tests = uniqueChanged.filter((file) => candidateTree.has(file) && matchesAny(input.config.paths.tests, file));
  if (!tests.length) return { ok: false, result: { ok: false, reason: "G9: no added or changed test files" } };

  const testSet = new Set(tests);
  const testInputs = uniqueChanged.filter(
    (file) => testSet.has(file) || matchesAny(input.config.paths.testSupport, file),
  );
  const modeError = await verifyTestInputModes(input, testInputs, trees, ctx);
  if (modeError) return { ok: false, result: { ok: false, reason: modeError } };

  const testInputsHash = createHash("sha256")
    .update(JSON.stringify(testInputs.map((file) => [file, candidateTree.get(file)?.raw ?? null])))
    .digest("hex");
  return { ok: true, prep: { tests, testInputs, testInputsHash, candidateTree } };
}

function finalizeBehaviorReplay(
  input: BehaviorReplayInput,
  prep: PreparedBehavior,
  baseRun: SnapshotEval,
  candidateRun: SnapshotEval,
): BehaviorReplayResult {
  const unrun = candidateRun.identities.filter((identity) =>
    baseRun.unloaded.some((path) => identity.startsWith(`${path}#`)),
  );
  const baseOutcome: ReplayOutcome = {
    ...baseRun.outcome,
    total: baseRun.total + unrun.length,
    failed: baseRun.failed + unrun.length,
  };
  const behaviorReplay: BehaviorReplay = {
    baseSha: input.baseSha,
    candidateSha: input.candidateSha,
    tests: prep.tests,
    testInputs: prep.testInputs,
    testInputsHash: prep.testInputsHash,
    baseOutcome,
    candidateOutcome: candidateRun.outcome,
  };
  if (candidateRun.outcome.status === "blocked") {
    return { ok: false, reason: withLeftOut(`${candidateRun.outcome.reason}`, candidateRun), behaviorReplay };
  }
  if (baseOutcome.status === "pass") {
    return { ok: false, reason: "G9: tests already pass on base", behaviorReplay };
  }
  if (candidateRun.outcome.status !== "pass") {
    return { ok: false, reason: withLeftOut("G9: candidate tests failed", candidateRun), behaviorReplay };
  }
  const expectedBase = [...baseRun.identities, ...unrun].sort();
  if (JSON.stringify(expectedBase) !== JSON.stringify(candidateRun.identities)) {
    return { ok: false, reason: "G9: base/candidate test identities differ", behaviorReplay };
  }
  return { ok: true, behaviorReplay };
}

async function overlayTestInputs(
  basePath: string,
  candidateSha: string,
  prep: PreparedBehavior,
  ctx: GitContext,
): Promise<string | undefined> {
  const presentInputs = prep.testInputs.filter((file) => prep.candidateTree.has(file));
  const overlay = await runGit(
    basePath,
    ["restore", `--source=${candidateSha}`, "--worktree", "--", ...presentInputs],
    ctx,
  );
  if (overlay.error || overlay.status !== 0) {
    return "G9: failed to overlay candidate test inputs onto base snapshot";
  }
  for (const file of prep.testInputs) {
    const target = join(basePath, file);
    if (!prep.candidateTree.has(file) && existsSync(target)) rmSync(target);
  }
  return undefined;
}

async function runBehaviorSnapshots(
  input: BehaviorReplayInput,
  prep: PreparedBehavior,
  temporary: string,
  ctx: GitContext,
): Promise<BehaviorReplayResult> {
  mkdirSync(join(temporary, "home"));
  const reporterPath = join(temporary, "replay-completion.mjs");
  writeFileSync(reporterPath, COMPLETION_REPORTER_SOURCE, "utf8");

  const baseSnap = await materializeSnapshot(
    { sourceRoot: input.cwd, temporary, name: "base", sha: input.baseSha },
    ctx,
  );
  if (!baseSnap.ok) return { ok: false, reason: baseSnap.reason };
  const candidateSnap = await materializeSnapshot(
    { sourceRoot: input.cwd, temporary, name: "candidate", sha: input.candidateSha },
    ctx,
  );
  if (!candidateSnap.ok) return { ok: false, reason: candidateSnap.reason };

  const overlayError = await overlayTestInputs(baseSnap.path, input.candidateSha, prep, ctx);
  if (overlayError) return { ok: false, reason: overlayError };

  const shared = {
    basePath: baseSnap.path,
    candidatePath: candidateSnap.path,
    temporary,
    reporterPath,
    tests: prep.tests,
    candidateTree: prep.candidateTree,
    config: input.config,
    host: input.host,
    env: input.env,
    timeoutMs: input.timeoutMs ?? DEFAULT_REPLAY_TIMEOUT_MS,
  };
  const baseRun = await evaluateSnapshot({ ...shared, name: "base", snapshotPath: baseSnap.path });
  if (baseRun.outcome.status === "blocked") {
    return {
      ok: false,
      reason: withLeftOut(`${baseRun.outcome.reason}`, baseRun),
      behaviorReplay: {
        baseSha: input.baseSha,
        candidateSha: input.candidateSha,
        tests: prep.tests,
        testInputs: prep.testInputs,
        testInputsHash: prep.testInputsHash,
        baseOutcome: baseRun.outcome,
        candidateOutcome: { status: "blocked", reason: "not run after base replay failure" },
      },
    };
  }
  const candidateRun = await evaluateSnapshot({ ...shared, name: "candidate", snapshotPath: candidateSnap.path });
  return finalizeBehaviorReplay(input, prep, baseRun, candidateRun);
}

export async function runBehaviorReplay(input: BehaviorReplayInput): Promise<BehaviorReplayResult> {
  if (!isVitestCommand(input.config.gates.test)) {
    const runner = input.config.gates.test.length ? input.config.gates.test.join(" ") : "<unconfigured>";
    return {
      ok: false,
      kind: "unimplemented",
      reason: `G9: approved-base replay is not implemented for runner ${runner}`,
    };
  }
  const ctx: GitContext = { host: input.host, env: input.env };
  const prepared = await prepareBehaviorReplay(input, ctx);
  if (!prepared.ok) return prepared.result;
  const temporary = mkdtempSync(join(tmpdir(), "superman-g9-"));
  try {
    return await runBehaviorSnapshots(input, prepared.prep, temporary, ctx);
  } finally {
    rmSync(temporary, { recursive: true });
  }
}

function refactorFailureDetail(result: ExecResult): string | undefined {
  if (result.error) return result.error.message;
  if (result.signal) return `signal ${result.signal}`;
  if (result.status !== 0) return `exit ${String(result.status)}`;
  return undefined;
}

async function runRefactorCommits(
  input: RefactorReplayInput,
  commitShas: readonly string[],
  testArgv: readonly string[],
  temporary: string,
): Promise<RefactorReplayResult> {
  const ctx: GitContext = { host: input.host, env: input.env };
  const timeoutMs = input.timeoutMs ?? DEFAULT_REFACTOR_REPLAY_TIMEOUT_MS;
  const commits: RefactorReplayCommit[] = [];
  for (let index = 0; index < commitShas.length; index += 1) {
    const sha = commitShas[index];
    const snap = await materializeSnapshot({ sourceRoot: input.cwd, temporary, name: `commit-${index}`, sha }, ctx);
    if (!snap.ok) {
      commits.push({ sha, status: "fail", reason: snap.reason });
      return {
        ok: false,
        reason: `G9: refactor commit ${sha} failed: ${snap.reason}`,
        refactorReplay: { baseSha: input.baseSha, candidateSha: input.candidateSha, commits },
      };
    }
    const runtime = join(temporary, "runs", String(index));
    mkdirSync(join(runtime, "home"), { recursive: true });
    const run = await runReplayTool(snap.path, testArgv, { ...input, temporary: runtime, timeoutMs });
    const failure = refactorFailureDetail(run);
    if (failure) {
      commits.push({ sha, status: "fail", reason: failure });
      return {
        ok: false,
        reason: withLeftOut(`G9: refactor commit ${sha} failed: ${failure}`, run),
        refactorReplay: { baseSha: input.baseSha, candidateSha: input.candidateSha, commits },
      };
    }
    commits.push({ sha, status: "pass" });
  }
  return { ok: true, refactorReplay: { baseSha: input.baseSha, candidateSha: input.candidateSha, commits } };
}

export async function runRefactorReplay(input: RefactorReplayInput): Promise<RefactorReplayResult> {
  if (!input.config.gates.test.length) {
    return {
      ok: false,
      kind: "unimplemented",
      reason: "G9: refactor replay is not implemented without a configured test runner",
    };
  }
  const ctx: GitContext = { host: input.host, env: input.env };
  const revList = await runGit(input.cwd, ["rev-list", "--reverse", `${input.baseSha}..${input.candidateSha}`], ctx);
  if (revList.error || revList.status !== 0) {
    const detail = revList.error?.message ?? (revList.stderr.trim() || "git rev-list failed");
    return { ok: false, reason: `G9: cannot enumerate refactor commits: ${detail}` };
  }
  const commitShas = revList.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!commitShas.length) {
    return { ok: false, reason: "G9: no refactor commits between base and candidate" };
  }
  const configuredTestArgv = input.config.gates.test;
  const testArgv = isVitestCommand(configuredTestArgv)
    ? [
        ...configuredTestArgv,
        ...(configuredTestArgv.includes("--no-cache") ? [] : ["--no-cache"]),
        ...(configuredTestArgv.some((arg) => arg.startsWith("--testTimeout") || arg.startsWith("--test-timeout"))
          ? []
          : [`--testTimeout=${REFACTOR_REPLAY_TEST_TIMEOUT_MS}`]),
      ]
    : [...configuredTestArgv];
  const temporary = mkdtempSync(join(tmpdir(), "superman-g9-refactor-"));
  try {
    return await runRefactorCommits(input, commitShas, testArgv, temporary);
  } finally {
    rmSync(temporary, { recursive: true });
  }
}
