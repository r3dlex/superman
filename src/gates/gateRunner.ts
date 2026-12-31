import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { buildForceFullRecord } from "../affected/forceFull.ts";
import { resolveGithubBranchRef } from "../affected/gitDiff.ts";
import { computeAffectedForRepo } from "../affected/model.ts";
import type { AffectedReceiptBlock, SafetyLedgerSummary } from "../affected/types.ts";
import type { LatestTrustedAuditIdentity } from "../cache/safetyLedgerEnvelope.ts";
import { isStageGateCacheActive, resolveRepoSafetyLedger } from "../cache/stageContext.ts";
import type { GateCacheRuntimeOptions } from "../cache/types.ts";
import { type SupermanConfig, typecheckArgvs } from "../config.ts";
import { asObject, nonEmptyText, text } from "../core/json.ts";
import { type ExecHost, exec, hostRuntimeVersion, requestedStop } from "../exec.ts";
import { currentBranch, type GitOptions, receiptDirectory, showBlob } from "../git.ts";
import { line } from "../line.ts";
import { parseVersionBumpDeclaration, prBodyFromEvent, validatePrBody } from "../prBody.ts";
import {
  type BehaviorReplay,
  type InputIntegrityRecord,
  type ReceiptInput,
  type ReceiptResultInput,
  type RefactorReplay,
  receiptDirectory as resolveReceiptDirectory,
  type VersionBumpReceiptRecord,
  writeReceipt,
} from "../receipt.ts";
import { loadRepoConfig } from "../repoConfig.ts";
import { RELEASE_VERSION } from "../version.ts";
import {
  buildVersionBumpReceiptRecord,
  createRevisionTreeView,
  evaluateReleaseVersionTransition,
  inspectRevisionReleaseVersions,
} from "../versionBump.ts";
import { isRegularFileMode, lsTreeEntries, type TreeObjectEntry } from "./effectiveConfig.ts";
import { type CachedPassLookup, freshPolicyScope, withScope } from "./gateScopes.ts";
import { validatePolicyInventories } from "./inventories.ts";
import { isEngineDeclaration } from "./mutationEngine.ts";
import {
  isValidMutationShardSpec,
  type MutationShardControls,
  normalizeShardLegOrder,
  normalizeShardWeights,
} from "./mutationShard.ts";
import {
  type BranchClassification,
  classifyBranch,
  evaluatePathPolicy,
  type PathPolicyResult,
  type TicketKind,
} from "./pathPolicy.ts";
import { runBehaviorReplay, runRefactorReplay } from "./replay.ts";
import { inspectStrykerSlowLane } from "./stageMutation.ts";
import {
  buildExecutionIdentity,
  buildRuntimeIdentity,
  evaluateFullStageQuality,
  probeNodeToolHost,
  type StageQualityOutcome,
} from "./stageQuality.ts";
import {
  baseOnlyTicketKindLabels,
  checkMarkdownCitations,
  resolveTicketTraceability,
  type TicketResolution,
} from "./traceability.ts";

export type GateStage = "pre-pr" | "ci" | "nightly";
export type GateRunnerOptions = MutationShardControls & {
  cwd: string;
  stage: GateStage;
  base?: string;
  gate?: string;
  receipt?: string;
  mutationLane?: "fast" | "slow";
  mutationEngine?: string;
  incremental?: boolean;
  affected?: boolean;
  broadAudit?: boolean;
  releaseRevision?: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  timeoutMs?: number;
  cachedPasses?: CachedPassLookup;
  gateCache?: GateCacheRuntimeOptions;
  safetyLedger?: SafetyLedgerSummary;
  latestTrustedAudit?: LatestTrustedAuditIdentity;
  requireSignedLedger?: boolean;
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
  ticketKind?: TicketKind;
  versionBump?: VersionBumpReceiptRecord;
  behaviorReplay?: BehaviorReplay;
  refactorReplay?: RefactorReplay;
  declarations?: Record<string, unknown>[];
  unarmed?: { rule: string; reason: string }[];
  inputIntegrity?: InputIntegrityRecord;
  executionIdentity?: Record<string, unknown>;
  runtimeIdentity?: Record<string, unknown>;
  stage?: "pre-pr" | "ci" | "nightly" | "scoped";
  scope?: string[];
  satisfiesFullBar?: boolean;
  tools?: Record<string, string>;
  coverage?: Record<string, unknown>;
  quality?: Record<string, unknown>;
  broadAudit?: Record<string, unknown>;
  annotations?: string[];
  feedback?: "full" | "partial" | "scoped";
  verdict?: "pass" | "fail" | "deferred" | "partial-feedback";
  stdout: string;
  stderr: string;
  code: 0 | 1;
};

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const GIT_RECEIPT = /^(?:receipt[^/]*\.json|superman\/(?:receipts\/)?[^/]+\.json)$/u;
const PROJECT_RECEIPT = /^\.superman-ci\/(?:[^/]+\/)*[^/]+\.json$/u;
const POLICY_GATES = ["G4", "G8", "G9"] as const;
const BOOTSTRAP_PATH = ".superman/ci/bootstrap.json";
const UNSAFE_RECEIPT_ERROR = "receipt cannot overwrite tracked inputs, Git metadata, or paths outside allowed roots";

async function gitOut(
  cwd: string,
  args: readonly string[],
  target: GitOptions,
): Promise<{ ok: true; stdout: string } | { ok: false; stderr: string }> {
  const res = await exec(["git", ...args], { cwd, env: { ...target.env } }, target.host);
  if (res.error) return { ok: false, stderr: res.error.message };
  if (res.status !== 0) return { ok: false, stderr: res.stderr.trim() || `git exit ${String(res.status)}` };
  return { ok: true, stdout: res.stdout };
}

function isWithin(directory: string, candidate: string): boolean {
  return candidate.startsWith(`${directory}${sep}`);
}

function existingAncestor(path: string): string {
  const parent = dirname(path);
  return existsSync(parent) ? parent : existingAncestor(parent);
}

function isSafeExistingPath(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return true;
  }
}

