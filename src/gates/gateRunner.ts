/**
 * Scoped `superman gate pre-pr|ci` runner for Ticket 05 (G4 path policy,
 * G8 traceability, G9 red–green behavior & refactor history replay, plus GC03
 * fail-closed `unimplemented` receipts for Ticket-06 gates/full stages).
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SupermanConfig } from "../config.ts";
import { type ExecHost, exec } from "../exec.ts";
import { currentBranch, type GitOptions, receiptDirectory } from "../git.ts";
import { compileTicketBranch, parseTicketBranch } from "../glob.ts";
import { asObject, text } from "../json.ts";
import { line } from "../line.ts";
import {
  type BehaviorReplay,
  type ReceiptInput,
  type ReceiptResultInput,
  type RefactorReplay,
  receiptDirectory as resolveReceiptDirectory,
  writeReceipt,
} from "../receipt.ts";
import { loadRepoConfig } from "../repoConfig.ts";
import { validatePolicyInventories } from "./inventories.ts";
import { type BranchClassification, evaluatePathPolicy, type PathPolicyResult } from "./pathPolicy.ts";
import { runBehaviorReplay, runRefactorReplay } from "./replay.ts";
import { resolveTicketTraceability, type TicketResolution } from "./traceability.ts";

export type GateStage = "pre-pr" | "ci";
export type GateRunnerOptions = {
  cwd: string;
  stage: GateStage;
  base?: string;
  gate?: string;
  receipt?: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  timeoutMs?: number;
};
export type GateRunnerOutcome = { code: 0 | 1 | 2; stdout: string; stderr: string; receipt?: string };

type HbmIdentity = {
  baseSha: string;
  headSha: string;
  testedMergeSha: string;
  evaluatedSha: string;
  branch: string;
};

type Evaluation = {
  results: ReceiptResultInput[];
  prKind?: "spec" | "ticket" | "chore";
  behaviorReplay?: BehaviorReplay;
  refactorReplay?: RefactorReplay;
  stdout: string;
  stderr: string;
  code: 0 | 1;
};

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const GIT_RECEIPT = /^(?:receipt[^/]*\.json|superman\/(?:receipts\/)?[^/]+\.json)$/u;
const PROJECT_RECEIPT = /^\.superman-ci\/(?:[^/]+\/)*[^/]+\.json$/u;
const IMPLEMENTED_GATES = new Set<string>(["G4", "G8", "G9"]);

async function gitOut(
  cwd: string,
  args: readonly string[],
  target: GitOptions,
): Promise<{ ok: true; stdout: string } | { ok: false; stderr: string }> {
  const res = await exec(["git", ...args], { cwd, env: { ...(target.env ?? process.env) } }, target.host);
  if (res.error) return { ok: false, stderr: res.error.message };
  if (res.status !== 0) return { ok: false, stderr: res.stderr.trim() || `git exit ${String(res.status)}` };
  return { ok: true, stdout: res.stdout };
}

function isWithin(directory: string, candidate: string): boolean {
  const rel = relative(directory, candidate);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function canonicalDestination(requested: string): string {
  let parent = dirname(requested);
  while (!existsSync(parent) && dirname(parent) !== parent) parent = dirname(parent);
  return existsSync(requested) ? realpathSync(requested) : resolve(realpathSync(parent), relative(parent, requested));
}

async function safeReceiptPath(
  root: string,
  input: string,
  target: GitOptions,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const requested = resolve(root, input);
  const meta = await gitOut(root, ["rev-parse", "--absolute-git-dir", "--git-common-dir", "--show-toplevel"], target);
  if (!meta.ok) return { ok: false, error: `cannot resolve repository paths for receipt: ${meta.stderr}` };
  const [gitDirPath, commonDirPath, projectPath] = meta.stdout.trim().split("\n");
  if (!gitDirPath || !commonDirPath || !projectPath) {
    return { ok: false, error: "cannot resolve repository paths for receipt" };
  }
  const destination = canonicalDestination(requested);
  const gitDir = realpathSync(gitDirPath);
  const commonDir = realpathSync(resolve(root, commonDirPath));
  const project = realpathSync(projectPath);
  const marker = resolve(project, ".git");
  const gitReceipt = isWithin(gitDir, destination) && GIT_RECEIPT.test(relative(gitDir, destination));
  const projectReceipt = isWithin(project, destination) && PROJECT_RECEIPT.test(relative(project, destination));
  const unsafeExisting =
    existsSync(requested) && (lstatSync(requested).isSymbolicLink() || !lstatSync(requested).isFile());
  const tracked = isWithin(project, destination)
    ? await gitOut(root, ["--literal-pathspecs", "ls-files", "--", relative(project, destination)], target)
    : { ok: true as const, stdout: "" };
  if (
    unsafeExisting ||
    requested === marker ||
    destination === realpathSync(marker) ||
    (isWithin(commonDir, destination) && !gitReceipt) ||
    (!gitReceipt && !projectReceipt) ||
    (tracked.ok && tracked.stdout.trim().length > 0)
  ) {
    return {
      ok: false,
      error: "receipt cannot overwrite tracked inputs, Git metadata, or paths outside allowed roots",
    };
  }
  return { ok: true, path: destination };
}

async function resolveReceiptFile(
  root: string,
  stage: GateStage,
  evaluatedSha: string,
  startedAt: string,
  requested: string | undefined,
  target: GitOptions,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  if (requested !== undefined) return safeReceiptPath(root, requested, target);
  const dir = await receiptDirectory(root, target);
  if (dir === undefined) return { ok: false, error: "cannot resolve the receipt directory" };
  const name = `gate.${stage}-${evaluatedSha}-${startedAt.replace(/[:.]/gu, "-")}.json`;
  return { ok: true, path: join(resolveReceiptDirectory(root, dir), name) };
}

function readPullRequestEvent(
  eventPath: string,
): { ok: true; pr: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const parsed = asObject(JSON.parse(readFileSync(eventPath, "utf8")));
    const pr = asObject(parsed?.pull_request);
    return pr
      ? { ok: true, pr }
      : { ok: false, error: "G9: CI H/B/M identity mismatch: pull_request evidence missing" };
  } catch {
    return { ok: false, error: "G9: CI H/B/M identity mismatch: unreadable pull_request event JSON" };
  }
}

async function validateCiHbm(
  root: string,
  baseSha: string,
  evaluatedSha: string,
  branch: string,
  env: Record<string, string | undefined>,
  target: GitOptions,
): Promise<{ ok: true; identity: HbmIdentity } | { ok: false; error: string }> {
  if (env.GITHUB_EVENT_NAME !== "pull_request" || !env.GITHUB_EVENT_PATH) {
    return { ok: false, error: "G9: missing CI pull-request identity evidence" };
  }
  const event = readPullRequestEvent(env.GITHUB_EVENT_PATH);
  if (!event.ok) return event;
  const pr = event.pr;
  const head = asObject(pr.head);
  const base = asObject(pr.base);
  const headSha = text(head?.sha) ?? "";
  const headRef = text(head?.ref) ?? "";
  const baseEventSha = text(base?.sha) ?? "";
  const mismatches: string[] = [];
  if (!SHA.test(headSha)) mismatches.push(`head.sha=${headSha || "missing"} is not a commit id`);
  if (baseEventSha !== baseSha) mismatches.push(`base.sha=${baseEventSha} != ${baseSha}`);
  if (headRef !== branch) mismatches.push(`head.ref=${headRef} != ${branch}`);
  if (env.GITHUB_SHA !== evaluatedSha) mismatches.push(`GITHUB_SHA=${String(env.GITHUB_SHA)} != ${evaluatedSha}`);
  const eventMerge = pr.merge_commit_sha;
  if (typeof eventMerge === "string" && !SHA.test(eventMerge)) {
    mismatches.push(`merge_commit_sha=${eventMerge} is not a commit id`);
  }
  if (mismatches.length) return { ok: false, error: `G9: CI H/B/M identity mismatch: ${mismatches.join("; ")}` };
  const parentsOut = await gitOut(root, ["rev-list", "--parents", "-n", "1", evaluatedSha], target);
  if (!parentsOut.ok) return { ok: false, error: `G9: CI H/B/M identity mismatch: ${parentsOut.stderr}` };
  const parents = parentsOut.stdout.trim().split(" ").slice(1);
  if (parents.length !== 2 || parents[0] !== baseSha || parents[1] !== headSha) {
    return { ok: false, error: "G9: CI H/B/M tested merge is not the recorded base/head integration" };
  }
  return { ok: true, identity: { baseSha, headSha, testedMergeSha: evaluatedSha, evaluatedSha, branch } };
}

async function resolveIdentity(
  root: string,
  stage: GateStage,
  baseRef: string,
  env: Record<string, string | undefined>,
  target: GitOptions,
): Promise<{ ok: true; identity: HbmIdentity } | { ok: false; code: 1 | 2; error: string }> {
  const baseOut = await gitOut(root, ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`], target);
  if (!baseOut.ok) return { ok: false, code: 2, error: `cannot resolve base ${baseRef}: ${baseOut.stderr}` };
  const headOut = await gitOut(root, ["rev-parse", "--verify", "HEAD^{commit}"], target);
  if (!headOut.ok) return { ok: false, code: 2, error: `cannot resolve HEAD: ${headOut.stderr}` };
  const baseSha = baseOut.stdout.trim();
  const evaluatedSha = headOut.stdout.trim();
  const branch = env.HEAD_REF || (await currentBranch(root, target));
  const needsCi = stage === "ci" || env.GITHUB_ACTIONS === "true" || Boolean(env.GITHUB_EVENT_PATH);
  if (needsCi) {
    const ci = await validateCiHbm(root, baseSha, evaluatedSha, branch, env, target);
    return ci.ok ? ci : { ok: false, code: 1, error: ci.error };
  }
  return { ok: true, identity: { baseSha, headSha: evaluatedSha, testedMergeSha: evaluatedSha, evaluatedSha, branch } };
}

function receiptPrKind(classification: BranchClassification): "spec" | "ticket" | "chore" | undefined {
  if (classification.kind === "spec" || classification.kind === "ticket" || classification.kind === "chore") {
    return classification.kind;
  }
  return undefined;
}

function formatFindings(policy: PathPolicyResult): string {
  return policy.findings
    .map((finding) => (finding.file ? `${finding.file}: ${finding.message}` : finding.message))
    .join("\n");
}

function buildUnimplemented(gate: string | undefined, stage: GateStage): Evaluation {
  const target = gate ?? stage;
  const reason = `gate ${target} is not implemented in this slice (owned by ticket 06)`;
  return {
    results: [{ gate: target, kind: "unimplemented", reason }],
    stdout: "",
    stderr: line(`gate ${stage}: unimplemented: `, reason),
    code: 1,
  };
}

async function runG9(
  root: string,
  config: SupermanConfig,
  identity: HbmIdentity,
  policy: PathPolicyResult,
  resolution: TicketResolution | undefined,
  options: GateRunnerOptions,
): Promise<Evaluation> {
  const prKind = receiptPrKind(policy.classification);
  if (policy.classification.kind !== "ticket") {
    const reason = `${policy.classification.kind}-kind`;
    return {
      results: [
        { gate: "G4", status: "pass" },
        { gate: "G9", status: "n/a", reason },
      ],
      prKind,
      stdout: line("G9: n/a (", reason, ")"),
      stderr: "",
      code: 0,
    };
  }
  if (!resolution) {
    return {
      results: [{ gate: "G9", status: "fail", reason: "ticket traceability missing" }],
      prKind,
      stdout: "",
      stderr: line("G9: ticket traceability missing"),
      code: 1,
    };
  }
  if (resolution.kind === "knowledge") {
    return {
      results: [
        { gate: "G4", status: "pass" },
        { gate: "G8", status: "pass" },
        { gate: "G9", status: "n/a", reason: "knowledge-only ticket" },
      ],
      prKind,
      stdout: line("G9: n/a (knowledge-only ticket)"),
      stderr: "",
      code: 0,
    };
  }
  if (resolution.kind === "refactor") {
    const replay = await runRefactorReplay({
      cwd: root,
      baseSha: identity.baseSha,
      candidateSha: identity.evaluatedSha,
      config,
      host: options.host,
      env: options.env,
      timeoutMs: options.timeoutMs,
    });
    const g9: ReceiptResultInput =
      replay.kind === "unimplemented"
        ? { gate: "G9", kind: "unimplemented", reason: replay.reason ?? "refactor replay unimplemented" }
        : replay.ok
          ? { gate: "G9", status: "pass" }
          : { gate: "G9", status: "fail", reason: replay.reason ?? "refactor replay failed" };
    return {
      results: [{ gate: "G4", status: "pass" }, { gate: "G8", status: "pass" }, g9],
      prKind,
      refactorReplay: replay.refactorReplay,
      stdout: replay.ok ? line("G9: pass (refactor history)") : "",
      stderr: replay.ok ? "" : line(replay.reason ?? "G9: refactor replay failed"),
      code: replay.ok ? 0 : 1,
    };
  }
  const replay = await runBehaviorReplay({
    cwd: root,
    baseSha: identity.baseSha,
    candidateSha: identity.evaluatedSha,
    config,
    changedFiles: policy.changedFiles,
    host: options.host,
    env: options.env,
    timeoutMs: options.timeoutMs,
  });
  const g9: ReceiptResultInput =
    replay.kind === "unimplemented"
      ? { gate: "G9", kind: "unimplemented", reason: replay.reason ?? "behavior replay unimplemented" }
      : replay.ok
        ? { gate: "G9", status: "pass" }
        : { gate: "G9", status: "fail", reason: replay.reason ?? "behavior replay failed" };
  return {
    results: [{ gate: "G4", status: "pass" }, { gate: "G8", status: "pass" }, g9],
    prKind,
    behaviorReplay: replay.behaviorReplay,
    stdout: replay.ok ? line("G9: pass (regression sensitivity)") : "",
    stderr: replay.ok ? "" : line(replay.reason ?? "G9: behavior replay failed"),
    code: replay.ok ? 0 : 1,
  };
}

async function evaluateRequestedGate(
  root: string,
  config: SupermanConfig,
  identity: HbmIdentity,
  options: GateRunnerOptions,
  target: GitOptions,
): Promise<Evaluation> {
  if (!options.gate || !IMPLEMENTED_GATES.has(options.gate)) {
    return buildUnimplemented(options.gate, options.stage);
  }
  const ticketTemplate = config.branches?.ticket ?? "ticket/{slug}-{nn}";
  const compiled = compileTicketBranch(ticketTemplate);
  const isTicketBranch = compiled !== undefined && parseTicketBranch(compiled, identity.branch) !== undefined;
  const traceability = isTicketBranch
    ? await resolveTicketTraceability({
        cwd: root,
        branch: identity.branch,
        baseSha: identity.baseSha,
        candidateSha: identity.evaluatedSha,
        trackerRoot: config.tracker?.root,
        ticketTemplate,
        target,
      })
    : undefined;
  const resolution = traceability?.ok ? traceability.resolution : undefined;
  const policy = await evaluatePathPolicy({
    cwd: root,
    baseSha: identity.baseSha,
    candidateSha: identity.evaluatedSha,
    branch: identity.branch,
    config,
    ticketKind: resolution?.kind,
    ticketPath: resolution?.ticket,
    broughtTicket: resolution?.brought,
    onlyStatusChanged: resolution ? true : undefined,
    target,
  });
  const prKind = receiptPrKind(policy.classification);
  if (policy.classification.kind === "spec" && existsSync(join(root, ".superman/ci/bootstrap.json"))) {
    const inv = validatePolicyInventories({ root });
    if (!inv.ok) {
      for (const message of inv.errors) policy.findings.push({ message });
      policy.status = "fail";
    }
  }
  if (traceability && !traceability.ok) {
    const detail = traceability.errors.join("\n");
    return {
      results: [{ gate: "G8", status: "fail", reason: detail }],
      prKind,
      stdout: "",
      stderr: line(detail),
      code: 1,
    };
  }
  if (policy.status === "fail") {
    const detail = formatFindings(policy);
    return {
      results: [{ gate: "G4", status: "fail", reason: detail }],
      prKind,
      stdout: "",
      stderr: line(detail),
      code: 1,
    };
  }
  if (options.gate === "G4") {
    return {
      results: [{ gate: "G4", status: "pass" }],
      prKind,
      stdout: line("G4: pass"),
      stderr: "",
      code: 0,
    };
  }
  if (options.gate === "G8") {
    if (policy.classification.kind !== "ticket") {
      const reason = `${policy.classification.kind}-kind`;
      return {
        results: [
          { gate: "G4", status: "pass" },
          { gate: "G8", status: "n/a", reason },
        ],
        prKind,
        stdout: line("G8: n/a (", reason, ")"),
        stderr: "",
        code: 0,
      };
    }
    return {
      results: [
        { gate: "G4", status: "pass" },
        { gate: "G8", status: "pass" },
      ],
      prKind,
      stdout: line("G8: pass"),
      stderr: "",
      code: 0,
    };
  }
  return runG9(root, config, identity, policy, resolution, options);
}

/** Runs scoped `superman gate pre-pr|ci` and writes a schema-valid `superman.receipt/1`. */
export async function runStageGate(options: GateRunnerOptions): Promise<GateRunnerOutcome> {
  const now = options.now ?? (() => new Date());
  const startDate = now();
  const startedAt = startDate.toISOString();
  const started = startDate.getTime();
  const env = options.env ?? process.env;
  const target: GitOptions = { host: options.host, env };
  const label = `gate ${options.stage}`;
  const repo = await loadRepoConfig(options.cwd, target, label);
  if (!repo.ok) return { code: 2, stdout: "", stderr: repo.stderr };
  const { root, config } = repo;
  const baseRef = options.base ?? `origin/${config.forge.baseBranch}`;
  const resolved = await resolveIdentity(root, options.stage, baseRef, env, target);
  if (!resolved.ok) return { code: resolved.code, stdout: "", stderr: line(label, ": ", resolved.error) };
  const receiptFile = await resolveReceiptFile(
    root,
    options.stage,
    resolved.identity.evaluatedSha,
    startedAt,
    options.receipt,
    target,
  );
  if (!receiptFile.ok) return { code: 2, stdout: "", stderr: line(label, ": ", receiptFile.error) };
  const evaluation = await evaluateRequestedGate(root, config, resolved.identity, options, target);
  const receiptInput: ReceiptInput = {
    kind: options.stage === "ci" ? "gate.ci" : "gate.pre-pr",
    repo: config.forge.repo,
    baseSha: resolved.identity.baseSha,
    headSha: resolved.identity.headSha,
    testedMergeSha: resolved.identity.testedMergeSha,
    evaluatedSha: resolved.identity.evaluatedSha,
    branch: resolved.identity.branch || undefined,
    prKind: evaluation.prKind,
    tools: { superman: "0.0.0" },
    results: evaluation.results,
    feedback: "partial",
    exitCode: evaluation.code,
    behaviorReplay: evaluation.behaviorReplay,
    refactorReplay: evaluation.refactorReplay,
    startedAt,
    durationMs: Math.max(0, Math.round(now().getTime() - started)),
  };
  try {
    writeReceipt(receiptFile.path, receiptInput);
  } catch (error) {
    return { code: 2, stdout: "", stderr: line(label, ": cannot write receipt: ", (error as Error).message) };
  }
  return { code: evaluation.code, stdout: evaluation.stdout, stderr: evaluation.stderr, receipt: receiptFile.path };
}
