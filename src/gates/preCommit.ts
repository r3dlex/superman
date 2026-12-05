/**
 * `superman gate pre-commit`: fast, partial feedback on the staged index.
 *
 * The stage reads the staged path list once and runs every check against
 * that scope. It is not an index-only execution sandbox: `archgate --staged`
 * and the configured lint/test commands read the checkout the caller has,
 * and the receipt says the feedback is partial. The stage never stages,
 * unstages, stashes, restores or rewrites the index; the process tests assert
 * that the index, worktree and stash are unchanged afterwards.
 */
import { join } from "node:path";
import type { SupermanConfig } from "../config.ts";
import type { ExecHost, ExecResult } from "../exec.ts";
import { currentBranch, type GitOptions, headSha, receiptDirectory, stagedEntries } from "../git.ts";
import { branchMatches } from "../glob.ts";
import { line } from "../line.ts";
import { type ReceiptInput, receiptDirectory as resolveReceiptDirectory, writeReceipt } from "../receipt.ts";
import { loadRepoConfig } from "../repoConfig.ts";
import { runTool } from "../runTool.ts";
import { effectiveProtectedPaths } from "./effectiveConfig.ts";
import { type FieldChange, protectedFieldChanges } from "./protectedFields.ts";
import { computeScope, duplicationPaths, lintPaths, testCommands } from "./scope.ts";

export type PreCommitOptions = {
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  maxBytes?: number;
  now?: () => Date;
};

export type GateOutcome = { code: 0 | 1 | 2; stdout: string; stderr: string };

type ToolRun = {
  argv: string[];
  status: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  error?: ExecResult["error"];
};

type Check = {
  gate: string;
  status: "pass" | "n/a" | "fail";
  reason?: string;
  durationMs: number;
  argv?: string[];
  output?: string;
  toolError?: boolean;
};

const DEFAULT_TIMEOUT_MS = 120_000;

function prKind(branch: string, config: SupermanConfig): "spec" | "ticket" | "chore" | undefined {
  if (branchMatches(config.branches?.ticket ?? "ticket/{slug}-{nn}", branch)) return "ticket";
  if (branchMatches(config.branches?.spec ?? "spec/{slug}", branch)) return "spec";
  if (branch.startsWith("chore/")) return "chore";
  return undefined;
}

async function tool(
  root: string,
  argv: readonly string[],
  options: PreCommitOptions,
  started: number,
  now: () => Date,
): Promise<ToolRun> {
  const result = await runTool(root, argv, options, DEFAULT_TIMEOUT_MS);
  return {
    argv: [...argv],
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    durationMs: Math.max(0, Math.round(now().getTime() - started)),
    error: result.error,
  };
}

/** Run every test argv in turn; the first failure, or else the last pass, is the outcome. */
async function testRun(
  root: string,
  commands: string[][],
  options: PreCommitOptions,
  started: number,
  now: () => Date,
): Promise<ToolRun | undefined> {
  const runs: ToolRun[] = [];
  for (const argv of commands) runs.push(await tool(root, argv, options, started, now));
  return runs.find((run) => run.error || run.status !== 0) ?? runs.at(-1);
}

function failure(toolRun: ToolRun): string {
  const output = `${toolRun.stdout}${toolRun.stderr}`.trimEnd();
  return output
    ? `${toolRun.argv.join(" ")}\n${output}\n`
    : `${toolRun.argv.join(" ")}: exit ${String(toolRun.status)}\n`;
}

function fromTool(gate: string, toolRun: ToolRun): Check {
  if (toolRun.error) {
    return {
      gate,
      status: "fail",
      reason: toolRun.error.code === "ENOENT" ? `missing tool: ${toolRun.argv[0]}` : toolRun.error.message,
      durationMs: toolRun.durationMs,
      argv: toolRun.argv,
      toolError: true,
    };
  }
  if (toolRun.status === 0) return { gate, status: "pass", durationMs: toolRun.durationMs, argv: toolRun.argv };
  return {
    gate,
    status: "fail",
    reason: `exit ${String(toolRun.status)}`,
    durationMs: toolRun.durationMs,
    argv: toolRun.argv,
    output: failure(toolRun),
  };
}

/**
 * The tests read the checkout, not an index-only sandbox, so G9 names the
 * working tree it checked and keeps the failure's own reason.
 */
