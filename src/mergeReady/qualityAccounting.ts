// Complete quality accounting for `merge-ready` (spec §5.4, §5.5, §8).
// Validates G1–G11/G12 stage completeness, GC01 no-vacuous-green declarations,
// GC02 per-leg G11 delegation with cross-leg execution proof, `g6-slow`
// deferred-lane resolution, 4-metric coverage floors, and G9 replay integrity.
import { type CoverageInventoryPolicy, parseCoverageInventoryPolicy } from "../gates/coverage.ts";
import type { TicketKind } from "../gates/pathPolicy.ts";
import {
  assertCompleteAccounting,
  evaluateGateStatus,
  type G11DelegationDeclaration,
  type GateObservation,
  type GateStatusDeclaration,
  type RuleUnarmedDeclaration,
  resolveG11Delegation,
  type StageInventoryMap,
  validateRuleUnarmed,
  validateStagePolicy,
} from "../gates/qualityPolicy.ts";
import { asObject, nonEmptyText } from "../json.ts";
import { validateReceiptCoverage, validateReplayAndQuality } from "./coverageReplay.ts";
import type { PolicyLoadResult } from "./policyLoader.ts";
import { type NativePlatformId, type PairedJobReceipt, stringArray } from "./types.ts";

export type QualityAccountingContext = {
  bootstrap: Record<string, unknown>;
  coveragePolicy: PolicyLoadResult;
  prKind?: "spec" | "ticket" | "chore";
  ticketKind?: TicketKind;
  paired: readonly PairedJobReceipt[];
  legPlatforms: ReadonlyMap<string, NativePlatformId>;
};

const GATE_STATUSES = new Set(["pass", "n/a", "unarmed", "fail", "deferred"]);
const G2_TARGET_SUB_GATES = new Set(["G2-typecheck", "G2-test", "G2-critical"]);
const POLICY_STAGES = new Set(["pre-commit", "pre-pr", "ci", "nightly"]);
const DEFAULT_SLOW_JOB = "g6-slow";

function isPolicyStage(value: unknown): value is GateStatusDeclaration["stage"] {
  return POLICY_STAGES.has(value as string);
}

function normalizePlatformLeg(leg: string): string {
  return leg === "darwin-arm64" ? "macos-arm64" : leg;
}

function parseScopedFields(
  raw: unknown,
): { obj: Record<string, unknown>; stage: GateStatusDeclaration["stage"]; leg: string; reason: string } | undefined {
  const obj = asObject(raw);
  if (!obj) return undefined;
  const leg = nonEmptyText(obj.leg);
  const reason = nonEmptyText(obj.reason);
  if (!isPolicyStage(obj.stage) || !leg || !reason) return undefined;
  return { obj, stage: obj.stage, leg: normalizePlatformLeg(leg), reason };
}

function parseGateDeclarations(raw: unknown, errors: string[]): GateStatusDeclaration[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push("execution identity: bootstrap.json declarations must be an array");
    return [];
  }
  const out: GateStatusDeclaration[] = [];
  for (const item of raw) {
    const base = parseScopedFields(item);
    const gate = base && nonEmptyText(base.obj.gate);
    const status = base?.obj.status;
    if (!gate || (status !== "n/a" && status !== "unarmed")) {
      errors.push("execution identity: bootstrap.json contains an invalid gate declaration");
      continue;
    }
    out.push({ gate, stage: base.stage, leg: base.leg, status, reason: base.reason });
  }
  return out;
}

function parseRuleDeclarations(raw: unknown, errors: string[]): RuleUnarmedDeclaration[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push("execution identity: bootstrap.json ruleDeclarations must be an array");
    return [];
  }
  const out: RuleUnarmedDeclaration[] = [];
  for (const item of raw) {
    const base = parseScopedFields(item);
    const rule = base && nonEmptyText(base.obj.rule);
    if (!rule) {
      errors.push("execution identity: bootstrap.json contains an invalid rule declaration");
      continue;
    }
    out.push({ rule, stage: base.stage, leg: base.leg, reason: base.reason });
  }
  return out;
}

