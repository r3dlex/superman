import { parseStrictUtcTimestamp } from "../affected/safetyLedger.ts";
import { isHexSha } from "../cache/key.ts";
import type { SafetyLedgerRecoveryScope } from "../cache/safetyLedgerEnvelope.ts";
import { nonEmptyText } from "../json.ts";
import { validateAuditExecutionEvidence, validateAuditRuntimeEvidence } from "./evidence.ts";
import type {
  CacheQuarantineRecord,
  CacheRecoveryRequest,
  ExpectedAuditExecutionProfile,
  ExpectedAuditRuntimePolicy,
  FreshUncachedFullVerification,
  ScopedActivationRecord,
  SelectionQuarantineRecord,
  SelectionRecoveryRequest,
} from "./types.ts";

const MAX_FUTURE_SKEW_MS = 60_000;

export type SelectionRecoveryResult =
  | {
      ok: true;
      recovered: SelectionQuarantineRecord;
      records: SelectionQuarantineRecord[];
      activationRecord: SafetyLedgerRecoveryScope;
    }
  | {
      ok: false;
      reasons: string[];
      records: SelectionQuarantineRecord[];
    };

export type CacheRecoveryResult =
  | {
      ok: true;
      recovered: CacheQuarantineRecord;
      records: CacheQuarantineRecord[];
      activationRecord: SafetyLedgerRecoveryScope;
    }
  | {
      ok: false;
      reasons: string[];
      records: CacheQuarantineRecord[];
    };

type SharedRecoveryContext = {
  reviewedFix: { commitSha: string; reviewRef: string };
  freshVerification: FreshUncachedFullVerification;
  activation: ScopedActivationRecord;
  approvers: readonly string[];
  expectedRuntime: ExpectedAuditRuntimePolicy;
  expectedProfiles: readonly ExpectedAuditExecutionProfile[];
  expectedTools: Record<string, string>;
  now: Date;
};

function validateSharedVerification(
  detectedAt: string,
  request: SharedRecoveryContext,
  expectedScope: "selection" | "cache",
  expectedTarget: string,
): string[] {
  const nowMs = request.now.getTime();
  const reasons: string[] = [];
  if (!Number.isFinite(nowMs)) {
    reasons.push("recovery clock timestamp is invalid");
  }
  const detectedMs = parseStrictUtcTimestamp(detectedAt);
  if (detectedMs === undefined) {
    reasons.push("quarantine detectedAt timestamp is invalid");
  }
  const fv = request.freshVerification;
  if (!fv.hasCompleteReceipts) reasons.push("missing complete verification receipts; recovery refused");
  if (!fv.uncachedFull) reasons.push("fresh verification must be an uncached full run");
  if (fv.verdict !== "pass") reasons.push("fresh uncached full verification did not pass");
  if (!isHexSha(fv.receiptSha)) reasons.push("fresh verification receiptSha is invalid");
  if (!isHexSha(fv.evaluatedSha)) reasons.push("fresh verification evaluatedSha is invalid");
  const executedMs = parseStrictUtcTimestamp(fv.executedAt);
  const minExecutedMs = detectedMs ?? -Infinity;
  if (executedMs === undefined || executedMs <= minExecutedMs || executedMs > nowMs + MAX_FUTURE_SKEW_MS) {
    reasons.push("fresh verification executedAt must follow detection and not be future-dated");
  }
  for (const err of validateAuditRuntimeEvidence(fv.runtimeEvidence, request.expectedRuntime)) {
    reasons.push(`fresh verification runtime evidence: ${err}`);
  }
  for (const err of validateAuditExecutionEvidence(
    fv.executionEvidence,
    request.expectedProfiles,
    request.expectedTools,
  )) {
    reasons.push(`fresh verification execution evidence: ${err}`);
  }

  const act = request.activation;
  if (act.recoveryRoute === "hosted-fallback") {
    reasons.push("hosted fallback is not a valid recovery route");
  }
  if (act.recoveryRoute === "new-vm") {
    reasons.push("new VM infrastructure is not a valid recovery route");
  }
  if (act.activationScope !== expectedScope) {
    reasons.push(`activationScope ${act.activationScope} cannot clear ${expectedScope} quarantine`);
  }
  if (act.activatedTarget !== expectedTarget) {
    reasons.push(`activation target ${act.activatedTarget} does not match ${expectedTarget}`);
  }
  if (!nonEmptyText(act.reviewedActivationRef)) {
    reasons.push("activation requires a reviewedActivationRef");
  }
  if (!nonEmptyText(act.approvedBy) || !request.approvers.includes(act.approvedBy)) {
    reasons.push("activation must be approved by a configured approver");
  }
  const activatedMs = parseStrictUtcTimestamp(act.activatedAt);
  const minActivatedMs = executedMs ?? -Infinity;
  if (activatedMs === undefined || activatedMs < minActivatedMs || activatedMs > nowMs + MAX_FUTURE_SKEW_MS) {
    reasons.push("activation activatedAt cannot precede verification or be future-dated");
  }
  return reasons;
}

function buildRecoveryProvenance(request: SharedRecoveryContext) {
  return {
    recoveredAt: request.now.toISOString(),
    fixCommitSha: request.reviewedFix.commitSha,
    reviewRef: request.reviewedFix.reviewRef,
    receiptSha: request.freshVerification.receiptSha,
    evaluatedSha: request.freshVerification.evaluatedSha,
    executedAt: request.freshVerification.executedAt,
    activatedAt: request.activation.activatedAt,
    reviewedActivationRef: request.activation.reviewedActivationRef,
    approvedBy: request.activation.approvedBy,
  };
}

