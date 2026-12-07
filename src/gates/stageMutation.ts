/**
 * Full G6 mutation execution pipeline wired into `stageQuality.ts`:
 * fresh critical cases, nightly broad-audit applicability/clock, risk-affected
 * scope selection (separating existing base/candidate from new files), dry-run
 * mutant budget routing, bounded fault controls, real Stryker candidate/base/new
 * execution with strict pre-spawn budget checks, report validation, timeout
 * replays, same-scope comparison, and source-bound broad floor read-back.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ExecHost } from "../exec.ts";
import { matchesAny } from "../glob.ts";
import { asObject, nonEmptyText } from "../json.ts";
import type { ReceiptResultInput } from "../receipt.ts";
import { runTool } from "../runTool.ts";
import {
  type BroadAuditAttempt,
  type BroadAuditFinding,
  evaluateBroadAuditApplicability,
  evaluateBroadAuditClock,
  type LastAcceptedBroadAudit,
} from "./broadAudit.ts";
import {
  type CampaignSpan,
  type CriticalCaseSpec,
  confirmTimeouts,
  createMutationBudgetTracker,
  evaluateMutationComparison,
  evaluateSlowLaneEntry,
  executeFreshCriticalCases,
  type MutationBudgetTracker,
  type MutationLaneKind,
  type MutationMeasurement,
  type PriorFailureRecord,
  type ReviewedDisposition,
  shouldRerunFaultControls,
  validateCriticalCampaign,
  validateReviewedDispositions,
  validateStrykerReport,
} from "./mutation.ts";
import {
  buildStrykerArgs,
  parseAddedLinesFromUnifiedDiff,
  selectRiskAffectedMutationScope,
  validateStrykerConfig,
} from "./mutationScope.ts";
import { evaluateGateStatus, type GateStatusDeclaration } from "./qualityPolicy.ts";
import { computeSourceDigest, evaluateBroadFloor, type QualityProfileRecord, sha256Hex } from "./qualityRecord.ts";

export type StageMutationContext = {
  root: string;
  scanRoot: string;
  stage: "pre-pr" | "ci" | "nightly";
  leg: string;
  baseSha: string;
  headSha: string;
  testedMergeSha: string;
  evaluatedSha: string;
  mutationLane?: "fast" | "slow";
  broadAudit?: boolean;
  releaseRevision?: string;
  approvers?: readonly string[];
  baseFiles: readonly string[];
  candidateFiles: readonly string[];
  changedFiles: readonly string[];
  policyInputs: readonly string[];
  tools: Record<string, string>;
  mutationPolicy: { scope: string[]; budget?: number; critical: CriticalCaseSpec[] };
  gateDeclarations: readonly GateStatusDeclaration[];
  baseBroadProfile?: QualityProfileRecord;
  host?: ExecHost;
  env: Record<string, string | undefined>;
  now: () => Date;
  timeoutMs?: number;
  readGitBlob: (sha: string, path: string) => Promise<string | undefined>;
  readUnifiedDiff: (file: string) => Promise<string | undefined>;
  materializeBaseSnapshot?: (files: readonly string[], baseShaOverride: string) => Promise<string | undefined>;
};

export type StageMutationOutcome = {
  result: ReceiptResultInput;
  quality?: Record<string, unknown>;
  broadAudit?: Record<string, unknown>;
};

type ParsedBroadAuditState = {
  activatedAt: string;
  lastAccepted?: LastAcceptedBroadAudit;
  attempts: BroadAuditAttempt[];
  findings: BroadAuditFinding[];
};

type MutationControls = {
  discoveryPassed: boolean;
  activationPassed: boolean;
  attributionPassed: boolean;
};

type CombinedMutationSummary = {
  files: string[];
  counts: MutationMeasurement["counts"];
  totalMutants: number;
  mutationScore: number;
};

function readJsonStrict(path: string): { ok: true; value?: Record<string, unknown> } | { ok: false; reason: string } {
  if (!existsSync(path)) return { ok: true, value: undefined };
  try {
    const parsed = asObject(JSON.parse(readFileSync(path, "utf8")));
    return parsed ? { ok: true, value: parsed } : { ok: false, reason: `G6: ${path} must be a JSON object` };
  } catch {
    return { ok: false, reason: `G6: malformed JSON in ${path}` };
  }
}

function parseLastAccepted(raw: unknown): LastAcceptedBroadAudit | undefined {
  const last = asObject(raw);
  if (!last) return undefined;
  const sha = nonEmptyText(last.sha);
  const completedAt = nonEmptyText(last.completedAt);
  const hash = nonEmptyText(last.qualityInputsHash);
  return sha && completedAt && hash ? { sha, completedAt, qualityInputsHash: hash } : undefined;
}

function readBroadAuditState(
  root: string,
): { ok: true; state?: ParsedBroadAuditState } | { ok: false; reason: string } {
  const raw = readJsonStrict(join(root, ".superman/ci/broad-audit-state.json"));
  if (!raw.ok) return raw;
  if (!raw.value) return { ok: true, state: undefined };
  const lastAccepted = parseLastAccepted(raw.value.lastAccepted);
  const activatedAt = nonEmptyText(raw.value.activatedAt) ?? lastAccepted?.completedAt;
  if (!activatedAt) return { ok: false, reason: "G6: broad-audit-state.json missing activatedAt" };
  const attempts = Array.isArray(raw.value.attempts) ? (raw.value.attempts as BroadAuditAttempt[]) : [];
  const findings = Array.isArray(raw.value.findings) ? (raw.value.findings as BroadAuditFinding[]) : [];
  return { ok: true, state: { activatedAt, lastAccepted, attempts, findings } };
}

async function computeQualityInputsHash(ctx: StageMutationContext): Promise<string> {
  const entries: [string, string][] = [];
  for (const path of [...ctx.policyInputs].sort()) {
    const content = await ctx.readGitBlob(ctx.evaluatedSha, path);
    const digest = content === undefined ? "missing" : createHash("sha256").update(content).digest("hex");
    entries.push([path, digest]);
  }
  return createHash("sha256")
    .update(JSON.stringify({ tools: ctx.tools, entries }))
    .digest("hex");
}

function checkDeclaredNa(ctx: StageMutationContext, reason: string): ReceiptResultInput {
  const verdict = evaluateGateStatus({ gate: "G6", status: "n/a", reason }, ctx.gateDeclarations, {
    stage: ctx.stage,
    leg: ctx.leg,
  });
  if (!verdict.ok) return { gate: "G6", status: "fail", kind: "policy-refusal", reason: verdict.reason };
  return { gate: "G6", status: "n/a", reason: verdict.reason };
}

type NightlyBroadOutcome =
  | { ok: true; skip?: ReceiptResultInput; compareBaseSha?: string; broadAudit: Record<string, unknown> }
  | { ok: false; result: ReceiptResultInput; broadAudit?: Record<string, unknown> };

function evaluateNightlyAuditStatus(
  ctx: StageMutationContext,
  effectiveActivatedAt: string,
  inputsHash: string,
  state?: ParsedBroadAuditState,
): NightlyBroadOutcome {
  const now = ctx.now();
  const app = evaluateBroadAuditApplicability({
    now,
    activatedAt: effectiveActivatedAt,
    currentMainSha: ctx.evaluatedSha,
    currentQualityInputsHash: inputsHash,
    lastAccepted: state?.lastAccepted,
    firstAudit: ctx.broadAudit,
    releaseRevision: ctx.releaseRevision,
  });
  const approvers = ctx.approvers?.length ? ctx.approvers : [ctx.env.SUPERMAN_APPROVER ?? "approver"];
  const clock = evaluateBroadAuditClock({
    now,
    activatedAt: effectiveActivatedAt,
    approvers,
    attempts: state?.attempts ?? [],
    findings: state?.findings ?? [],
    expectedQualityInputsHash: inputsHash,
  });
  const broadAudit = { applicability: app, clock };
  if (clock.blocked) {
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: "policy-refusal",
        reason: `G6: broad audit clock blocked: ${clock.reasons.join("; ")}`,
      },
      broadAudit,
    };
  }
  if (!app.required) return { ok: true, skip: checkDeclaredNa(ctx, app.reason), broadAudit };
  return { ok: true, compareBaseSha: app.compareBaseSha, broadAudit };
}

async function evaluateNightlyBroad(ctx: StageMutationContext): Promise<NightlyBroadOutcome> {
  if (ctx.releaseRevision && ctx.releaseRevision !== ctx.evaluatedSha) {
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: "policy-refusal",
        reason: `G6: releaseRevision ${ctx.releaseRevision} does not match evaluatedSha ${ctx.evaluatedSha}`,
      },
    };
  }
  const stateRes = readBroadAuditState(ctx.scanRoot);
  if (!stateRes.ok) {
    return { ok: false, result: { gate: "G6", status: "fail", kind: "policy-refusal", reason: stateRes.reason } };
  }
  const inputsHash = await computeQualityInputsHash(ctx);
  const state = stateRes.state;
  const activatedAt = state?.activatedAt;
  if (!activatedAt && !ctx.broadAudit && !ctx.releaseRevision) {
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: "policy-refusal",
        reason: "G6: nightly broad audit state missing activatedAt",
      },
    };
  }
  const effectiveActivatedAt = activatedAt ?? ctx.now().toISOString();
  return evaluateNightlyAuditStatus(ctx, effectiveActivatedAt, inputsHash, state);
}

function loadCampaignAndDispositions(
  ctx: StageMutationContext,
): { ok: true; campaign: CampaignSpan[]; dispositions: ReviewedDisposition[] } | { ok: false; reason: string } {
  const campRaw = readJsonStrict(join(ctx.scanRoot, ".superman/ci/critical-campaign.json"));
  if (!campRaw.ok) return campRaw;
  const dispRaw = readJsonStrict(join(ctx.scanRoot, ".superman/ci/mutation-dispositions.json"));
  if (!dispRaw.ok) return dispRaw;
  try {
    const campaign = validateCriticalCampaign(campRaw.value);
    const dispositions = validateReviewedDispositions(dispRaw.value, (rel) => {
      const full = join(ctx.scanRoot, rel);
      return existsSync(full) ? readFileSync(full, "utf8") : undefined;
    });
    return { ok: true, campaign, dispositions };
  } catch (error) {
    return { ok: false, reason: (error as Error).message };
  }
}

function readOriginals(snapshotDir: string, files: readonly string[]): Map<string, string> | string {
  const originals = new Map<string, string>();
  for (const file of files) {
    const full = join(snapshotDir, file);
    if (!existsSync(full)) return `G6: missing source ${file}`;
    originals.set(file, readFileSync(full, "utf8"));
  }
  return originals;
}

function checkOriginalsRestored(snapshotDir: string, originals: Map<string, string>): string | undefined {
  for (const [file, original] of originals) {
    if (readFileSync(join(snapshotDir, file), "utf8") !== original) {
      return `G6: Stryker did not restore ${file}`;
    }
  }
  return undefined;
}

function requireRemainingBudget(
  ctx: StageMutationContext,
  budget: MutationBudgetTracker,
): { ok: true; remainingMs: number } | { ok: false; result: ReceiptResultInput } {
  const remainingMs = budget.remainingMs();
  if (remainingMs <= 0) {
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: "incomplete-report",
        reason: `G6: ${budget.lane} lane exceeded aggregate mutation deadline before spawn (${budget.elapsedMs()} ms)`,
        toolVersion: ctx.tools.stryker,
      },
    };
  }
  return { ok: true, remainingMs };
}

function readAndValidateStrykerReport(
  ctx: StageMutationContext,
  params: {
    snapshotDir: string;
    files: string[];
    selectors: string[];
    originals: Map<string, string>;
    excludedMutations: string[];
    campaign: CampaignSpan[];
    dispositions: ReviewedDisposition[];
    controls: MutationControls;
  },
): { ok: true; measurement: MutationMeasurement } | { ok: false; result: ReceiptResultInput } {
  const restoreErr = checkOriginalsRestored(params.snapshotDir, params.originals);
  if (restoreErr) {
    return { ok: false, result: { gate: "G6", status: "fail", kind: "incomplete-report", reason: restoreErr } };
  }
  const reportRes = readJsonStrict(join(params.snapshotDir, ".superman-ci", "mutation.json"));
  if (!reportRes.ok || !reportRes.value) {
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: "incomplete-report",
        reason: "G6: missing or malformed Stryker report",
      },
    };
  }
  const validated = validateStrykerReport({
    report: reportRes.value,
    projectRoot: realpathSync(params.snapshotDir),
    expectedFiles: params.files,
    originals: params.originals,
    expectedSelectors: params.selectors,
    pins: { stryker: ctx.tools.stryker ?? "10.1.1", typescript: ctx.tools.typescript ?? "5.9.3" },
    excludedMutations: params.excludedMutations,
    campaign: params.campaign,
    dispositions: params.dispositions,
    controls: params.controls,
  });
  if (!validated.ok) {
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: validated.kind,
        reason: validated.reason,
        toolVersion: ctx.tools.stryker,
      },
    };
  }
  return { ok: true, measurement: validated.measurement };
}

async function runSingleStrykerMeasurement(
  ctx: StageMutationContext,
  params: {
    snapshotDir: string;
    files: string[];
    selectors: string[];
    excludedMutations: string[];
    campaign: CampaignSpan[];
    dispositions: ReviewedDisposition[];
    controls: MutationControls;
    budget: MutationBudgetTracker;
    phase?: "baseRun" | "candidateRun";
    concurrency?: number;
  },
): Promise<{ ok: true; measurement: MutationMeasurement } | { ok: false; result: ReceiptResultInput }> {
  const originals = readOriginals(params.snapshotDir, params.files);
  if (typeof originals === "string") {
    return { ok: false, result: { gate: "G6", status: "fail", kind: "incomplete-report", reason: originals } };
  }
  const budgetRem = requireRemainingBudget(ctx, params.budget);
  if (!budgetRem.ok) return budgetRem;
  const cleanBegan = ctx.now().getTime();
  rmSync(join(params.snapshotDir, ".superman-ci", "mutation.json"), { force: true });
  params.budget.recordPhase("cleanup", ctx.now().getTime() - cleanBegan);
  const args = buildStrykerArgs({
    selectors: params.selectors,
    concurrency: params.concurrency ?? 3,
    allowRangeSelectors: true,
  });
  const began = ctx.now().getTime();
  const run = await runTool(
    params.snapshotDir,
    ["pnpm", "exec", ...args],
    { host: ctx.host, env: ctx.env, timeoutMs: ctx.timeoutMs },
    budgetRem.remainingMs,
  );
  if (params.phase) params.budget.recordPhase(params.phase, ctx.now().getTime() - began);
  if (run.error || run.status !== 0) {
    const msg = run.error?.message ?? (run.stderr.trim() || `exit ${String(run.status)}`);
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: "failed-command",
        reason: `G6: Stryker run failed: ${msg}`,
        toolVersion: ctx.tools.stryker,
      },
    };
  }
  return readAndValidateStrykerReport(ctx, { ...params, originals });
}

async function confirmMeasurementTimeouts(
  ctx: StageMutationContext,
  measurement: MutationMeasurement,
  params: {
    snapshotDir: string;
    excludedMutations: string[];
    campaign: CampaignSpan[];
    dispositions: ReviewedDisposition[];
    controls: MutationControls;
    healthyControls: boolean;
    budget: MutationBudgetTracker;
  },
): Promise<ReceiptResultInput | undefined> {
  try {
    const res = await confirmTimeouts({
      mutants: measurement.mutants,
      budget: params.budget,
      healthyControls: params.healthyControls,
      now: () => ctx.now().getTime(),
      replayMutant: async (range) => {
        const file = range.slice(0, range.indexOf(":"));
        const replayed = await runSingleStrykerMeasurement(ctx, {
          snapshotDir: params.snapshotDir,
          files: [file],
          selectors: [range],
          excludedMutations: params.excludedMutations,
          campaign: params.campaign,
          dispositions: params.dispositions,
          controls: params.controls,
          budget: params.budget,
          concurrency: 1,
        });
        if (!replayed.ok) {
          throw Object.assign(new Error(replayed.result.reason), { replayFailure: replayed.result });
        }
        return replayed.measurement;
      },
    });
    return res.ok
      ? undefined
      : { gate: "G6", status: "fail", kind: res.kind, reason: res.reason, toolVersion: ctx.tools.stryker };
  } catch (error) {
    const replayFailure = (error as { replayFailure?: ReceiptResultInput }).replayFailure;
    return (
      replayFailure ?? {
        gate: "G6",
        status: "fail",
        kind: "failed-command",
        reason: `G6: timeout replay failed: ${error instanceof Error ? error.message : String(error)}`,
        toolVersion: ctx.tools.stryker,
      }
    );
  }
}

async function runDryRunCount(
  ctx: StageMutationContext,
  selectors: string[],
  budget: MutationBudgetTracker,
): Promise<{ ok: true; mutantCount: number } | { ok: false; result: ReceiptResultInput }> {
  const budgetRem = requireRemainingBudget(ctx, budget);
  if (!budgetRem.ok) return budgetRem;
  const began = ctx.now().getTime();
  const dryArgs = buildStrykerArgs({ selectors, dryRunOnly: true, allowRangeSelectors: true });
  const dryRun = await runTool(
    ctx.scanRoot,
    ["pnpm", "exec", ...dryArgs],
    { host: ctx.host, env: ctx.env, timeoutMs: ctx.timeoutMs },
    budgetRem.remainingMs,
  );
  budget.recordPhase("dryRun", ctx.now().getTime() - began);
  if (dryRun.error || dryRun.status !== 0) {
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: "failed-command",
        reason: `G6: Stryker dry run failed: ${dryRun.error?.message ?? dryRun.stderr.trim()}`,
        toolVersion: ctx.tools.stryker,
      },
    };
  }
  const counted = /Instrumented (\d+) source file\(s\) with (\d+) mutant\(s\)/u.exec(dryRun.stdout);
  if (!counted) {
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: "incomplete-report",
        reason: "G6: Stryker dry run omitted instrumented mutant count",
        toolVersion: ctx.tools.stryker,
      },
    };
  }
  return { ok: true, mutantCount: Number(counted[2]) };
}

function evaluateFaultControls(
  ctx: StageMutationContext,
  params: {
    faultControlsTriggered: boolean;
    campaign: readonly CampaignSpan[];
    dryRunMutants: number;
    budget: MutationBudgetTracker;
  },
): { ok: true; controls: MutationControls; healthyControls: boolean } | { ok: false; result: ReceiptResultInput } {
  const began = ctx.now().getTime();
  const candidateSet = new Set(ctx.candidateFiles);
  const missingCampaign = params.campaign
    .map((span) => span.file)
    .filter((file) => !candidateSet.has(file) || !existsSync(join(ctx.scanRoot, file)));
  const discoveryPassed = params.dryRunMutants > 0;
  const activationPassed = missingCampaign.length === 0;
  params.budget.recordPhase("controls", ctx.now().getTime() - began);
  if (params.faultControlsTriggered && params.campaign.length > 0) {
    if (!discoveryPassed) {
      return {
        ok: false,
        result: {
          gate: "G6",
          status: "fail",
          kind: "incomplete-report",
          reason: "G6: bounded fault controls failed: dry run instrumented 0 mutants",
          toolVersion: ctx.tools.stryker,
        },
      };
    }
    if (!activationPassed) {
      const missing = [...new Set(missingCampaign)].sort().join(", ");
      return {
        ok: false,
        result: {
          gate: "G6",
          status: "fail",
          kind: "incomplete-report",
          reason: `G6: bounded fault controls failed: missing campaign file(s): ${missing}`,
          toolVersion: ctx.tools.stryker,
        },
      };
    }
  }
  const healthyControls = discoveryPassed && activationPassed;
  return {
    ok: true,
    controls: { discoveryPassed, activationPassed, attributionPassed: healthyControls },
    healthyControls,
  };
}

function checkBudgetRouting(
  ctx: StageMutationContext,
  lane: MutationLaneKind,
  mutantCount: number,
): ReceiptResultInput | undefined {
  const fastBudget = ctx.mutationPolicy.budget;
  if (lane !== "normal" || fastBudget === undefined || mutantCount <= fastBudget) return undefined;
  if (ctx.stage === "ci") {
    return {
      gate: "G6",
      status: "deferred",
      kind: "slow-lane-required",
      reason: `slow lane: g6-slow carries the verdict (${mutantCount} > ${fastBudget})`,
      toolVersion: ctx.tools.stryker,
    };
  }
  return {
    gate: "G6",
    status: "fail",
    kind: "slow-lane-required",
    reason: `G6: slow lane required (${mutantCount} mutants exceed budget ${fastBudget})`,
    toolVersion: ctx.tools.stryker,
  };
}

function parsePriorFailures(rawPrior: string | undefined): PriorFailureRecord[] | undefined {
  if (!rawPrior) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPrior);
  } catch {
    // Malformed JSON leaves parsed undefined.
  }
  return Array.isArray(parsed) ? (parsed as PriorFailureRecord[]) : undefined;
}

function validateSlowLaneIfNeeded(
  ctx: StageMutationContext,
  lane: MutationLaneKind,
  mutantCount: number,
): ReceiptResultInput | undefined {
  if (lane !== "slow") return undefined;
  const priorFailures = parsePriorFailures(ctx.env.SUPERMAN_PRIOR_FAILURES);
  if (!priorFailures) {
    return { gate: "G6", status: "fail", kind: "policy-refusal", reason: "G6: malformed SUPERMAN_PRIOR_FAILURES" };
  }
  const detail = nonEmptyText(ctx.env.SUPERMAN_SLOW_REASON);
  const fastBudget = ctx.mutationPolicy.budget;
  if (!detail && mutantCount <= (fastBudget ?? Number.NEGATIVE_INFINITY)) {
    return checkDeclaredNa(ctx, `slow lane not required (${mutantCount} <= ${fastBudget})`);
  }
  const justification =
    mutantCount > (fastBudget ?? Number.POSITIVE_INFINITY)
      ? ({ kind: "mutant-budget-exceeded", mutants: mutantCount, budget: fastBudget as number } as const)
      : detail
        ? ({ kind: "normal-budget-exhausted", detail } as const)
        : undefined;
  const originatingHbm = {
    headSha: nonEmptyText(ctx.env.SUPERMAN_ORIGINATING_HEAD_SHA) ?? ctx.headSha,
    baseSha: nonEmptyText(ctx.env.SUPERMAN_ORIGINATING_BASE_SHA) ?? ctx.baseSha,
    mergeSha: nonEmptyText(ctx.env.SUPERMAN_ORIGINATING_MERGE_SHA) ?? ctx.testedMergeSha,
  };
  const currentHbm = { headSha: ctx.headSha, baseSha: ctx.baseSha, mergeSha: ctx.testedMergeSha };
  const entry = evaluateSlowLaneEntry({ originatingHbm, currentHbm, justification, priorFailures });
  return entry.ok ? undefined : { gate: "G6", status: "fail", kind: entry.kind, reason: entry.reason };
}

async function buildScopeContext(ctx: StageMutationContext, lane: MutationLaneKind) {
  const inScopeBase = ctx.baseFiles.filter((f) => matchesAny(ctx.mutationPolicy.scope, f));
  const inScopeCand = ctx.candidateFiles.filter((f) => matchesAny(ctx.mutationPolicy.scope, f));
  const addedLinesByFile: Record<string, number[]> = {};
  const sourceByFile: Record<string, string> = {};
  for (const file of inScopeCand) {
    if (ctx.changedFiles.includes(file)) {
      const diff = await ctx.readUnifiedDiff(file);
      if (diff) addedLinesByFile[file] = [...parseAddedLinesFromUnifiedDiff(diff)];
      const full = join(ctx.scanRoot, file);
      if (existsSync(full)) sourceByFile[file] = readFileSync(full, "utf8");
    }
  }
  return selectRiskAffectedMutationScope({
    baseFiles: inScopeBase,
    candidateFiles: inScopeCand,
    changedPaths: [...ctx.changedFiles],
    lane,
    criticalModules: ctx.mutationPolicy.critical.map((c) => ({ module: c.module, case: c.case })),
    addedLinesByFile,
    sourceByFile,
  });
}

type ScopeMeasurementParams = {
  existingFiles: string[];
  existingSelectors: string[];
  newFiles: string[];
  excludedMutations: string[];
  campaign: CampaignSpan[];
  dispositions: ReviewedDisposition[];
  controls: MutationControls;
  healthyControls: boolean;
  budget: MutationBudgetTracker;
  lane: MutationLaneKind;
  compareBaseSha: string;
};

async function measureAndConfirm(
  ctx: StageMutationContext,
  params: ScopeMeasurementParams,
  files: string[],
  selectors: string[],
): Promise<{ ok: true; measurement: MutationMeasurement } | { ok: false; result: ReceiptResultInput }> {
  const res = await runSingleStrykerMeasurement(ctx, {
    snapshotDir: ctx.scanRoot,
    files,
    selectors,
    excludedMutations: params.excludedMutations,
    campaign: params.campaign,
    dispositions: params.dispositions,
    controls: params.controls,
    budget: params.budget,
    phase: "candidateRun",
  });
  if (!res.ok) return res;
  const timeoutErr = await confirmMeasurementTimeouts(ctx, res.measurement, {
    snapshotDir: ctx.scanRoot,
    excludedMutations: params.excludedMutations,
    campaign: params.campaign,
    dispositions: params.dispositions,
    controls: params.controls,
    healthyControls: params.healthyControls,
    budget: params.budget,
  });
  if (timeoutErr) return { ok: false, result: timeoutErr };
  return res;
}

async function measureBaseExistingFiles(
  ctx: StageMutationContext,
  params: ScopeMeasurementParams,
): Promise<{ ok: true; measurement?: MutationMeasurement } | { ok: false; result: ReceiptResultInput }> {
  if (params.compareBaseSha === ctx.evaluatedSha || !ctx.materializeBaseSnapshot) {
    return { ok: true, measurement: undefined };
  }
  const baseSnap = await ctx.materializeBaseSnapshot(params.existingFiles, params.compareBaseSha);
  if (!baseSnap) {
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: "incomplete-report",
        reason: "G6: failed to materialize base snapshot for mutation comparison",
        toolVersion: ctx.tools.stryker,
      },
    };
  }
  const baseRes = await runSingleStrykerMeasurement(ctx, {
    snapshotDir: baseSnap,
    files: params.existingFiles,
    selectors: params.existingFiles,
    excludedMutations: params.excludedMutations,
    campaign: [],
    dispositions: [],
    controls: params.controls,
    budget: params.budget,
    phase: "baseRun",
  });
  if (!baseRes.ok) return baseRes;
  const timeoutErr = await confirmMeasurementTimeouts(ctx, baseRes.measurement, {
    snapshotDir: baseSnap,
    excludedMutations: params.excludedMutations,
    campaign: [],
    dispositions: [],
    controls: params.controls,
    healthyControls: params.healthyControls,
    budget: params.budget,
  });
  if (timeoutErr) return { ok: false, result: timeoutErr };
  return { ok: true, measurement: baseRes.measurement };
}

async function measureExistingFiles(
  ctx: StageMutationContext,
  params: ScopeMeasurementParams,
): Promise<{ ok: true; measurement?: MutationMeasurement } | { ok: false; result: ReceiptResultInput }> {
  if (params.existingFiles.length === 0) return { ok: true, measurement: undefined };
  const candSelectors = params.compareBaseSha !== ctx.evaluatedSha ? params.existingFiles : params.existingSelectors;
  const candRes = await measureAndConfirm(ctx, params, params.existingFiles, candSelectors);
  if (!candRes.ok) return candRes;
  const baseRes = await measureBaseExistingFiles(ctx, params);
  if (!baseRes.ok) return baseRes;
  const cmp = evaluateMutationComparison({ base: baseRes.measurement, candidate: candRes.measurement });
  if (cmp.status === "fail") return { ok: false, result: { ...cmp, toolVersion: ctx.tools.stryker } };
  return { ok: true, measurement: candRes.measurement };
}

async function measureNewFiles(
  ctx: StageMutationContext,
  params: ScopeMeasurementParams,
): Promise<{ ok: true; measurement?: MutationMeasurement } | { ok: false; result: ReceiptResultInput }> {
  if (params.newFiles.length === 0) return { ok: true, measurement: undefined };
  const newRes = await measureAndConfirm(ctx, params, params.newFiles, params.newFiles);
  if (!newRes.ok) return newRes;
  const newCmp = evaluateMutationComparison({ candidate: newRes.measurement, requireAllKilled: true });
  if (newCmp.status === "fail") return { ok: false, result: { ...newCmp, toolVersion: ctx.tools.stryker } };
  return { ok: true, measurement: newRes.measurement };
}

function combineMeasurements(
  existing: MutationMeasurement | undefined,
  added: MutationMeasurement | undefined,
): CombinedMutationSummary {
  if (!existing) return added as MutationMeasurement;
  if (!added) return existing;
  const counts = { ...existing.counts };
  for (const key of Object.keys(counts) as (keyof MutationMeasurement["counts"])[]) {
    counts[key] += added.counts[key];
  }
  const totalMutants = existing.totalMutants + added.totalMutants;
  return {
    files: [...existing.files, ...added.files],
    counts,
    totalMutants,
    mutationScore: totalMutants > 0 ? (100 * counts.Killed) / totalMutants : 100,
  };
}

async function checkBroadFloor(
  ctx: StageMutationContext,
  lane: MutationLaneKind,
  primary: CombinedMutationSummary,
  compareBaseSha: string,
): Promise<ReceiptResultInput | undefined> {
  if (lane !== "broad" || !ctx.baseBroadProfile) return undefined;
  const basePaths = new Set<string>([
    ...Object.keys(ctx.baseBroadProfile.files),
    ...ctx.baseBroadProfile.dispositions.flatMap((disp) => disp.assumptions.map((a) => a.path)),
  ]);
  const baseBlobs = new Map<string, Buffer>();
  for (const rel of basePaths) {
    const content = await ctx.readGitBlob(compareBaseSha, rel);
    if (content !== undefined) baseBlobs.set(rel, Buffer.from(content, "utf8"));
  }
  const candFiles: Record<string, string> = {};
  for (const rel of primary.files) {
    candFiles[rel] = sha256Hex(readFileSync(join(ctx.scanRoot, rel)));
  }
  const check = evaluateBroadFloor({
    acceptedBroad: ctx.baseBroadProfile,
    baseReadFile: (p) => baseBlobs.get(p),
    candidate: {
      ...ctx.baseBroadProfile,
      evaluatedSha: ctx.evaluatedSha,
      files: candFiles,
      sourceDigest: computeSourceDigest(candFiles),
      dispositions: [],
      mutationScore: primary.mutationScore,
      counts: { ...primary.counts, totalMutants: primary.totalMutants },
    },
    candidateReadFile: (p) => readFileSync(join(ctx.scanRoot, p)),
  });
  return check.ok ? undefined : { gate: "G6", status: "fail", kind: "policy-refusal", reason: check.errors.join("; ") };
}

async function executeAndCompareScope(
  ctx: StageMutationContext,
  params: ScopeMeasurementParams,
): Promise<{ ok: true; score: number; totalMutants: number } | { ok: false; result: ReceiptResultInput }> {
  const existingRes = await measureExistingFiles(ctx, params);
  if (!existingRes.ok) return existingRes;
  const newRes = await measureNewFiles(ctx, params);
  if (!newRes.ok) return newRes;
  const combined = combineMeasurements(existingRes.measurement, newRes.measurement);
  const repBegan = ctx.now().getTime();
  const broadErr = await checkBroadFloor(ctx, params.lane, combined, params.compareBaseSha);
  params.budget.recordPhase("reporting", ctx.now().getTime() - repBegan);
  if (broadErr) return { ok: false, result: broadErr };
  return { ok: true, score: combined.mutationScore, totalMutants: combined.totalMutants };
}

function loadStrykerPolicyInputs(
  ctx: StageMutationContext,
):
  | { ok: true; excludedMutations: string[]; campaign: CampaignSpan[]; dispositions: ReviewedDisposition[] }
  | { ok: false; result: ReceiptResultInput } {
  const cfgRaw = readJsonStrict(join(ctx.scanRoot, "stryker.config.json"));
  if (!cfgRaw.ok) {
    return { ok: false, result: { gate: "G6", status: "fail", kind: "policy-refusal", reason: cfgRaw.reason } };
  }
  const cfgCheck = validateStrykerConfig(cfgRaw.value);
  if (!cfgCheck.ok) {
    return { ok: false, result: { gate: "G6", status: "fail", kind: "policy-refusal", reason: cfgCheck.reason } };
  }
  const campDisp = loadCampaignAndDispositions(ctx);
  if (!campDisp.ok) {
    return { ok: false, result: { gate: "G6", status: "fail", kind: "policy-refusal", reason: campDisp.reason } };
  }
  return {
    ok: true,
    excludedMutations: cfgCheck.excludedMutations,
    campaign: campDisp.campaign,
    dispositions: campDisp.dispositions,
  };
}

function buildG6SuccessOutcome(
  ctx: StageMutationContext,
  data: {
    lane: MutationLaneKind;
    existingFiles: string[];
    existingSelectors: string[];
    newFiles: string[];
    broadened: boolean;
    broadenedReasons: string[];
    score: number;
    totalMutants: number;
    dryRunMutants: number;
    faultControlsTriggered: boolean;
    controls: MutationControls;
    wallMs: number;
    phases: Record<string, number>;
    performanceDebt?: Record<string, unknown>;
    broadAudit?: Record<string, unknown>;
  },
): StageMutationOutcome {
  return {
    result: {
      gate: "G6",
      status: "pass",
      toolVersion: ctx.tools.stryker,
      score: data.score,
      metrics: { mutants: data.totalMutants, dryRunMutants: data.dryRunMutants },
    },
    quality: {
      lane: data.lane,
      existingFiles: data.existingFiles,
      existingSelectors: data.existingSelectors,
      newFiles: data.newFiles,
      broadened: data.broadened,
      broadenedReasons: data.broadenedReasons,
      score: data.score,
      totalMutants: data.totalMutants,
      faultControlsTriggered: data.faultControlsTriggered,
      controls: data.controls,
      wallMs: data.wallMs,
      phases: data.phases,
      ...(data.performanceDebt ? { performanceDebt: data.performanceDebt } : {}),
    },
    broadAudit: data.broadAudit,
  };
}

type MeasuredLanePrep = {
  lane: MutationLaneKind;
  budget: MutationBudgetTracker;
  startupBegan: number;
  excludedMutations: string[];
  campaign: CampaignSpan[];
  dispositions: ReviewedDisposition[];
  faultControlsTriggered: boolean;
  compareBaseSha: string;
  broadAudit?: Record<string, unknown>;
};

async function finalizeMeasuredLane(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  scopePlan: Awaited<ReturnType<typeof buildScopeContext>>,
  dryRunMutants: number,
): Promise<StageMutationOutcome> {
  const ctrlRes = evaluateFaultControls(ctx, {
    faultControlsTriggered: prep.faultControlsTriggered,
    campaign: prep.campaign,
    dryRunMutants,
    budget: prep.budget,
  });
  if (!ctrlRes.ok) return { result: ctrlRes.result, broadAudit: prep.broadAudit };
  const measured = await executeAndCompareScope(ctx, {
    existingFiles: scopePlan.existingFiles,
    existingSelectors: scopePlan.selectors,
    newFiles: scopePlan.newFiles,
    excludedMutations: prep.excludedMutations,
    campaign: prep.campaign,
    dispositions: prep.dispositions,
    controls: ctrlRes.controls,
    healthyControls: ctrlRes.healthyControls,
    budget: prep.budget,
    lane: prep.lane,
    compareBaseSha: prep.compareBaseSha,
  });
  if (!measured.ok) return { result: measured.result, broadAudit: prep.broadAudit };
  const budgetStatus = prep.budget.checkStatus();
  if (!budgetStatus.ok) {
    return {
      result: { gate: "G6", status: "fail", kind: budgetStatus.kind, reason: budgetStatus.reason },
      broadAudit: prep.broadAudit,
    };
  }
  return buildG6SuccessOutcome(ctx, {
    lane: prep.lane,
    existingFiles: scopePlan.existingFiles,
    existingSelectors: scopePlan.selectors,
    newFiles: scopePlan.newFiles,
    broadened: scopePlan.broadened,
    broadenedReasons: scopePlan.broadenedReasons,
    score: measured.score,
    totalMutants: measured.totalMutants,
    dryRunMutants,
    faultControlsTriggered: prep.faultControlsTriggered,
    controls: ctrlRes.controls,
    wallMs: budgetStatus.elapsedMs,
    phases: budgetStatus.phases,
    performanceDebt: budgetStatus.performanceDebt,
    broadAudit: prep.broadAudit,
  });
}

async function runMeasuredLane(ctx: StageMutationContext, prep: MeasuredLanePrep): Promise<StageMutationOutcome> {
  const scopePlan = await buildScopeContext(ctx, prep.lane);
  prep.budget.recordPhase("startup", ctx.now().getTime() - prep.startupBegan);
  const allSelectors = [...scopePlan.selectors, ...scopePlan.newFiles];
  if (allSelectors.length === 0) {
    return {
      result: checkDeclaredNa(ctx, "no risk-affected product mutation scope; critical cases executed fresh"),
      broadAudit: prep.broadAudit,
    };
  }
  const dryRes = await runDryRunCount(ctx, allSelectors, prep.budget);
  if (!dryRes.ok) return { result: dryRes.result, broadAudit: prep.broadAudit };
  const slowOutcome = validateSlowLaneIfNeeded(ctx, prep.lane, dryRes.mutantCount);
  if (slowOutcome) return { result: slowOutcome, broadAudit: prep.broadAudit };
  const routing = checkBudgetRouting(ctx, prep.lane, dryRes.mutantCount);
  if (routing) {
    const snap = prep.budget.checkStatus();
    return {
      result: routing,
      quality: {
        lane: prep.lane,
        mutantCount: dryRes.mutantCount,
        existingFiles: scopePlan.existingFiles,
        existingSelectors: scopePlan.selectors,
        newFiles: scopePlan.newFiles,
        wallMs: snap.elapsedMs,
        phases: snap.phases,
      },
      broadAudit: prep.broadAudit,
    };
  }
  return finalizeMeasuredLane(ctx, prep, scopePlan, dryRes.mutantCount);
}

/** Runs the full G6 mutation gate pipeline (fresh criticals, scope, dry-run, fault controls, real Stryker, comparison). */
export async function executeStageG6(ctx: StageMutationContext): Promise<StageMutationOutcome> {
  const lane: MutationLaneKind =
    ctx.stage === "nightly" || ctx.broadAudit ? "broad" : ctx.mutationLane === "slow" ? "slow" : "normal";
  const budget = createMutationBudgetTracker(lane, () => ctx.now().getTime());
  const critBegan = ctx.now().getTime();
  const criticalRes = await executeFreshCriticalCases({
    root: ctx.scanRoot,
    cases: ctx.mutationPolicy.critical,
    host: ctx.host,
    env: ctx.env,
  });
  budget.recordPhase("controls", ctx.now().getTime() - critBegan);
  if (!criticalRes.ok) {
    return { result: { gate: "G6", status: "fail", kind: criticalRes.kind, reason: criticalRes.reason } };
  }
  const startupBegan = ctx.now().getTime();
  const faultControlsTriggered = shouldRerunFaultControls([...ctx.changedFiles], ctx.mutationPolicy.critical);
  let broadAudit: Record<string, unknown> | undefined;
  let compareBaseSha = ctx.baseSha;
  if (ctx.stage === "nightly") {
    const nightlyRes = await evaluateNightlyBroad(ctx);
    if (!nightlyRes.ok) return { result: nightlyRes.result, broadAudit: nightlyRes.broadAudit };
    broadAudit = nightlyRes.broadAudit;
    if (nightlyRes.skip) return { result: nightlyRes.skip, broadAudit };
    compareBaseSha = nightlyRes.compareBaseSha ?? ctx.baseSha;
  }
  const loaded = loadStrykerPolicyInputs(ctx);
  if (!loaded.ok) return { result: loaded.result, broadAudit };
  return runMeasuredLane(ctx, {
    ...loaded,
    lane,
    budget,
    startupBegan,
    faultControlsTriggered,
    compareBaseSha,
    broadAudit,
  });
}