function parseG11Delegations(raw: unknown, errors: string[]): G11DelegationDeclaration[] {
  if (raw === undefined) return [];
  const root = asObject(raw);
  if (!root) {
    errors.push("execution identity: bootstrap.json delegations must be an object");
    return [];
  }
  if (root.G11 === undefined) return [];
  const g11 = asObject(root.G11);
  if (!g11) {
    errors.push("execution identity: bootstrap.json delegations must be an object");
    return [];
  }
  const out: G11DelegationDeclaration[] = [];
  for (const stage of ["ci", "nightly"] as const) {
    if (g11[stage] === undefined) continue;
    const stageMap = asObject(g11[stage]);
    if (!stageMap) {
      errors.push(`execution identity: bootstrap.json delegations.G11.${stage} must be an object`);
      continue;
    }
    for (const [leg, entry] of Object.entries(stageMap)) {
      const obj = asObject(entry);
      const delegatedTo = obj && nonEmptyText(obj.delegatedTo);
      const reason = obj && nonEmptyText(obj.reason);
      if (!delegatedTo || !reason) {
        errors.push(`execution identity: invalid G11 delegation for ${stage}/${leg}`);
        continue;
      }
      out.push({
        stage,
        leg: normalizePlatformLeg(leg),
        delegatedTo: normalizePlatformLeg(delegatedTo),
        reason,
      });
    }
  }
  return out;
}

function extractResults(receipt: Record<string, unknown>): Record<string, unknown>[] {
  if (!Array.isArray(receipt.results)) return [];
  return receipt.results.map(asObject).filter((entry): entry is Record<string, unknown> => entry !== undefined);
}

function buildDynamicDeclarations(
  prKind: "spec" | "ticket" | "chore" | undefined,
  ticketKind: TicketKind | undefined,
  leg: string,
): GateStatusDeclaration[] {
  const dynamic: GateStatusDeclaration[] = [];
  if (prKind === "spec" || prKind === "chore") {
    dynamic.push(
      { gate: "G8", stage: "ci", leg, status: "n/a", reason: "non-ticket PR" },
      { gate: "G9", stage: "ci", leg, status: "n/a", reason: "non-ticket PR" },
    );
  } else if (ticketKind === "knowledge") {
    dynamic.push(
      { gate: "G6", stage: "ci", leg, status: "n/a", reason: "knowledge ticket" },
      { gate: "G9", stage: "ci", leg, status: "n/a", reason: "knowledge ticket" },
    );
  }
  return dynamic;
}

function validateRuleUnarmedList(
  receipt: Record<string, unknown>,
  ruleDecls: readonly RuleUnarmedDeclaration[],
  leg: string,
  jobName: string,
  reasons: string[],
): void {
  if (receipt.unarmed === undefined) return;
  if (!Array.isArray(receipt.unarmed)) {
    reasons.push(`execution identity: job ${jobName} receipt unarmed field must be an array`);
    return;
  }
  const rules: string[] = [];
  for (const item of receipt.unarmed) {
    const obj = asObject(item);
    const rule = obj ? nonEmptyText(obj.rule) : undefined;
    if (!rule) {
      reasons.push(`execution identity: job ${jobName} receipt contains invalid unarmed rule entry`);
      continue;
    }
    rules.push(rule);
  }
  const check = validateRuleUnarmed(rules, ruleDecls, { stage: "ci", leg });
  for (const err of check.errors) reasons.push(`execution identity: job ${jobName}: ${err}`);
}

type AccountingContext = {
  expectedGates: readonly string[];
  declarations: readonly GateStatusDeclaration[];
  ruleDeclarations: readonly RuleUnarmedDeclaration[];
  g11Delegations: readonly G11DelegationDeclaration[];
  slowJobName: string;
  coveragePolicy?: CoverageInventoryPolicy;
  requireCoverage: boolean;
  prKind?: "spec" | "ticket" | "chore";
  ticketKind?: TicketKind;
};

type LegAccountingTrack = {
  g11PassedPlatforms: Set<string>;
  g11DelegationsNeeded: { job: string; target: string }[];
  deferredG6Jobs: { job: string; headSha: unknown; baseSha: unknown; testedMergeSha: unknown }[];
  g6SlowReceipts: Record<string, unknown>[];
};

