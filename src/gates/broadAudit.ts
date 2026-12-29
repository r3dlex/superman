import { nonEmptyText } from "../core/json.ts";

export const MS_PER_DAY = 86_400_000;
const WEEKLY_AUDIT_CADENCE_DAYS = 7;
const SOURCE_MERGE_STOP_DAYS = 14;
const TRIAGE_WORKING_DAYS = 2;
const DEFAULT_NORMAL_P95_TARGET_MS = 15_000;
const DEFAULT_SLOW_LANE_RATE_THRESHOLD = 0.1;
const DEFAULT_INFRA_FAILURE_RATE_THRESHOLD = 0.05;
const DEFAULT_ROI_MIN_SAMPLE_SIZE = 5;

const DEFAULT_BROAD_PROFILE = "broad";

function daysToMs(days: number): number {
  return days * MS_PER_DAY;
}

export type LastAcceptedBroadAudit = {
  sha: string;
  completedAt: string;
  qualityInputsHash: string;
};

export type BroadAuditApplicabilityInput = {
  now: Date;
  activatedAt: string;
  lastAccepted?: LastAcceptedBroadAudit;
  currentMainSha: string;
  currentQualityInputsHash: string;
  releaseRevision?: string;
  measurementModelChanged?: boolean;
  firstAudit?: boolean;
};

type BroadAuditApplicabilityMode = "daily-skip" | "first-audit" | "weekly" | "release" | "measurement-model-changed";

export type BroadAuditApplicabilityResult = {
  required: boolean;
  mode: BroadAuditApplicabilityMode;
  profile: string;
  initialization: boolean;
  targetSha: string;
  compareBaseSha: string | undefined;
  requiredQualityInputsHash: string;
  ageDays: number;
  reason: string;
};

type BroadAuditAttemptStatus = "accepted" | "failed" | "partial" | "incomplete" | "unrelated";

export type BroadAuditAttempt = {
  id: string;
  sha: string;
  completedAt: string;
  status: BroadAuditAttemptStatus;
  profile: string;
  qualityInputsHash: string;
};

type BroadAuditFindingKind = "noncritical-regression" | "incomplete-audit" | "missed-audit" | "critical";
type BroadAuditFindingSeverity = "noncritical" | "critical";
type BroadAuditFindingStatus = "open" | "triaged" | "resolved";

export type BroadAuditFinding = {
  id: string;
  kind: BroadAuditFindingKind;
  severity: BroadAuditFindingSeverity;
  status: BroadAuditFindingStatus;
  owner?: string;
  openedAt: string;
  triagedAt?: string;
  resolvedAt?: string;
  confirmed?: boolean;
  contracts?: string[];
};

type TriageFindingIssue = {
  id: string;
  kind: BroadAuditFindingKind;
  owner?: string;
  openedAt: string;
  dueAt: string;
};

type OwnershipFindingIssue = {
  id: string;
  owner?: string;
  reason: string;
};

export type BroadAuditClockInput = {
  now: Date;
  activatedAt: string;
  approvers: readonly string[];
  attempts: readonly BroadAuditAttempt[];
  findings: readonly BroadAuditFinding[];
  expectedProfile?: string;
  expectedQualityInputsHash?: string;
  targetIsDocsOnly?: boolean;
  affectedContracts?: readonly string[];
};

export type BroadAuditClockResult = {
  now: string;
  activatedAt: string;
  lastAcceptedAt: string | undefined;
  lastAcceptedSha: string | undefined;
  ageDays: number;
  firstAuditPending: boolean;
  firstAuditOverdue: boolean;
  weeklyOverdue: boolean;
  sourceMergeBlocked: boolean;
  docsExempt: boolean;
  criticalFindingsBlocking: boolean;
  blocked: boolean;
  recovered: boolean;
  attemptHistory: readonly BroadAuditAttempt[];
  nonResettingAttemptIds: readonly string[];
  invalidOwnershipFindings: readonly OwnershipFindingIssue[];
  overdueTriageFindings: readonly TriageFindingIssue[];
  unresolvedCriticalFindings: readonly string[];
  blockingCriticalFindings: readonly string[];
  reasons: readonly string[];
};

type MutationRoiCohort = "preparation" | "product-pilot";
type MutationRoiLane = "normal" | "slow" | "broad";
type MutationRoiOutcome = "pass" | "fail" | "n/a" | "deferred" | "infra-fail";
type MutationWarmth = "cold" | "warm";

type MutationCostPhases = {
  startupMs: number;
  dryRunMs: number;
  executionMs: number;
  controlsMs: number;
  replayMs: number;
  reportingMs: number;
  cleanupMs: number;
};

