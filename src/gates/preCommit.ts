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
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { computeAffectedForRepo } from "../affected/model.ts";
import type { AffectedReceiptBlock } from "../affected/types.ts";
import { type SupermanConfig, typecheckArgvs } from "../config.ts";
import { type ExecHost, type ExecResult, exec } from "../exec.ts";
import {
  currentBranch,
  type GitOptions,
  headSha,
  lsFiles,
  mergeParents,
  receiptDirectory,
  type StagedEntry,
  stagedEntries,
  stagedMode,
} from "../git.ts";
import { branchMatches } from "../glob.ts";
import { line } from "../line.ts";
import {
  type ReceiptInput,
  type ResultKind,
  receiptDirectory as resolveReceiptDirectory,
  writeReceipt,
} from "../receipt.ts";
import { loadRepoConfig } from "../repoConfig.ts";
import { failureReason, failureReport, listOutcome, runInTurn, runTool } from "../runTool.ts";
import { archgateNpmShimMessage, findArchgateNpmShim, toolEnvironment } from "../toolEnv.ts";
import {
  foldedGovernedIdentity,
  GOVERNED_FILE_MODE,
  hasUnsafePathSyntax,
  isGovernedCaseOrUnicodeAlias,
  isSupermanRootIdentity,
  isWikiChoreBranch,
  isWritableKnowledgePath,
  normalizeGovernedPath,
  targetsGovernedRoot,
} from "../vault.ts";
import { evaluateWikiCheck } from "../wiki/check.ts";
import { evaluatePreCommitComments, isCommentGateEnabled } from "./commentGate.ts";
import { effectiveProtectedPaths } from "./effectiveConfig.ts";
import { classifyBranch, evaluatePathPolicy } from "./pathPolicy.ts";
import { type FieldChange, protectedFieldChanges } from "./protectedFields.ts";
import { computeScope, duplicationPaths, lintPaths, testCommands } from "./scope.ts";
import { resolveTicketTraceability } from "./traceability.ts";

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
  kind?: ResultKind;
  reason?: string;
  durationMs: number;
  argv?: string[];
  output?: string;
  toolError?: boolean;
  metrics?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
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

const GIT_HOOK_REPO_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
] as const;

async function runPreCommitArchgate(params: {
  root: string;
  strict: boolean;
  options: PreCommitOptions;
  started: number;
  now: () => Date;
}): Promise<Check> {
  const { root, strict, options, started, now } = params;
  const sourceEnv = options.env ?? process.env;
  const explicit = sourceEnv.ARCHGATE_BIN?.trim();
  const bin = explicit || "archgate";
  const argv = strict ? [bin, "check", "--staged", "--strict"] : [bin, "check", "--staged"];
  if (explicit) {
    const shimPath = findArchgateNpmShim(explicit, toolEnvironment(root, sourceEnv).PATH, root);
    if (shimPath) {
      return {
        gate: "G1",
        status: "fail",
        kind: "failed-command",
        reason: archgateNpmShimMessage(shimPath),
        durationMs: Math.max(0, Math.round(now().getTime() - started)),
        argv,
        toolError: true,
      };
    }
  }
  const archgateOptions: PreCommitOptions = { ...options, env: { ...sourceEnv, ARCHGATE_TELEMETRY: "0" } };
  return fromTool("G1", await tool(root, argv, archgateOptions, started, now));
}

function testToolOptions(options: PreCommitOptions): PreCommitOptions {
  const env: Record<string, string | undefined> = { ...(options.env ?? process.env) };
  for (const key of GIT_HOOK_REPO_ENV) delete env[key];
  return { ...options, env };
}

/** Run every test argv in turn; the first failure, or else the last pass, is the outcome. */
async function testRun(
  root: string,
  commands: string[][],
  options: PreCommitOptions,
  started: number,
  now: () => Date,
): Promise<ToolRun | undefined> {
  const [first, ...rest] = commands;
  if (!first) return undefined;
  const testOptions = testToolOptions(options);
  const runs = await runInTurn([first, ...rest], (argv) => tool(root, argv, testOptions, started, now));
  return listOutcome(runs).decisive;
}

