// Protected raw G5/G6 implementation; no product behavior or caller writes.
//
// The Deno sibling of the Node original. The measured corpus, the reviewed
// floors, the failure taxonomy, the receipt shape and the decisions are
// unchanged; the spawns go through the exec seam and the owned children are
// cleaned up as process groups.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, matchesGlob, posix, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GateFailure, type StageScope } from "./direct-gates.ts";
import { execFileSync } from "./exec.ts";
import { ownedIndexSnapshot, ownedSnapshot, type ProcessEnv, runOwned } from "./replay.ts";

/** This module's own location, resolved from its module URL. */
const self = fileURLToPath(import.meta.url);
const here = dirname(self);

type QualityResult = {
  gate: string;
  status: "pass" | "n/a";
  reason?: string;
  metrics?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
  /** The scope the result covers; the full scope's result carries none. */
  scope?: StageScope;
  /** What the run checked. */
  checked?: string;
  /** What the run did not check, so a partial result is never read as the whole gate. */
  notChecked?: string;
};

/**
 * What a quality run knows about the scope it evaluates: the scope the stage
 * declared and, for the staged scope, the changed files it covers.
 */
export type QualityScope = {
  scope: StageScope;
  changedFiles: string[];
  /**
   * Which declared mutation scope the run applies: the pull-request lane
   * applies the narrowed scope, the full-corpus lane the whole one.
   */
  mutation: MutationLane;
  /**
   * The pull-request lane under the slow cap: the `g6-slow` job measures a
   * changed-line selection or a `proposed` whole-scope baseline refresh /
   * first-baseline initialization whose pre-run mutant count exceeded the
   * fast lane's declared budget, and is n/a for any other.
   */
  slowLane?: boolean;
};

/** The two lanes the mutation scope is declared for. */
type MutationLane = "pull-request" | "full" | "corpus";

/** Pre-run slow-lane routing accounting recorded in receipts and slow-lane-required failures. */
type SlowLaneRouting = { required: boolean; mutants: number; budget: number; dryRunMs: number };

function knownKeys(value: unknown, required: string[], optional: string[] = []): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
  );
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readReport(path: string, gate: string, tool: string) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new GateFailure(
      "incomplete-report",
      `${gate}: invalid ${tool} report JSON; measurement evidence unavailable`,
    );
  }
}

type CriticalCase = { id: string; module: string; case: string; runner: "node-test" | "vitest" };

/**
 * The owner-governed critical mutation cases and their module mappings.
 * Each case declares the runner that executes it fresh: the enforcement core
 * runs under the Node test runner, product cases under Vitest.
 */
function declaredCriticalCases(value: unknown, gate: string): CriticalCase[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new GateFailure("policy-refusal", `${gate}: invalid declared critical cases`);
  return value.map((entry) => {
    if (!entry || typeof entry !== "object")
      throw new GateFailure("policy-refusal", `${gate}: invalid declared critical case`);
    const {
      id,
      module,
      case: caseFile,
      runner,
    } = entry as {
      id?: unknown;
      module?: unknown;
      case?: unknown;
      runner?: unknown;
    };
    if (
      typeof id !== "string" ||
      !id ||
      typeof module !== "string" ||
      !module ||
      typeof caseFile !== "string" ||
      !caseFile
    )
      throw new GateFailure("policy-refusal", `${gate}: invalid declared critical case`);
    if (runner !== "node-test" && runner !== "vitest")
      throw new GateFailure(
        "policy-refusal",
        `${gate}: declared critical case ${id} must declare its runner as node-test or vitest`,
      );
    return { id, module, case: caseFile, runner };
  });
}

/**
 * A declared critical case and its module must both exist in the candidate.
 * A missing one blocks: an unresolved critical case is never a pass. A module
 * that the candidate deleted fails as well: a deleted critical module is a
 * missing critical module, not a surviving one.
 */
function assertCriticalCases(
  declared: unknown,
  gate: string,
  git: (...args: string[]) => string,
  headSha: string,
): CriticalCase[] {
  const critical = declaredCriticalCases(declared, gate);
  const candidateFiles = git("ls-tree", "-r", "--name-only", "-z", headSha).split("\0").filter(Boolean);
  for (const entry of critical) {
    if (!candidateFiles.includes(entry.module))
      throw new GateFailure("skipped-required-work", `${gate}: missing critical module ${entry.module}`);
    if (!candidateFiles.includes(entry.case))
      throw new GateFailure("skipped-required-work", `${gate}: missing critical case ${entry.case}`);
  }
  return critical;
}

/**
 * The scope a declared pattern list covers. A `!` pattern removes what an
 * earlier pattern included; the order is the declaration's order.
 *
 * A `!` pattern whose last segment is a `*.suffix` wildcard excludes that
 * suffix wherever the file lives. Node's globstar does not match a hidden
 * directory, so a prefixed pattern reaches nothing under `.superman/` — and a
 * declared "no test files" exclusion that reaches nothing measures the tests
 * it was written to exclude. The coverage collector applies the same rule,
 * and for the same reason.
 */
function inScope(path: string, patterns: string[]): boolean {
  let included = false;
  for (const pattern of patterns) {
    if (pattern.startsWith("!")) {
      const exclusion = pattern.slice(1);
      const suffix = /\*\.[^/]+$/u.test(exclusion) ? exclusion.slice(exclusion.lastIndexOf("*.") + 1) : undefined;
      if (suffix ? path.endsWith(suffix) : matchesGlob(path, exclusion)) included = false;
    } else if (matchesGlob(path, pattern)) included = true;
  }
  return included;
}

/**
 * The Git environment a quality run reads the repository with: no caller's Git
 * configuration, no caller's index, and no lock the run may take.
 */
function hermeticGitEnv(env: ProcessEnv): ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_"))),
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

/** The Git reader a quality run uses: the repository's own history and index. */
function hermeticGit(root: string, gitEnv: ProcessEnv) {
  return (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env: gitEnv, encoding: "utf8", shell: false, maxBuffer: 64 * 1024 * 1024 });
}

/**
 * The environment a quality tool runs under: no caller's home, no caller's Git
 * configuration, and a scratch HOME of its own. Both scopes run their tools
 * under it, so neither can measure with a different environment.
 */