type MutationCostSignals = {
  uniqueGaps: number;
  assertionsRetained: number;
  criticalRegressionsCaught: number;
  discoveryFailures: number;
  equivalentCount: number;
  confirmedTemporalCount: number;
  infraFailures: number;
};

export type MutationCostRecordInput = {
  cohort: MutationRoiCohort;
  prId: string;
  lane: MutationRoiLane;
  outcome: MutationRoiOutcome;
  wallMs: number;
  workerMs: number;
  phases: MutationCostPhases;
  retries: number;
  coldOrWarm: MutationWarmth;
  queueWaitMs: number;
  humanWaitMs: number;
  humanReviewMinutes: number;
  signals: MutationCostSignals;
  normalizedLoad?: number;
  timedOut?: boolean;
};

export type MutationCostRecord = MutationCostRecordInput & {
  phaseSumMs: number;
  startupDryRunFraction: number;
  timedOut: boolean;
};

type LatencySummary = {
  p95Ms: number | undefined;
  p99Ms: number | undefined;
  sampleSize: number;
  calibrated: boolean;
  highLoadP99Ms: number | undefined;
  highLoadSampleSize: number;
  highLoadCalibrated: boolean;
  missingLoadCount: number;
  timedOutCount: number;
};

type BroadAuditMarginalValue =
  | "unmeasured"
  | {
      acceptedAudits: number;
      uniqueGaps: number;
      assertionsRetained: number;
      criticalRegressionsCaught: number;
      totalWallMs: number;
      totalWorkerMs: number;
      totalHumanReviewMinutes: number;
    };

type MutationRoiReviewTriggers = {
  normalP95Exceeded: boolean;
  slowLaneIncidenceExceeded: boolean;
  infraFailureIncidenceExceeded: boolean;
  reviewTriggered: boolean;
  reasons: readonly string[];
};

type MutationPilotSummary = {
  activationDate?: string;
  totalAttempts: number;
  mutationBearingAttemptCount: number;
  mutationBearingPrCount: number;
  excludedNaPrCount: number;
  slowLanePrCount: number;
  slowLanePrRate: number;
  infraFailurePrCount: number;
  infraFailurePrRate: number;
  normalLaneLatency: LatencySummary;
  allPrLatency: LatencySummary;
  coldAttempts: number;
  warmAttempts: number;
  costs: {
    totalWallMs: number;
    totalWorkerMs: number;
    totalQueueWaitMs: number;
    totalExecutionMs: number;
    totalHumanWaitMs: number;
    totalHumanReviewMinutes: number;
    totalRetries: number;
    averageStartupDryRunFraction: number;
  };
  signals: MutationCostSignals;
  broadAuditMarginalValue: BroadAuditMarginalValue;
  reviewTriggers: MutationRoiReviewTriggers;
};

export type MutationRoiOptions = {
  activationDate?: string;
  normalP95TargetMs?: number;
  slowLaneRateThreshold?: number;
  infraFailureRateThreshold?: number;
  minSampleSize?: number;
};

export type MutationRoiSummary = {
  preparationCount: number;
  pilotSummary: MutationPilotSummary;
};

function parseDateMs(value: Date, label: string): number {
  const ms = value.getTime();
  if (Number.isNaN(ms)) {
    throw new RangeError(`${label} must be a valid Date`);
  }
  return ms;
}

function parseIsoMs(value: string, label: string): number {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new RangeError(`${label} must be a valid timestamp`);
  }
  return ms;
}

function requireText(value: string, label: string): string {
  const text = nonEmptyText(value);
  if (!text) {
    throw new RangeError(`${label} must be a non-empty string`);
  }
  return text;
}

export function addWorkingDays(start: Date | string, workingDays: number): Date {
  const startMs = typeof start === "string" ? parseIsoMs(start, "start") : parseDateMs(start, "start");
  if (!Number.isInteger(workingDays) || workingDays < 0) {
    throw new RangeError("workingDays must be a non-negative integer");
  }
  const cursor = new Date(startMs);
  if (workingDays === 0) return cursor;
  let day = cursor.getUTCDay();
  let calendarDays = workingDays;
  if (day === 6) {
    day = 0;
    calendarDays += 1;
  }
  const weekends = Math.floor((day + workingDays - 1) / 5);
  cursor.setUTCDate(cursor.getUTCDate() + calendarDays + weekends * 2);
  return cursor;
}