function workingTreeG9(check: Check): Check {
  return check.status === "pass"
    ? { ...check, reason: "selected tests are green on the working tree, not an index-only sandbox" }
    : { ...check, reason: `selected tests failed on the working tree: ${check.reason ?? "failed"}` };
}

function skipped(gate: string, reason: string): Check {
  return { gate, status: "n/a", reason, durationMs: 0 };
}

function record(check: Check): ReceiptInput["results"][number] {
  return {
    gate: check.gate,
    status: check.status,
    reason: check.reason,
    ...(check.durationMs === 0 ? {} : { durationMs: check.durationMs }),
  };
}

type RunIdentity = {
  root: string;
  config: SupermanConfig;
  branch: string;
  head: string | undefined;
  startedAt: string;
  started: number;
  now: () => Date;
  gitTarget: GitOptions;
};

async function write(
  run: RunIdentity,
  checks: Check[],
  code: 0 | 1 | 2,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const { root, config, branch, head, startedAt, started, now, gitTarget } = run;
  const durationMs = Math.max(0, Math.round(now().getTime() - started));
  const directory = await receiptDirectory(root, gitTarget);
  if (directory === undefined) return { ok: false, message: "gate pre-commit: cannot resolve the receipt directory" };
  const name = `gate.pre-commit-${head ?? "unborn"}-${startedAt.replace(/[:.]/gu, "-")}.json`;
  try {
    writeReceipt(join(resolveReceiptDirectory(root, directory), name), {
      kind: "gate.pre-commit",
      repo: config.forge.repo,
      headSha: head,
      branch,
      prKind: prKind(branch, config),
      tools: { superman: "0.0.0" },
      results: checks.map(record),
      feedback: "partial",
      exitCode: code,
      startedAt,
      durationMs,
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, message: `gate pre-commit: cannot write the receipt: ${(error as Error).message}` };
  }
}

type RefusalDetail = {
  reason: string;
  skipReason: string;
  stderr: string;
};

/**
 * The fail-closed receipt for a refusal that stops before any tool runs. The
 * gate keeps its own 1 for a policy refusal and 2 for a receipt/tool error;
 * the caller only supplies the reason and the one-line stderr.
 */
async function refuseBeforeTools(identity: RunIdentity, detail: RefusalDetail): Promise<GateOutcome> {
  const checks: Check[] = [
    { gate: "G4", status: "fail", reason: detail.reason, durationMs: 0 },
    ...["G1", "G2", "G3", "G5", "G9", "G10"].map((gate) => skipped(gate, detail.skipReason)),
  ];
  const written = await write(identity, checks, 1);
  if (!written.ok) return { code: 2, stdout: "", stderr: line(written.message) };
  return { code: 1, stdout: "", stderr: detail.stderr };
}

function fieldChangeLine(change: FieldChange): string {
  return change.reason
    ? line("gate pre-commit: protected field invalid: ", change.file, " (", change.reason, ")")
    : line("gate pre-commit: protected field changed: ", change.file, " ", change.pointer);
}

/**
 * The stage. A protected path or field fails before any tool runs; every
 * other failure still runs the remaining independent checks so one commit
 * gets the whole staged picture. A missing tool is a tool error (exit 2), a
 * failed check is a gate failure (exit 1).
 */
export async function preCommit(cwd: string, options: PreCommitOptions = {}): Promise<GateOutcome> {
  const now = options.now ?? (() => new Date());
  const startDate = now();
  const startedAt = startDate.toISOString();
  const started = startDate.getTime();
  const gitTarget: GitOptions = { host: options.host, env: options.env };
  const repo = await loadRepoConfig(cwd, gitTarget, "gate pre-commit");
  if (!repo.ok) return { code: 2, stdout: "", stderr: repo.stderr };
  const { root, config } = repo;
  const entries = await stagedEntries(root, gitTarget);
  if (entries === undefined) return { code: 2, stdout: "", stderr: line("gate pre-commit: cannot read the index") };
  const branch = await currentBranch(root, gitTarget);
  const isTicket = branchMatches(config.branches?.ticket ?? "ticket/{slug}-{nn}", branch);
  const effective =
    isTicket && entries.length ? await effectiveProtectedPaths(root, gitTarget) : { paths: [], errors: [] };
  const scope = computeScope(entries, config, branch, effective.paths);
  const head = await headSha(root, gitTarget);
  const identity: RunIdentity = { root, config, branch, head, startedAt, started, now, gitTarget };

  if (scope.ticketBranch && scope.protectedPaths.length) {
    return refuseBeforeTools(identity, {
      reason: "protected path on ticket branch",
      skipReason: "not run after a protected-path failure",
      stderr: scope.protectedPaths
        .map((path) => line("gate pre-commit: protected path on ticket branch: ", path))
        .join(""),
    });
  }

  if (scope.ticketBranch && effective.errors.length) {
    return refuseBeforeTools(identity, {
      reason: "invalid effective config",
      skipReason: "not run after an effective-config failure",
      stderr: effective.errors
        .map((error) => line("gate pre-commit: invalid effective config: ", error.file, " (", error.message, ")"))
        .join(""),
    });
  }

  const fieldChanges: FieldChange[] =
    scope.ticketBranch && config.paths.protectedFields.length
      ? await protectedFieldChanges(root, entries, config.paths.protectedFields, gitTarget)
      : [];
  if (fieldChanges.length) {
    return refuseBeforeTools(identity, {
      reason: "protected field changed",
      skipReason: "not run after a protected-field failure",
      stderr: fieldChanges.map(fieldChangeLine).join(""),
    });
  }

  const archgate = [
    ...(config.gates.archgate?.strict
      ? ["archgate", "check", "--staged", "--strict"]
      : ["archgate", "check", "--staged"]),
  ];
  const lintArgv = config.gates.lintStaged ?? config.gates.lint;
  const tests = testCommands(scope, config);
  const lint = [...lintArgv, ...(scope.changed.length ? ["--", ...lintPaths(scope)] : [])];
  const minTokens = config.gates.jscpd?.minTokens;
  const duplication =
    config.gates.jscpd?.enabled && duplicationPaths(scope).length
      ? [
          "jscpd",
          "--config",
          ".jscpd.json",
          "--exit-code",
          "1",
          ...(minTokens === undefined ? [] : ["--min-tokens", String(minTokens)]),
          "--",
          ...duplicationPaths(scope),
        ]
      : undefined;
  const knip = config.gates.knip?.enabled ? ["knip"] : undefined;

  const [archgateRun, typecheckRun, lintRun, testsRun, knipRun, duplicationRun] = await Promise.all([
    tool(root, archgate, options, started, now),
    tool(root, config.gates.typecheck, options, started, now),
    scope.changed.length ? tool(root, lint, options, started, now) : Promise.resolve(undefined),
    testRun(root, tests, options, started, now),
    knip ? tool(root, knip, options, started, now) : Promise.resolve(undefined),
    duplication ? tool(root, duplication, options, started, now) : Promise.resolve(undefined),
  ]);

  const checks: Check[] = [
    fromTool("G1", archgateRun),
    fromTool("G2 typecheck", typecheckRun),
    testsRun ? fromTool("G2 tests", testsRun) : skipped("G2 tests", "no staged test targets"),
    knipRun ? fromTool("G3", knipRun) : skipped("G3", "disabled in config"),
    { gate: "G4", status: "pass", reason: "index scope", durationMs: 0 },
    duplicationRun ? fromTool("G5", duplicationRun) : skipped("G5", "no staged source files"),
    testsRun ? workingTreeG9(fromTool("G9", testsRun)) : skipped("G9", "no staged test targets"),
    lintRun ? fromTool("G10", lintRun) : skipped("G10", "no staged paths"),
  ];

  const failed = checks.filter((check) => check.status === "fail");
  const toolError = failed.some((check) => check.toolError);
  const code: 0 | 1 | 2 = toolError ? 2 : failed.length ? 1 : 0;
  const written = await write(identity, checks, code);
  if (!written.ok) return { code: 2, stdout: "", stderr: line(written.message) };
  if (code === 0) return { code: 0, stdout: line("gate pre-commit: ok (partial staged feedback)"), stderr: "" };
  const stderr = failed
    .map((check) =>
      check.output ? check.output : line("gate pre-commit: ", check.gate, " failed: ", check.reason ?? "failed"),
    )
    .join("");
  return { code, stdout: "", stderr };
}