function hermeticEnvironment(temporary: string, env: ProcessEnv): ProcessEnv {
  const home = join(temporary, "home");
  mkdirSync(home);
  const archgateBin = env.ARCHGATE_BIN?.trim();
  const denoBin = env.SUPERMAN_DENO_BIN?.trim();
  return {
    PATH: env.PATH,
    ...(archgateBin ? { ARCHGATE_BIN: archgateBin } : {}),
    ...(denoBin ? { SUPERMAN_DENO_BIN: denoBin } : {}),
    HOME: home,
    TMPDIR: temporary,
    TEMP: temporary,
    TMP: temporary,
    CI: "true",
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
    PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: "false",
    PNPM_CONFIG_IGNORE_SCRIPTS: "true",
    PNPM_CONFIG_IGNORE_PNPMFILE: "true",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
}

/** One quality tool call that no lane narrower than the whole scope narrows. */
const TOOL_CALL_MS = 120_000;
/**
 * Bounded safety timeout for Stryker `--dryRunOnly` mutant-counting preflight:
 * 21 minutes, strictly above `stryker.config.json`'s declared `dryRunTimeoutMinutes`
 * (20 min) so Stryker's clean timeout fires before `runOwned` sends `SIGKILL`.
 * Fast pull-request lanes run it decoupled from `FAST_LANE_STRYKER_MS` (60 s);
 * `g6-slow` deducts it from its 50-minute / 75-minute lane deadline via
 * `Math.min(DRY_RUN_COUNT_MS, remaining)` to stay inside the 140-minute job cap (decision 68).
 */
const DRY_RUN_COUNT_MS = 1_260_000;
/** Bounded timeout for tool `--version` identity probes on loaded or contended runners. */
const VERSION_PROBE_MS = 30_000;
/** A whole-scope measurement: the corpus lane, a manual scoped run or an unproposed initialization. */
const WHOLE_SCOPE_MS = 6_000_000; // 100 min, inside the nightly's 140-minute job cap (decision 68)
/** An in-budget whole-scope baseline refresh or ratchet tightening in the fast pull-request lane; over-budget runs route to g6-slow. */
const FAST_REFRESH_STRYKER_MS = 1_500_000; // 25 min, leaving the job's setup and other gates
/** A mutation path or range selector must not carry glob or delimiter syntax. */
const UNSUPPORTED_SELECTOR = /[,?*[\]{}!:\\\r\n]/u;
/** The fast pull-request lane's changed-line Stryker part: the measurement and any isolated replays. */
const FAST_LANE_STRYKER_MS = 60_000;
/** The g6-slow lane's changed-line Stryker part (count, measure, and replays), inside its 140-minute job cap (decision 68). */
const SLOW_LANE_STRYKER_MS = 3_000_000;
/** The g6-slow lane's whole-scope baseline refresh or ratchet tightening Stryker part (count, measure, and replays), inside its 140-minute job cap (decision 68). */
const SLOW_REFRESH_STRYKER_MS = 4_500_000; // 75 min, inside g6-slow's 140-minute job cap (decision 68)

type StrykerTimeoutOptions = {
  gate: "G5" | "G6";
  lane: MutationLane;
  changedLines: boolean;
  slowLane: boolean;
  hasBaseline: boolean;
  hasProposed: boolean;
  hasTightening?: boolean;
};

/**
 * Pure timeout policy for quality tool invocations: computes the default call
 * bound, the `--dryRunOnly` preflight cap, the optional shared pull-request
 * Stryker lane cap, and the exact timeout for each invocation.
 * In the fast pull-request lane (`!slowLane`), Stryker `--dryRunOnly`
 * mutant-counting preflight runs decoupled under bounded DRY_RUN_COUNT_MS
 * (21 min, above `stryker.config.json`'s `dryRunTimeoutMinutes: 20`) without
 * starting or deducting from the measurement lane deadline, so larger PRs on
 * slower runners complete routing cleanly before `g6-slow` handoff. In
 * `g6-slow` (`slowLane`), `--dryRunOnly` starts and deducts from the active
 * 50-minute / 75-minute lane deadline while staying capped at
 * `Math.min(DRY_RUN_COUNT_MS, remaining)` so the job preserves its 140-minute
 * job-cap headroom (decision 68). Whole-scope `proposed` refreshes and `ratchetTightening` runs
 * share the refresh caps (25 min fast / 75 min slow, or WHOLE_SCOPE_MS off the
 * pull-request lane). Isolated timeout replays stay capped at TOOL_CALL_MS
 * (2 min) and are deducted from any active lane deadline via
 * `Math.min(TOOL_CALL_MS, remaining)`, failing closed before spawning when the
 * lane deadline is spent (spec §5.4).
 */
function strykerInvocationKind(args: string[]): "dry-run" | "run" | "other" {
  if (args[0] !== "stryker" || args.includes("--version")) return "other";
  return args.includes("--dryRunOnly") ? "dry-run" : "run";
}

export function strykerTimeoutPolicy(options: StrykerTimeoutOptions) {
  const { gate, lane, changedLines, slowLane, hasBaseline, hasProposed, hasTightening = false } = options;
  const wholeScopeRefresh = hasProposed || hasTightening;
  const wholeScope = lane === "corpus" || !hasBaseline || wholeScopeRefresh;
  const refreshCap = slowLane ? SLOW_REFRESH_STRYKER_MS : FAST_REFRESH_STRYKER_MS;
  const defaultTimeout = !wholeScope
    ? TOOL_CALL_MS
    : lane === "pull-request" && wholeScopeRefresh
      ? refreshCap
      : WHOLE_SCOPE_MS;
  const hasLaneDeadline = gate === "G6" && changedLines && (!wholeScope || wholeScopeRefresh);
  const laneCap = !hasLaneDeadline
    ? undefined
    : wholeScopeRefresh
      ? refreshCap
      : slowLane
        ? SLOW_LANE_STRYKER_MS
        : FAST_LANE_STRYKER_MS;
  let deadlineAt: number | undefined;
  let deadlineSpent = false;
  const timeoutFor = (args: string[], replay = false, now: () => number = () => performance.now()): number => {
    const kind = strykerInvocationKind(args);
    if (kind === "other") return replay ? TOOL_CALL_MS : defaultTimeout;
    if (laneCap === undefined) return kind === "dry-run" ? DRY_RUN_COUNT_MS : replay ? TOOL_CALL_MS : defaultTimeout;
    if (kind === "dry-run" && !slowLane) return DRY_RUN_COUNT_MS;
    const current = now();
    if (deadlineAt === undefined) deadlineAt = current + laneCap;
    const remaining = Math.floor(deadlineAt - current);
    if (remaining <= 0) {
      deadlineSpent = true;
      throw new GateFailure(
        "failed-command",
        `${gate}: the pull-request lane's ${laneCap} ms Stryker deadline is spent`,
      );
    }
    if (kind === "dry-run") return Math.min(DRY_RUN_COUNT_MS, remaining);
    return replay ? Math.min(TOOL_CALL_MS, remaining) : remaining;
  };
  return {
    defaultTimeout,
    dryRunTimeout: DRY_RUN_COUNT_MS,
    laneCap,
    get deadlineSpent() {
      return deadlineSpent;
    },
    timeoutFor,
  };
}

/**
 * Per-worker TMPDIR isolation for concurrent Stryker runs.
 *
 * Stryker forks workers with `STRYKER_MUTATOR_WORKER=<id>`, inheriting the
 * parent's `TMPDIR`/`TEMP`/`TMP`. Without per-worker isolation, sibling
 * workers share one temp directory and tests that inspect `os.tmpdir()` (such
 * as `test/gate.stageQuality.test.ts`'s `superman-snap-*` leak check) race
 * across workers and falsely kill surviving mutants under concurrency > 1.
 * Marking `SUPERMAN_STRYKER_WORKER_ISOLATED` with the worker id ensures the
 * preload runs once per Stryker worker and never overrides a test's explicit
 * `TMPDIR` on nested child processes.
 */
function strykerWorkerTmpEnv(temporary: string): ProcessEnv {
  const workerTmpRoot = join(temporary, "stryker-workers");
  mkdirSync(workerTmpRoot, { recursive: true });
  const preload = join(temporary, "stryker-worker-tmp.mjs");
  writeFileSync(
    preload,
    [
      'import { mkdirSync } from "node:fs";',
      'import { join } from "node:path";',
      "const worker = process.env.STRYKER_MUTATOR_WORKER;",
      "const base = process.env.SUPERMAN_STRYKER_WORKER_TMP_ROOT;",
      "if (worker && base && process.env.SUPERMAN_STRYKER_WORKER_ISOLATED !== worker && /^[A-Za-z0-9._-]+$/u.test(worker)) {",
      '  const dir = join(base, "worker-" + worker);',
      "  mkdirSync(dir, { recursive: true });",
      "  process.env.TMPDIR = dir;",
      "  process.env.TEMP = dir;",
      "  process.env.TMP = dir;",
      "  process.env.SUPERMAN_STRYKER_WORKER_ISOLATED = worker;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  return {
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    SUPERMAN_STRYKER_WORKER_TMP_ROOT: workerTmpRoot,
  };
}

/**
 * The owned pnpm seam a quality tool runs through.
 *
 * Both scopes run their tools through this one seam, so neither can measure
 * with a different environment or a different command shape.
 */
function qualityRunner(gate: string, runnerEnv: ProcessEnv, toolTimeout = TOOL_CALL_MS, strykerEnv?: ProcessEnv) {
  return async (args: string[], cwd: string, timeout = toolTimeout): Promise<string> => {
    const env = strykerEnv && strykerInvocationKind(args) !== "other" ? { ...runnerEnv, ...strykerEnv } : runnerEnv;
    const result = await runOwned("pnpm", ["exec", ...args], {
      cwd,
      env,
      encoding: "utf8",
      shell: false,
      timeout: args.includes("--version") ? VERSION_PROBE_MS : timeout,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (result.error || result.signal || result.status !== 0)
      throw new GateFailure(
        "failed-command",
        `${gate}: quality tool failed (${result.status ?? result.signal}): ${result.error?.message ?? ""}\n${result.stdout ?? ""}${result.stderr ?? ""}`,
      );
    return result.stdout;
  };
}

type JscpdLocation = {
  name: string;
  start: number;
  end: number;
  startLoc: { column: number; line: number; position: number };
  endLoc: { column: number; line: number; position: number };
};

type JscpdClone = {
  firstFile: JscpdLocation;
  secondFile: JscpdLocation;
  format: string;
  fragment: string;
  isNew: boolean;
  kind: string;
  lines: number;
  tokens: number;
};

/** A corpus file below a clone floor: its tokens as jscpd counts them, and its lines. */
type BelowFloor = { file: string; tokens: number; lines: number };

type JscpdScan = {
  /** The validated clones, with repository-relative file names. */
  clones: JscpdClone[];
  /** The report's total counters. */
  total: Record<string, number>;
  /** The files jscpd left out because they are below a clone floor; each is a zero-duplication source. */
  belowFloor: BelowFloor[];
};

/**
 * The corpus files a scan left out, each proven below a clone floor by its
 * own count rather than by the omission. A file below the floor cannot hold a
 * clone, so it is a source with zero duplicated lines and tokens; jscpd's
 * totals and percentages stay its own.
 */
function belowCloneFloor(
  gate: string,
  snapshot: string,
  files: string[],
  total: Record<string, number>,
  counted: Map<string, { tokens: number; lines: number }>,
): BelowFloor[] {
  const below: BelowFloor[] = [];
  // What the files above the floors hold, as jscpd counts it: the scan's totals.
  const scanned = { tokens: 0, lines: 0 };
  for (const file of files) {
    const source = readFileSync(join(snapshot, file), "utf8");
    // The line floor counts a file's lines as Rust's `str::lines` does:
    // blank and comment lines count, and a final newline starts no line.
    // jscpd's per-file `lines` is its last token's line, so it is not that count.
    const lines = source === "" ? 0 : source.split("\n").length - (source.endsWith("\n") ? 1 : 0);
    // A file with no token is the one file jscpd's count cannot list.
    const measured = counted.get(file) ?? (source.trim() === "" ? { tokens: 0, lines: 0 } : undefined);
    if (!measured)
      throw new GateFailure(
        "incomplete-report",
        `${gate}: jscpd's control count does not list ${file}, which is not whitespace-only`,
      );
    if (measured.tokens < 50 || lines < 5) below.push({ file, tokens: measured.tokens, lines });
    else {
      scanned.tokens += measured.tokens;
      scanned.lines += measured.lines;
    }
  }
  if (total.sources !== files.length - below.length)
    throw new GateFailure(
      "incomplete-report",
      `${gate}: incomplete jscpd corpus counters: expected ${files.length - below.length} sources (${files.length} files, ${below.length} below a clone floor), actual ${total.sources}`,
    );
  if (total.tokens !== scanned.tokens || total.lines !== scanned.lines)
    throw new GateFailure(
      "incomplete-report",
      `${gate}: the scanned corpus is not the files above the clone floors: jscpd counted ${total.tokens} tokens on ${total.lines} lines, the files above the floors hold ${scanned.tokens} on ${scanned.lines}`,
    );
  return below;
}

/**
 * The jscpd report of one scan, validated against the file list the scan
 * covered: the same schema, the same counters, the same source count and the
 * same clipped-percentage refusal the full scope refuses. A clone that names
 * a file outside the scanned list is a refusal, never a silent report.
 */
async function readJscpdScan(
  gate: string,
  snapshot: string,
  files: string[],
  reportPath: string,
  corpusLabel: string,
  count: () => Promise<Map<string, { tokens: number; lines: number }>>,
): Promise<JscpdScan> {
  if (!existsSync(reportPath)) throw new GateFailure("incomplete-report", `${gate}: missing jscpd report`);
  const report = readReport(reportPath, gate, "jscpd");
  const total = report.statistics?.total;
  const counters = [
    "clones",
    "duplicatedLines",
    "duplicatedTokens",
    "lines",
    "newClones",
    "newDuplicatedLines",
    "sources",
    "tokens",
  ];
  const fields = [...counters, "percentage", "percentageTokens"];
  if (
    !knownKeys(report, ["duplicates", "statistics"]) ||
    !knownKeys(report.statistics, ["detectionDate", "formats", "total"]) ||
    typeof report.statistics.detectionDate !== "string" ||
    !Number.isFinite(Date.parse(report.statistics.detectionDate)) ||
    !knownKeys(total, fields) ||
    // A scan that counted no source reports no format.
    !(total.sources === 0
      ? knownKeys(report.statistics.formats, [])
      : knownKeys(report.statistics.formats, ["typescript"]) && knownKeys(report.statistics.formats.typescript, fields))
  )
    throw new GateFailure("incomplete-report", `${gate}: unknown jscpd reporter schema`);
  const belowFloor = total.sources === files.length ? [] : belowCloneFloor(gate, snapshot, files, total, await count());
  // A percentage below its own measured identity is a clipped percentage,
  // never a smaller duplication result.
  if (
    Number.isSafeInteger(total?.duplicatedLines) &&
    Number.isSafeInteger(total?.lines) &&
    (total?.lines ?? 0) > 0 &&
    typeof total?.percentage === "number" &&
    Number.isFinite(total.percentage)
  ) {
    const measuredPercentage = (100 * total.duplicatedLines) / total.lines;
    if (total.percentage < measuredPercentage - 0.0051)
      throw new GateFailure(
        "incomplete-report",
        `${gate}: clipped duplication percentage ${total.percentage} does not match the measured ${measuredPercentage}`,
      );
  }
  if (
    !Array.isArray(report.duplicates) ||
    !total ||
    !Number.isSafeInteger(total.sources) ||
    !Number.isSafeInteger(total.lines) ||
    !Number.isSafeInteger(total.tokens) ||
    (total.sources > 0 && (total.lines <= 0 || total.tokens <= 0)) ||
    !Number.isSafeInteger(total.duplicatedLines) ||
    total.duplicatedLines < 0 ||
    total.duplicatedLines > total.lines ||
    total.clones !== report.duplicates.length ||
    typeof total.percentage !== "number" ||
    !Number.isFinite(total.percentage) ||
    !counters.every((key) => nonnegativeInteger(total[key])) ||
    total.duplicatedTokens > total.tokens ||
    total.newClones !== 0 ||
    total.newDuplicatedLines !== 0 ||
    (total.sources > 0 && !fields.every((key) => report.statistics.formats.typescript[key] === total[key])) ||
    typeof total.percentageTokens !== "number" ||
    !Number.isFinite(total.percentageTokens) ||
    // A scan that counted nothing reports a zero percentage, not a ratio of zeros.
    Math.abs(total.percentageTokens - (total.tokens && (100 * total.duplicatedTokens) / total.tokens)) > 0.0051 ||
    Math.abs(total.percentage - (total.lines && (100 * total.duplicatedLines) / total.lines)) > 0.0051
  )
    throw new GateFailure("incomplete-report", `${gate}: invalid or ambiguous jscpd report counters`);
  for (const clone of report.duplicates) {
    if (
      !knownKeys(clone, ["firstFile", "secondFile", "format", "fragment", "isNew", "kind", "lines", "tokens"]) ||
      clone.format !== "typescript" ||
      clone.kind !== "exact" ||
      clone.isNew !== false ||
      typeof clone.fragment !== "string" ||
      !clone.fragment ||
      !nonnegativeInteger(clone.lines) ||
      clone.lines < 1 ||
      !nonnegativeInteger(clone.tokens) ||
      clone.tokens < 1 ||
      clone.tokens > total.tokens
    )
      throw new GateFailure("incomplete-report", `${gate}: unknown jscpd clone schema`);
    for (const location of [clone.firstFile, clone.secondFile]) {
      if (
        !knownKeys(location, ["name", "start", "end", "startLoc", "endLoc"]) ||
        typeof location.name !== "string" ||
        !isAbsolute(location.name) ||
        !nonnegativeInteger(location.start) ||
        location.start < 1 ||
        !nonnegativeInteger(location.end) ||
        location.end < location.start
      )
        throw new GateFailure("incomplete-report", `${gate}: invalid jscpd clone file identity`);
      const file = relative(realpathSync(snapshot), realpathSync(location.name));
      if (!files.includes(file))
        throw new GateFailure("policy-refusal", `${gate}: jscpd clone escaped the selected ${corpusLabel} corpus`);
      const source = readFileSync(join(snapshot, file));
      for (const point of [location.startLoc, location.endLoc]) {
        if (
          !knownKeys(point, ["column", "line", "position"]) ||
          !nonnegativeInteger(point.column) ||
          !nonnegativeInteger(point.line) ||
          point.line < 1 ||
          point.line > source.toString("utf8").split("\n").length ||
          !nonnegativeInteger(point.position) ||
          point.position > source.length
        )
          throw new GateFailure("incomplete-report", `${gate}: invalid jscpd clone location`);
      }
      location.name = file;
    }
  }
  return { clones: report.duplicates as JscpdClone[], total: total as Record<string, number>, belowFloor };
}

/**
 * One jscpd scan over an explicit file list, in an owned snapshot, under the
 * hermetic runner environment. The full scope scans the whole declared
 * corpus; the staged scope scans the changed corpus files. Both use this
 * argv, so neither can drift into a changed-only scan or into a profile that
 * owns the threshold or the exclusions.
 */
async function jscpdScan(
  gate: string,
  snapshot: string,
  files: string[],
  output: string,
  corpusLabel: string,
  runner: (args: string[], cwd: string) => Promise<string>,
): Promise<JscpdScan> {
  for (const file of files) {
    // Match jscpd 5.4.3's raw find_ignore_ranges, not JS comment semantics:
    // its slash-comment scan can make literal text effective too.
    let ignored = false;
    for (const [comment] of readFileSync(join(snapshot, file), "utf8").matchAll(
      /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/gu,
    )) {
      if (comment.includes("jscpd:ignore-start")) ignored = true;
      else if (ignored && comment.includes("jscpd:ignore-end")) {
        throw new GateFailure("policy-refusal", `G5: source-level jscpd ignore range is forbidden: ${file}`);
      }
    }
  }
  // A scan must not inherit jscpd's silent one-megabyte file exclusion.
  const largestSourceBytes = Math.max(1, ...files.map((path) => readFileSync(join(snapshot, path)).length));
  await runner(
    [
      "jscpd",
      "--config",
      ".jscpd.json",
      "--reporters",
      "json",
      "--output",
      output,
      "--absolute",
      "--no-gitignore",
      "--max-size",
      String(largestSourceBytes),
      ...files.map((path) => `./${path}`),
    ],
    snapshot,
  );
  // jscpd's own per-file counts, from a second run over the same files that
  // detects nothing: complexity mode under control floors of 1 lists each
  // file's tokens and lines, so a file the scan left out is measured, not
  // assumed small. It runs only when the scan left a file out.
  const count = async () => {
    const control = join(output, "control");
    await runner(
      [
        "jscpd",
        "--config",
        ".jscpd.json",
        "--complexity",
        "--min-tokens",
        "1",
        "--min-lines",
        "1",
        "--summary-top",
        String(files.length),
        "--reporters",
        "json",
        "--output",
        control,
        "--absolute",
        "--no-gitignore",
        "--max-size",
        String(largestSourceBytes),
        ...files.map((path) => `./${path}`),
      ],
      snapshot,
    );
    const summary = readReport(join(control, "jscpd-complexity.json"), gate, "jscpd").summary;
    if (
      !knownKeys(summary, ["by", "files", "folders", "totalFiles", "totalFolders"]) ||
      summary.by !== "complexity" ||
      !Array.isArray(summary.files) ||
      summary.files.length !== summary.totalFiles
    )
      throw new GateFailure("incomplete-report", `${gate}: unknown jscpd control count schema`);
    const counted = new Map<string, { tokens: number; lines: number }>();
    for (const entry of summary.files) {
      if (
        !knownKeys(entry, [
          "bytes",
          "complexity",
          "duplicatedLines",
          "duplicatedTokens",
          "format",
          "lines",
          "path",
          "tokens",
        ]) ||
        entry.format !== "typescript" ||
        typeof entry.path !== "string" ||
        !isAbsolute(entry.path) ||
        !nonnegativeInteger(entry.tokens) ||
        !nonnegativeInteger(entry.lines)
      )
        throw new GateFailure("incomplete-report", `${gate}: unknown jscpd control count schema`);
      const file = relative(realpathSync(snapshot), realpathSync(entry.path));
      if (!files.includes(file) || counted.has(file))
        throw new GateFailure("incomplete-report", `${gate}: jscpd's control count names ${file} outside or twice`);
      counted.set(file, { tokens: entry.tokens, lines: entry.lines });
    }
    return counted;
  };
  return await readJscpdScan(gate, snapshot, files, join(output, "jscpd-report.json"), corpusLabel, count);
}

/**
 * The staged form of G5: the changed files in the declared duplication corpus.
 *
 * §5.4's pre-commit cell for G5 is "changed files, partial feedback". The
 * staged scan covers the changed corpus files only, and it draws the same line
 * the merge bar draws: a clone whose file pair already existed at the approved
 * base is the base's, not this change's. A clone the base does not have is
 * introduced, and it fails.
 */
async function stagedDuplicationGate(
  gate: string,
  root: string,
  baseSha: string,
  headSha: string,
  env: ProcessEnv,
  changedFiles: string[],
): Promise<QualityResult> {
  if (!Array.isArray(changedFiles) || changedFiles.some((file) => typeof file !== "string" || !file))
    throw new GateFailure(
      "policy-refusal",
      `${gate}: the staged scope needs the changed file paths; the list it was given is invalid`,
    );
  const gitEnv = hermeticGitEnv(env);
  const git = hermeticGit(root, gitEnv);
  const config = JSON.parse(readFileSync(join(root, ".superman/ci/bootstrap.json"), "utf8"));
  const declared = config.quality?.duplication ?? {};
  const corpus = declared.corpus ?? "src/**/*.ts";
  const corpusLabel = `the declared duplication corpus (${corpus})`;
  const notChecked =
    "the merge bar — the complete approved corpus and its total-percentage baseline — is a different check; this partial feedback over the changed files does not replace it";
  // The scanned set: the changed files the declared corpus covers. The index
  // decides what a staged path is: a regular file is source, a symlink or a
  // submodule is not.
  const inCorpus = [...new Set(changedFiles.filter((file) => inScope(file, [corpus])))].sort();
  const modes = new Map<string, string>();
  for (const entry of git("ls-files", "--stage", "-z").split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    modes.set(entry.slice(tab + 1), entry.slice(0, tab).split(" ")[0]);
  }
  const files = inCorpus.filter((file) => ["100644", "100755"].includes(modes.get(file) ?? ""));
  if (!files.length)
    return {
      gate,
      status: "n/a",
      scope: "staged",
      reason: `no changed file is a regular source file in ${corpusLabel}; nothing was scanned`,
      checked: `the changed files were checked against ${corpusLabel}; none of them is in it, so no file was scanned`,
      notChecked,
    };
  // The reviewed profile is the base's. The staged content must not own the
  // measurement's own configuration, so a staged profile that differs from the
  // reviewed one is a refusal, not a scan under a policy the change chose.
  const reviewed = git("ls-tree", "-z", baseSha, "--", ".jscpd.json");
  const reviewedBlob = /^100(?:644|755) blob ([a-f0-9]+)\t/u.exec(reviewed)?.[1];
  if (!reviewedBlob)
    throw new GateFailure(
      "policy-refusal",
      `${gate}: the approved base has no regular reviewed jscpd profile; the measurement profile is required`,
    );
  let profile: {
    minTokens?: unknown;
    minLines?: unknown;
    threshold?: unknown;
    ignore?: unknown;
    ignorePattern?: unknown;
  };
  try {
    profile = JSON.parse(git("show", `${baseSha}:.jscpd.json`));
  } catch {
    throw new GateFailure(
      "policy-refusal",
      `${gate}: the approved base has no readable reviewed jscpd profile; the measurement profile is required`,
    );
  }
  const stagedBlob = /^100(?:644|755) ([a-f0-9]+) 0\t/u.exec(
    git("ls-files", "--stage", "-z", "--", ".jscpd.json"),
  )?.[1];
  if (!stagedBlob || stagedBlob !== reviewedBlob)
    throw new GateFailure(
      "policy-refusal",
      `${gate}: the staged jscpd profile differs from the reviewed base profile; the measurement policy is not the change's to alter`,
    );
  if (profile.minTokens !== 50 || profile.minLines !== 5)
    throw new GateFailure(
      "policy-refusal",
      `${gate}: the reviewed jscpd profile does not declare the reviewed clone floors (50 tokens, 5 lines)`,
    );
  if (profile.threshold !== undefined)
    throw new GateFailure("policy-refusal", `${gate}: the reviewed jscpd profile must not own a duplication threshold`);
  if (profile.ignore !== undefined || profile.ignorePattern !== undefined)
    throw new GateFailure("policy-refusal", `${gate}: the reviewed jscpd profile must not ignore sources`);
  const temporary = mkdtempSync(join(tmpdir(), "superman-quality-staged-"));
  try {
    const runnerEnv = hermeticEnvironment(temporary, env);
    const runner = qualityRunner(gate, runnerEnv);
    const binaries: Record<string, string> = { jscpd: "jscpd/run-jscpd.js" };
    const snapshot = ownedIndexSnapshot(root, temporary, "candidate", gitEnv, binaries);
    const expected = config.tools.jscpd;
    const declaredTool = JSON.parse(readFileSync(join(snapshot, "package.json"), "utf8")).devDependencies?.jscpd;
    const installed = JSON.parse(readFileSync(join(root, "node_modules/jscpd/package.json"), "utf8")).version;
    if (expected !== "5.4.3" || expected !== declaredTool || expected !== installed)
      throw new GateFailure(
        "policy-refusal",
        `${gate}: jscpd pin mismatch: expected ${expected}, declared ${declaredTool}, installed ${installed}`,
      );
    const executableVersion = (await runner(["jscpd", "--version"], snapshot)).trim();
    if (executableVersion !== `jscpd ${expected}`)
      throw new GateFailure("policy-refusal", `${gate}: jscpd executable pin mismatch: ${executableVersion}`);
    const scan = await jscpdScan(
      gate,
      snapshot,
      files,
      join(snapshot, ".superman-ci", "duplication"),
      "staged",
      runner,
    );
    // The base scan covers the same file names at the approved base. A file
    // the base does not have contributes no base clone, so every clone that
    // involves it is introduced.
    const baseFiles = files.filter((file) => /^100(?:644|755) blob /u.test(git("ls-tree", "-z", baseSha, "--", file)));
    const baseSnapshot = baseFiles.length
      ? ownedSnapshot(root, temporary, "base", baseSha, gitEnv, binaries)
      : undefined;
    const baseScan = baseSnapshot
      ? await jscpdScan(
          gate,
          baseSnapshot,
          baseFiles,
          join(baseSnapshot, ".superman-ci", "duplication"),
          "base",
          runner,
        )
      : undefined;
    // The stable identity of a clone across two versions of the same files is
    // its file pair: the line ranges shift, the pair does not.
    const pair = (clone: JscpdClone) => [clone.firstFile.name, clone.secondFile.name].sort().join("\u0000");
    const basePairs = new Set((baseScan?.clones ?? []).map(pair));
    const introduced = scan.clones.filter((clone) => !basePairs.has(pair(clone)));
    if (introduced.length)
      throw new GateFailure(
        "policy-refusal",
        `${gate}: the changed files introduce ${introduced.length} duplicate clone(s) the approved base does not have: ${introduced
          .map(
            (clone) =>
              `${clone.firstFile.name} <-> ${clone.secondFile.name} (${clone.lines} line(s), ${clone.tokens} token(s))`,
          )
          .join("; ")}`,
      );
    return {
      gate,
      status: "pass",
      scope: "staged",
      reason: "no duplicate clone the approved base does not already have",
      metrics: {
        changedFilesPct: scan.total.percentage,
        clones: scan.total.clones,
        sources: scan.total.sources + scan.belowFloor.length,
        lines: scan.total.lines,
        tokens: scan.total.tokens,
      },
      evidence: {
        baseSha,
        headSha,
        candidate: "the staged index",
        files,
        ...(scan.belowFloor.length ? { belowCloneFloor: scan.belowFloor } : {}),
        clones: scan.clones,
        introduced: [],
        preexistingClones: scan.clones.length,
        baseClones: baseScan?.clones.length ?? 0,
        tools: { jscpd: { expected, declared: declaredTool, installed, executableVersion } },
      },
      checked: `the changed files in ${corpusLabel}: ${files.map((file) => `./${file}`).join(", ")} scanned for exact clones`,
      notChecked,
    };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

/**
 * The declared critical cases are executed fresh, outside affected selection
 * and result caches. A case that does not pass blocks: a declared critical
 * case is an execution, not an existence check.
 */
async function executeCriticalCases(
  critical: CriticalCase[],
  gate: string,
  root: string,
  env: ProcessEnv,
): Promise<{ id: string; case: string; runner: string; status: string }[]> {
  const outcomes: { id: string; case: string; runner: string; status: string }[] = [];
  for (const entry of critical) {
    // A case that runs the gates must not run the declared cases again.
    if (env.SUPERMAN_CRITICAL_CASE_CHILD === "1") {
      outcomes.push({
        id: entry.id,
        case: entry.case,
        runner: entry.runner,
        status: "delegated to the parent run",
      });
      continue;
    }
    // A `node-test` case is a Node test file and runs under the Node test
    // runner. The Deno runtime has no `process.execPath` for Node, so the
    // Node runtime is named by the same PATH the Node original's environment
    // provides; the runner, the arguments and the outcome are unchanged.
    const vitestConfig =
      entry.case.startsWith(".superman/deno-bootstrap/critical/") &&
      existsSync(join(root, ".superman/deno-bootstrap/critical/vitest.config.mjs"))
        ? ".superman/deno-bootstrap/critical/vitest.config.mjs"
        : "vitest.config.ts";
    const argv =
      entry.runner === "node-test"
        ? ["node", "--test", "--test-concurrency=1", entry.case]
        : ["pnpm", "exec", "vitest", "run", "--config", vitestConfig, "--no-cache", entry.case];
    const result = await runOwned(argv[0], argv.slice(1), {
      cwd: root,
      env: {
        ...env,
        SUPERMAN_CRITICAL_CASE_CHILD: "1",
        ARCHGATE_TELEMETRY: "0",
        PNPM_CONFIG_IGNORE_SCRIPTS: "true",
        PNPM_CONFIG_IGNORE_PNPMFILE: "true",
        PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
        PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: "false",
      },
      encoding: "utf8",
      shell: false,
      timeout: 600_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (result.error || result.signal || result.status !== 0)
      throw new GateFailure(
        "failed-command",
        `${gate}: declared critical case ${entry.id} failed (${entry.case}, ${entry.runner}): ${result.status ?? result.signal}\n${result.stderr ?? ""}`,
      );
    outcomes.push({ id: entry.id, case: entry.case, runner: entry.runner, status: "pass" });
  }
  return outcomes;
}

/** A significant token of a TypeScript source: a word, a literal or a punctuator. */
type SourceToken = { text: string; kind: "word" | "literal" | "punct"; start: number; end: number };

/** The words after which a `/` starts a regular expression, not a division. */
const REGEX_AFTER = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);

/** The words a parenthesis follows when it is not a function's parameter list. */
const NOT_A_FUNCTION_NAME = new Set([...REGEX_AFTER, "if", "for", "while", "switch", "catch", "with", "super"]);

/**
 * The words that continue an expression or statement after a closing brace,
 * so a following word on a later line does not start a new statement.
 */
const CONTINUES = new Set([
  "in",
  "instanceof",
  "as",
  "satisfies",
  "of",
  "else",
  "catch",
  "finally",
  "while",
  "extends",
  "implements",
  "from",
]);

/** The words that may precede a function or method and belong to its declaration. */
const MODIFIERS = new Set([
  "async",
  "static",
  "get",
  "set",
  "public",
  "private",
  "protected",
  "readonly",
  "override",
  "accessor",
  "abstract",
  "declare",
  "export",
  "default",
]);

/** The words that cannot appear in a return type, so a scan for a function body stops at them. */
const STATEMENT_WORDS = new Set([
  "const",
  "let",
  "var",
  "if",
  "for",
  "while",
  "do",
  "try",
  "switch",
  "return",
  "throw",
  "break",
  "continue",
  "case",
  "default",
  "function",
  "class",
  "export",
  "import",
  "else",
]);

/**
 * The significant tokens of a source, or undefined when the scanner cannot
 * read it: an unterminated string, template, comment or regular expression.
 *
 * The scanner knows only what delimits code: comments, strings, templates and
 * their `${}` expressions, regular expressions, words, numbers and
 * punctuators. It never guesses past what it cannot read.
 */
function scanTokens(source: string): SourceToken[] | undefined {
  const tokens: SourceToken[] = [];
  // Each open bracket, plus a "`" for each open template expression.
  const open: string[] = [];
  const word = /[\p{L}\p{Nl}$_#][\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}$_‌‍]*/uy;
  const number = /\.?\d[\w.]*/uy;
  // A template's text from `at` to its end or to its next `${`.
  const template = (at: number): number | undefined => {
    // The advance lives in the header and takes the larger of two
    // independent steps, so no single mutant of either can stall it; an
    // escape skips the character it escapes.
    let step = at;
    for (let i = at; i < source.length; i = Math.max(i + 1, step)) {
      step = i + (source[i] === "\\" ? 2 : 1);
      if (source[i] === "\\") continue;
      if (source[i] === "`") {
        tokens.push({ text: "`", kind: "literal", start: at - 1, end: i + 1 });
        return i + 1;
      }
      if (source[i] === "$" && source[i + 1] === "{") {
        tokens.push({ text: "`", kind: "literal", start: at - 1, end: i + 2 });
        open.push("`");
        return i + 2;
      }
    }
    return undefined;
  };
  // A leading `#!` line is not code.
  let next = source.startsWith("#!") ? Math.max(source.indexOf("\n"), 0) : 0;
  for (let i = next; i < source.length; i = Math.max(i + 1, next)) {
    const char = source[i];
    next = i + 1;
    if (/\s/u.test(char)) continue;
    if (char === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i);
      next = end < 0 ? source.length : end;
      continue;
    }
    if (char === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) return undefined;
      next = end + 2;
      continue;
    }
    if (char === "'" || char === '"') {
      let end = i + 1;
      while (end < source.length && source[end] !== char && source[end] !== "\n")
        end = Math.max(end + 1, end + (source[end] === "\\" ? 2 : 1));
      if (source[end] !== char) return undefined;
      tokens.push({ text: char, kind: "literal", start: i, end: end + 1 });
      next = end + 1;
      continue;
    }
    if (char === "`" || (char === "}" && open.at(-1) === "`")) {
      if (char === "}") open.pop();
      const end = template(i + 1);
      if (end === undefined) return undefined;
      next = end;
      continue;
    }
    const previous = tokens.at(-1);
    if (
      char === "/" &&
      (!previous ||
        (previous.kind === "word" && REGEX_AFTER.has(previous.text)) ||
        (previous.kind === "punct" && !/^[)\]]$/u.test(previous.text)))
    ) {
      let end = i + 1;
      let inClass = false;
      while (end < source.length && source[end] !== "\n" && (inClass || source[end] !== "/")) {
        if (source[end] === "[") inClass = true;
        else if (source[end] === "]") inClass = false;
        end = Math.max(end + 1, end + (source[end] === "\\" ? 2 : 1));
      }
      if (source[end] !== "/") return undefined;
      word.lastIndex = end + 1;
      const flags = word.exec(source);
      const close = end + 1 + (flags === null ? 0 : flags[0].length);
      tokens.push({ text: "/", kind: "literal", start: i, end: close });
      next = close;
      continue;
    }
    word.lastIndex = i;
    const name = word.exec(source);
    if (name) {
      tokens.push({ text: name[0], kind: "word", start: i, end: i + name[0].length });
      next = i + name[0].length;
      continue;
    }
    number.lastIndex = i;
    const digits = number.exec(source);
    if (digits) {
      tokens.push({ text: digits[0], kind: "literal", start: i, end: i + digits[0].length });
      next = i + digits[0].length;
      continue;
    }
    const punct = source.startsWith("=>", i) ? "=>" : source.startsWith("...", i) ? "..." : char;
    if ("([{".includes(punct)) open.push(punct);
    else if (")]}".includes(punct) && open.pop() !== "([{"[")]}".indexOf(punct)]) return undefined;
    tokens.push({ text: punct, kind: "punct", start: i, end: i + punct.length });
    next = i + punct.length;
  }
  return open.length ? undefined : tokens;
}

/** A unit a mutant's identity can be bound to: an enclosing function or a top-level statement. */
type SourceUnit = { kind: "function" | "statement"; start: number; end: number };

/**
 * The functions and top-level statements of a source, or undefined when the
 * scanner cannot establish them.
 *
 * A function is recognized only in a shape the scanner can delimit for
 * certain: `function` with its name and parameters, a method `name(…)`, or an
 * arrow whose parameters it can see, each followed by a block body. Anything
 * else is not a unit, so a mutant in it binds to a wider unit — the enclosing
 * function, the top-level statement or the whole file — which is stricter,
 * never looser. A top-level statement ends at a `;`, or at a closing brace
 * followed on a later line by a word that does not continue it.
 */
function sourceUnits(source: string): SourceUnit[] | undefined {
  const tokens = scanTokens(source);
  if (!tokens) return undefined;
  const closing = new Map<number, number>();
  const opening = new Map<number, number>();
  const stack: number[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== "punct") continue;
    if ("([{".includes(token.text)) stack.push(index);
    else if (")]}".includes(token.text)) {
      const opener = stack.pop();
      if (opener === undefined) return undefined;
      closing.set(opener, index);
      opening.set(index, opener);
    }
  }
  const units: SourceUnit[] = [];
  const unit = (kind: SourceUnit["kind"], first: number, last: number) =>
    units.push({ kind, start: tokens[first].start, end: tokens[last].end });
  // A function's unit includes its modifiers and a generator's `*`: changing
  // one changes the function.
  const declaration = (start: number): number => {
    const leading = tokens.slice(Math.max(start - MODIFIERS.size, 0), start).reverse();
    const count = leading.findIndex((token) => !MODIFIERS.has(token.text) && token.text !== "*");
    return start - (count < 0 ? leading.length : count);
  };
  // The token after `at`, or after the bracket `at` opens.
  const past = (at: number): number => {
    const close = closing.get(at);
    return close === undefined ? at + 1 : close + 1;
  };
  // Top-level statements.
  let depth = 0;
  let first = 0;
  for (const [index, token] of tokens.entries()) {
    if (token.kind === "punct" && "([{".includes(token.text)) depth++;
    if (token.kind === "punct" && ")]}".includes(token.text)) depth--;
    const following = tokens[index + 1];
    const ends =
      depth === 0 &&
      (token.text === ";" ||
        (token.text === "}" &&
          (!following ||
            (following.kind === "word" &&
              !CONTINUES.has(following.text) &&
              source.slice(token.end, following.start).includes("\n")))));
    if (ends || (!following && depth === 0)) {
      unit("statement", first, index);
      first = index + 1;
    }
  }
  // Functions with a block body.
  const typeBefore = new Set([":", "|", "&", "<", ",", "(", "=>", "?", "[", "extends", "keyof", "typeof"]);
  for (const [index, token] of tokens.entries()) {
    if (token.text === "(" && token.kind === "punct") {
      const name = tokens[index - 1];
      const keyword = [1, 2, 3].map((back) => index - back).find((at) => tokens[at]?.text === "function");
      const isFunction =
        keyword !== undefined && tokens.slice(keyword + 1, index).every((t) => t.kind === "word" || t.text === "*");
      const isMethod =
        !isFunction && name?.kind === "word" && !NOT_A_FUNCTION_NAME.has(name.text) && tokens[index - 2]?.text !== ".";
      if (!isFunction && !isMethod) continue;
      const close = closing.get(index);
      if (close === undefined) continue;
      let body: number | undefined;
      if (tokens[close + 1]?.text === "{") body = close + 1;
      else if (tokens[close + 1]?.text === ":") {
        // A return type: skip its brackets and type literals to the body.
        for (let at = close + 2; at < tokens.length; at = Math.max(at + 1, past(at))) {
          const candidate = tokens[at];
          if (candidate.text === "{" && !typeBefore.has(tokens[at - 1].text)) {
            body = at;
            break;
          }
          if (
            [";", "=", ")", "]", "}"].includes(candidate.text) ||
            (candidate.kind === "word" && STATEMENT_WORDS.has(candidate.text))
          )
            break;
        }
      }
      // The body opens on the declaration's own line: a block on a later line
      // after a call is a statement of its own under ASI, not a method body.
      const end =
        body === undefined || source.slice(tokens[body - 1].end, tokens[body].start).includes("\n")
          ? undefined
          : closing.get(body);
      if (end === undefined) continue;
      unit("function", declaration(isFunction && keyword !== undefined ? keyword : index - 1), end);
    }
    if (token.text === "=>" && tokens[index + 1]?.text === "{") {
      const end = closing.get(index + 1);
      const before = tokens[index - 1];
      let start: number | undefined;
      if (before?.text === ")") {
        const params = opening.get(index - 1);
        if (params !== undefined && tokens[params - 1]?.text !== ":") start = params;
      } else if (
        before?.kind === "word" &&
        ["(", ",", "=", "[", "return", "=>"].includes(tokens[index - 2]?.text ?? "")
      )
        start = index - 1;
      if (start === undefined || end === undefined) continue;
      unit("function", tokens[start - 1]?.text === "async" ? start - 1 : start, end);
    }
  }
  return units;
}

/** What a mutant's identity is computed from: one file's source, its units and where each line starts. */
type SourceShape = { source: string; units: SourceUnit[] | undefined; lineStarts: number[] };

function sourceShape(source: string): SourceShape {
  let at = 0;
  const lineStarts = source.split("\n").map((line) => {
    const start = at;
    at += line.length + 1;
    return start;
  });
  return { source, units: sourceUnits(source), lineStarts };
}

/**
 * A mutant's identity, bound to the source of the unit that encloses it.
 *
 * The unit is the outermost enclosing function, else the enclosing top-level
 * statement, else — when the scanner cannot establish either — the whole
 * file. Outermost is the stricter binding: an edit anywhere in the function
 * that contains a closure, its guards included, reopens the closure's
 * mutants. The identity is the mutator, the unit's kind and bytes, the
 * mutant's offset inside the unit, the exact source text it replaced and the
 * replacement. An edit outside the unit keeps the identity; an edit inside it
 * makes a different mutant, which is what "introduced" and a reopened
 * disposition have to mean.
 */
function mutantIdentity(
  mutant: {
    mutatorName: string;
    replacement: string;
    location: { start: { line: number; column: number }; end: { line: number; column: number } };
  },
  shape: SourceShape,
): { identity: string; unit: "function" | "statement" | "file"; start: number; end: number } {
  const { source, units, lineStarts } = shape;
  const start = lineStarts[mutant.location.start.line - 1] + mutant.location.start.column - 1;
  const end = lineStarts[mutant.location.end.line - 1] + mutant.location.end.column - 1;
  const inside = (candidate: SourceUnit) => candidate.start <= start && end <= candidate.end;
  const enclosing =
    units
      ?.filter((candidate) => candidate.kind === "function" && inside(candidate))
      .sort((a, b) => b.end - b.start - (a.end - a.start))[0] ??
    units?.find((candidate) => candidate.kind === "statement" && inside(candidate));
  const bound = enclosing ?? { kind: "file" as const, start: 0, end: source.length };
  const unitText = source.slice(bound.start, bound.end);
  const digest = createHash("sha256").update(unitText).digest("hex");
  return {
    identity: `${mutant.mutatorName}:${bound.kind}:${digest}+${start - bound.start}:${source.slice(start, end)}->${mutant.replacement}`,
    unit: bound.kind,
    start,
    end,
  };
}

/** A reviewed record's required text: a string with something besides whitespace. */
function text(field: unknown): boolean {
  return typeof field === "string" && field.trim().length > 0;
}

/** The reviewed critical campaign's declaration: each contract group's decision spans. */
const CAMPAIGN = ".superman/ci/critical-campaign.json";

/** One contract group and its named case. */
type CampaignGroup = {
  id: string;
  /** The named case's repository-relative file. */
  case: string;
  /** The named case's full Stryker test name. */
  name: string;
  platform: string;
};

/** One declared decision span: a group's anchor text in one file. */
/**
 * A span's named fail-open fault: the exact source text the mutant replaces
 * (inside the span's anchor), its mutator and replacement, and the full name
 * of the test in the group's case file that must kill it.
 */
type NamedFault = { replaced: string; mutatorName: string; replacement: string; case: string };

/** One declared decision span: a group's anchor text in one file, and its named faults. */
type CampaignSpan = {
  group: CampaignGroup;
  file: string;
  anchor: string;
  occurrence?: number;
  faults: NamedFault[];
};

/**
 * A reviewed record the candidate carries, or undefined when it carries none.
 * A record G6 reads must be a declared quality policy input, so it is inside
 * `qualityInputsHash` and cannot change without a Gate 1 baseline refresh.
 */
function reviewedRecord(
  gate: string,
  git: (...args: string[]) => string,
  headSha: string,
  path: string,
  policyInputs: string[],
): unknown {
  if (!/^100(?:644|755) blob /u.test(git("ls-tree", "-z", headSha, "--", path))) return undefined;
  if (!policyInputs.includes(path))
    throw new GateFailure(
      "policy-refusal",
      `${gate}: ${path} is not a declared quality policy input; register it in bootstrap.json policyInputs at Gate 1`,
    );
  try {
    return JSON.parse(git("show", `${headSha}:${path}`));
  } catch {
    throw new GateFailure("policy-refusal", `${gate}: invalid reviewed ${path}`);
  }
}

/**
 * The declared decision spans of every campaign group; anything the schema
 * does not name is refused. A span's module is relative to the declared root.
 */
function campaignSpans(value: unknown, gate: string): CampaignSpan[] {
  if (value === undefined) return [];
  const { root, groups } = value as { root?: unknown; groups?: unknown };
  const relative = (path: unknown) =>
    text(path) && !(path as string).startsWith("/") && !(path as string).split("/").includes("..");
  if (
    !knownKeys(value, ["version", "root", "groups"]) ||
    (value as { version: unknown }).version !== 1 ||
    !relative(root) ||
    !Array.isArray(groups)
  )
    throw new GateFailure("policy-refusal", `${gate}: invalid reviewed ${CAMPAIGN}`);
  const ids = new Set<string>();
  const spans: CampaignSpan[] = [];
  for (const group of groups) {
    if (
      !knownKeys(group, ["id", "case", "name", "platform", "spans"]) ||
      ![group.id, group.name, group.platform].every(text) ||
      !relative(group.case) ||
      ids.has(group.id) ||
      !Array.isArray(group.spans) ||
      !group.spans.length ||
      group.spans.some(
        (span: { module?: unknown; anchor?: unknown; occurrence?: unknown; faults?: unknown }) =>
          !knownKeys(span, ["module", "anchor"], ["occurrence", "faults"]) ||
          !relative(span.module) ||
          !text(span.anchor) ||
          (span.occurrence !== undefined && !nonnegativeInteger(span.occurrence)) ||
          (span.faults !== undefined &&
            (!Array.isArray(span.faults) ||
              span.faults.some(
                (fault: Record<string, unknown>) =>
                  !knownKeys(fault, ["replaced", "mutatorName", "replacement", "case"]) ||
                  ![fault.replaced, fault.mutatorName, fault.case].every(text) ||
                  typeof fault.replacement !== "string" ||
                  !(span.anchor as string).includes(fault.replaced as string),
              ))),
      )
    )
      throw new GateFailure("policy-refusal", `${gate}: invalid reviewed ${CAMPAIGN} group ${JSON.stringify(group)}`);
    ids.add(group.id);
    const { spans: declared, ...declaration } = group;
    for (const span of declared as { module: string; anchor: string; occurrence?: number; faults?: NamedFault[] }[])
      spans.push({
        group: declaration,
        file: posix.join(root as string, span.module),
        anchor: span.anchor,
        ...(span.occurrence === undefined ? {} : { occurrence: span.occurrence }),
        faults: span.faults === undefined ? [] : span.faults,
      });
  }
  return spans;
}

/** André's reviewed Gate 1 dispositions of individual mutants. */
const DISPOSITIONS = ".superman/ci/mutation-dispositions.json";

type Disposition = {
  identity: string;
  file: string;
  kind: "equivalent" | "temporal";
  /** The raw outcome André reviewed; a different measured outcome reopens the decision. */
  status: "Survived" | "NoCoverage" | "Timeout";
  approved: string;
  /** Why the decision no longer holds, when a bound assumption's bytes moved. */
  reopened?: string;
};

/**
 * The reviewed dispositions. Each binds the exact mutant through its
 * source-bound identity (unit bytes, offset, original text, operator and
 * replacement) and its domain assumptions through the candidate bytes of the
 * files it names, and the raw outcome it was approved on; a moved assumption
 * or a different outcome reopens the decision instead of silently keeping it.
 * An equivalence resolves only an undetected outcome and names at least one
 * domain assumption; a temporal disposition resolves only a timeout.
 */
function reviewedDispositions(
  value: unknown,
  gate: string,
  git: (...args: string[]) => string,
  headSha: string,
): Disposition[] {
  if (value === undefined) return [];
  const records = (value as { dispositions?: unknown }).dispositions;
  if (
    !knownKeys(value, ["version", "dispositions"]) ||
    (value as { version: unknown }).version !== 1 ||
    !Array.isArray(records)
  )
    throw new GateFailure("policy-refusal", `${gate}: invalid reviewed ${DISPOSITIONS}`);
  const seen = new Set<string>();
  return records.map((record) => {
    if (
      !knownKeys(record, [
        "identity",
        "file",
        "kind",
        "status",
        "behaviour",
        "domain",
        "argument",
        "evidence",
        "approved",
        "assumptions",
      ]) ||
      ![record.identity, record.file, record.behaviour, record.domain, record.argument, record.evidence].every(text) ||
      !(record.kind === "equivalent"
        ? (record.status === "Survived" || record.status === "NoCoverage") && record.assumptions?.length > 0
        : record.kind === "temporal" && record.status === "Timeout") ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(record.approved) ||
      seen.has(`${record.file}\0${record.identity}`) ||
      !Array.isArray(record.assumptions) ||
      record.assumptions.some(
        (assumption: unknown) =>
          !knownKeys(assumption, ["path", "sha256"]) ||
          !text((assumption as { path: unknown }).path) ||
          !/^[a-f0-9]{64}$/u.test(String((assumption as { sha256: unknown }).sha256)),
      )
    )
      throw new GateFailure("policy-refusal", `${gate}: invalid reviewed disposition ${JSON.stringify(record)}`);
    seen.add(`${record.file}\0${record.identity}`);
    const moved = (record.assumptions as { path: string; sha256: string }[]).find((assumption) => {
      let bytes: string | undefined;
      try {
        bytes = git("show", `${headSha}:${assumption.path}`);
      } catch {
        bytes = undefined;
      }
      return bytes === undefined || createHash("sha256").update(bytes).digest("hex") !== assumption.sha256;
    });
    return {
      identity: record.identity,
      file: record.file,
      kind: record.kind,
      status: record.status,
      approved: record.approved,
      ...(moved ? { reopened: `domain assumption ${moved.path} changed` } : {}),
    };
  });
}

/**
 * A declared group's decision span in today's source: its anchor text, at
 * its occurrence when the text repeats. A missing or ambiguous anchor is
 * refused; the declaration then changes through a spec-kind PR.
 */
function campaignSpan(span: CampaignSpan, source: string, gate: string): { start: number; end: number } {
  // Every occurrence, overlapping ones included, without a hand-advanced loop.
  const escaped = span.anchor.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
  const starts = [...source.matchAll(new RegExp(`(?=${escaped})`, "gu"))].map((match) => match.index);
  const start = starts[span.occurrence === undefined ? 0 : span.occurrence];
  if (start === undefined || (span.occurrence === undefined && starts.length > 1))
    throw new GateFailure(
      "policy-refusal",
      `${gate}: critical campaign group ${span.group.id} anchor is ${starts.length ? "ambiguous" : "missing"} in ${span.file} (${starts.length} occurrence(s)); a spec-kind PR must redeclare it`,
    );
  return { start, end: start + span.anchor.length };
}

/** One Stryker measurement as G6 reads it: raw counts, every mutant and the conservative score. */
type Measurement = {
  files: string[];
  mutationScore: number;
  totalMutants: number;
  /** Mutants of a declared excluded mutator: instrumented, never measured. */
  excluded: number;
  counts: Record<string, number>;
  survivors: Record<string, unknown>[];
  mutants: Record<string, unknown>[];
  restored: boolean;
};

/**
 * Retain only non-Killed, dispositioned, or named-fault mutants in receipt
 * evidence and refusal diagnostics so receipts stay bounded while keeping
 * every reviewed disposition, confirmed timeout replay, and named-fault proof
 * intact.
 */
function filterReceiptMutants(list: Record<string, unknown>[]): Record<string, unknown>[] {
  return list.filter(
    (mutant) => mutant.status !== "Killed" || Boolean(mutant.disposition) || Boolean(mutant.namedFault),
  );
}

/**
 * Receipt-bound measurement summary: keeps every verdict metric and every
 * non-Killed, dispositioned, confirmed-timeout-replayed, or named-fault mutant
 * while dropping ordinary Killed mutants.
 */
function summarizeReceiptMeasurement(measurement: Measurement): Measurement {
  return { ...measurement, mutants: filterReceiptMutants(measurement.mutants) };
}

/**
 * The candidate survivors the approved base does not already have.
 *
 * The comparison is on identities, not on counts. A count comparison lets a
 * new survivor hide behind one the base had and the candidate killed: the
 * numbers match, so nothing blocks, and an introduced critical survivor goes
 * unreported.
 */
export function introducedSurvivors(
  base: { identity?: string }[],
  candidate: { identity?: string }[],
): { identity: string; file?: string }[] {
  const known = new Set(base.map((survivor) => survivor.identity ?? ""));
  return candidate
    .filter((survivor) => !known.has(survivor.identity ?? ""))
    .map((survivor) => ({ identity: survivor.identity ?? "", file: (survivor as { file?: string }).file }));
}

/**
 * Whether a mutant's measured outcome is resolved by a reviewed disposition
 * whose bound assumptions still hold. A disposition never changes the raw
 * status; it only resolves the outcome the reviewer approved on.
 */
function resolvedByDisposition(mutant: Record<string, unknown>): boolean {
  const disposition = mutant.disposition as { reopened?: string } | undefined;
  return disposition !== undefined && disposition.reopened === undefined;
}

export async function qualityGate(
  gate: string,
  root: string,
  baseSha: string,
  headSha: string,
  env: ProcessEnv,
  scope: QualityScope = { scope: "full", changedFiles: [], mutation: "full" },
): Promise<QualityResult> {
  if (!["G5", "G6"].includes(gate)) throw new GateFailure("policy-refusal", `Unsupported quality gate ${gate}`);
  if (scope.scope === "staged") {
    // §5.4's pre-commit cell for G5 is "changed files, partial feedback". Only
    // G5 declares a staged form; the mutation gate is off at the staged scope.
    if (gate !== "G5")
      throw new GateFailure(
        "policy-refusal",
        `${gate}: the staged scope declares no form of this gate; the full scope owns it`,
      );
    return await stagedDuplicationGate(gate, root, baseSha, headSha, env, scope.changedFiles);
  }
  const gitEnv = hermeticGitEnv(env);
  const git = hermeticGit(root, gitEnv);
  // The reviewed policy is read from the evaluated candidate, in one place:
  // the driver reads the same file. The approved base must carry the same
  // policy bytes, and the measurement-input check below refuses a policy
  // that differs, so the declared cases, corpus and scope are the approved
  // ones.
  const config = JSON.parse(readFileSync(join(root, ".superman/ci/bootstrap.json"), "utf8"));
  const declaredQuality = config.quality ?? {};
  const declaredDuplication = declaredQuality.duplication ?? {};
  const declaredMutation = declaredQuality.mutation ?? {};
  const pullRequestSelection = declaredMutation.pullRequestSelection ?? "changed-files";
  if (pullRequestSelection !== "changed-hunks" && pullRequestSelection !== "changed-files")
    throw new GateFailure(
      "policy-refusal",
      `${gate}: unknown pull-request mutation selection ${JSON.stringify(pullRequestSelection)}`,
    );
  // The fast lane's declared mutant budget: a changed-line selection with more
  // instrumented mutants is routed to the slow lane before it is measured.
  const budget = declaredMutation.budget;
  if (gate === "G6" && pullRequestSelection === "changed-hunks" && !(Number.isSafeInteger(budget) && budget > 0))
    throw new GateFailure(
      "policy-refusal",
      `${gate}: the changed-hunks selection needs a declared positive integer quality.mutation.budget, not ${JSON.stringify(budget)}`,
    );
  if (
    scope.slowLane &&
    (gate !== "G6" || scope.mutation !== "pull-request" || pullRequestSelection !== "changed-hunks")
  )
    throw new GateFailure("policy-refusal", `${gate}: the slow lane is the changed-hunks pull-request lane of G6 only`);
  // The reviewed clone floors stay pinned: a floor is never lowered. The
  // corpus and the mutation scope are the declared ones and the declared
  // ones are applied; a change to either is a change to the measurement
  // inputs, and the reviewed baseline hash below is what refuses it.
  const corpus = declaredDuplication.corpus ?? "src/**/*.ts";
  const minTokens = declaredDuplication.minTokens ?? 50;
  const minLines = declaredDuplication.minLines ?? 5;
  // The declared mutation scope is two scopes: the pull-request lane applies
  // the narrowed one, so a pull-request leg stays inside its minute, and the
  // full-corpus lane applies the whole one. The narrowed scope is declared,
  // not derived: an undeclared scope is not a smaller one.
  const lane = scope.mutation;
  const mutationScope = (lane === "pull-request" ? declaredMutation.pullRequestScope : declaredMutation.scope) ??
    declaredMutation.scope ?? ["src/**/*.ts", "!src/**/*.test.ts"];
  if (minTokens !== 50 || minLines !== 5)
    throw new GateFailure(
      "policy-refusal",
      `${gate}: the declared clone floors changed (${minTokens} tokens, ${minLines} lines); Gate 1 baseline refresh required`,
    );
  const duplicationPatterns = [corpus];
  const mutationPatterns = mutationScope;
  const sources = (sha: string, patterns: string[]) =>
    git("ls-tree", "-r", "--name-only", "-z", sha)
      .split("\0")
      .filter((path) => path && inScope(path, patterns))
      .sort();
  const before = sources(baseSha, gate === "G5" ? duplicationPatterns : mutationPatterns);
  const after = sources(headSha, gate === "G5" ? duplicationPatterns : mutationPatterns);
  for (const [sha, files] of [
    [baseSha, before],
    [headSha, after],
  ] as const) {
    for (const file of files) {
      if (!/^100(?:644|755) blob /u.test(git("ls-tree", "-z", sha, "--", file)))
        throw new GateFailure(
          "policy-refusal",
          `${gate}: quality scopes require regular committed source files: ${file}`,
        );
    }
  }
  // The declared critical cases are owner-governed policy: a missing case or
  // module blocks before any baseline or measurement decision is taken.
  const critical = gate === "G6" ? assertCriticalCases(declaredMutation.critical, gate, git, headSha) : [];
  const criticalCases = critical.length ? await executeCriticalCases(critical, gate, root, env) : [];
  if (!before.length && !after.length) {
    return {
      gate,
      status: "n/a",
      reason:
        gate === "G6" && criticalCases.length
          ? "no TypeScript source in the applied mutation scope; the declared critical cases executed fresh"
          : "no TypeScript source",
      ...(criticalCases.length ? { evidence: { criticalCases } } : {}),
    };
  }
  // The Deno evaluator's own baseline is the Deno cutover's (§17). Until the
  // cutover records it, the twin measures nothing against the reviewed
  // ratchet, which holds the Node evaluator's measured identity, not the
  // twin's. The marker is a switch, not a measurement input: it is not part
  // of the measured identity, and a spec-kind PR alone may record it.
  if (
    !/^100(?:644|755) blob /u.test(
      git("ls-tree", "-z", headSha, "--", ".superman/deno-bootstrap/quality-baseline.json"),
    )
  ) {
    return {
      gate,
      status: "n/a",
      reason:
        "the Deno quality-baseline integration is the Deno cutover's (§17); .superman/deno-bootstrap/quality-baseline.json is not yet recorded",
      ...(criticalCases.length ? { evidence: { criticalCases } } : {}),
    };
  }
  type Ratchet = { jscpdPct: number; mutationScore: number; qualityInputsHash: string; decision?: string };
  // Only a spec-kind branch may initialize or refresh the baseline. The
  // candidate's own identity is not proof: an ordinary branch could change a
  // policy input and record the new identity.
  const specKind = /^spec\/[a-z0-9][a-z0-9-]*$/u.test(Deno.env.get("HEAD_REF") ?? "");
  let baseline: Ratchet | undefined;
  let proposed: Ratchet | undefined;
  // A refresh cites the numbered decision that approves it, as
  // `<record>#<number>` (e.g. gate1-preparation.md#49).
  const citedDecision = /^[\w./-]+#\d+$/u;
  const validBaseline = (value: Ratchet): boolean =>
    !!value &&
    Object.keys(value).every((key) => ["jscpdPct", "mutationScore", "qualityInputsHash", "decision"].includes(key)) &&
    (value.decision === undefined || (typeof value.decision === "string" && citedDecision.test(value.decision))) &&
    [value.jscpdPct, value.mutationScore].every(
      (metric) => typeof metric === "number" && Number.isFinite(metric) && metric >= 0 && metric <= 100,
    ) &&
    /^[a-f0-9]{64}$/u.test(value.qualityInputsHash);
  const baselineEntry = git("ls-tree", "-z", baseSha, "--", "superman.ratchet.json");
  const candidateEntry = git("ls-tree", "-z", headSha, "--", "superman.ratchet.json");
  if (before.length || baselineEntry || candidateEntry) {
    if (!/^100(?:644|755) blob /u.test(baselineEntry)) {
      if (!/^100(?:644|755) blob /u.test(candidateEntry))
        throw new GateFailure(
          "policy-refusal",
          `${gate}: reviewed superman.ratchet.json is missing; first-source baseline follow-up required`,
        );
      if (!specKind)
        throw new GateFailure(
          "policy-refusal",
          `${gate}: ordinary work cannot initialize the baseline; spec-kind follow-up required`,
        );
      try {
        proposed = JSON.parse(git("show", `${headSha}:superman.ratchet.json`));
        if (!proposed || !validBaseline(proposed)) throw new GateFailure("policy-refusal", "invalid baseline fields");
      } catch {
        throw new GateFailure(
          "policy-refusal",
          `${gate}: invalid reviewed superman.ratchet.json; Gate 1 baseline refresh required`,
        );
      }
    } else {
      try {
        const recorded = JSON.parse(git("show", `${baseSha}:superman.ratchet.json`));
        if (!recorded || !validBaseline(recorded)) throw new GateFailure("policy-refusal", "invalid baseline fields");
        baseline = recorded;
        // A candidate that records a different identity is a refresh: it is
        // verified against the whole declared scope below. The base's identity
        // is still the one an ordinary candidate must match.
        try {
          const candidate = JSON.parse(git("show", `${headSha}:superman.ratchet.json`));
          if (validBaseline(candidate) && candidate.qualityInputsHash !== recorded.qualityInputsHash)
            proposed = candidate;
        } catch {
          // No candidate record: the base's identity remains the only one, and
          // the mismatch check below refuses the change.
        }
      } catch {
        throw new GateFailure(
          "policy-refusal",
          `${gate}: invalid reviewed superman.ratchet.json; Gate 1 baseline refresh required`,
        );
      }
    }
  }
  if (baseline && proposed && !specKind)
    throw new GateFailure(
      "policy-refusal",
      `${gate}: only a spec-kind PR can refresh a recorded baseline; ordinary work cannot change the measured identity`,
    );
  if (
    config.version !== 1 ||
    !config.tools ||
    !Array.isArray(config.policyInputs) ||
    config.policyInputs.some(
      (path: unknown) => typeof path !== "string" || path.startsWith("/") || path.split("/").includes(".."),
    )
  )
    throw new GateFailure("policy-refusal", `${gate}: invalid reviewed quality policy`);
  // The mandatory critical set: every mutant on a declared decision span.
  const campaign =
    gate === "G6" ? campaignSpans(reviewedRecord(gate, git, headSha, CAMPAIGN, config.policyInputs), gate) : [];
  const dispositions =
    gate === "G6"
      ? reviewedDispositions(reviewedRecord(gate, git, headSha, DISPOSITIONS, config.policyInputs), gate, git, headSha)
      : [];
  const ignoreInputs = [baseSha, headSha].flatMap((sha) =>
    git("ls-tree", "-r", "--name-only", "-z", sha)
      .split("\0")
      .filter((path) => matchesGlob(path, "**/.gitignore") || matchesGlob(path, "**/.ignore")),
  );
  const policies = [
    ...new Set([
      ".superman/ci/bootstrap.json",
      "pnpm-lock.yaml",
      ".npmrc",
      ".jscpd.json",
      "stryker.config.json",
      "vitest.config.ts",
      "tsconfig.json",
      ...ignoreInputs,
      ...config.policyInputs,
    ]),
  ].sort();
  // A measurement input's identity is the blob its revision records. The
  // identity is content-addressed, so two revisions that agree on a file
  // agree on its identity, and two that differ do not.
  const identityOf = (sha: string, path: string): string | undefined => {
    const blob = git("ls-tree", "-z", sha, "--", path);
    return /^100(?:644|755) blob /u.test(blob) ? blob : undefined;
  };
  const identities = policies.map((path) => {
    // The measurement inputs are the candidate's, and the reviewed baseline
    // records their identity. Comparing the approved base's bytes with the
    // candidate's instead would refuse the one change the Gate-1 baseline
    // refresh is allowed to make — the change of the measured inputs
    // themselves — and the hash against the recorded baseline carries the
    // protection a later PR needs: a candidate whose inputs moved does not
    // match the recorded hash, so it is refused.
    const approved = identityOf(headSha, path);
    if (!approved)
      throw new GateFailure(
        "policy-refusal",
        `${gate}: quality policy input is missing from the candidate: ${path}; Gate 1 baseline refresh required`,
      );
    // G4 owns general discovery. This narrower hash profile accepts only exact,
    // explicitly inventoried local includes, not a second optimistic resolver.
    const text = git("show", `${headSha}:${path}`);
    const refs: string[] = [];
    try {
      if (/\.jsonc?$/u.test(path)) {
        const data = JSON.parse(text);
        if (data.extends !== undefined) refs.push(...(Array.isArray(data.extends) ? data.extends : [data.extends]));
        if (data.references !== undefined) {
          if (!Array.isArray(data.references)) throw new GateFailure("policy-refusal", "unknown references");
          for (const ref of data.references)
            refs.push(typeof ref.path === "string" && !ref.path.startsWith(".") ? `./${ref.path}` : ref.path);
        }
      } else if (/\.[cm]?[jt]sx?$/u.test(path)) {
        for (const match of text.matchAll(
          /(?:^|[;\n])\s*(?:import\s+(?:[^;]*?\sfrom\s*)?|export\s+[^;]*?\sfrom\s*)["']([^"']+)["']|\b(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/gu,
        ))
          refs.push(match[1] ?? match[2]);
        if (/\b(?:import|require)\s*\(\s*[^\s"']|\b(?:readFile(?:Sync)?|readdir(?:Sync)?|globSync)\s*\(/u.test(text))
          throw new GateFailure("policy-refusal", "dynamic policy input");
      }
      for (const ref of refs) {
        if (
          typeof ref !== "string" ||
          ref.startsWith("/") ||
          ref.startsWith("#") ||
          (ref.includes(":") && !ref.startsWith("node:")) ||
          (ref.startsWith(".") && !policies.includes(posix.normalize(posix.join(posix.dirname(path), ref))))
        )
          throw new GateFailure("policy-refusal", "unlisted local policy reference");
      }
    } catch {
      throw new GateFailure(
        "policy-refusal",
        `${gate}: unmodeled quality policy input in ${path}; declare exact includes and refresh the baseline at Gate 1`,
      );
    }
    return [path, approved] as [string, string];
  });
  // The measured identity of the inputs: the tools, the policy inputs, the
  // scopes, the checker and the runner that produce the numbers. Only the
  // policy inputs differ between the candidate and the approved base, so the
  // same identity over the base's inputs is the identity the base measured.
  const measuredIdentity = (policyIdentities: [string, string][]): string =>
    createHash("sha256")
      .update(
        JSON.stringify({
          schema: "superman.bootstrap-quality/3",
          tools: config.tools,
          policies: policyIdentities,
          // The declared scopes, not the applied one: the identity of the
          // measurement inputs is the same in both lanes, so a baseline
          // recorded in one is the baseline the other compares against.
          scopes: {
            duplication: duplicationPatterns,
            mutation: declaredMutation.scope ?? ["src/**/*.ts", "!src/**/*.test.ts"],
            pullRequest: declaredMutation.pullRequestScope ??
              declaredMutation.scope ?? ["src/**/*.ts", "!src/**/*.test.ts"],
            pullRequestSelection: declaredMutation.pullRequestSelection ?? "changed-files",
          },
          execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
          critical: declaredMutation.critical ?? [],
          checker: createHash("sha256").update(readFileSync(self)).digest("hex"),
          snapshotRunner: createHash("sha256")
            .update(readFileSync(join(here, "replay.ts")))
            .digest("hex"),
        }),
      )
      .digest("hex");
  const qualityInputsHash = measuredIdentity(identities);
  // A recorded baseline verifies the inputs it was measured with. A candidate
  // that moves them must record its own measured identity; that refresh is
  // then verified against the whole declared scope below. A candidate that
  // neither matches the base nor records the new identity is refused.
  if (baseline && baseline.qualityInputsHash !== qualityInputsHash && proposed?.qualityInputsHash !== qualityInputsHash)
    throw new GateFailure(
      "policy-refusal",
      `${gate}: changed measurement inputs; qualityInputsHash scope/tool/config mismatch (expected ${baseline.qualityInputsHash}, actual ${qualityInputsHash}); Gate 1 baseline refresh required`,
    );
  if (proposed) {
    if (proposed.qualityInputsHash !== qualityInputsHash) {
      // Two different failures share this branch. A recorded identity that is
      // the approved base's own says the candidate moved the measurement
      // inputs and recorded the identity from before the move; an identity
      // that matches nothing is forged. They are named apart, because only
      // one of them is a lie, and because the first-baseline follow-up is the
      // one path that may change the measurement inputs at all.
      const baseIdentities: [string, string][] = [];
      for (const path of policies) {
        const blob = identityOf(baseSha, path);
        if (!blob) break;
        baseIdentities.push([path, blob]);
      }
      const baseIdentity = baseIdentities.length === policies.length ? measuredIdentity(baseIdentities) : undefined;
      if (baseIdentity === proposed.qualityInputsHash)
        throw new GateFailure(
          "policy-refusal",
          `${gate}: changed measurement inputs; the recorded qualityInputsHash is the approved base's identity (${proposed.qualityInputsHash}) and the candidate's measured identity is ${qualityInputsHash}; the first-baseline follow-up must record the candidate's own measured identity`,
        );
      throw new GateFailure(
        "policy-refusal",
        `${gate}: forged qualityInputsHash (recorded ${proposed.qualityInputsHash}, actual ${qualityInputsHash}); Gate 1 baseline refresh required`,
      );
    }
    // A refresh of a recorded baseline moves a floor André approved, so it
    // names his decision; the receipt prints the floor it moves.
    if (baseline && proposed.decision === undefined)
      throw new GateFailure(
        "policy-refusal",
        `${gate}: a baseline refresh must cite the decision that approves it (superman.ratchet.json "decision": "<record>#<number>")`,
      );
    // The first-baseline follow-up must record the measured scope unchanged.
    // The scope is the declared one, not a hard-coded path.
    if (JSON.stringify(before) !== JSON.stringify(after))
      throw new GateFailure(
        "policy-refusal",
        `${gate}: changed measurement inputs; the first-baseline follow-up must record the measured source unchanged`,
      );
  }
  if (gate === "G6" && baseline && !before.length) {
    throw new GateFailure(
      "policy-refusal",
      "G6: retained mutation baseline has an empty base scope; Gate 1 scope review and baseline refresh required",
    );
  }
  let candidateBaseline = baseline;
  if (baseline) {
    try {
      candidateBaseline = JSON.parse(git("show", `${headSha}:superman.ratchet.json`));
      if (
        !candidateBaseline ||
        (!proposed && candidateBaseline.qualityInputsHash !== baseline.qualityInputsHash) ||
        ![candidateBaseline.jscpdPct, candidateBaseline.mutationScore].every(
          (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100,
        ) ||
        candidateBaseline.jscpdPct > baseline.jscpdPct ||
        // A recorded refresh may correct a floor that was measured above the
        // current score; the whole-scope verification below proves the
        // recorded number. An ordinary candidate may not lower it.
        (candidateBaseline.mutationScore < baseline.mutationScore && proposed === undefined)
      )
        throw new GateFailure("policy-refusal", "invalid ratchet change");
    } catch {
      throw new GateFailure(
        "policy-refusal",
        `${gate}: candidate baseline missing, loosened or re-scoped; Gate 1 baseline refresh required`,
      );
    }
  }
  if (!after.length) {
    if (
      baseline &&
      candidateBaseline &&
      (baseline.jscpdPct !== candidateBaseline.jscpdPct || baseline.mutationScore !== candidateBaseline.mutationScore)
    )
      throw new GateFailure(
        "policy-refusal",
        `${gate}: empty source scope cannot prove ratchet tightening; Gate 1 baseline refresh required`,
      );
    return {
      gate,
      status: "n/a",
      reason: "no candidate TypeScript source; reviewed source scope removed",
      evidence: { baseSha, headSha, qualityInputsHash, baseline, removed: before },
    };
  }
  const temporary = mkdtempSync(join(tmpdir(), "superman-quality-"));
  try {
    const runnerEnv = hermeticEnvironment(temporary, env);
    const binaries: Record<string, string> =
      gate === "G5"
        ? { jscpd: "jscpd/run-jscpd.js" }
        : { stryker: "@stryker-mutator/core/bin/stryker.js", vitest: "vitest/vitest.mjs", tsc: "typescript/bin/tsc" };
    const snapshot = ownedSnapshot(root, temporary, "candidate", headSha, gitEnv, binaries);
    const changedLines = lane === "pull-request" && pullRequestSelection === "changed-hunks";
    const tightening = Boolean(
      baseline &&
        proposed === undefined &&
        candidateBaseline &&
        candidateBaseline.mutationScore > baseline.mutationScore,
    );
    // The changed-hunks pull-request lane's Stryker measurement and isolated
    // timeout replays (spec §5.4) share one deadline: 60 s fast / 50 min
    // g6-slow for changed-line runs, and 25 min fast / 75 min g6-slow for
    // proposed baseline refreshes, first-baseline initializations, and
    // whole-scope ratchet tightening. In the fast lane, Stryker `--dryRunOnly`
    // mutant-counting preflight runs decoupled under bounded DRY_RUN_COUNT_MS
    // (21 min, above `stryker.config.json`'s `dryRunTimeoutMinutes: 20`) and is
    // recorded in `slowLane.dryRunMs` so larger PRs route to `g6-slow` without
    // hitting FAST_LANE_STRYKER_MS; in `g6-slow`, `--dryRunOnly` is capped at
    // `Math.min(DRY_RUN_COUNT_MS, remaining)` and deducted from the lane cap to
    // preserve the 140-minute job cap (decision 68). Isolated replays stay capped at
    // TOOL_CALL_MS (2 min) and deduct from any active lane deadline; corpus,
    // manual scoped full runs and unproposed initializations keep
    // WHOLE_SCOPE_MS (100 min) for measurements and TOOL_CALL_MS for replays.
    const timeouts = strykerTimeoutPolicy({
      gate: gate === "G6" ? "G6" : "G5",
      lane,
      changedLines,
      slowLane: Boolean(scope.slowLane),
      hasBaseline: baseline !== undefined,
      hasProposed: proposed !== undefined,
      hasTightening: gate === "G6" && tightening,
    });
    const strykerEnv = gate === "G6" ? strykerWorkerTmpEnv(temporary) : undefined;
    const runner = qualityRunner(gate, runnerEnv, timeouts.defaultTimeout, strykerEnv);
    const execute = (args: string[], cwd = snapshot, replay = false): Promise<string> =>
      runner(args, cwd, timeouts.timeoutFor(args, replay));
    if (gate === "G6") {
      const tools: Record<string, unknown> = {};
      for (const [name, key, command, format] of [
        ["@stryker-mutator/core", "stryker", "stryker", "plain"],
        ["@stryker-mutator/vitest-runner", "stryker", "", "plugin"],
        ["vitest", "vitest", "vitest", "vitest"],
        ["typescript", "typescript", "tsc", "typescript"],
      ]) {
        const expected = config.tools[key];
        const declared = JSON.parse(readFileSync(join(snapshot, "package.json"), "utf8")).devDependencies?.[name];
        const installed = JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")).version;
        if (
          typeof expected !== "string" ||
          !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(expected) ||
          declared !== expected ||
          installed !== expected
        )
          throw new GateFailure(
            "policy-refusal",
            `${gate}: ${name} pin mismatch: expected ${expected}, declared ${declared}, installed ${installed}`,
          );
        const executableVersion = command ? (await execute([command, "--version"])).trim() : undefined;
        if (
          (format === "plain" && executableVersion !== expected) ||
          (format === "vitest" && !executableVersion?.startsWith(`vitest/${expected} `)) ||
          (format === "typescript" && executableVersion !== `Version ${expected}`)
        )
          throw new GateFailure("incomplete-report", `${gate}: ${name} executable pin mismatch: ${executableVersion}`);
        tools[name] = {
          expected,
          declared,
          installed,
          ...(command ? { executableVersion } : { kind: "Stryker plugin; no standalone executable" }),
        };
      }
      if (config.tools.stryker !== "10.1.1" || config.tools.vitest !== "5.1.2")
        throw new GateFailure("incomplete-report", `${gate}: unsupported pinned mutation reporter schema`);
      // Critical verdicts judge the candidate; a base measurement is only compared.
      const candidateSnapshot = snapshot;
      /**
       * One Stryker measurement of `after`. A replay measures only `replay`,
       * one mutant's own range, with one worker; it is judged by its caller.
       */
      const mutate = async (
        snapshot: string,
        after: string[],
        { replay, selection }: { replay?: string; selection?: string[] } = {},
      ): Promise<Measurement> => {
        const declared = JSON.parse(readFileSync(join(snapshot, "package.json"), "utf8")).devDependencies;
        if (Object.entries(tools).some(([name, pin]) => declared?.[name] !== (pin as { expected: string }).expected))
          throw new GateFailure("policy-refusal", `${gate}: snapshot tool declarations differ from reviewed pins`);
        if (after.some((file) => UNSUPPORTED_SELECTOR.test(file)))
          throw new GateFailure("policy-refusal", `${gate}: mutation scope contains unsupported glob or range syntax`);
        // A selection is a list of whole committed source paths (decision 55);
        // a range selector is not part of the reviewed lane.
        for (const selector of selection ?? []) {
          if (UNSUPPORTED_SELECTOR.test(selector))
            throw new GateFailure(
              "policy-refusal",
              `${gate}: mutation selection contains an unsupported selector: ${selector}`,
            );
        }
        const originals = new Map(after.map((file) => [file, readFileSync(join(snapshot, file), "utf8")]));
        const path = join(snapshot, ".superman-ci/mutation.json");
        rmSync(path, { force: true });
        const output = await execute(
          [
            "stryker",
            "run",
            "stryker.config.json",
            "--inPlace",
            "--force",
            "--allowConsoleColors",
            "false",
            "--mutate",
            replay ?? (selection ? selection.join(",") : after.join(",")),
            "--concurrency",
            replay ? "1" : String(declaredMutation.concurrency ?? 3),
          ],
          snapshot,
          replay !== undefined,
        );
        if (after.some((file) => readFileSync(join(snapshot, file), "utf8") !== originals.get(file)))
          throw new GateFailure("incomplete-report", `${gate}: Stryker did not restore owned snapshot inputs`);
        if (!existsSync(path)) throw new GateFailure("incomplete-report", `${gate}: missing Stryker mutation report`);
        const report = readReport(path, gate, "Stryker");
        const keys = ["files", "schemaVersion", "thresholds", "testFiles", "projectRoot", "config", "framework"];
        if (
          !report ||
          typeof report !== "object" ||
          keys.some((key) => !Object.hasOwn(report, key)) ||
          Object.keys(report).some((key) => ![...keys, "performance", "system"].includes(key)) ||
          report.schemaVersion !== "1.0" ||
          report.framework?.name !== "StrykerJS" ||
          report.framework.version !== config.tools.stryker ||
          report.framework.dependencies?.typescript !== config.tools.typescript ||
          report.projectRoot !== realpathSync(snapshot) ||
          !report.files ||
          Array.isArray(report.files) ||
          Object.keys(report.files).some((file) => !after.includes(file)) ||
          report.config?.inPlace !== true ||
          report.config.force !== true ||
          report.config.incremental !== false ||
          report.config.dryRunOnly !== false ||
          report.config.testRunner !== "vitest" ||
          JSON.stringify(report.config.mutate) !== JSON.stringify(replay ? [replay] : (selection ?? after))
        )
          throw new GateFailure("incomplete-report", `${gate}: unknown Stryker schema or mismatched execution/scope`);
        // The declared excluded mutators are the measured configuration's
        // own: Stryker instruments their mutants and reports each Ignored with
        // a fixed reason, so the report must run the declaration the snapshot
        // carries, and only those mutants leave the measured population.
        const excludedMutations: string[] =
          JSON.parse(readFileSync(join(snapshot, "stryker.config.json"), "utf8")).mutator?.excludedMutations ?? [];
        if (JSON.stringify(report.config.mutator?.excludedMutations ?? []) !== JSON.stringify(excludedMutations))
          throw new GateFailure("incomplete-report", `${gate}: Stryker ran a different excluded-mutator set`);
        if (
          !knownKeys(report.thresholds, ["high", "low", "break"]) ||
          ![report.thresholds.high, report.thresholds.low].every(
            (value) => nonnegativeInteger(value) && value <= 100,
          ) ||
          report.thresholds.low > report.thresholds.high ||
          report.thresholds.break !== null ||
          !report.testFiles ||
          typeof report.testFiles !== "object" ||
          Array.isArray(report.testFiles)
        )
          throw new GateFailure(
            "incomplete-report",
            `${gate}: unknown Stryker threshold/test schema or unsupported global break floor`,
          );
        const testIds = new Set<string>();
        // Each test's file, relative to the snapshot root, and its full name.
        const tests = new Map<string, { file: string; name: string }>();
        for (const [testFile, file] of Object.entries(report.testFiles) as [
          string,
          { tests: { id: string; name: string }[] },
        ][]) {
          if (!knownKeys(file, ["tests"], ["source"]) || !Array.isArray(file.tests))
            throw new GateFailure("incomplete-report", `${gate}: invalid Stryker test identities`);
          for (const test of file.tests) {
            if (
              !knownKeys(test, ["id", "name"], ["location"]) ||
              typeof test.id !== "string" ||
              typeof test.name !== "string" ||
              !test.name ||
              testIds.has(test.id)
            )
              throw new GateFailure("incomplete-report", `${gate}: invalid Stryker test identities`);
            testIds.add(test.id);
            tests.set(test.id, { file: testFile, name: test.name });
          }
        }
        if (!testIds.size)
          throw new GateFailure("incomplete-report", `${gate}: missing Stryker test completion identities`);
        const counts: Record<string, number> = {
          Killed: 0,
          Survived: 0,
          NoCoverage: 0,
          CompileError: 0,
          RuntimeError: 0,
          Timeout: 0,
          Ignored: 0,
          Pending: 0,
        };
        const ids = new Set<string>();
        let excluded = 0;
        const mutants: Record<string, unknown>[] = [];
        for (const file of after) {
          const entry = report.files[file];
          // Only the candidate's own measurement is judged; a base measurement
          // is compared and a replay is judged by its caller.
          const judged = snapshot === candidateSnapshot && !replay;
          if (entry === undefined) {
            // Stryker 10.1.1 builds `report.files` strictly from mutant results,
            // omitting files that produce zero mutants (e.g. type-only modules
            // like `src/affected/types.ts`). `report.config.mutate` and the
            // `Instrumented <N> source file(s) with <M> mutant(s)` counters
            // still prove every file in `after` was instrumented and every
            // mutant accounted for; a critical campaign file must still fail closed.
            if (judged && !selection && campaign.some((span) => span.file === file))
              throw new GateFailure(
                "policy-refusal",
                `${gate}: critical campaign file ${file} produced zero Stryker mutants; a spec-kind PR must redeclare it`,
              );
            continue;
          }
          if (
            !knownKeys(entry, ["language", "source", "mutants"]) ||
            entry.language !== "typescript" ||
            entry.source !== originals.get(file) ||
            !Array.isArray(entry.mutants)
          )
            throw new GateFailure("incomplete-report", `${gate}: invalid Stryker file identity/source`);
          const shape = sourceShape(entry.source);
          const spans = judged
            ? campaign
                .filter((span) => span.file === file)
                .map((span) => ({ group: span.group, faults: span.faults, ...campaignSpan(span, entry.source, gate) }))
            : [];
          // How many mutants each declared named fault matched: exactly one is required.
          const faultMatches = new Map<NamedFault, number>(
            spans.flatMap((span) => span.faults.map((fault) => [fault, 0] as [NamedFault, number])),
          );
          for (const mutant of entry.mutants) {
            if (
              !knownKeys(
                mutant,
                ["id", "mutatorName", "location", "status", "replacement"],
                ["coveredBy", "description", "duration", "killedBy", "static", "statusReason", "testsCompleted"],
              ) ||
              typeof mutant.id !== "string" ||
              !mutant.id ||
              ids.has(mutant.id) ||
              !Object.hasOwn(counts, mutant.status) ||
              typeof mutant.mutatorName !== "string" ||
              !mutant.mutatorName ||
              typeof mutant.replacement !== "string" ||
              !knownKeys(mutant.location, ["start", "end"])
            )
              throw new GateFailure(
                "incomplete-report",
                `${gate}: unknown or invalid Stryker mutant status/schema: ${file} ${JSON.stringify(mutant)}`,
              );
            ids.add(mutant.id);
            for (const position of [mutant.location.start, mutant.location.end]) {
              if (
                !knownKeys(position, ["line", "column"]) ||
                !Number.isSafeInteger(position.line) ||
                position.line < 1 ||
                !Number.isSafeInteger(position.column) ||
                position.column < 1 ||
                position.line > entry.source.split("\n").length ||
                position.column > entry.source.split("\n")[position.line - 1].length + 1
              )
                throw new GateFailure("incomplete-report", `${gate}: invalid Stryker mutant location`);
            }
            if (
              mutant.location.end.line < mutant.location.start.line ||
              (mutant.location.end.line === mutant.location.start.line &&
                mutant.location.end.column < mutant.location.start.column) ||
              (mutant.testsCompleted !== undefined &&
                (!nonnegativeInteger(mutant.testsCompleted) || mutant.testsCompleted > testIds.size)) ||
              (mutant.duration !== undefined &&
                (typeof mutant.duration !== "number" || !Number.isFinite(mutant.duration) || mutant.duration < 0)) ||
              (mutant.static !== undefined && typeof mutant.static !== "boolean") ||
              (mutant.statusReason !== undefined && typeof mutant.statusReason !== "string") ||
              (mutant.description !== undefined && typeof mutant.description !== "string")
            )
              throw new GateFailure("incomplete-report", `${gate}: invalid Stryker mutant completion metadata`);
            for (const key of ["coveredBy", "killedBy"])
              if (
                mutant[key] !== undefined &&
                (!Array.isArray(mutant[key]) ||
                  new Set(mutant[key]).size !== mutant[key].length ||
                  mutant[key].some((id: string) => !testIds.has(id)))
              )
                throw new GateFailure("incomplete-report", `${gate}: inconsistent Stryker test identities`);
            if (
              mutant.status === "Killed" &&
              (!Array.isArray(mutant.killedBy) ||
                !mutant.killedBy.length ||
                mutant.killedBy.some((id: string) => !testIds.has(id)) ||
                !Number.isSafeInteger(mutant.testsCompleted) ||
                mutant.testsCompleted < 1)
            )
              throw new GateFailure("policy-refusal", `${gate}: missing mutant completion/kill evidence`);
            if (
              (mutant.status === "Survived" &&
                (!nonnegativeInteger(mutant.testsCompleted) || mutant.testsCompleted < 1)) ||
              (mutant.status !== "Killed" && mutant.killedBy?.length) ||
              (mutant.status === "NoCoverage" && mutant.coveredBy?.length)
            )
              throw new GateFailure(
                "incomplete-report",
                `${gate}: inconsistent Stryker mutant status/completion evidence`,
              );
            if (
              mutant.status === "Ignored" &&
              excludedMutations.includes(mutant.mutatorName) &&
              mutant.statusReason === `Ignored because of excluded mutation "${mutant.mutatorName}"`
            ) {
              excluded++;
              continue;
            }
            counts[mutant.status]++;
            const { duration: _duration, ...stable } = mutant;
            const { identity, unit, start, end } = mutantIdentity(mutant, shape);
            // A mutant wholly inside a declared span is mandatory critical,
            // the containment Stryker's own `--mutate` range applies.
            const containing = spans.filter((candidate) => candidate.start <= start && end <= candidate.end);
            const span = containing[0];
            // A named fault is matched by its exact replaced text as well as
            // its mutator and replacement, never by those two alone, and is
            // resolved only by a kill from its declared case.
            const fault = containing
              .flatMap((candidate) => candidate.faults)
              .find(
                (candidate) =>
                  candidate.mutatorName === mutant.mutatorName &&
                  candidate.replacement === mutant.replacement &&
                  candidate.replaced === entry.source.slice(start, end),
              );
            if (fault) faultMatches.set(fault, (faultMatches.get(fault) as number) + 1);
            // The fault is judged against the case file of the group that
            // declares it, even where spans of two groups overlap.
            const owner = containing.find((candidate) => fault !== undefined && candidate.faults.includes(fault));
            const intendedKill =
              fault !== undefined &&
              owner !== undefined &&
              mutant.status === "Killed" &&
              (mutant.killedBy as string[]).some(
                (id) => tests.get(id)?.file === owner.group.case && tests.get(id)?.name === fault.case,
              );
            const reviewed = judged
              ? dispositions.find((record) => record.file === file && record.identity === identity)
              : undefined;
            const reopened =
              reviewed?.reopened !== undefined
                ? reviewed.reopened
                : reviewed && reviewed.status !== mutant.status
                  ? `raw outcome ${mutant.status} differs from the reviewed ${reviewed.status}`
                  : undefined;
            mutants.push({
              file,
              identity,
              unit,
              ...(span ? { critical: (owner === undefined ? span : owner).group.id } : {}),
              ...(fault ? { namedFault: { replaced: fault.replaced, case: fault.case, intendedKill } } : {}),
              ...(reviewed
                ? {
                    disposition: {
                      kind: reviewed.kind,
                      approved: reviewed.approved,
                      ...(reopened ? { reopened } : {}),
                    },
                  }
                : {}),
              ...stable,
            });
          }
          for (const [fault, matched] of faultMatches)
            if (matched !== 1 && !selection)
              throw new GateFailure(
                "policy-refusal",
                `${gate}: critical campaign named fault ${fault.mutatorName} ${fault.replaced} -> ${fault.replacement} matches ${matched} mutants in ${file}; a spec-kind PR must redeclare it`,
              );
        }
        // Stryker writes a file's mutants in the order they finish, which
        // differs by platform and load. One order, by file, identity and then
        // location, makes the receipt, every outcome list and the timeout
        // replayed first the same wherever G6 runs.
        const position = (mutant: Record<string, unknown>) => {
          const { start, end } = mutant.location as { start: { line: number; column: number }; end: typeof start };
          return [start.line, start.column, end.line, end.column];
        };
        mutants.sort((a, b) => {
          for (const key of ["file", "identity"])
            if (a[key] !== b[key]) return String(a[key]) < String(b[key]) ? -1 : 1;
          const [left, right] = [position(a), position(b)];
          return left.reduce((difference, value, index) => difference || value - right[index], 0);
        });
        const instrumented = /Instrumented (\d+) source file\(s\) with (\d+) mutant\(s\)/u.exec(output);
        if (
          (!ids.size && !selection) ||
          !instrumented ||
          (!selection && Number(instrumented[1]) !== after.length) ||
          Number(instrumented[2]) !== ids.size
        )
          throw new GateFailure(
            "incomplete-report",
            `${gate}: zero mutants or inconsistent Stryker instrumented counters`,
          );
        if (["CompileError", "RuntimeError", "Ignored", "Pending"].some((status) => counts[status]))
          throw new GateFailure(
            "policy-refusal",
            `${gate}: incomplete or ambiguous mutation outcomes: ${JSON.stringify({ counts, mutants: filterReceiptMutants(mutants) })}`,
          );
        // A timeout is confirmed nontermination only when an isolated replay
        // of the exact mutant — its own range, one worker, at most two
        // attempts — ends on Stryker's hit-count limit while the dry run and
        // the surrounding mutants were healthy. Any other timeout is
        // unexplained, which is invalid measurement. Each attempt's duration is
        // recorded for the lane budgets.
        const onHitLimit = (reason: unknown) =>
          typeof reason === "string" && /^Hit limit reached \(\d+\/\d+\)$/u.test(reason);
        for (const mutant of replay ? [] : mutants.filter((candidate) => candidate.status === "Timeout")) {
          const { start, end } = mutant.location as { start: { line: number; column: number }; end: typeof start };
          const range = `${mutant.file}:${start.line}:${start.column - 1}-${end.line}:${end.column - 1}`;
          const replays: Record<string, unknown>[] = [];
          for (const attempt of [1, 2]) {
            const began = performance.now();
            let replayed: Record<string, unknown> | undefined;
            let healthy = false;
            let failure: string | undefined;
            try {
              const measured = await mutate(snapshot, [mutant.file as string], { replay: range });
              replayed = measured.mutants.find((candidate) => candidate.identity === mutant.identity);
              healthy = measured.mutants.every(
                (candidate) =>
                  candidate === replayed || candidate.status !== "Timeout" || onHitLimit(candidate.statusReason),
              );
            } catch (error) {
              failure = error instanceof Error ? error.message : String(error);
            }
            const confirmed = healthy && replayed?.status === "Timeout" && onHitLimit(replayed.statusReason);
            replays.push({
              attempt,
              durationMs: Math.round(performance.now() - began),
              status: replayed?.status ?? (failure ? "failed" : "not regenerated"),
              ...(replayed?.statusReason !== undefined ? { statusReason: replayed.statusReason } : {}),
              ...(failure ? { failure } : {}),
              ...(replayed && !healthy ? { surrounding: "an unexplained timeout in the replayed range" } : {}),
            });
            if (confirmed) {
              mutant.nontermination = "confirmed";
              break;
            }
            if (timeouts.deadlineSpent) break;
          }
          mutant.replays = replays;
          if (mutant.nontermination !== "confirmed")
            throw new GateFailure(
              "incomplete-report",
              `${gate}: unexplained mutant timeout; invalid measurement after ${replays.length} isolated replay(s): ${JSON.stringify(
                { file: mutant.file, identity: mutant.identity, statusReason: mutant.statusReason, replays },
              )}`,
            );
        }
        // An unresolved mandatory critical outcome blocks initialization and
        // merge alike, whatever the aggregate score does. A disposition that
        // still holds resolves the outcome it was approved on (an equivalence
        // an undetected one, a temporal disposition a confirmed
        // nontermination). A declared named fault is resolved only by its
        // declared case's kill; no disposition resolves it. A disposition
        // never changes the raw status or the Killed/totalMutants denominator.
        const unresolved = mutants.filter(
          (mutant) =>
            mutant.critical &&
            (mutant.namedFault
              ? !(mutant.namedFault as { intendedKill: boolean }).intendedKill
              : mutant.status !== "Killed" && !resolvedByDisposition(mutant)),
        );
        if (unresolved.length)
          throw new GateFailure(
            "critical-survivor",
            `${gate}: unresolved mandatory critical outcome(s), whatever the aggregate score: ${JSON.stringify(
              unresolved.map(({ critical, file, identity, status }) => ({ group: critical, file, identity, status })),
            )}; Killed/totalMutants ${counts.Killed}/${ids.size - excluded}`,
          );
        const survivors = mutants.filter((mutant) => mutant.status === "Survived" || mutant.status === "NoCoverage");
        return {
          files: after,
          mutationScore: ids.size - excluded ? (100 * counts.Killed) / (ids.size - excluded) : 100,
          totalMutants: ids.size - excluded,
          excluded,
          counts,
          survivors,
          mutants,
          restored: true,
        };
      };
      /**
       * The exact number of mutants Stryker instruments for `selection`: the
       * same configuration and selector, run with --dryRunOnly, which
       * instruments and runs the initial test run but tests no mutant.
       */
      const countMutants = async (
        snapshot: string,
        files: string[],
        selection: string[],
      ): Promise<{ mutants: number; durationMs: number }> => {
        const began = performance.now();
        const originals = new Map(files.map((file) => [file, readFileSync(join(snapshot, file), "utf8")]));
        const output = await execute(
          [
            "stryker",
            "run",
            "stryker.config.json",
            "--inPlace",
            "--force",
            "--dryRunOnly",
            "--allowConsoleColors",
            "false",
            "--mutate",
            selection.join(","),
            "--concurrency",
            String(declaredMutation.concurrency ?? 3),
          ],
          snapshot,
        );
        if (files.some((file) => readFileSync(join(snapshot, file), "utf8") !== originals.get(file)))
          throw new GateFailure("incomplete-report", `${gate}: Stryker did not restore owned snapshot inputs`);
        const counted = /Instrumented (\d+) source file\(s\) with (\d+) mutant\(s\)/u.exec(output);
        if (!counted)
          throw new GateFailure("incomplete-report", `${gate}: Stryker reported no instrumented mutant count`);
        return { mutants: Number(counted[2]), durationMs: Math.round(performance.now() - began) };
      };
      // The slow lane measures an over-budget selection, baseline refresh or
      // whole-scope ratchet tightening the fast lane routed to it; an
      // unproposed whole-scope initialization stays the fast job's.
      const slowNotApplicable = (why: string, routing?: SlowLaneRouting): QualityResult => ({
        gate,
        status: "n/a",
        reason: `slow lane: ${why}`,
        evidence: { baseSha, headSha, qualityInputsHash, criticalCases, slowLane: routing ?? { required: false } },
      });
      const routeSlowLane = (
        routed: number,
        subject: string,
        dryRunMs: number,
      ): { slowLane: SlowLaneRouting; skip?: QualityResult } => {
        const routing: SlowLaneRouting = { required: routed > budget, mutants: routed, budget, dryRunMs };
        if (routing.required && !scope.slowLane)
          throw new GateFailure(
            "slow-lane-required",
            `${gate}: slow lane required: ${subject} instruments ${routed} mutant(s), over the declared fast-lane budget of ${budget}; the g6-slow job measures it`,
            { slowLane: routing },
          );
        if (!routing.required && scope.slowLane)
          return {
            slowLane: routing,
            skip: slowNotApplicable(
              `${routed} instrumented mutant(s) are within the fast lane's budget of ${budget}; the fast lane measures them`,
              routing,
            ),
          };
        return { slowLane: routing };
      };
      const assertInstrumentedCount = (measured: Measurement, expected: number): void => {
        if (measured.totalMutants + measured.excluded !== expected)
          throw new GateFailure(
            "incomplete-report",
            `${gate}: the measurement instrumented ${measured.totalMutants + measured.excluded} mutant(s), not the ${expected} the routing counted`,
          );
      };
      if (proposed) {
        let refreshSlowLane: SlowLaneRouting | undefined;
        let routed: number | undefined;
        if (changedLines) {
          const counted = await countMutants(snapshot, after, after);
          routed = counted.mutants;
          const subject = baseline ? "the baseline refresh" : "the first-baseline initialization";
          const decision = routeSlowLane(routed, subject, counted.durationMs);
          if (decision.skip) return decision.skip;
          refreshSlowLane = decision.slowLane;
        }
        const measured = await mutate(snapshot, after);
        if (routed !== undefined) assertInstrumentedCount(measured, routed);
        const { files, mutants, restored, ...metrics } = measured;
        if (metrics.mutationScore !== proposed.mutationScore)
          throw new GateFailure(
            "policy-refusal",
            `${gate}: forged baseline metric; recorded mutationScore ${proposed.mutationScore} does not match measured ${metrics.mutationScore}`,
          );
        const floor = baseline
          ? { from: baseline.mutationScore, to: proposed.mutationScore, decision: proposed.decision }
          : undefined;
        const reason = floor
          ? `verified baseline refresh: mutation floor ${floor.from} -> ${floor.to} (decision ${floor.decision})`
          : "verified first-baseline initialization";
        console.log(`${gate}: ${reason}`);
        return {
          gate,
          status: "pass",
          reason,
          metrics,
          evidence: {
            ...(floor ? { floor } : {}),
            ...(refreshSlowLane ? { slowLane: refreshSlowLane } : {}),
            baseSha,
            headSha,
            qualityInputsHash,
            files,
            mutants: filterReceiptMutants(mutants),
            restored,
            baseline: proposed,
            tools,
            criticalCases,
          },
        };
      }
      if (!baseline) {
        if (scope.slowLane)
          return slowNotApplicable("no changed-line selection; the whole-scope measurement is the fast job's");
        const { files, mutants, restored, ...metrics } = await mutate(snapshot, after);
        return {
          gate,
          status: "pass",
          reason: "measured initialization; no approved-base source comparison",
          metrics,
          evidence: {
            baseSha,
            headSha,
            qualityInputsHash,
            files,
            mutants: filterReceiptMutants(mutants),
            restored,
            tools,
            criticalCases,
          },
        };
      }
      // The change model is the declared scope's, not a hard-coded path: a
      // declared scope that reaches outside `src/` has its own changed files.
      const changed = new Set(
        git("diff", "--name-only", "-z", "--no-renames", baseSha, headSha)
          .split("\0")
          .filter((path) => path && inScope(path, mutationPatterns)),
      );
      // The change's files, whatever the scope covers: a declared critical
      // case is a test file, and a change to it is a change to the module it
      // declares.
      const touched = new Set(
        git("diff", "--name-only", "-z", "--no-renames", baseSha, headSha).split("\0").filter(Boolean),
      );
      // The nightly's corpus lane measures the whole declared scope, not only
      // the change: it is the uncached full run against the full-repository
      // baseline. Every other lane measures the change alone, at base and at
      // candidate.
      const existing = after.filter((file) => before.includes(file) && (lane === "corpus" || changed.has(file)));
      const added = after.filter((file) => !before.includes(file));
      const removed = before.filter((file) => !after.includes(file));
      if (removed.length && added.length)
        throw new GateFailure(
          "policy-refusal",
          `${gate}: ambiguous mutation scope relocation; Gate 1 reviewed mapping and baseline refresh required: ${JSON.stringify({ removed, added })}`,
        );
      const evidence = {
        baseSha,
        headSha,
        qualityInputsHash,
        baseline,
        candidateBaseline,
        tools,
        removed,
        criticalCases,
      };
      let baseSnapshot: string | undefined;
      const ownedBase = () => {
        baseSnapshot ??= ownedSnapshot(root, temporary, "base", baseSha, gitEnv, binaries);
        return baseSnapshot;
      };
      // A declared critical module is measured at the approved base and at the
      // candidate whenever the applied scope covers it. The scope is the
      // declared one, so a declared module outside `src/` is measured too.
      const criticalModules = [...new Set(critical.map((entry) => entry.module))].filter(
        (module) => inScope(module, mutationPatterns) && after.includes(module),
      );
      const measuredCritical =
        lane === "corpus"
          ? criticalModules
          : criticalModules.filter(
              (module) =>
                touched.has(module) || critical.some((entry) => entry.module === module && touched.has(entry.case)),
            );
      // A critical module the change touches is measured even when the change
      // touches no other source: a lost assertion is a change to the case,
      // not to the module it declares.
      if (!existing.length && !added.length && !tightening && !measuredCritical.length)
        return scope.slowLane
          ? slowNotApplicable("no changed-existing or new product mutation scope")
          : { gate, status: "n/a", reason: "no changed-existing or new product mutation scope", evidence };
      // The candidate's added lines of one changed file, as Stryker range
      // selectors. Only the added (`+`) lines are mutated: a changed line is
      // new code, and its mutants are all introduced. A deletion-only hunk
      // (count 0) selects nothing.
      // The lines are read against the merge-base of base and candidate: a
      // base that moved on after the fork would otherwise make the
      // candidate's untouched lines look added.
      let forkPoint: string | undefined;
      /**
       * The candidate's added line numbers in one changed file, read from the
       * hunk bodies against the merge-base, not the hunk headers' counts.
       */
      const addedLines = (file: string): Set<number> => {
        forkPoint ??= git("merge-base", baseSha, headSha).trim();
        const diff = git("diff", "--unified=0", "--no-renames", forkPoint, headSha, "--", file);
        const added = new Set<number>();
        let line = 0;
        let inHunk = false;
        for (const row of diff.split("\n")) {
          if (row.startsWith("diff --git ")) {
            inHunk = false;
            continue;
          }
          const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(row);
          if (header) {
            line = Number(header[1]);
            inHunk = true;
            continue;
          }
          if (!inHunk) continue;
          if (row.startsWith("+")) {
            added.add(line);
            line += 1;
          } else if (row.startsWith(" ")) {
            line += 1;
          }
        }
        return added;
      };
      let slowLane: SlowLaneRouting | undefined;
      let comparison:
        | {
            files: string[];
            base?: Measurement;
            candidate: Measurement;
            /** The pull-request lane: how many mutants it judged, and the outcomes it only recorded. */
            blocking?: number;
            recorded?: Record<string, unknown>[];
          }
        | undefined;
      // The pull-request lane measures each changed existing file whole and
      // each new file whole (André, 2026-12-01, decision 55). In a new file
      // every mutant is judged; in a changed file a mutant blocks only when
      // its span overlaps a line the candidate added against the merge-base
      // (Stryker's overlap, by line and column), and every other outcome is
      // recorded without blocking. A change that only deletes lines blocks
      // nothing, so its file is not measured. There is no base comparison.
      const addedByFile = new Map(changedLines ? existing.map((file) => [file, addedLines(file)] as const) : []);
      const selection = changedLines
        ? [...existing.filter((file) => (addedByFile.get(file)?.size ?? 0) > 0), ...added].sort()
        : [];
      const selected = selection;
      // Whether a measured mutant blocks: every mutant of a new file, and a
      // changed file's mutant whose [start, end) span overlaps an added line
      // [(L, 1), (L + 1, 1)).
      const blocks = (mutant: Record<string, unknown>): boolean => {
        const lines = addedByFile.get(mutant.file as string);
        if (!lines) return true;
        const { start, end } = mutant.location as { start: { line: number; column: number }; end: typeof start };
        for (const line of lines) {
          const startsBefore = start.line < line + 1;
          const endsAfter = end.line > line || (end.line === line && end.column > 1);
          if (startsBefore && endsAfter) return true;
        }
        return false;
      };
      let instrumented = 0;
      let tighteningInstrumented = 0;
      if (changedLines) {
        // Routing happens before any measurement: the exact instrumented
        // count of every Stryker run the lane would make — the selection,
        // each critical module it measures at candidate and at base, and any
        // whole-scope ratchet tightening — from the same configuration,
        // decides the lane.
        let dryRunMs = 0;
        const count = async (target: string, files: string[], sel: string[]): Promise<number> => {
          const result = await countMutants(target, files, sel);
          dryRunMs += result.durationMs;
          return result.mutants;
        };
        instrumented = selection.length ? await count(snapshot, selected, selection) : 0;
        const criticalBase = measuredCritical.filter((module) => before.includes(module));
        const criticalCandidateCount = measuredCritical.length
          ? await count(snapshot, measuredCritical, measuredCritical)
          : 0;
        const criticalBaseCount = criticalBase.length ? await count(ownedBase(), criticalBase, criticalBase) : 0;
        tighteningInstrumented = tightening ? await count(snapshot, after, after) : 0;
        const routed = instrumented + criticalCandidateCount + criticalBaseCount + tighteningInstrumented;
        // g6-slow measures only what the fast lane routed to it; a change
        // the budget covers, a critical-case-only change included, is n/a.
        const subject =
          tightening && !selection.length && !measuredCritical.length ? "the ratchet tightening" : "the lane";
        const decision = routeSlowLane(routed, subject, dryRunMs);
        slowLane = decision.slowLane;
        if (decision.skip) return decision.skip;
      }
      if (existing.length || (changedLines && added.length)) {
        if (changedLines) {
          if (selection.length) {
            const files = selected;
            const candidate = await mutate(snapshot, files, { selection });
            assertInstrumentedCount(candidate, instrumented);
            const blocking = candidate.mutants.filter(blocks);
            const unresolved = blocking.filter(
              (mutant) => mutant.status !== "Killed" && !resolvedByDisposition(mutant),
            );
            if (unresolved.length)
              throw new GateFailure(
                "mutation-survivor",
                `${gate}: changed-line mutation survivor(s): ${JSON.stringify(
                  unresolved.map(({ file, identity, status }) => ({ file, identity, status })),
                )}`,
              );
            // The outcomes outside the added lines are recorded, not judged.
            const recorded = candidate.mutants
              .filter((mutant) => !blocks(mutant) && mutant.status !== "Killed")
              .map(({ file, identity, status }) => ({ file, identity, status }));
            comparison = {
              files,
              candidate: summarizeReceiptMeasurement(candidate),
              blocking: blocking.length,
              recorded,
            };
          }
        } else {
          const base = await mutate(ownedBase(), existing);
          const candidate = await mutate(snapshot, existing);
          comparison = {
            files: existing,
            base: summarizeReceiptMeasurement(base),
            candidate: summarizeReceiptMeasurement(candidate),
          };
          if (candidate.counts.Killed * base.totalMutants < base.counts.Killed * candidate.totalMutants)
            throw new GateFailure(
              "policy-refusal",
              `${gate}: comparable-scope mutation regression ${candidate.mutationScore} < base ${base.mutationScore}; ${JSON.stringify(comparison)}`,
            );
        }
      }
      let criticalOutcome:
        | {
            modules: string[];
            base: Record<string, number>;
            candidate: Record<string, number>;
            introduced: Record<string, string[]>;
          }
        | undefined;
      if (measuredCritical.length) {
        // The nightly's critical comparison reads the scope's own two
        // measurements: the critical modules are inside the scope it measured,
        // so the full run does not measure them a second time.
        const baseCritical =
          lane === "corpus" && comparison
            ? {
                survivors: (comparison.base?.survivors ?? []).filter((survivor) =>
                  measuredCritical.some((module) => module === survivor.file),
                ),
              }
            : undefined;
        const candidateCritical =
          lane === "corpus" && comparison
            ? {
                survivors: comparison.candidate.survivors.filter((survivor) =>
                  measuredCritical.some((module) => module === survivor.file),
                ),
              }
            : await mutate(snapshot, measuredCritical);
        const measuredBase = measuredCritical.filter((module) => before.includes(module));
        const ownBase =
          baseCritical ??
          (lane === "corpus" || !measuredBase.length ? undefined : await mutate(ownedBase(), measuredBase));
        const baseSurvivors: Record<string, number> = {};
        const candidateSurvivors: Record<string, number> = {};
        const introduced: Record<string, string[]> = {};
        for (const module of measuredCritical) {
          // A reviewed disposition resolves a survivor in a critical module
          // exactly as it resolves one on an added line; the campaign compares
          // the unresolved survivors, not the raw ones.
          const baseRecords = (ownBase?.survivors ?? []).filter(
            (survivor) => survivor.file === module && !resolvedByDisposition(survivor),
          );
          const candidateRecords = candidateCritical.survivors.filter(
            (survivor) => survivor.file === module && !resolvedByDisposition(survivor),
          );
          baseSurvivors[module] = baseRecords.length;
          candidateSurvivors[module] = candidateRecords.length;
          const new_ = introducedSurvivors(baseRecords, candidateRecords);
          introduced[module] = new_.map((survivor) => survivor.identity);
          if (new_.length)
            throw new GateFailure(
              "critical-survivor",
              `${gate}: introduced critical survivor in ${module}: ${new_.length} survivor(s) the approved base does not have: ${new_.map((survivor) => survivor.identity).join(" | ")}`,
            );
        }
        criticalOutcome = { modules: measuredCritical, base: baseSurvivors, candidate: candidateSurvivors, introduced };
      }
      const initialization =
        !changedLines && added.length ? summarizeReceiptMeasurement(await mutate(snapshot, added)) : undefined;
      let ratchetTightening: Measurement | undefined;
      if (tightening) {
        const measured = await mutate(snapshot, after);
        if (changedLines) assertInstrumentedCount(measured, tighteningInstrumented);
        ratchetTightening = summarizeReceiptMeasurement(measured);
      }
      if (ratchetTightening && candidateBaseline && ratchetTightening.mutationScore < candidateBaseline.mutationScore)
        throw new GateFailure(
          "policy-refusal",
          `${gate}: whole-repo mutation ratchet ${ratchetTightening.mutationScore} is below proposed ${candidateBaseline.mutationScore}; ${JSON.stringify(ratchetTightening)}`,
        );
      const reason = changedLines
        ? !comparison?.blocking
          ? tightening && !comparison
            ? "whole-repo mutation ratchet tightening measured"
            : "no mutant overlaps an added line; the changed files are measured and recorded"
          : "changed files and new files measured whole; every mutant on an added line killed or resolved"
        : added.length
          ? "equivalent existing scope nonregressing; new files have measured initialization"
          : tightening
            ? "whole-repo mutation ratchet tightening measured"
            : "equivalent existing mutation scope nonregressing";
      return {
        gate,
        status: "pass",
        reason,
        metrics: {
          ...(comparison ? { comparison } : {}),
          ...(initialization ? { initialization } : {}),
          ...(ratchetTightening ? { ratchetTightening } : {}),
          ...(criticalOutcome ? { critical: criticalOutcome } : {}),
        },
        evidence: { ...evidence, ...(slowLane ? { slowLane } : {}) },
      };
    }
    const expected = config.tools.jscpd;
    const declared = JSON.parse(readFileSync(join(snapshot, "package.json"), "utf8")).devDependencies?.jscpd;
    const installed = JSON.parse(readFileSync(join(root, "node_modules/jscpd/package.json"), "utf8")).version;
    if (expected !== "5.4.3" || expected !== declared || expected !== installed)
      throw new GateFailure(
        "policy-refusal",
        `${gate}: jscpd pin mismatch: expected ${expected}, declared ${declared}, installed ${installed}`,
      );
    // The reviewed tool profile keeps the corpus and the clone floors explicit.
    // A threshold would re-base the percentage; an ignore list would re-scope
    // the corpus. Neither may appear in the reviewed profile.
    const profile = JSON.parse(git("show", `${baseSha}:.jscpd.json`));
    if (profile.minTokens !== minTokens || profile.minLines !== minLines)
      throw new GateFailure(
        "policy-refusal",
        `${gate}: the reviewed jscpd profile does not declare the reviewed clone floors (${minTokens} tokens, ${minLines} lines)`,
      );
    if (profile.threshold !== undefined)
      throw new GateFailure(
        "policy-refusal",
        `${gate}: the reviewed jscpd profile must not own a duplication threshold`,
      );
    if (profile.ignore !== undefined || profile.ignorePattern !== undefined)
      throw new GateFailure("policy-refusal", `${gate}: the reviewed jscpd profile must not ignore sources`);
    const executableVersion = (await execute(["jscpd", "--version"])).trim();
    if (executableVersion !== `jscpd ${expected}`)
      throw new GateFailure("policy-refusal", `${gate}: jscpd executable pin mismatch: ${executableVersion}`);
    const scan = await jscpdScan(gate, snapshot, after, join(snapshot, ".superman-ci", "duplication"), "full", execute);
    const total = scan.total;
    const metrics = {
      jscpdPct: total.percentage,
      clones: total.clones,
      sources: total.sources + scan.belowFloor.length,
      lines: total.lines,
      tokens: total.tokens,
    };
    if (proposed && total.percentage !== proposed.jscpdPct)
      throw new GateFailure(
        "policy-refusal",
        `${gate}: forged baseline metric; recorded jscpdPct ${proposed.jscpdPct} does not match measured ${total.percentage}`,
      );
    const threshold = candidateBaseline?.jscpdPct;
    if (threshold !== undefined && total.percentage > threshold)
      throw new GateFailure(
        "policy-refusal",
        `${gate}: duplication regression ${total.percentage} > approved ${threshold}; ${JSON.stringify({ metrics, files: after, clones: scan.clones })}`,
      );
    return {
      gate,
      status: "pass",
      reason: proposed
        ? "verified first-baseline initialization"
        : baseline
          ? "full corpus satisfies reviewed duplication baseline"
          : "measured initialization; no approved-base source comparison",
      metrics,
      evidence: {
        baseSha,
        headSha,
        qualityInputsHash,
        files: after,
        ...(scan.belowFloor.length ? { belowCloneFloor: scan.belowFloor } : {}),
        clones: scan.clones,
        ...(baseline || proposed ? { baseline: baseline ?? proposed } : {}),
        tools: { jscpd: { expected, declared, installed, executableVersion } },
      },
    };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