function evaluateReleaseApplicability(
  input: BroadAuditApplicabilityInput,
  releaseRevision: string,
  ageDays: number,
): BroadAuditApplicabilityResult {
  const last = input.lastAccepted;
  const modelChanged = Boolean(input.measurementModelChanged);
  const exactMatch =
    last !== undefined &&
    !modelChanged &&
    last.sha === releaseRevision &&
    last.qualityInputsHash === input.currentQualityInputsHash;
  if (exactMatch) {
    return {
      required: false,
      mode: "release",
      profile: DEFAULT_BROAD_PROFILE,
      initialization: false,
      targetSha: releaseRevision,
      compareBaseSha: last.sha,
      requiredQualityInputsHash: input.currentQualityInputsHash,
      ageDays,
      reason: "exact accepted broad audit already binds release revision and current quality inputs",
    };
  }
  const initialization = last === undefined || modelChanged;
  return {
    required: true,
    mode: "release",
    profile: DEFAULT_BROAD_PROFILE,
    initialization,
    targetSha: releaseRevision,
    compareBaseSha: initialization ? undefined : last.sha,
    requiredQualityInputsHash: input.currentQualityInputsHash,
    ageDays,
    reason: "release requires a complete accepted broad audit bound to exact release revision and current inputs",
  };
}

function evaluateCadenceApplicability(
  input: BroadAuditApplicabilityInput,
  ageMs: number,
): BroadAuditApplicabilityResult {
  const ageDays = ageMs / MS_PER_DAY;
  const last = input.lastAccepted;
  const dueByCadence = ageMs >= daysToMs(WEEKLY_AUDIT_CADENCE_DAYS);
  if (!last && (dueByCadence || input.firstAudit)) {
    return {
      required: true,
      mode: "first-audit",
      profile: DEFAULT_BROAD_PROFILE,
      initialization: true,
      targetSha: input.currentMainSha,
      compareBaseSha: undefined,
      requiredQualityInputsHash: input.currentQualityInputsHash,
      ageDays,
      reason: "first broad audit due; initializes broad profile without prior baseline",
    };
  }
  if (last && dueByCadence) {
    return {
      required: true,
      mode: "weekly",
      profile: DEFAULT_BROAD_PROFILE,
      initialization: false,
      targetSha: input.currentMainSha,
      compareBaseSha: last.sha,
      requiredQualityInputsHash: input.currentQualityInputsHash,
      ageDays,
      reason: "weekly broad audit due; compare current main against last accepted audited revision",
    };
  }
  return {
    required: false,
    mode: "daily-skip",
    profile: DEFAULT_BROAD_PROFILE,
    initialization: false,
    targetSha: input.currentMainSha,
    compareBaseSha: last?.sha,
    requiredQualityInputsHash: input.currentQualityInputsHash,
    ageDays,
    reason: "ordinary daily nightly run within 7-day cadence does not require a daily broad audit",
  };
}

export function evaluateBroadAuditApplicability(input: BroadAuditApplicabilityInput): BroadAuditApplicabilityResult {
  const nowMs = parseDateMs(input.now, "now");
  const activatedMs = parseIsoMs(input.activatedAt, "activatedAt");
  const currentMainSha = requireText(input.currentMainSha, "currentMainSha");
  const currentHash = requireText(input.currentQualityInputsHash, "currentQualityInputsHash");
  let referenceMs = activatedMs;
  if (input.lastAccepted) {
    const lastMs = parseIsoMs(input.lastAccepted.completedAt, "lastAccepted.completedAt");
    if (lastMs > nowMs) {
      throw new RangeError("lastAccepted.completedAt must not be in the future");
    }
    referenceMs = lastMs;
  }
  const ageMs = nowMs - referenceMs;
  const releaseRevision = nonEmptyText(input.releaseRevision);
  if (releaseRevision) {
    return evaluateReleaseApplicability(input, releaseRevision, ageMs / MS_PER_DAY);
  }
  if (input.measurementModelChanged) {
    return {
      required: true,
      mode: "measurement-model-changed",
      profile: DEFAULT_BROAD_PROFILE,
      initialization: true,
      targetSha: currentMainSha,
      compareBaseSha: undefined,
      requiredQualityInputsHash: currentHash,
      ageDays: ageMs / MS_PER_DAY,
      reason: "measurement model changed; fresh broad audit proof is required before reliance",
    };
  }
  return evaluateCadenceApplicability(input, ageMs);
}

type AttemptAnalysis = {
  lastAccepted: BroadAuditAttempt | undefined;
  lastAcceptedMs: number | undefined;
  lastAcceptedGapMs: number;
  hadPriorNonAccepted: boolean;
  nonResettingAttemptIds: string[];
};