function buildActivationScope(
  kind: "selection" | "cache",
  target: string,
  newModelHash: string,
  conformanceFixtures: string[],
  request: SharedRecoveryContext,
): SafetyLedgerRecoveryScope {
  return {
    kind,
    target,
    activatedAt: request.activation.activatedAt,
    fixCommitSha: request.reviewedFix.commitSha,
    reviewRef: request.reviewedFix.reviewRef,
    evidenceReceiptSha: request.freshVerification.receiptSha,
    evaluatedSha: request.freshVerification.evaluatedSha,
    conformanceFixtures,
    newModelHash,
  };
}

export function applySelectionRecovery(
  records: readonly SelectionQuarantineRecord[],
  request: SelectionRecoveryRequest,
): SelectionRecoveryResult {
  const index = records.findIndex(
    (rec) => rec.status === "quarantined" && rec.provider === request.provider && rec.modelHash === request.modelHash,
  );
  if (index === -1) {
    return {
      ok: false,
      reasons: [`no active selection quarantine for ${request.provider}/${request.modelHash}`],
      records: [...records],
    };
  }
  const target = records[index] as SelectionQuarantineRecord;
  const reasons: string[] = [];
  if (!isHexSha(request.reviewedFix.commitSha)) reasons.push("reviewedFix.commitSha must be a valid commit SHA");
  if (!nonEmptyText(request.reviewedFix.reviewRef)) reasons.push("reviewedFix.reviewRef is required");
  if (!nonEmptyText(request.reviewedFix.newModelHash) || request.reviewedFix.newModelHash === target.modelHash) {
    reasons.push("reviewedFix.newModelHash must differ from the quarantined modelHash");
  }
  if (
    request.conformanceFixtures.length === 0 ||
    request.conformanceFixtures.some((item) => nonEmptyText(item) === undefined)
  ) {
    reasons.push("at least one non-empty conformance fixture is required");
  }
  if (request.replayFixtures.length === 0 || request.replayFixtures.some((item) => nonEmptyText(item) === undefined)) {
    reasons.push("at least one non-empty replay fixture is required");
  }
  reasons.push(...validateSharedVerification(target.detectedAt, request, "selection", target.provider));
  if (reasons.length > 0) {
    return { ok: false, reasons, records: [...records] };
  }
  const recovered: SelectionQuarantineRecord = {
    ...target,
    status: "recovered",
    recovery: {
      ...buildRecoveryProvenance(request),
      newModelHash: request.reviewedFix.newModelHash,
      conformanceFixtures: [...request.conformanceFixtures],
      replayFixtures: [...request.replayFixtures],
    },
  };
  const updated = records.map((rec, i) => (i === index ? recovered : rec));
  const activationRecord = buildActivationScope(
    "selection",
    target.provider,
    request.reviewedFix.newModelHash,
    [...request.conformanceFixtures, ...request.replayFixtures],
    request,
  );
  return { ok: true, recovered, records: updated, activationRecord };
}

export function applyCacheRecovery(
  records: readonly CacheQuarantineRecord[],
  request: CacheRecoveryRequest,
): CacheRecoveryResult {
  const index = records.findIndex(
    (rec) => rec.status === "quarantined" && rec.gate === request.gate && rec.inputModelHash === request.inputModelHash,
  );
  if (index === -1) {
    return {
      ok: false,
      reasons: [`no active cache quarantine for ${request.gate}/${request.inputModelHash}`],
      records: [...records],
    };
  }
  const target = records[index] as CacheQuarantineRecord;
  const reasons: string[] = [];
  if (!isHexSha(request.reviewedFix.commitSha)) reasons.push("reviewedFix.commitSha must be a valid commit SHA");
  if (!nonEmptyText(request.reviewedFix.reviewRef)) reasons.push("reviewedFix.reviewRef is required");
  if (
    !nonEmptyText(request.reviewedFix.newInputModelHash) ||
    request.reviewedFix.newInputModelHash === target.inputModelHash
  ) {
    reasons.push("reviewedFix.newInputModelHash must differ from the quarantined inputModelHash");
  }
  if (
    request.invalidationFixtures.length === 0 ||
    request.invalidationFixtures.some((item) => nonEmptyText(item) === undefined)
  ) {
    reasons.push("at least one non-empty invalidation fixture is required");
  }
  reasons.push(...validateSharedVerification(target.detectedAt, request, "cache", target.gate));
  if (reasons.length > 0) {
    return { ok: false, reasons, records: [...records] };
  }
  const recovered: CacheQuarantineRecord = {
    ...target,
    status: "recovered",
    recovery: {
      ...buildRecoveryProvenance(request),
      newInputModelHash: request.reviewedFix.newInputModelHash,
      invalidationFixtures: [...request.invalidationFixtures],
    },
  };
  const updated = records.map((rec, i) => (i === index ? recovered : rec));
  const activationRecord = buildActivationScope(
    "cache",
    target.gate,
    request.reviewedFix.newInputModelHash,
    [...request.invalidationFixtures],
    request,
  );
  return { ok: true, recovered, records: updated, activationRecord };
}