async function safeReceiptPath(
  root: string,
  input: string,
  target: GitOptions,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const requested = resolve(root, input);
  if (!isSafeExistingPath(requested)) {
    return { ok: false, error: UNSAFE_RECEIPT_ERROR };
  }
  const meta = await gitOut(root, ["rev-parse", "--absolute-git-dir", "--git-common-dir", "--show-toplevel"], target);
  if (!meta.ok) return { ok: false, error: `cannot resolve repository paths for receipt: ${meta.stderr}` };
  const [gitDirPath, commonDirPath, projectPath] = meta.stdout.split("\n");
  if (!gitDirPath || !commonDirPath || !projectPath) {
    return { ok: false, error: "cannot resolve repository paths for receipt" };
  }
  const ancestor = existingAncestor(requested);
  const destination = resolve(realpathSync(ancestor), relative(ancestor, requested));
  const gitDir = realpathSync(gitDirPath);
  const commonDir = realpathSync(resolve(root, commonDirPath));
  const project = realpathSync(projectPath);
  const gitReceipt = isWithin(gitDir, destination) && GIT_RECEIPT.test(relative(gitDir, destination));
  const projectReceipt = isWithin(project, destination) && PROJECT_RECEIPT.test(relative(project, destination));
  if ((isWithin(commonDir, destination) && !gitReceipt) || (!gitReceipt && !projectReceipt)) {
    return { ok: false, error: UNSAFE_RECEIPT_ERROR };
  }
  if (isWithin(project, destination)) {
    const tracked = await gitOut(
      root,
      ["--literal-pathspecs", "ls-files", "--", relative(project, destination)],
      target,
    );
    if (!tracked.ok || tracked.stdout.trim().length > 0) {
      return { ok: false, error: UNSAFE_RECEIPT_ERROR };
    }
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

export async function validateCiHbm(
  root: string,
  baseSha: string,
  evaluatedSha: string,
  branch: string,
  env: Record<string, string | undefined>,
  target: GitOptions,
  baseBranch = "main",
): Promise<{ ok: true; identity: HbmIdentity } | { ok: false; error: string }> {
  if (env.GITHUB_EVENT_NAME === "push" && branch === baseBranch) {
    if (env.GITHUB_SHA !== evaluatedSha) {
      return {
        ok: false,
        error: `G9: CI push identity mismatch: GITHUB_SHA=${String(env.GITHUB_SHA)} != ${evaluatedSha}`,
      };
    }
    return {
      ok: true,
      identity: { baseSha, headSha: evaluatedSha, testedMergeSha: evaluatedSha, evaluatedSha, branch },
    };
  }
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

function receiptPrKind(classification: BranchClassification): "spec" | "ticket" | "chore" | undefined {
  if (classification.kind === "spec" || classification.kind === "ticket" || classification.kind === "chore") {
    return classification.kind;
  }
  return undefined;
}

function g4PassOrNa(policy: PathPolicyResult): ReceiptResultInput {
  return policy.status === "n/a"
    ? { gate: "G4", status: "n/a", reason: "post-merge run on main" }
    : { gate: "G4", status: "pass" };
}

function formatFindings(policy: PathPolicyResult): string {
  return policy.findings
    .map((finding) => (finding.file ? `${finding.file}: ${finding.message}` : finding.message))
    .join("\n");
}

type PolicyGateState = {
  prKind?: "spec" | "ticket" | "chore";
  ticketKind?: TicketKind;
  versionBump?: VersionBumpReceiptRecord;
  behaviorReplay?: BehaviorReplay;
  refactorReplay?: RefactorReplay;
  evaluate: (gate: "G4" | "G8" | "G9") => Promise<ReceiptResultInput>;
};

function createPolicyGateEvaluator(ctx: {
  root: string;
  config: SupermanConfig;
  identity: HbmIdentity;
  options: GateRunnerOptions;
  target: GitOptions;
}): PolicyGateState {
  const { root, config, identity, options, target } = ctx;
  const cached = new Map<string, ReceiptResultInput>();
  let loaded = false;
  const record = (sub: Evaluation): void => {
    state.prKind ??= sub.prKind;
    state.ticketKind ??= sub.ticketKind;
    state.versionBump ??= sub.versionBump;
    state.behaviorReplay ??= sub.behaviorReplay;
    state.refactorReplay ??= sub.refactorReplay;
    for (const r of sub.results) cached.set(r.gate, r);
  };
  const state: PolicyGateState = {
    evaluate: async (gate) => {
      const existing = cached.get(gate);
      if (existing) return existing;
      if (!loaded && gate !== "G9") {
        record(await evaluatePolicyOnly(root, config, identity, { ...options, gate: "G8" }, target));
        loaded = true;
        const hit = cached.get(gate);
        if (hit) return hit;
      }
      record(await evaluatePolicyOnly(root, config, identity, { ...options, gate }, target));
      return cached.get(gate) ?? { gate, status: "fail", reason: `${gate}: missing result` };
    },
  };
  return state;
}

function withG9NaReason<T extends { gate?: unknown; status?: unknown }>(entry: T, reason: string): T {
  return entry.gate === "G9" && entry.status === "n/a" ? { ...entry, reason } : entry;
}

export function withBaseOnlyTicketG9Reason(
  outcome: StageQualityOutcome,
  ticketKind: TicketKind | undefined,
): StageQualityOutcome {
  const reason = baseOnlyTicketKindLabels(ticketKind)?.gateReason;
  if (!reason) return outcome;
  return {
    ...outcome,
    results: outcome.results.map((result) => withG9NaReason(result, reason)),
    declarations: outcome.declarations.map((declaration) => withG9NaReason(declaration, reason)),
  };
}

async function evaluateQualityDriver(ctx: {
  root: string;
  config: SupermanConfig;
  identity: HbmIdentity;
  options: GateRunnerOptions;
  target: GitOptions;
  affectedModel?: AffectedReceiptBlock;
}): Promise<Evaluation> {
  const { root, config, identity, options, affectedModel } = ctx;
  const policyState = createPolicyGateEvaluator(ctx);
  const outcome = withBaseOnlyTicketG9Reason(
    await evaluateFullStageQuality({
      root,
      stage: options.stage,
      baseSha: identity.baseSha,
      headSha: identity.headSha,
      testedMergeSha: identity.testedMergeSha,
      evaluatedSha: identity.evaluatedSha,
      branch: identity.branch,
      gate: options.gate,
      mutationLane: options.mutationLane,
      mutationEngine: options.mutationEngine,
      mutationShard: options.mutationShard,
      shardLegOrder: requestedShardLegOrder(options),
      shardWeights: options.shardWeights,
      incremental: options.incremental,
      broadAudit: options.broadAudit,
      releaseRevision: options.releaseRevision,
      approvers: config.identity.approvers,
      baseBranch: config.forge.baseBranch,
      typecheck: typecheckArgvs(config.gates.typecheck),
      testArgv: config.gates.test,
      commentsConfig: config.gates.comments,
      wazaConfig: config.gates.waza,
      affectedModel,
      gateCache: options.gateCache,
      host: options.host,
      env: options.env,
      now: options.now,
      timeoutMs: options.timeoutMs,
      evaluatePolicyGate: policyState.evaluate,
      cachedPasses: options.cachedPasses,
      config,
      safetyLedger: options.safetyLedger,
    }),
    policyState.ticketKind,
  );
  const ghAnnotations =
    options.env?.GITHUB_ACTIONS === "true" && outcome.annotations.length ? `${outcome.annotations.join("\n")}\n` : "";
  const scopedCi = options.stage === "ci" && Boolean(options.gate);
  const prKind =
    policyState.prKind ??
    (scopedCi && options.gate === "G6"
      ? receiptPrKind(
          classifyBranch(identity.branch, {
            baseSpecSlugs: [],
            baseBranch: config.forge.baseBranch,
            specTemplate: config.branches?.spec,
            ticketTemplate: config.branches?.ticket ?? "ticket/{slug}-{nn}",
          }),
        )
      : undefined);
  return {
    results: outcome.results,
    prKind,
    versionBump: policyState.versionBump,
    behaviorReplay: policyState.behaviorReplay,
    refactorReplay: policyState.refactorReplay,
    declarations: outcome.declarations,
    unarmed: outcome.unarmed,
    inputIntegrity: outcome.inputIntegrity,
    executionIdentity: outcome.executionIdentity,
    runtimeIdentity: outcome.runtimeIdentity,
    stage:
      scopedCi || (options.gate === "G6" && Boolean(options.mutationShard))
        ? options.stage
        : options.gate
          ? "scoped"
          : options.stage,
    scope: outcome.selected,
    satisfiesFullBar: outcome.satisfiesFullBar,
    tools: outcome.tools,
    coverage: outcome.coverage,
    quality: outcome.quality,
    broadAudit: outcome.broadAudit,
    annotations: outcome.annotations,
    feedback: scopedCi ? "scoped" : options.gate || options.mutationShard ? "partial" : "full",
    verdict: outcome.verdict,
    stdout: outcome.stdout,
    stderr: `${outcome.stderr}${ghAnnotations}`,
    code: outcome.code,
  };
}

async function validateSnapshotInventories(params: {
  root: string;
  evaluatedSha: string;
  candidateEntries: readonly TreeObjectEntry[];
  allowReopenedDispositions: boolean;
  target: GitOptions;
}): Promise<{ ok: boolean; errors: string[] }> {
  const { root, evaluatedSha, candidateEntries, allowReopenedDispositions, target } = params;
  const regularPaths = new Set(candidateEntries.filter((e) => isRegularFileMode(e.mode)).map((e) => e.path));
  const blobs = new Map<string, Buffer>();
  const loadNeeded = async () => {
    const missing = new Set<string>();
    validatePolicyInventories({
      root,
      allowReopenedDispositions,
      readFile: (rel) => {
        const hit = blobs.get(rel);
        if (hit !== undefined) return hit;
        if (regularPaths.has(rel)) missing.add(rel);
        return undefined;
      },
    });
    for (const path of missing) {
      const content = await showBlob(root, evaluatedSha, path, target);
      if (content !== undefined) blobs.set(path, Buffer.from(content, "utf8"));
    }
  };
  await loadNeeded();
  await loadNeeded();
  return validatePolicyInventories({ root, allowReopenedDispositions, readFile: (rel) => blobs.get(rel) });
}

async function readBootstrapPolicyInputs(
  root: string,
  revision: string,
  target: GitOptions,
): Promise<string[] | undefined> {
  const raw = await showBlob(root, revision, BOOTSTRAP_PATH, target);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw ?? "");
  } catch {}
  const list = asObject(parsed)?.policyInputs;
  return Array.isArray(list) && list.every((entry): entry is string => typeof entry === "string") ? list : undefined;
}

async function checkChangedTicketCitations(
  root: string,
  evaluatedSha: string,
  ticketPath: string,
  candidateEntries: readonly TreeObjectEntry[],
  target: GitOptions,
): Promise<string[]> {
  const files = new Map<string, string>();
  const nonMdPaths: string[] = [];
  for (const entry of candidateEntries) {
    if (!isRegularFileMode(entry.mode)) continue;
    if (entry.path.endsWith(".md")) {
      const content = await showBlob(root, evaluatedSha, entry.path, target);
      if (content !== undefined) files.set(entry.path, content);
    } else {
      nonMdPaths.push(entry.path);
    }
  }
  const ticketContent = String(files.get(ticketPath));
  for (const relPath of nonMdPaths) {
    const content = ticketContent.includes(relPath) ? await showBlob(root, evaluatedSha, relPath, target) : "";
    files.set(relPath, content ?? "");
  }
  const full = checkMarkdownCitations(files);
  return full.findings.filter((f) => f.file === ticketPath).map((f) => `G8: ${ticketPath}: ${f.message}`);
}

function nonTicketEvaluation(gate: "G8" | "G9", policy: PathPolicyResult): Evaluation {
  const g4 = g4PassOrNa(policy);
  const prKind = receiptPrKind(policy.classification);
  const reason = `${policy.classification.kind}-kind`;
  const hasPass = g4.status === "pass";
  return {
    results: [g4, { gate, status: "n/a", reason }],
    prKind,
    stdout: hasPass ? line(gate, ": n/a (", reason, ")") : "",
    stderr: hasPass ? "" : line(gate, ": n/a (", reason, "); no passing gate result"),
    code: hasPass ? 0 : 1,
  };
}

function replayEvaluation(
  context: { g4: ReceiptResultInput; prKind: "spec" | "ticket" | "chore" | undefined },
  replay: { ok: boolean; kind?: "unimplemented"; reason?: string },
  detail: { passLabel: string; behaviorReplay?: BehaviorReplay; refactorReplay?: RefactorReplay },
): Evaluation {
  const g9: ReceiptResultInput =
    replay.kind === "unimplemented"
      ? { gate: "G9", status: "fail", kind: "unimplemented", reason: replay.reason }
      : replay.ok
        ? { gate: "G9", status: "pass" }
        : { gate: "G9", status: "fail", reason: replay.reason };
  return {
    results: [context.g4, { gate: "G8", status: "pass" }, g9],
    prKind: context.prKind,
    behaviorReplay: detail.behaviorReplay,
    refactorReplay: detail.refactorReplay,
    stdout: replay.ok ? line("G9: pass (", detail.passLabel, ")") : "",
    stderr: replay.ok ? "" : line(replay.reason as string),
    code: replay.ok ? 0 : 1,
  };
}

async function runG9(
  root: string,
  config: SupermanConfig,
  identity: HbmIdentity,
  policy: PathPolicyResult,
  resolution: TicketResolution | undefined,
  options: GateRunnerOptions,
  target: GitOptions,
): Promise<Evaluation> {
  if (!resolution) return nonTicketEvaluation("G9", policy);
  const prKind = receiptPrKind(policy.classification);
  const g4 = g4PassOrNa(policy);
  const baseOnly = baseOnlyTicketKindLabels(resolution.kind);
  if (baseOnly) {
    const reason = baseOnly.gateReason;
    return {
      results: [g4, { gate: "G8", status: "pass" }, { gate: "G9", status: "n/a", reason }],
      prKind,
      stdout: line(`G9: n/a (${reason})`),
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
    return replayEvaluation({ g4, prKind }, replay, {
      passLabel: "refactor history",
      refactorReplay: replay.refactorReplay,
    });
  }
  const policyInputs = await readBootstrapPolicyInputs(root, identity.baseSha, target);
  const replay = await runBehaviorReplay({
    cwd: root,
    baseSha: identity.baseSha,
    candidateSha: identity.evaluatedSha,
    config,
    changedFiles: policy.changedFiles,
    policyInputs,
    host: options.host,
    env: options.env,
    timeoutMs: options.timeoutMs,
  });
  return replayEvaluation({ g4, prKind }, replay, {
    passLabel: "regression sensitivity",
    behaviorReplay: replay.behaviorReplay,
  });
}

async function evaluateVersionBumpForG8(params: {
  root: string;
  identity: HbmIdentity;
  baseEntries: readonly TreeObjectEntry[];
  candidateEntries: readonly TreeObjectEntry[];
  body: string | undefined;
  target: GitOptions;
}): Promise<
  | { ok: true; versionBump?: VersionBumpReceiptRecord }
  | { ok: false; reason: string; versionBump?: VersionBumpReceiptRecord }
> {
  const baseView = createRevisionTreeView(params.baseEntries, (path) =>
    showBlob(params.root, params.identity.baseSha, path, params.target),
  );
  const candidateView = createRevisionTreeView(params.candidateEntries, (path) =>
    showBlob(params.root, params.identity.evaluatedSha, path, params.target),
  );

  let headView = candidateView;
  if (params.identity.headSha !== params.identity.evaluatedSha) {
    const headEntries = await lsTreeEntries(params.root, params.identity.headSha, params.target);
    if (!headEntries) return { ok: false, reason: "G8: cannot read Git tree for PR head" };
    headView = createRevisionTreeView(headEntries, (path) =>
      showBlob(params.root, params.identity.headSha, path, params.target),
    );
  }

  const declaration = params.body !== undefined ? parseVersionBumpDeclaration(params.body) : undefined;
  const transition = await evaluateReleaseVersionTransition({ base: baseView, head: headView, declaration });
  if (!transition.applicable) return { ok: true };

  const issues = [...transition.issues];
  let derivedSynced = transition.derivedSynced;
  if (params.identity.headSha !== params.identity.evaluatedSha) {
    const mergedInspected = await inspectRevisionReleaseVersions(candidateView, "integration");
    if (mergedInspected.issues.length > 0) {
      issues.push(...mergedInspected.issues);
      derivedSynced = false;
    }
    if (
      transition.headVersion &&
      mergedInspected.canonicalVersion &&
      mergedInspected.canonicalVersion !== transition.headVersion
    ) {
      issues.push(
        `integration plugin.json version "${mergedInspected.canonicalVersion}" disagrees with PR head "${transition.headVersion}"`,
      );
      derivedSynced = false;
    }
  }

  const versionBump = buildVersionBumpReceiptRecord(transition, { derivedSynced });
  if (issues.length > 0) {
    return { ok: false, reason: `G8: ${issues.join("; ")}`, versionBump };
  }
  return { ok: true, versionBump };
}

async function evaluatePolicyOnly(
  root: string,
  config: SupermanConfig,
  identity: HbmIdentity,
  options: GateRunnerOptions,
  target: GitOptions,
): Promise<Evaluation> {
  const [baseEntries, candidateEntries] = await Promise.all([
    lsTreeEntries(root, identity.baseSha, target),
    lsTreeEntries(root, identity.evaluatedSha, target),
  ]);
  if (!baseEntries || !candidateEntries) {
    const reason = "G4: cannot read Git trees for base or candidate";
    return { results: [{ gate: "G4", status: "fail", reason }], stdout: "", stderr: line(reason), code: 1 };
  }
  const ticketTemplate = config.branches?.ticket ?? "ticket/{slug}-{nn}";
  const preClassification = classifyBranch(identity.branch, {
    baseSpecSlugs: [],
    baseBranch: config.forge.baseBranch,
    specTemplate: config.branches?.spec,
    ticketTemplate,
  });
  const traceability =
    preClassification.kind === "ticket"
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
  if (traceability && !traceability.ok) {
    const detail = traceability.errors.join("\n");
    return {
      results: [{ gate: "G8", status: "fail", reason: detail }],
      prKind: "ticket",
      stdout: "",
      stderr: line(detail),
      code: 1,
    };
  }
  const resolution = traceability?.resolution;
  const policy = await evaluatePathPolicy({
    cwd: root,
    baseSha: identity.baseSha,
    candidateSha: identity.evaluatedSha,
    branch: identity.branch,
    config,
    ticketKind: resolution?.kind,
    ticketPath: resolution?.ticket,
    broughtTicket: resolution?.brought,
    onlyStatusChanged: true,
    target,
  });
  const prKind = receiptPrKind(policy.classification);
  const hadBootstrap =
    baseEntries.some((e) => e.path === BOOTSTRAP_PATH) || candidateEntries.some((e) => e.path === BOOTSTRAP_PATH);
  if (policy.classification.kind === "spec" && hadBootstrap) {
    const allowReopenedDispositions = !policy.changedFiles.includes(".superman/ci/mutation-dispositions.json");
    const inv = await validateSnapshotInventories({
      root,
      evaluatedSha: identity.evaluatedSha,
      candidateEntries,
      allowReopenedDispositions,
      target,
    });
    if (!inv.ok) {
      for (const message of inv.errors) policy.findings.push({ message });
      policy.status = "fail";
    }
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
  if (resolution && policy.changedFiles.includes(resolution.ticket)) {
    const citationErrors = await checkChangedTicketCitations(
      root,
      identity.evaluatedSha,
      resolution.ticket,
      candidateEntries,
      target,
    );
    if (citationErrors.length > 0) {
      const detail = citationErrors.join("\n");
      return {
        results: [g4PassOrNa(policy), { gate: "G8", status: "fail", reason: detail }],
        prKind,
        stdout: "",
        stderr: line(detail),
        code: 1,
      };
    }
  }
  const g4 = g4PassOrNa(policy);
  if (options.gate === "G4") {
    const isNa = g4.status === "n/a";
    return {
      results: [g4],
      prKind,
      stdout: isNa ? "" : line("G4: pass"),
      stderr: isNa ? line("G4: n/a (", g4.reason as string, "); no passing gate result") : "",
      code: isNa ? 1 : 0,
    };
  }
  if (options.gate === "G8") {
    let body: string | undefined;
    try {
      body = prBodyFromEvent(options.env ?? process.env);
    } catch (error) {
      const reason = `G8: cannot read PR body from GitHub event: ${(error as Error).message}`;
      return {
        results: [g4, { gate: "G8", status: "fail", reason }],
        prKind,
        stdout: "",
        stderr: line(reason),
        code: 1,
      };
    }
    if (body !== undefined) {
      const validation = validatePrBody(body);
      if (!validation.ok) {
        const reason = `G8: PR body is missing required sections: ${validation.missing.join(", ")}`;
        return {
          results: [g4, { gate: "G8", status: "fail", reason }],
          prKind,
          stdout: "",
          stderr: line(reason),
          code: 1,
        };
      }
    }
    let versionBump: VersionBumpReceiptRecord | undefined;
    if (policy.classification.kind !== "main") {
      const vb = await evaluateVersionBumpForG8({
        root,
        identity,
        baseEntries,
        candidateEntries,
        body,
        target,
      });
      if (!vb.ok) {
        return {
          results: [g4, { gate: "G8", status: "fail", reason: vb.reason }],
          prKind,
          versionBump: vb.versionBump,
          stdout: "",
          stderr: line(vb.reason),
          code: 1,
        };
      }
      versionBump = vb.versionBump;
    }
    if (!resolution) return { ...nonTicketEvaluation("G8", policy), versionBump };
    return {
      results: [g4, { gate: "G8", status: "pass" }],
      prKind,
      ticketKind: resolution.kind,
      versionBump,
      stdout: line("G8: pass"),
      stderr: "",
      code: 0,
    };
  }
  const g9 = await runG9(root, config, identity, policy, resolution, options, target);
  return { ...g9, ticketKind: resolution?.kind };
}

function isPolicyGate(gate: string | undefined): gate is (typeof POLICY_GATES)[number] {
  return POLICY_GATES.some((policyGate) => policyGate === gate);
}

function withFreshPolicyScopes(
  res: Evaluation,
  model: AffectedReceiptBlock,
  gate: (typeof POLICY_GATES)[number],
): Evaluation {
  const scope = freshPolicyScope(model, gate);
  return { ...res, results: res.results.map((result) => withScope(result, scope)) };
}

async function evaluateRequestedGate(
  root: string,
  config: SupermanConfig,
  identity: HbmIdentity,
  options: GateRunnerOptions,
  target: GitOptions,
  affectedModel?: AffectedReceiptBlock,
): Promise<Evaluation> {
  if (isPolicyGate(options.gate) && options.stage !== "nightly") {
    const evaluated = await evaluatePolicyOnly(root, config, identity, options, target);
    const res = affectedModel ? withFreshPolicyScopes(evaluated, affectedModel, options.gate) : evaluated;
    if (options.stage === "ci") {
      const env = options.env ?? process.env;
      const leg = nonEmptyText(env.SUPERMAN_LEG) ?? `${process.platform}-${process.arch}`;
      const hasFail = res.code !== 0;
      const nodeHost = await probeNodeToolHost(root, env, options.host);
      return {
        ...res,
        stage: "ci",
        scope: [options.gate],
        satisfiesFullBar: false,
        feedback: "scoped",
        verdict: hasFail ? "fail" : "partial-feedback",
        executionIdentity: buildExecutionIdentity("ci", identity.evaluatedSha, leg, env),
        runtimeIdentity: buildRuntimeIdentity({ scanRoot: root, nodeHost }),
      };
    }
    return { ...res, stage: "scoped", scope: [options.gate], satisfiesFullBar: false };
  }
  return evaluateQualityDriver({ root, config, identity, options, target, affectedModel });
}

async function resolveBaseSha(
  root: string,
  options: GateRunnerOptions,
  baseBranch: string,
  target: GitOptions & { env: Record<string, string | undefined> },
): Promise<{ ok: true; baseSha: string } | { ok: false; error: string }> {
  if (options.stage === "nightly" && !options.base) {
    const prev = await gitOut(root, ["rev-parse", "--verify", "--end-of-options", "HEAD^1^{commit}"], target);
    if (prev.ok) return { ok: true, baseSha: prev.stdout.trim() };
    const head = await gitOut(root, ["rev-parse", "--verify", "HEAD^{commit}"], target);
    return head.ok
      ? { ok: true, baseSha: head.stdout.trim() }
      : { ok: false, error: `cannot resolve nightly base: ${head.stderr}` };
  }
  const ciEnvBase = options.stage === "ci" ? nonEmptyText(target.env.BASE_SHA) : undefined;
  const baseRef = options.base ?? ciEnvBase ?? `origin/${baseBranch}`;
  const baseOut = await gitOut(root, ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`], target);
  return baseOut.ok
    ? { ok: true, baseSha: baseOut.stdout.trim() }
    : { ok: false, error: `cannot resolve base ${baseRef}: ${baseOut.stderr}` };
}

function runtimeToolsEntry(): Record<string, string> {
  const denoVersion = hostRuntimeVersion();
  return denoVersion ? { deno: denoVersion } : { node: process.versions.node };
}

function hasDefaultSafetyLedgerPath(root: string): boolean {
  try {
    lstatSync(join(root, ".superman-ci", "safety-ledger.json"));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

function resolveLedgerForStage(params: {
  root: string;
  config: SupermanConfig;
  options: GateRunnerOptions;
  activeProviders?: readonly string[];
  env: Record<string, string | undefined>;
  now: () => Date;
}): SafetyLedgerSummary {
  return resolveRepoSafetyLedger({
    root: params.root,
    repo: params.config.forge.repo,
    baseBranch: params.config.forge.baseBranch,
    affected: params.config.affected,
    activeProviders: params.activeProviders,
    latestTrustedAudit: params.options.latestTrustedAudit ?? params.options.gateCache?.latestTrustedAudit,
    requireSignedLedger: params.options.requireSignedLedger ?? params.options.gateCache?.requireSignedLedger,
    now: params.now,
    env: params.env,
  });
}

function resolveGateSafetyLedger(params: {
  root: string;
  config: SupermanConfig;
  options: GateRunnerOptions;
  activeProviders?: readonly string[];
  env: Record<string, string | undefined>;
  now: () => Date;
}): SafetyLedgerSummary | undefined {
  if (params.options.safetyLedger) return params.options.safetyLedger;
  const cacheActive = isStageGateCacheActive({
    stage: params.options.stage,
    config: params.config,
    gateCache: params.options.gateCache,
    env: params.env,
  });
  const ledgerPresent =
    Boolean(nonEmptyText(params.env.SUPERMAN_SAFETY_LEDGER)) || hasDefaultSafetyLedgerPath(params.root);
  const signedRequired = Boolean(
    params.options.requireSignedLedger ||
      params.options.latestTrustedAudit ||
      nonEmptyText(params.config.affected?.cache?.remote.publicKey),
  );
  if (!cacheActive && !ledgerPresent && !signedRequired) return undefined;
  return resolveLedgerForStage(params);
}

async function resolveStageAffected(
  root: string,
  config: SupermanConfig,
  identity: HbmIdentity,
  options: GateRunnerOptions,
  env: Record<string, string | undefined>,
): Promise<{ ok: true; model?: AffectedReceiptBlock } | { ok: false; error: string }> {
  if (!options.affected && config.affected?.enabled !== true) return { ok: true, model: undefined };
  const computed = await computeAffectedForRepo({
    root,
    config,
    stage: options.stage,
    affectedRequested: Boolean(options.affected),
    baseSha: identity.baseSha,
    headSha: identity.headSha,
    testedMergeSha: identity.testedMergeSha,
    evaluatedSha: identity.evaluatedSha,
    branch: identity.branch,
    safetyLedger: options.safetyLedger,
    host: options.host,
    env,
  });
  return computed.ok ? { ok: true, model: computed.model } : computed;
}

function requestedShardLegOrder(
  options: Pick<GateRunnerOptions, "shardLegOrder" | "shardLeg" | "legOrder">,
): readonly string[] | undefined {
  return options.shardLegOrder ?? options.shardLeg ?? options.legOrder;
}

function validateMutationShardOption(stage: GateStage, options: GateRunnerOptions): string | undefined {
  const legOrder = requestedShardLegOrder(options);
  const hasShardParameters = legOrder !== undefined || options.shardWeights !== undefined;
  if (stage === "nightly") {
    if (hasShardParameters) return "--shard-leg and --shard-weights are not permitted on gate nightly";
    if (options.mutationShard === undefined) return undefined;
    if (!isValidMutationShardSpec(options.mutationShard)) return "invalid --mutation-shard specification";
    if (options.broadAudit || options.releaseRevision !== undefined) {
      return "--mutation-shard cannot be combined with --broad-audit or --release-revision";
    }
    return undefined;
  }
  if (stage === "pre-pr") {
    if (options.mutationShard !== undefined || hasShardParameters) {
      return "--mutation-shard is only permitted on gate nightly or gate ci --gate G6 --mutation-lane slow";
    }
    return undefined;
  }
  if (options.mutationShard === undefined) {
    return hasShardParameters ? "--shard-leg and --shard-weights require --mutation-shard" : undefined;
  }
  if (options.gate !== "G6" || options.mutationLane !== "slow") {
    return "--mutation-shard on gate ci requires both --gate G6 and --mutation-lane slow";
  }
  if (!isValidMutationShardSpec(options.mutationShard)) return "invalid --mutation-shard specification";
  if (options.affected || options.incremental || options.broadAudit || options.releaseRevision !== undefined) {
    return "--mutation-shard cannot be combined with --affected, --incremental, --broad-audit, or --release-revision";
  }
  const legCheck = normalizeShardLegOrder(options.mutationShard.shardCount, legOrder);
  if (!legCheck.ok) return legCheck.reason;
  const weightCheck = normalizeShardWeights(options.mutationShard.shardCount, options.shardWeights);
  if (!weightCheck.ok) return weightCheck.reason;
  const explicitEngine = nonEmptyText(options.mutationEngine);
  if (explicitEngine && explicitEngine !== "stryker") {
    return `--mutation-shard requires the Stryker mutation engine, not ${explicitEngine}`;
  }
  return undefined;
}

function validateShardedCiEngineConfig(
  options: GateRunnerOptions,
  config: SupermanConfig,
  env: Record<string, string | undefined>,
): string | undefined {
  const explicitEngine = nonEmptyText(options.mutationEngine);
  const envEngine = nonEmptyText(env.SUPERMAN_MUTATION_ENGINE);
  if (envEngine && envEngine !== "stryker") {
    return `--mutation-shard requires the Stryker mutation engine, not ${envEngine}`;
  }
  const configuredTool = nonEmptyText(config.gates.mutation?.tool);
  if (configuredTool && configuredTool !== "stryker") {
    return `--mutation-shard requires the Stryker mutation engine, not configured ${configuredTool}`;
  }
  const engines = config.gates.mutation?.engines;
  if (engines === undefined) return undefined;
  const active = engines.filter(isEngineDeclaration);
  const stryker = active.filter((entry) => entry.tool === "stryker");
  if (explicitEngine) {
    return stryker.length === 0
      ? "--mutation-shard requires a Stryker declaration in gates.mutation.engines"
      : undefined;
  }
  if (stryker.length > 0) return undefined;
  const selected = active.length === 1 ? active[0] : undefined;
  return selected
    ? `--mutation-shard requires the Stryker mutation engine, not configured ${selected.tool}`
    : "--mutation-shard requires an effective Stryker mutation engine";
}

export async function runStageGate(options: GateRunnerOptions): Promise<GateRunnerOutcome> {
  const now = options.now ?? (() => new Date());
  const startDate = now();
  const startedAt = startDate.toISOString();
  const started = startDate.getTime();
  const env = options.env ?? process.env;
  const target = { host: options.host, env };
  const label = `gate ${options.stage}`;
  const shardErr = validateMutationShardOption(options.stage, options);
  if (shardErr) return { code: 2, stdout: "", stderr: line(label, ": ", shardErr) };
  const repo = await loadRepoConfig(options.cwd, target, label);
  if (!repo.ok) return { code: 2, stdout: "", stderr: repo.stderr };
  const { root, config } = repo;
  if (options.stage === "ci" && options.mutationShard !== undefined) {
    const engineConfigErr = validateShardedCiEngineConfig(options, config, env);
    if (engineConfigErr) return { code: 2, stdout: "", stderr: line(label, ": ", engineConfigErr) };
  }
  const baseRes = await resolveBaseSha(root, options, config.forge.baseBranch, target);
  if (!baseRes.ok) return { code: 2, stdout: "", stderr: line(label, ": ", baseRes.error) };
  const headOut = await gitOut(root, ["rev-parse", "--verify", "HEAD^{commit}"], target);
  if (!headOut.ok) return { code: 2, stdout: "", stderr: line(label, ": cannot resolve HEAD: ", headOut.stderr) };
  const baseSha = baseRes.baseSha;
  const evaluatedSha = headOut.stdout.trim();
  const pushRef = env.GITHUB_EVENT_NAME === "push" ? resolveGithubBranchRef(env) : "";
  const branch = env.HEAD_REF || env.GITHUB_HEAD_REF || (await currentBranch(root, target)) || pushRef;
  const receiptFile = await resolveReceiptFile(root, options.stage, evaluatedSha, startedAt, options.receipt, target);
  if (!receiptFile.ok) return { code: 2, stdout: "", stderr: line(label, ": ", receiptFile.error) };

  const needsCi =
    options.stage === "ci" ||
    (options.stage !== "nightly" && (env.GITHUB_ACTIONS === "true" || Boolean(env.GITHUB_EVENT_PATH)));
  let identity: HbmIdentity = { baseSha, headSha: evaluatedSha, testedMergeSha: evaluatedSha, evaluatedSha, branch };
  let affectedModel: AffectedReceiptBlock | undefined;
  let evaluation: Evaluation | undefined;
  if (needsCi) {
    const ci = await validateCiHbm(root, baseSha, evaluatedSha, branch, env, target, config.forge.baseBranch);
    if (!ci.ok) {
      evaluation = {
        results: [{ gate: "G9", status: "fail", reason: ci.error }],
        stdout: "",
        stderr: line(label, ": ", ci.error),
        code: 1,
      };
    } else {
      identity = ci.identity;
    }
  }
  if (!evaluation) {
    if (options.stage === "ci" && options.mutationShard !== undefined) {
      const plan = await inspectStrykerSlowLane({
        root,
        baseSha: identity.baseSha,
        evaluatedSha: identity.evaluatedSha,
        branch: identity.branch,
        host: options.host,
        env,
        allowDiskBootstrapFallback: true,
      });
      if (!plan.ok) {
        if (plan.kind === "tool-error") return { code: 2, stdout: "", stderr: line(label, ": ", plan.reason) };
      } else {
        if (!plan.ratchet.proposed && !plan.ratchet.tightening) {
          return {
            code: 2,
            stdout: "",
            stderr: line(
              label,
              ": --mutation-shard is only permitted on whole-scope proposed baseline refresh/initialization or ratchet tightening",
            ),
          };
        }
        if (options.mutationShard.shardCount > plan.scope.length) {
          return {
            code: 2,
            stdout: "",
            stderr: line(
              label,
              `: --mutation-shard shard count ${options.mutationShard.shardCount} exceeds declared scope size ${plan.scope.length}`,
            ),
          };
        }
      }
    }
    const configuredProviders = Array.isArray(config.affected?.providers) ? config.affected.providers : undefined;
    let safetyLedger = resolveGateSafetyLedger({
      root,
      config,
      options,
      activeProviders: configuredProviders,
      env,
      now,
    });
    let stageOptions = safetyLedger ? { ...options, safetyLedger } : options;
    const affectedRes = await resolveStageAffected(root, config, identity, stageOptions, env);
    if (!affectedRes.ok) return { code: 2, stdout: "", stderr: line(label, ": ", affectedRes.error) };
    affectedModel = affectedRes.model;
    if (safetyLedger?.state === "on" && !options.safetyLedger && affectedModel?.providers.length) {
      const rechecked = resolveLedgerForStage({
        root,
        config,
        options,
        activeProviders: affectedModel.providers.map((p) => p.id),
        env,
        now,
      });
      if (rechecked.state !== "on") {
        safetyLedger = rechecked;
        stageOptions = { ...options, safetyLedger };
        const reason = safetyLedger.reason ?? "safety ledger downgraded to untrustworthy";
        affectedModel = {
          ...affectedModel,
          mode: "full",
          forceFull: buildForceFullRecord([
            ...(affectedModel.forceFull?.triggers ?? []),
            { group: "safety-ledger", reason },
          ]),
          typecheckFallback: { reason, command: config.gates.typecheck },
          safetyLedger,
          execution: {
            ...affectedModel.execution,
            selectionMode: "full",
            cacheReuseAllowed: false,
            uncachedFullRequired: true,
            reason,
          },
        };
      }
    }
    evaluation = await evaluateRequestedGate(root, config, identity, stageOptions, target, affectedModel);
  }

  const stop = requestedStop();
  if (stop) {
    const results = evaluation.results.map((found) => {
      const said = [found.status, found.reason].filter(Boolean).join(": ");
      const reason = `superman was stopped by ${stop.signal}, so this result does not count: ${said}`;
      return { ...found, status: "fail" as const, reason };
    });
    evaluation = { ...evaluation, results, code: 1, verdict: "fail", satisfiesFullBar: false, stdout: "" };
  }
  const receiptKind = options.stage === "ci" ? "gate.ci" : options.stage === "nightly" ? "gate.nightly" : "gate.pre-pr";
  const tools = { superman: RELEASE_VERSION, ...runtimeToolsEntry(), ...(evaluation.tools ?? {}) };
  const receiptInput: ReceiptInput = {
    kind: receiptKind,
    stage: evaluation.stage,
    scope: evaluation.scope,
    satisfiesFullBar: evaluation.satisfiesFullBar,
    repo: config.forge.repo,
    baseSha: identity.baseSha,
    headSha: identity.headSha,
    testedMergeSha: identity.testedMergeSha,
    evaluatedSha: identity.evaluatedSha,
    branch: identity.branch || undefined,
    prKind: evaluation.prKind,
    tools,
    results: evaluation.results,
    unarmed: evaluation.unarmed?.length ? evaluation.unarmed : undefined,
    feedback: evaluation.feedback ?? "partial",
    exitCode: evaluation.code,
    versionBump: evaluation.versionBump,
    behaviorReplay: evaluation.behaviorReplay,
    refactorReplay: evaluation.refactorReplay,
    executionIdentity: evaluation.executionIdentity,
    runtimeIdentity: evaluation.runtimeIdentity,
    declarations: evaluation.declarations?.length ? evaluation.declarations : undefined,
    inputIntegrity: evaluation.inputIntegrity,
    coverage: evaluation.coverage,
    quality: evaluation.quality,
    broadAudit: evaluation.broadAudit,
    affected: affectedModel,
    annotations: evaluation.annotations?.length ? evaluation.annotations : undefined,
    verdict: evaluation.verdict ?? (evaluation.code === 0 ? "pass" : "fail"),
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

function slowPlanEngineIsStryker(config: SupermanConfig, env: Record<string, string | undefined>): boolean {
  const envEngine = nonEmptyText(env.SUPERMAN_MUTATION_ENGINE);
  if (envEngine && envEngine !== "stryker") return false;
  const configuredTool = nonEmptyText(config.gates.mutation?.tool);
  if (configuredTool && configuredTool !== "stryker") return false;
  const engines = config.gates.mutation?.engines;
  if (engines === undefined) return true;
  return engines.some((entry) => (entry as { tool?: string }).tool === "stryker");
}

export type SlowPlanOptions = {
  cwd: string;
  base?: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
};

export type SlowPlanOutcome = { code: 0 | 1 | 2; stdout: string; stderr: string };

export async function runSlowPlan(options: SlowPlanOptions): Promise<SlowPlanOutcome> {
  const env = options.env ?? process.env;
  const target = { host: options.host, env };
  const label = "gate slow-plan";
  const repo = await loadRepoConfig(options.cwd, target, label);
  if (!repo.ok) return { code: 2, stdout: "", stderr: repo.stderr };
  const { root, config } = repo;
  const baseRef = nonEmptyText(options.base) ?? nonEmptyText(env.BASE_SHA) ?? `origin/${config.forge.baseBranch}`;
  const baseOut = await gitOut(root, ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`], target);
  if (!baseOut.ok)
    return { code: 2, stdout: "", stderr: line(label, ": cannot resolve base ", baseRef, ": ", baseOut.stderr) };
  const headOut = await gitOut(root, ["rev-parse", "--verify", "HEAD^{commit}"], target);
  if (!headOut.ok) return { code: 2, stdout: "", stderr: line(label, ": cannot resolve HEAD: ", headOut.stderr) };
  let baseSha = baseOut.stdout.trim();
  let evaluatedSha = headOut.stdout.trim();
  const pushRef = env.GITHUB_EVENT_NAME === "push" ? resolveGithubBranchRef(env) : "";
  let branch = env.HEAD_REF || env.GITHUB_HEAD_REF || (await currentBranch(root, target)) || pushRef;
  const needsCi =
    env.GITHUB_ACTIONS === "true" ||
    Boolean(env.GITHUB_EVENT_PATH) ||
    env.GITHUB_EVENT_NAME === "pull_request" ||
    env.GITHUB_EVENT_NAME === "push";
  if (needsCi) {
    const ci = await validateCiHbm(root, baseSha, evaluatedSha, branch, env, target, config.forge.baseBranch);
    if (!ci.ok) return { code: 1, stdout: "", stderr: line(label, ": ", ci.error) };
    baseSha = ci.identity.baseSha;
    evaluatedSha = ci.identity.evaluatedSha;
    branch = ci.identity.branch;
  }
  if (!slowPlanEngineIsStryker(config, env)) {
    return { code: 0, stdout: line("mode=single"), stderr: "" };
  }
  const inspection = await inspectStrykerSlowLane({
    root,
    baseSha,
    evaluatedSha,
    branch,
    host: options.host,
    env,
  });
  if (!inspection.ok) {
    return inspection.kind === "tool-error"
      ? { code: 2, stdout: "", stderr: line(label, ": ", inspection.reason) }
      : { code: 1, stdout: "", stderr: line(inspection.reason) };
  }
  const wholeScope = Boolean(inspection.ratchet.proposed || inspection.ratchet.tightening);
  if (wholeScope && inspection.scope.length === 0) {
    return {
      code: 1,
      stdout: "",
      stderr: line("G6: empty source scope cannot verify baseline refresh or ratchet tightening"),
    };
  }
  return { code: 0, stdout: line(`mode=${wholeScope ? "sharded-refresh" : "single"}`), stderr: "" };
}