function isQualifyingAttempt(
  attempt: BroadAuditAttempt,
  completedMs: number,
  expected: { profile: string; qualityInputsHash?: string; nowMs: number },
): boolean {
  if (attempt.status !== "accepted") return false;
  if (attempt.profile !== expected.profile) return false;
  if (expected.qualityInputsHash !== undefined && attempt.qualityInputsHash !== expected.qualityInputsHash) {
    return false;
  }
  return completedMs <= expected.nowMs;
}

function analyzeAttempts(
  attempts: readonly BroadAuditAttempt[],
  activatedMs: number,
  expected: { profile: string; qualityInputsHash?: string; nowMs: number },
): AttemptAnalysis {
  const qualifying: { attempt: BroadAuditAttempt; completedMs: number }[] = [];
  const nonQualifyingMs: number[] = [];
  const nonResettingAttemptIds: string[] = [];
  for (const attempt of attempts) {
    const completedMs = parseIsoMs(attempt.completedAt, `attempt ${attempt.id}.completedAt`);
    if (isQualifyingAttempt(attempt, completedMs, expected)) {
      qualifying.push({ attempt, completedMs });
    } else {
      nonResettingAttemptIds.push(attempt.id);
      nonQualifyingMs.push(completedMs);
    }
  }
  qualifying.sort((a, b) => a.completedMs - b.completedMs);
  const latest = qualifying[qualifying.length - 1];
  const previous = qualifying[qualifying.length - 2];
  const priorAnchorMs = previous ? previous.completedMs : activatedMs;
  const lastAcceptedGapMs = latest ? latest.completedMs - priorAnchorMs : 0;
  const hadPriorNonAccepted = latest !== undefined && nonQualifyingMs.some((ms) => ms <= latest.completedMs);
  return {
    lastAccepted: latest?.attempt,
    lastAcceptedMs: latest?.completedMs,
    lastAcceptedGapMs,
    hadPriorNonAccepted,
    nonResettingAttemptIds,
  };
}

function criticalFindingBlocksTarget(
  finding: BroadAuditFinding,
  target: { docsOnly: boolean; affectedContracts?: readonly string[] },
): boolean {
  if (target.docsOnly) return false;
  const contracts = finding.contracts;
  if (!contracts || contracts.length === 0 || contracts.includes("*")) return true;
  if (target.affectedContracts === undefined) return true;
  return target.affectedContracts.some((contract) => contracts.includes(contract));
}

type FindingAnalysis = {
  invalidOwnershipFindings: OwnershipFindingIssue[];
  overdueTriageFindings: TriageFindingIssue[];
  unresolvedCriticalFindings: string[];
  blockingCriticalFindings: string[];
};

function analyzeFindings(
  findings: readonly BroadAuditFinding[],
  context: {
    nowMs: number;
    approvers: readonly string[];
    docsOnly: boolean;
    affectedContracts?: readonly string[];
  },
): FindingAnalysis {
  const approverSet = new Set(context.approvers);
  const invalidOwnershipFindings: OwnershipFindingIssue[] = [];
  const overdueTriageFindings: TriageFindingIssue[] = [];
  const unresolvedCriticalFindings: string[] = [];
  const blockingCriticalFindings: string[] = [];
  for (const finding of findings) {
    const owner = nonEmptyText(finding.owner);
    if (!owner || !approverSet.has(owner)) {
      invalidOwnershipFindings.push({
        id: finding.id,
        owner: finding.owner,
        reason: "finding must name an owner in configured approvers",
      });
    }
    const dueDate = addWorkingDays(finding.openedAt, TRIAGE_WORKING_DAYS);
    if (finding.status === "open" && context.nowMs > dueDate.getTime()) {
      overdueTriageFindings.push({
        id: finding.id,
        kind: finding.kind,
        owner: finding.owner,
        openedAt: finding.openedAt,
        dueAt: dueDate.toISOString(),
      });
    }
    if (finding.severity === "critical" && finding.confirmed === true && finding.status !== "resolved") {
      unresolvedCriticalFindings.push(finding.id);
      if (criticalFindingBlocksTarget(finding, context)) {
        blockingCriticalFindings.push(finding.id);
      }
    }
  }
  return {
    invalidOwnershipFindings,
    overdueTriageFindings,
    unresolvedCriticalFindings,
    blockingCriticalFindings,
  };
}