function fromTool(gate: string, toolRun: ToolRun): Check {
  if (toolRun.error) {
    return {
      gate,
      status: "fail",
      reason: failureReason(toolRun),
      durationMs: toolRun.durationMs,
      argv: toolRun.argv,
      toolError: true,
    };
  }
  if (toolRun.status === 0) return { gate, status: "pass", durationMs: toolRun.durationMs, argv: toolRun.argv };
  return {
    gate,
    status: "fail",
    reason: failureReason(toolRun),
    durationMs: toolRun.durationMs,
    argv: toolRun.argv,
    output: failureReport(toolRun),
  };
}

/**
 * G2's typecheck from one run per configured command, in order. The first failing run decides the check: a tool
 * error (exit 2) when that run errored, a failure (exit 1) otherwise; with none, it passes. A lone command's check
 * reads as any tool's. A list's output is every failing run's report in order (see {@link listOutcome}), whichever
 * run decides, so a run that errors hides no later type error.
 */
function typecheckCheck(runs: readonly [ToolRun, ...ToolRun[]]): Check {
  const { decisive, report } = listOutcome(runs);
  const check = fromTool("G2 typecheck", decisive);
  return runs.length > 1 ? { ...check, output: report } : check;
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
    kind: check.kind,
    reason: check.reason,
    ...(check.durationMs === 0 ? {} : { durationMs: check.durationMs }),
    metrics: check.metrics,
    evidence: check.evidence,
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
  affected?: AffectedReceiptBlock;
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
      affected: run.affected,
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
    skipped("G12", identity.config.gates.wiki?.enabled === true ? detail.skipReason : "not installed"),
    ...(isCommentGateEnabled(identity.config.gates.comments) ? [skipped("G13", detail.skipReason)] : []),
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

function governedCollision(tracked: readonly string[]): string | undefined {
  const byIdentity = new Map<string, string>();
  for (const file of tracked) {
    if (!targetsGovernedRoot(file)) continue;
    const id = normalizeGovernedPath(file);
    const existing = byIdentity.get(id);
    if (existing !== undefined && existing !== file) return `${file} collides with ${existing}`;
    byIdentity.set(id, file);
  }
  return undefined;
}

function governedRefusal(reason: string, stderr: string): RefusalDetail {
  return { reason, skipReason: "not run after a governed-path failure", stderr };
}

async function checkGovernedIndexEntries(
  root: string,
  governed: readonly StagedEntry[],
  gitTarget: GitOptions,
): Promise<RefusalDetail | undefined> {
  const supermanRoot = governed.filter((entry) => isSupermanRootIdentity(foldedGovernedIdentity(entry.path).resolved));
  if (supermanRoot.length) {
    return governedRefusal(
      "non-directory replacement at protected .superman root",
      supermanRoot
        .map((entry) => line("gate pre-commit: .superman must be a directory, not a file or symlink: ", entry.path))
        .join(""),
    );
  }
  const badSyntax = governed.filter(
    (entry) =>
      hasUnsafePathSyntax(entry.path) || isGovernedCaseOrUnicodeAlias(entry.path, normalizeGovernedPath(entry.path)),
  );
  if (badSyntax.length) {
    return governedRefusal(
      "invalid governed vault or wiki path",
      badSyntax
        .map((entry) => line("gate pre-commit: governed vault/wiki path escape or alias: ", entry.path))
        .join(""),
    );
  }
  const nonRegular: string[] = [];
  for (const entry of governed) {
    if ((await stagedMode(root, entry.path, gitTarget)) !== GOVERNED_FILE_MODE) nonRegular.push(entry.path);
  }
  if (nonRegular.length) {
    return governedRefusal(
      "non-regular or executable file in governed vault or wiki path",
      nonRegular
        .map((path) => line("gate pre-commit: governed vault/wiki path must be a regular file (100644): ", path))
        .join(""),
    );
  }
  const tracked = await lsFiles(root, gitTarget);
  if (!tracked) {
    return governedRefusal("cannot inspect governed index", line("gate pre-commit: cannot inspect governed index"));
  }
  const collision = governedCollision(tracked);
  return collision
    ? governedRefusal(
        "case/Unicode path collision in governed vault or wiki path",
        line("gate pre-commit: governed vault/wiki case/Unicode collision: ", collision),
      )
    : undefined;
}

async function fallbackGovernedRefusal(
  root: string,
  branch: string,
  entries: readonly StagedEntry[],
  gitTarget: GitOptions,
): Promise<RefusalDetail | undefined> {
  if (isWikiChoreBranch(branch)) {
    const disallowed = entries.map((entry) => entry.path).filter((path) => !isWritableKnowledgePath(path));
    if (disallowed.length) {
      return governedRefusal(
        "disallowed path on chore/wiki branch",
        disallowed
          .map((path) => line("gate pre-commit: chore/wiki-* may only change regular Markdown wiki/candidates: ", path))
          .join(""),
      );
    }
  }
  const governed = entries.filter((entry) => entry.status !== "D" && targetsGovernedRoot(entry.path));
  if (!governed.length) return undefined;
  return checkGovernedIndexEntries(root, governed, gitTarget);
}

async function gitValue(
  cwd: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
  host?: ExecHost,
): Promise<string | undefined> {
  const result = await exec(["git", ...args], { cwd, env }, host);
  if (result.error || result.status !== 0) return undefined;
  return result.stdout.trim();
}

type StagedPolicyPreflight =
  | { mode: "fallback" }
  | { mode: "pass"; g4: Check; g8: Check }
  | { mode: "fail"; detail: RefusalDetail }
  | { mode: "error"; stderr: string };

/**
 * Builds a temporary commit of the staged index outside the repository (with
 * HEAD + any MERGE_HEAD parents) and runs G8 + G4 against `origin/<baseBranch>`.
 */
async function stagedSnapshotPreflight(
  root: string,
  config: SupermanConfig,
  branch: string,
  head: string | undefined,
  gitTarget: GitOptions,
): Promise<StagedPolicyPreflight> {
  const baseEnv = { ...(gitTarget.env ?? process.env) };
  if (!head) return { mode: "fallback" };
  const baseRef = `origin/${config.forge.baseBranch}`;
  const baseSha = await gitValue(
    root,
    ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`],
    baseEnv,
    gitTarget.host,
  );
  if (!baseSha) return { mode: "fallback" };
  const pathsOut = await gitValue(
    root,
    ["rev-parse", "--git-path", "objects", "--git-path", "index"],
    baseEnv,
    gitTarget.host,
  );
  const [objectsRel, indexRel] = pathsOut ? pathsOut.split(/\r?\n/u) : [];
  if (!objectsRel || !indexRel) return { mode: "error", stderr: line("gate pre-commit: cannot resolve Git metadata") };
  const storeDir = mkdtempSync(join(tmpdir(), "superman-staged-"));
  try {
    const objectDir = join(storeDir, "objects");
    mkdirSync(objectDir);
    const tempIndex = join(storeDir, "index");
    copyFileSync(resolve(root, indexRel), tempIndex);
    const storeEnv: Record<string, string | undefined> = {
      ...baseEnv,
      GIT_OBJECT_DIRECTORY: objectDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: resolve(root, objectsRel),
    };
    const commitEnv: Record<string, string | undefined> = {
      ...storeEnv,
      GIT_INDEX_FILE: tempIndex,
      GIT_AUTHOR_NAME: "superman staged snapshot",
      GIT_AUTHOR_EMAIL: "staged@superman.invalid",
      GIT_COMMITTER_NAME: "superman staged snapshot",
      GIT_COMMITTER_EMAIL: "staged@superman.invalid",
    };
    const tree = await gitValue(root, ["write-tree"], commitEnv, gitTarget.host);
    if (!tree) return { mode: "error", stderr: line("gate pre-commit: cannot snapshot staged index") };
    const merged = await mergeParents(root, gitTarget);
    const parents = ["HEAD", ...merged].flatMap((parent) => ["-p", parent]);
    const snapshotSha = await gitValue(
      root,
      ["-c", "commit.gpgSign=false", "commit-tree", tree, ...parents, "-m", "superman staged snapshot"],
      commitEnv,
      gitTarget.host,
    );
    if (!snapshotSha) return { mode: "error", stderr: line("gate pre-commit: cannot commit staged snapshot") };
    const snapTarget: GitOptions = { host: gitTarget.host, env: storeEnv };
    const ticketTemplate = config.branches?.ticket ?? "ticket/{slug}-{nn}";
    const preClass = classifyBranch(branch, {
      baseSpecSlugs: [],
      baseBranch: config.forge.baseBranch,
      specTemplate: config.branches?.spec,
      ticketTemplate,
    });
    const isTicket = preClass.kind === "ticket";
    const trace = isTicket
      ? await resolveTicketTraceability({
          cwd: root,
          branch,
          baseSha,
          candidateSha: snapshotSha,
          trackerRoot: config.tracker?.root,
          ticketTemplate,
          target: snapTarget,
        })
      : undefined;
    if (trace && !trace.ok) {
      const text = trace.errors.join("\n");
      return {
        mode: "fail",
        detail: { reason: text, skipReason: "not run after a G8 traceability failure", stderr: line(text) },
      };
    }
    const resolution = trace?.resolution;
    const policy = await evaluatePathPolicy({
      cwd: root,
      baseSha,
      candidateSha: snapshotSha,
      branch,
      config,
      ticketKind: resolution?.kind,
      ticketPath: resolution?.ticket,
      broughtTicket: resolution?.brought,
      onlyStatusChanged: true,
      target: snapTarget,
    });
    if (policy.status === "fail") {
      const text = policy.findings.map((f) => (f.file ? `${f.file}: ${f.message}` : f.message)).join("\n");
      return {
        mode: "fail",
        detail: { reason: text, skipReason: "not run after a G4 policy failure", stderr: line(text) },
      };
    }
    const g4: Check =
      policy.status === "n/a"
        ? skipped("G4", "post-merge run on main")
        : { gate: "G4", status: "pass", reason: "staged snapshot", durationMs: 0 };
    const g8: Check = isTicket
      ? { gate: "G8", status: "pass", durationMs: 0 }
      : skipped("G8", `${policy.classification.kind}-kind`);
    return { mode: "pass", g4, g8 };
  } finally {
    rmSync(storeDir, { recursive: true });
  }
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
  const head = await headSha(root, gitTarget);
  const identity: RunIdentity = { root, config, branch, head, startedAt, started, now, gitTarget };
  const preflight = await stagedSnapshotPreflight(root, config, branch, head, gitTarget);
  if (preflight.mode === "error") return { code: 2, stdout: "", stderr: preflight.stderr };
  if (preflight.mode === "fail") return refuseBeforeTools(identity, preflight.detail);

  let scope: ReturnType<typeof computeScope>;
  if (preflight.mode === "fallback") {
    const isTicket = branchMatches(config.branches?.ticket ?? "ticket/{slug}-{nn}", branch);
    const effective =
      isTicket && entries.length ? await effectiveProtectedPaths(root, gitTarget) : { paths: [], errors: [] };
    scope = computeScope(entries, config, branch, effective.paths);

    if (scope.ticketBranch && scope.protectedPaths.length) {
      return refuseBeforeTools(identity, {
        reason: "protected path on ticket branch",
        skipReason: "not run after a protected-path failure",
        stderr: scope.protectedPaths
          .map((path) => line("gate pre-commit: protected path on ticket branch: ", path))
          .join(""),
      });
    }

    const governed = await fallbackGovernedRefusal(root, branch, entries, gitTarget);
    if (governed) return refuseBeforeTools(identity, governed);

    if (effective.errors.length) {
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
  } else {
    scope = computeScope(entries, config, branch);
  }

  if (config.affected?.enabled === true) {
    const affectedRes = await computeAffectedForRepo({
      root,
      config,
      stage: "pre-commit",
      affectedRequested: true,
      staged: true,
      host: options.host,
      env: options.env,
    });
    if (!affectedRes.ok) return { code: 2, stdout: "", stderr: line("gate pre-commit: ", affectedRes.error) };
    identity.affected = affectedRes.model;
  }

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

  const [archgateCheck, typecheckRuns, lintRun, testsRun, knipRun, duplicationRun, wikiRun, commentsRun] =
    await Promise.all([
      runPreCommitArchgate({
        root,
        strict: Boolean(config.gates.archgate?.strict),
        options,
        started,
        now,
      }),
      runInTurn(typecheckArgvs(config.gates.typecheck), (argv) => tool(root, argv, options, started, now)),
      scope.changed.length ? tool(root, lint, options, started, now) : Promise.resolve(undefined),
      testRun(root, tests, options, started, now),
      knip ? tool(root, knip, options, started, now) : Promise.resolve(undefined),
      duplication ? tool(root, duplication, options, started, now) : Promise.resolve(undefined),
      config.gates.wiki?.enabled === true
        ? evaluateWikiCheck({
            root,
            config,
            stage: "pre-commit",
            staged: true,
            full: false,
            affectedModel: identity.affected,
            host: options.host,
            env: options.env,
            now,
          }).then(
            (evaluated): Check => ({
              gate: "G12",
              status: evaluated.code === 0 ? "pass" : "fail",
              kind: evaluated.result.kind,
              reason: evaluated.result.reason,
              durationMs: Math.max(0, Math.round(now().getTime() - started)),
              output: evaluated.stderr || undefined,
              toolError: evaluated.code === 2,
              metrics: evaluated.result.metrics,
              evidence: evaluated.result.evidence as Record<string, unknown> | undefined,
            }),
          )
        : Promise.resolve(undefined),
      isCommentGateEnabled(config.gates.comments)
        ? evaluatePreCommitComments({
            root,
            commentsConfig: config.gates.comments,
            entries,
            gitTarget,
            host: options.host,
            env: options.env,
            timeoutMs: options.timeoutMs,
          }).then((result): Check => ({ ...result, durationMs: Math.max(0, Math.round(now().getTime() - started)) }))
        : Promise.resolve(undefined),
    ]);

  const checks: Check[] = [
    archgateCheck,
    typecheckCheck(typecheckRuns),
    testsRun ? fromTool("G2 tests", testsRun) : skipped("G2 tests", "no staged test targets"),
    knipRun ? fromTool("G3", knipRun) : skipped("G3", "disabled in config"),
    preflight.mode === "pass"
      ? preflight.g4
      : {
          gate: "G4",
          status: "pass",
          reason: "index scope",
          durationMs: 0,
        },
    duplicationRun ? fromTool("G5", duplicationRun) : skipped("G5", "no staged source files"),
    ...(preflight.mode === "pass" ? [preflight.g8] : []),
    testsRun ? workingTreeG9(fromTool("G9", testsRun)) : skipped("G9", "no staged test targets"),
    lintRun ? fromTool("G10", lintRun) : skipped("G10", "no staged paths"),
    wikiRun ?? skipped("G12", "not installed"),
    ...(commentsRun ? [commentsRun] : []),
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