function validateGateEntry(
  entry: Record<string, unknown>,
  jobName: string,
  leg: string,
  ctx: AccountingContext,
  track: LegAccountingTrack,
  reasons: string[],
): void {
  const gate = nonEmptyText(entry.gate);
  const status = entry.status;
  if (!gate || !GATE_STATUSES.has(status as string)) {
    reasons.push(`execution identity: job ${jobName} has invalid gate result entry`);
    return;
  }
  if (status === "deferred" && gate !== "G6") {
    reasons.push(`execution identity: job ${jobName} reported deferred for ${gate}; only G6 may defer`);
    return;
  }
  if (gate === "G11" && status === "n/a") {
    const resolution = resolveG11Delegation(ctx.g11Delegations, { stage: "ci", leg });
    if (!resolution.ok) {
      reasons.push(`execution identity: job ${jobName}: ${resolution.reason}`);
      return;
    }
    if (resolution.mode === "run-local") {
      reasons.push(`execution identity: job ${jobName} cannot mark G11 n/a on ${leg}`);
      return;
    }
    if (entry.delegatedTo !== resolution.delegatedTo) {
      reasons.push(
        `execution identity: job ${jobName} G11 delegation target ${String(entry.delegatedTo)} does not match ${resolution.delegatedTo}`,
      );
      return;
    }
    track.g11DelegationsNeeded.push({ job: jobName, target: resolution.delegatedTo });
    return;
  }
  if (gate === "G11" && status === "pass") track.g11PassedPlatforms.add(leg);
  const observation: GateObservation = {
    gate,
    status: status as GateObservation["status"],
    reason: entry.reason as string | undefined,
    evaluatedUnits: entry.evaluatedUnits as number | undefined,
  };
  const allDecls = [...ctx.declarations, ...buildDynamicDeclarations(ctx.prKind, ctx.ticketKind, leg)];
  const verdict = evaluateGateStatus(observation, allDecls, { stage: "ci", leg });
  if (!verdict.ok) {
    reasons.push(`execution identity: job ${jobName}: ${verdict.reason ?? `${gate} failed`}`);
  }
}

function validateG2SubResult(
  gate: string,
  entry: Record<string, unknown>,
  jobName: string,
  seenG2Targets: Set<string>,
  reasons: string[],
): void {
  const target = nonEmptyText(entry.target);
  if (!target) {
    reasons.push(`execution identity: job ${jobName}: ${gate} sub-result missing target`);
    return;
  }
  const pairKey = `${gate}\0${target}`;
  if (seenG2Targets.has(pairKey)) {
    reasons.push(`execution identity: job ${jobName}: duplicate ${gate} target sub-result: ${target}`);
  } else {
    seenG2Targets.add(pairKey);
  }
  if (gate === "G2-critical" && entry.cached !== undefined) {
    reasons.push(`execution identity: job ${jobName}: G2-critical sub-result cannot reuse a cached pass`);
  }
}

function validateLegAccounting(
  item: PairedJobReceipt,
  leg: NativePlatformId,
  ctx: AccountingContext,
  track: LegAccountingTrack,
  reasons: string[],
): void {
  const { job, receipt } = item;
  const results = extractResults(receipt);
  if (job.name === ctx.slowJobName) {
    const g6 = results.find((entry) => entry.gate === "G6");
    if (g6?.status === "pass") {
      track.g6SlowReceipts.push(receipt);
    } else if (g6?.status !== "n/a" || !nonEmptyText(g6.reason)) {
      reasons.push(`execution identity: slow-lane job ${job.name} must report G6 pass or reasoned n/a`);
    }
    validateReplayAndQuality({ receipt, jobName: job.name }, reasons);
    return;
  }
  const g6Deferred =
    receipt.verdict === "deferred" && results.some((entry) => entry.gate === "G6" && entry.status === "deferred");
  if (receipt.feedback !== "full" || (receipt.satisfiesFullBar !== true && !g6Deferred)) {
    reasons.push(`execution identity: job ${job.name} must report full CI feedback satisfying the full bar`);
  }
  const recordedGates: string[] = [];
  for (const entry of results) {
    const gate = nonEmptyText(entry.gate);
    if (gate) recordedGates.push(gate);
  }
  const expectedSet = new Set(ctx.expectedGates);
  for (const optionalGate of ["G12", "G13"] as const) {
    if (!expectedSet.has(optionalGate) && recordedGates.filter((gate) => gate === optionalGate).length > 1) {
      reasons.push(`execution identity: job ${job.name}: duplicate gate result recorded: ${optionalGate}`);
    }
  }
  const accountingGates = recordedGates.filter(
    (gate) => expectedSet.has(gate) || (gate !== "G12" && gate !== "G13" && !G2_TARGET_SUB_GATES.has(gate)),
  );
  const completeness = assertCompleteAccounting(ctx.expectedGates, accountingGates);
  for (const err of completeness.errors) reasons.push(`execution identity: job ${job.name}: ${err}`);
  const seenG2Targets = new Set<string>();
  for (const entry of results) {
    validateGateEntry(entry, job.name, leg, ctx, track, reasons);
    const gate = nonEmptyText(entry.gate);
    if (gate && G2_TARGET_SUB_GATES.has(gate)) {
      validateG2SubResult(gate, entry, job.name, seenG2Targets, reasons);
    }
    if (entry.gate === "G6" && entry.status === "deferred") {
      track.deferredG6Jobs.push({
        job: job.name,
        headSha: receipt.headSha,
        baseSha: receipt.baseSha,
        testedMergeSha: receipt.testedMergeSha,
      });
    }
  }
  validateRuleUnarmedList(receipt, ctx.ruleDeclarations, leg, job.name, reasons);
  validateReceiptCoverage(receipt, job.name, ctx.coveragePolicy, ctx.requireCoverage, reasons);
  const g9Pass = results.some((entry) => entry.gate === "G9" && entry.status === "pass");
  validateReplayAndQuality(
    { receipt, jobName: job.name, requiredReplay: g9Pass ? ctx.ticketKind : undefined },
    reasons,
  );
}