function collectClockReasons(state: {
  sourceMergeBlocked: boolean;
  docsExempt: boolean;
  weeklyOverdue: boolean;
  blockingCriticalFindings: readonly string[];
  overdueTriageFindings: readonly TriageFindingIssue[];
  invalidOwnershipFindings: readonly OwnershipFindingIssue[];
}): string[] {
  const reasons: string[] = [];
  if (state.sourceMergeBlocked) {
    reasons.push(
      state.docsExempt
        ? "broad audit exceeded 14-calendar-day freshness window; source merges stopped while docs-only remediation stays allowed"
        : "broad audit exceeded 14-calendar-day freshness window; source merges blocked until fresh accepted audit",
    );
  } else if (state.weeklyOverdue) {
    reasons.push("broad audit exceeded 7-calendar-day weekly deadline");
  }
  if (state.blockingCriticalFindings.length > 0) {
    reasons.push(`confirmed unresolved critical findings block target: ${state.blockingCriticalFindings.join(", ")}`);
  }
  if (state.overdueTriageFindings.length > 0) {
    reasons.push(
      `findings missed 2-working-day triage deadline: ${state.overdueTriageFindings.map((f) => f.id).join(", ")}`,
    );
  }
  if (state.invalidOwnershipFindings.length > 0) {
    reasons.push(
      `findings lack valid approver ownership: ${state.invalidOwnershipFindings.map((f) => f.id).join(", ")}`,
    );
  }
  return reasons;
}

function isBlockedTarget(docsExempt: boolean, sourceMergeBlocked: boolean, findings: FindingAnalysis): boolean {
  if (docsExempt) return false;
  return (
    sourceMergeBlocked ||
    findings.blockingCriticalFindings.length > 0 ||
    findings.invalidOwnershipFindings.length > 0 ||
    findings.overdueTriageFindings.length > 0
  );
}

function isRecovered(attempts: AttemptAnalysis, sourceMergeBlocked: boolean, findings: FindingAnalysis): boolean {
  const hasViolations =
    findings.unresolvedCriticalFindings.length > 0 ||
    findings.invalidOwnershipFindings.length > 0 ||
    findings.overdueTriageFindings.length > 0;
  if (sourceMergeBlocked || hasViolations) return false;
  return attempts.hadPriorNonAccepted || attempts.lastAcceptedGapMs >= daysToMs(WEEKLY_AUDIT_CADENCE_DAYS);
}

export function evaluateBroadAuditClock(input: BroadAuditClockInput): BroadAuditClockResult {
  const nowMs = parseDateMs(input.now, "now");
  const activatedMs = parseIsoMs(input.activatedAt, "activatedAt");
  const docsExempt = Boolean(input.targetIsDocsOnly);
  const attempts = analyzeAttempts(input.attempts, activatedMs, {
    profile: input.expectedProfile ?? DEFAULT_BROAD_PROFILE,
    qualityInputsHash: input.expectedQualityInputsHash,
    nowMs,
  });
  const findings = analyzeFindings(input.findings, {
    nowMs,
    approvers: input.approvers,
    docsOnly: docsExempt,
    affectedContracts: input.affectedContracts,
  });
  const ageMs = nowMs - (attempts.lastAcceptedMs ?? activatedMs);
  const firstAuditPending = attempts.lastAccepted === undefined;
  const weeklyOverdue = ageMs >= daysToMs(WEEKLY_AUDIT_CADENCE_DAYS);
  const sourceMergeBlocked = ageMs >= daysToMs(SOURCE_MERGE_STOP_DAYS);
  const criticalFindingsBlocking = findings.blockingCriticalFindings.length > 0;
  return {
    now: new Date(nowMs).toISOString(),
    activatedAt: input.activatedAt,
    lastAcceptedAt: attempts.lastAccepted?.completedAt,
    lastAcceptedSha: attempts.lastAccepted?.sha,
    ageDays: ageMs / MS_PER_DAY,
    firstAuditPending,
    firstAuditOverdue: firstAuditPending && weeklyOverdue,
    weeklyOverdue,
    sourceMergeBlocked,
    docsExempt,
    criticalFindingsBlocking,
    blocked: isBlockedTarget(docsExempt, sourceMergeBlocked, findings),
    recovered: isRecovered(attempts, sourceMergeBlocked, findings),
    attemptHistory: [...input.attempts],
    nonResettingAttemptIds: attempts.nonResettingAttemptIds,
    invalidOwnershipFindings: findings.invalidOwnershipFindings,
    overdueTriageFindings: findings.overdueTriageFindings,
    unresolvedCriticalFindings: findings.unresolvedCriticalFindings,
    blockingCriticalFindings: findings.blockingCriticalFindings,
    reasons: collectClockReasons({
      sourceMergeBlocked,
      docsExempt,
      weeklyOverdue,
      blockingCriticalFindings: findings.blockingCriticalFindings,
      overdueTriageFindings: findings.overdueTriageFindings,
      invalidOwnershipFindings: findings.invalidOwnershipFindings,
    }),
  };
}

function assertNonNegativeFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative finite number`);
  }
}

function assertNonNegativeInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer`);
  }
}

function validatePhases(phases: MutationCostPhases): number {
  const entries: readonly [string, number][] = [
    ["startupMs", phases.startupMs],
    ["dryRunMs", phases.dryRunMs],
    ["executionMs", phases.executionMs],
    ["controlsMs", phases.controlsMs],
    ["replayMs", phases.replayMs],
    ["reportingMs", phases.reportingMs],
    ["cleanupMs", phases.cleanupMs],
  ];
  let sum = 0;
  for (const [name, value] of entries) {
    assertNonNegativeFinite(value, `phases.${name}`);
    sum += value;
  }
  return sum;
}

function validateSignals(signals: MutationCostSignals): void {
  const entries: readonly [string, number][] = [
    ["uniqueGaps", signals.uniqueGaps],
    ["assertionsRetained", signals.assertionsRetained],
    ["criticalRegressionsCaught", signals.criticalRegressionsCaught],
    ["discoveryFailures", signals.discoveryFailures],
    ["equivalentCount", signals.equivalentCount],
    ["confirmedTemporalCount", signals.confirmedTemporalCount],
    ["infraFailures", signals.infraFailures],
  ];
  for (const [name, value] of entries) {
    assertNonNegativeInt(value, `signals.${name}`);
  }
}

export function createMutationCostRecord(input: MutationCostRecordInput): MutationCostRecord {
  const prId = requireText(input.prId, "prId");
  assertNonNegativeFinite(input.wallMs, "wallMs");
  assertNonNegativeFinite(input.workerMs, "workerMs");
  assertNonNegativeFinite(input.queueWaitMs, "queueWaitMs");
  assertNonNegativeFinite(input.humanWaitMs, "humanWaitMs");
  assertNonNegativeFinite(input.humanReviewMinutes, "humanReviewMinutes");
  assertNonNegativeInt(input.retries, "retries");
  const phaseSumMs = validatePhases(input.phases);
  validateSignals(input.signals);
  if (phaseSumMs > input.wallMs) {
    throw new RangeError(`phase sum (${phaseSumMs} ms) exceeds wallMs (${input.wallMs} ms)`);
  }
  let normalizedLoad = input.normalizedLoad;
  if (normalizedLoad !== undefined) {
    assertNonNegativeFinite(normalizedLoad, "normalizedLoad");
    normalizedLoad = normalizedLoad === 0 ? 0 : normalizedLoad;
  }
  const timedOut = input.timedOut ?? false;
  if (typeof timedOut !== "boolean") {
    throw new RangeError("timedOut must be a boolean");
  }
  const startupDryRunFraction = input.wallMs > 0 ? (input.phases.startupMs + input.phases.dryRunMs) / input.wallMs : 0;
  return {
    ...input,
    prId,
    phases: { ...input.phases },
    signals: { ...input.signals },
    phaseSumMs,
    startupDryRunFraction,
    ...(normalizedLoad !== undefined ? { normalizedLoad } : {}),
    timedOut,
  };
}

function nearestRankPercentile(sorted: readonly number[], quantile: number): number | undefined {
  return sorted[Math.ceil(quantile * sorted.length) - 1];
}

function computeLatencySummary(records: readonly MutationCostRecord[], minSampleSize: number): LatencySummary {
  const sorted = records.map((record) => record.wallMs).sort((a, b) => a - b);
  const highLoadWallTimes: number[] = [];
  let missingLoadCount = 0;
  let timedOutCount = 0;
  for (const record of records) {
    if (record.timedOut) timedOutCount += 1;
    if (record.normalizedLoad === undefined) {
      missingLoadCount += 1;
    } else if (record.normalizedLoad >= 1) {
      highLoadWallTimes.push(record.wallMs);
    }
  }
  const highLoadSorted = highLoadWallTimes.sort((a, b) => a - b);
  return {
    p95Ms: nearestRankPercentile(sorted, 0.95),
    p99Ms: nearestRankPercentile(sorted, 0.99),
    sampleSize: sorted.length,
    calibrated: sorted.length >= minSampleSize,
    highLoadP99Ms: nearestRankPercentile(highLoadSorted, 0.99),
    highLoadSampleSize: highLoadSorted.length,
    highLoadCalibrated: highLoadSorted.length >= minSampleSize,
    missingLoadCount,
    timedOutCount,
  };
}