/** Validates complete §5.5 quality accounting across all paired CI leg receipts. */
export function evaluateQualityAccounting(input: QualityAccountingContext): string[] {
  const reasons: string[] = [];
  const stagesObj = asObject(input.bootstrap.stages);
  const stageCheck = validateStagePolicy((stagesObj ?? {}) as StageInventoryMap);
  for (const err of stageCheck.errors) reasons.push(`execution identity: bootstrap.json: ${err}`);
  const ciStage = stagesObj ? asObject(stagesObj.ci) : undefined;
  const expectedGates = ciStage ? (stringArray(ciStage.gates) ?? []) : [];

  let coveragePolicy: CoverageInventoryPolicy | undefined;
  let requireCoverage = false;
  if (input.coveragePolicy.status === "invalid") {
    reasons.push(`execution identity: ${input.coveragePolicy.reason}`);
  } else if (input.coveragePolicy.status === "ok") {
    const parsedCov = parseCoverageInventoryPolicy(input.coveragePolicy.data);
    if (!parsedCov.ok) {
      for (const err of parsedCov.errors) reasons.push(`execution identity: ${err}`);
    } else {
      coveragePolicy = parsedCov.policy;
      requireCoverage = true;
    }
  }

  const ctx: AccountingContext = {
    expectedGates,
    declarations: parseGateDeclarations(input.bootstrap.declarations, reasons),
    ruleDeclarations: parseRuleDeclarations(input.bootstrap.ruleDeclarations, reasons),
    g11Delegations: parseG11Delegations(input.bootstrap.delegations, reasons),
    slowJobName: nonEmptyText(input.bootstrap.g6SlowJob) ?? DEFAULT_SLOW_JOB,
    coveragePolicy,
    requireCoverage,
    prKind: input.prKind,
    ticketKind: input.ticketKind,
  };
  const track: LegAccountingTrack = {
    g11PassedPlatforms: new Set(),
    g11DelegationsNeeded: [],
    deferredG6Jobs: [],
    g6SlowReceipts: [],
  };

  for (const item of input.paired) {
    const leg = input.legPlatforms.get(item.job.name);
    if (!leg) continue;
    validateLegAccounting(item, leg, ctx, track, reasons);
  }

  for (const needed of track.g11DelegationsNeeded) {
    if (!track.g11PassedPlatforms.has(needed.target)) {
      reasons.push(
        `execution identity: job ${needed.job} delegated G11 to ${needed.target}, but no required ${needed.target} leg passed G11`,
      );
    }
  }

  for (const deferred of track.deferredG6Jobs) {
    const resolved = track.g6SlowReceipts.some(
      (slow) =>
        slow.headSha === deferred.headSha &&
        slow.baseSha === deferred.baseSha &&
        slow.testedMergeSha === deferred.testedMergeSha,
    );
    if (!resolved) {
      reasons.push(
        `execution identity: job ${deferred.job} deferred G6, but no matching ${ctx.slowJobName} receipt passed G6`,
      );
    }
  }

  return reasons;
}