type PrIncidenceSummary = {
  mutationBearingAttempts: MutationCostRecord[];
  mutationBearingPrCount: number;
  excludedNaPrCount: number;
  slowLanePrCount: number;
  slowLanePrRate: number;
  infraFailurePrCount: number;
  infraFailurePrRate: number;
};

function summarizePrIncidences(prRecords: readonly MutationCostRecord[]): PrIncidenceSummary {
  const allPrIds = new Set<string>();
  const mutationBearingPrIds = new Set<string>();
  const slowLanePrIds = new Set<string>();
  const infraFailurePrIds = new Set<string>();
  const mutationBearingAttempts: MutationCostRecord[] = [];
  for (const record of prRecords) {
    allPrIds.add(record.prId);
    if (record.outcome === "n/a") continue;
    mutationBearingAttempts.push(record);
    mutationBearingPrIds.add(record.prId);
    if (record.lane === "slow" || record.outcome === "deferred") {
      slowLanePrIds.add(record.prId);
    }
    if (record.outcome === "infra-fail" || record.signals.infraFailures > 0) {
      infraFailurePrIds.add(record.prId);
    }
  }
  const mutationBearingPrCount = mutationBearingPrIds.size;
  return {
    mutationBearingAttempts,
    mutationBearingPrCount,
    excludedNaPrCount: allPrIds.size - mutationBearingPrCount,
    slowLanePrCount: slowLanePrIds.size,
    slowLanePrRate: mutationBearingPrCount > 0 ? slowLanePrIds.size / mutationBearingPrCount : 0,
    infraFailurePrCount: infraFailurePrIds.size,
    infraFailurePrRate: mutationBearingPrCount > 0 ? infraFailurePrIds.size / mutationBearingPrCount : 0,
  };
}

function aggregateAttemptCosts(attempts: readonly MutationCostRecord[]): {
  coldAttempts: number;
  warmAttempts: number;
  costs: MutationPilotSummary["costs"];
  signals: MutationCostSignals;
} {
  let coldAttempts = 0;
  let warmAttempts = 0;
  let startupFractionSum = 0;
  const costs = {
    totalWallMs: 0,
    totalWorkerMs: 0,
    totalQueueWaitMs: 0,
    totalExecutionMs: 0,
    totalHumanWaitMs: 0,
    totalHumanReviewMinutes: 0,
    totalRetries: 0,
    averageStartupDryRunFraction: 0,
  };
  const signals: MutationCostSignals = {
    uniqueGaps: 0,
    assertionsRetained: 0,
    criticalRegressionsCaught: 0,
    discoveryFailures: 0,
    equivalentCount: 0,
    confirmedTemporalCount: 0,
    infraFailures: 0,
  };
  for (const record of attempts) {
    if (record.coldOrWarm === "cold") coldAttempts += 1;
    else warmAttempts += 1;
    costs.totalWallMs += record.wallMs;
    costs.totalWorkerMs += record.workerMs;
    costs.totalQueueWaitMs += record.queueWaitMs;
    costs.totalExecutionMs += record.phases.executionMs;
    costs.totalHumanWaitMs += record.humanWaitMs;
    costs.totalHumanReviewMinutes += record.humanReviewMinutes;
    costs.totalRetries += record.retries;
    startupFractionSum += record.startupDryRunFraction;
    signals.uniqueGaps += record.signals.uniqueGaps;
    signals.assertionsRetained += record.signals.assertionsRetained;
    signals.criticalRegressionsCaught += record.signals.criticalRegressionsCaught;
    signals.discoveryFailures += record.signals.discoveryFailures;
    signals.equivalentCount += record.signals.equivalentCount;
    signals.confirmedTemporalCount += record.signals.confirmedTemporalCount;
    signals.infraFailures += record.signals.infraFailures;
  }
  costs.averageStartupDryRunFraction = attempts.length > 0 ? startupFractionSum / attempts.length : 0;
  return { coldAttempts, warmAttempts, costs, signals };
}

function summarizeBroadAuditMarginalValue(broadRecords: readonly MutationCostRecord[]): BroadAuditMarginalValue {
  const accepted = broadRecords.filter((record) => record.outcome === "pass");
  if (accepted.length === 0) {
    return "unmeasured";
  }
  let uniqueGaps = 0;
  let assertionsRetained = 0;
  let criticalRegressionsCaught = 0;
  for (const record of accepted) {
    uniqueGaps += record.signals.uniqueGaps;
    assertionsRetained += record.signals.assertionsRetained;
    criticalRegressionsCaught += record.signals.criticalRegressionsCaught;
  }
  let totalWallMs = 0;
  let totalWorkerMs = 0;
  let totalHumanReviewMinutes = 0;
  for (const record of broadRecords) {
    totalWallMs += record.wallMs;
    totalWorkerMs += record.workerMs;
    totalHumanReviewMinutes += record.humanReviewMinutes;
  }
  return {
    acceptedAudits: accepted.length,
    uniqueGaps,
    assertionsRetained,
    criticalRegressionsCaught,
    totalWallMs,
    totalWorkerMs,
    totalHumanReviewMinutes,
  };
}

function evaluateReviewTriggers(
  metrics: {
    normalP95Ms: number | undefined;
    slowLanePrRate: number;
    infraFailurePrRate: number;
  },
  thresholds: { normalP95TargetMs: number; slowLaneRateThreshold: number; infraFailureRateThreshold: number },
): MutationRoiReviewTriggers {
  const normalP95Exceeded = metrics.normalP95Ms !== undefined && !(metrics.normalP95Ms <= thresholds.normalP95TargetMs);
  const slowLaneIncidenceExceeded = metrics.slowLanePrRate > thresholds.slowLaneRateThreshold;
  const infraFailureIncidenceExceeded = metrics.infraFailurePrRate > thresholds.infraFailureRateThreshold;
  const reasons: string[] = [];
  if (normalP95Exceeded) reasons.push("normal-p95-exceeded");
  if (slowLaneIncidenceExceeded) reasons.push("slow-lane-incidence-exceeded");
  if (infraFailureIncidenceExceeded) reasons.push("infra-failure-incidence-exceeded");
  return {
    normalP95Exceeded,
    slowLaneIncidenceExceeded,
    infraFailureIncidenceExceeded,
    reviewTriggered: reasons.length > 0,
    reasons,
  };
}

export function summarizeMutationRoi(
  records: readonly MutationCostRecord[],
  options: MutationRoiOptions = {},
): MutationRoiSummary {
  const preparationCount = records.filter((record) => record.cohort === "preparation").length;
  const pilotRecords = records.filter((record) => record.cohort === "product-pilot");
  const prRecords = pilotRecords.filter((record) => record.lane !== "broad");
  const broadRecords = pilotRecords.filter((record) => record.lane === "broad");
  const minSampleSize = options.minSampleSize ?? DEFAULT_ROI_MIN_SAMPLE_SIZE;
  const pr = summarizePrIncidences(prRecords);
  const normalAttempts = pr.mutationBearingAttempts.filter((record) => record.lane === "normal");
  const normalLaneLatency = computeLatencySummary(normalAttempts, minSampleSize);
  const allPrLatency = computeLatencySummary(pr.mutationBearingAttempts, minSampleSize);
  const aggregated = aggregateAttemptCosts(pr.mutationBearingAttempts);
  const reviewTriggers = evaluateReviewTriggers(
    {
      normalP95Ms: normalLaneLatency.p95Ms,
      slowLanePrRate: pr.slowLanePrRate,
      infraFailurePrRate: pr.infraFailurePrRate,
    },
    {
      normalP95TargetMs: options.normalP95TargetMs ?? DEFAULT_NORMAL_P95_TARGET_MS,
      slowLaneRateThreshold: options.slowLaneRateThreshold ?? DEFAULT_SLOW_LANE_RATE_THRESHOLD,
      infraFailureRateThreshold: options.infraFailureRateThreshold ?? DEFAULT_INFRA_FAILURE_RATE_THRESHOLD,
    },
  );
  return {
    preparationCount,
    pilotSummary: {
      ...(options.activationDate !== undefined ? { activationDate: options.activationDate } : {}),
      totalAttempts: pilotRecords.length,
      mutationBearingAttemptCount: pr.mutationBearingAttempts.length,
      mutationBearingPrCount: pr.mutationBearingPrCount,
      excludedNaPrCount: pr.excludedNaPrCount,
      slowLanePrCount: pr.slowLanePrCount,
      slowLanePrRate: pr.slowLanePrRate,
      infraFailurePrCount: pr.infraFailurePrCount,
      infraFailurePrRate: pr.infraFailurePrRate,
      normalLaneLatency,
      allPrLatency,
      coldAttempts: aggregated.coldAttempts,
      warmAttempts: aggregated.warmAttempts,
      costs: aggregated.costs,
      signals: aggregated.signals,
      broadAuditMarginalValue: summarizeBroadAuditMarginalValue(broadRecords),
      reviewTriggers,
    },
  };
}
