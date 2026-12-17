import type {
  SafetyLedgerAuditBinding,
  SafetyLedgerCompiledBinding,
  SafetyLedgerExecutionBinding,
  SafetyLedgerPayload,
  SafetyLedgerProviderIncidence,
  SafetyLedgerRecoveryScope,
  SafetyLedgerRuntimeBinding,
} from "../cache/safetyLedgerEnvelope.ts";

export type NativePlatform = "darwin-arm64" | "linux-x64" | "linux-arm64";

export type AuditRuntimeEvidence = {
  engine: "deno" | "node";
  version: string;
  channel: string;
  launchForm: "source" | "compiled";
  hostExecutableDigest: string;
  effectiveConfigDigest: string;
  capabilityPolicyDigest: string;
  declarationsDigest: string;
  toolsDigest: string;
  allowAll?: boolean;
  promptEnabled?: boolean;
  verifiedBy?: string;
  historicalNodeEvidence?: boolean;
  nodeToolHostVersion?: string;
  nodeToolHostDigest?: string;
  realNodeHostVerified?: boolean;
  compiledIdentity?: SafetyLedgerCompiledBinding;
};

export type ExpectedAuditRuntimePolicy = {
  version: string;
  channel: "stable";
  launchForm: "source" | "compiled";
  hostExecutableDigest: string;
  effectiveConfigDigest: string;
  capabilityPolicyDigest: string;
  declarationsDigest: string;
  toolsDigest: string;
  requireRealNodeToolHost?: boolean;
  nodeToolHostVersion?: string;
  nodeToolHostDigest?: string;
  compiledIdentity?: SafetyLedgerCompiledBinding;
};

type AuditNativeInventory = {
  recordedAt: string;
  host: string;
  runnerVersion: string;
};

type AuditAccessBoundary = {
  tokenPermission: string;
  persistedCredentials: boolean;
  privilegedSecrets: boolean;
};

export type AuditExecutionEvidence = {
  profileId: string;
  profilePolicyHash: string;
  platform: NativePlatform;
  os: "macos" | "linux";
  arch: "arm64" | "x64";
  runnerEnvironment: string;
  runnerName: string;
  runnerGroup: string;
  runsOn: readonly string[];
  environmentKind: "existing-native" | "existing-image";
  imageDigest?: string;
  imageProvenance?: string;
  nativeInventory?: AuditNativeInventory;
  access: AuditAccessBoundary;
  tools: Record<string, string>;
  hostedFallback?: boolean;
  requiresNewVmInfrastructure?: boolean;
};

export type ExpectedAuditExecutionProfile = {
  profileId: string;
  profilePolicyHash: string;
  platform: NativePlatform;
  os: "macos" | "linux";
  arch: "arm64" | "x64";
  runnerGroup: string;
  runsOn: readonly string[];
  environmentKind: "existing-native" | "existing-image";
  imageDigest?: string;
  imageProvenance?: string;
  nativeInventory?: AuditNativeInventory;
};

type UnavailableAttemptStatus = "unavailable" | "queued-timeout" | "offline" | "cancelled" | "infra-failed";

export type AuditLegAttempt = {
  runId: string;
  attempt: number;
  leg: string;
  platform: NativePlatform;
  status: "pass" | "fail" | UnavailableAttemptStatus;
  occurredAt: string;
  receiptSha: string;
  reason?: string;
  executionEvidence?: AuditExecutionEvidence;
  runtimeEvidence?: AuditRuntimeEvidence;
};

export type UnavailableSelfHostedAttempt = {
  runId: string;
  attempt: number;
  leg: string;
  platform: NativePlatform;
  profileId?: string;
  status: UnavailableAttemptStatus;
  occurredAt: string;
  receiptSha: string;
  reason: string;
};

export type FailedSelfHostedAttempt = {
  runId: string;
  attempt: number;
  leg: string;
  platform: NativePlatform;
  profileId?: string;
  status: "fail";
  occurredAt: string;
  receiptSha: string;
  reason: string;
};

export type AuditLegEvaluation = {
  trusted: boolean;
  verifiedPassingPlatforms: NativePlatform[];
  unavailableAttempts: UnavailableSelfHostedAttempt[];
  failedAttempts: FailedSelfHostedAttempt[];
  untrustedReasons: string[];
};

export type CandidatePrRecord = {
  pr: number;
  branch: string;
  baseSha: string;
  headSha: string;
  testedMergeSha?: string;
  squashSha: string;
  mergedAt: string;
  mode: "affected" | "full";
  providers: readonly string[];
  receiptsPresent: boolean;
};

type CulpritReplayStepInput = {
  candidate: CandidatePrRecord;
  revision: "base" | "head";
  commitSha: string;
  gate: string;
  targetId: string;
  provider?: string;
};

type CulpritReplayStepResult = {
  outcome: "pass" | "fail" | "flake" | "timeout" | "error" | "missing-evidence";
  runtimeEvidence?: AuditRuntimeEvidence;
  executionEvidence?: AuditExecutionEvidence;
  reason?: string;
};

export type CulpritReplayRunner = (input: CulpritReplayStepInput) => Promise<CulpritReplayStepResult>;

export type CulpritReplayOutcome =
  | {
      status: "confirmed";
      culprits: CandidatePrRecord[];
      replayedCommits: string[];
    }
  | {
      status: "unresolved";
      reason: string;
      remainingCandidatePrs: number[];
      replayedCommits: string[];
    };

type AuditTargetObservation = {
  gate: string;
  targetId: string;
  provider?: string;
  wasSelected: boolean;
  usedCache: boolean;
  cacheKey?: string;
  inputModelHash?: string;
  cacheLookupMiss?: boolean;
  cacheLookupMissReason?: string;
  initialOutcome: "pass" | "fail";
  rerunOutcome?: "pass" | "fail" | "error" | "timeout";
  pr?: number;
};

export type SelectionMissIncident = {
  id: string;
  pr: number;
  provider: string;
  gate: string;
  targetId: string;
  commitSha: string;
  detectedAt: string;
  reason: string;
};

export type StaleCachedPassIncident = {
  id: string;
  gate: string;
  targetId: string;
  cacheKey: string;
  inputModelHash: string;
  detectedAt: string;
  reason: string;
};

export type FlakeIncident = {
  gate: string;
  targetId: string;
  provider?: string;
  detectedAt: string;
  reason: string;
};

export type LookupMissEvent = {
  gate: string;
  targetId: string;
  reason: string;
};

export type UnresolvedIncident = {
  kind: "selection-attribution" | "missing-receipts" | "rerun-inconclusive" | "untrusted-evidence" | "replay-bound";
  gate?: string;
  targetId?: string;
  provider?: string;
  candidatePrs: number[];
  reason: string;
};

type SelectionRecoveryRecord = {
  recoveredAt: string;
  fixCommitSha: string;
  reviewRef: string;
  newModelHash: string;
  conformanceFixtures: string[];
  replayFixtures: string[];
  receiptSha: string;
  evaluatedSha: string;
  executedAt: string;
  activatedAt: string;
  reviewedActivationRef: string;
  approvedBy: string;
};

export type SelectionQuarantineRecord = {
  version: 1;
  scope: "provider" | "repository";
  provider: string;
  modelHash: string;
  detectedAt: string;
  incidentId: string;
  reason: string;
  status: "quarantined" | "recovered";
  recovery?: SelectionRecoveryRecord;
};

type CacheRecoveryRecord = {
  recoveredAt: string;
  fixCommitSha: string;
  reviewRef: string;
  newInputModelHash: string;
  invalidationFixtures: string[];
  receiptSha: string;
  evaluatedSha: string;
  executedAt: string;
  activatedAt: string;
  reviewedActivationRef: string;
  approvedBy: string;
};

export type CacheQuarantineRecord = {
  version: 1;
  gate: string;
  inputModelHash: string;
  cacheKey: string;
  detectedAt: string;
  incidentId: string;
  reason: string;
  status: "quarantined" | "recovered";
  recovery?: CacheRecoveryRecord;
};

export type FreshUncachedFullVerification = {
  uncachedFull: boolean;
  verdict: "pass" | "fail";
  receiptSha: string;
  evaluatedSha: string;
  executedAt: string;
  hasCompleteReceipts: boolean;
  runtimeEvidence?: AuditRuntimeEvidence;
  executionEvidence?: AuditExecutionEvidence;
};

export type ScopedActivationRecord = {
  activationScope: "selection" | "cache";
  activatedTarget: string;
  activatedAt: string;
  reviewedActivationRef: string;
  approvedBy: string;
  recoveryRoute?: "existing-self-hosted" | "hosted-fallback" | "new-vm";
};

export type SelectionRecoveryRequest = {
  provider: string;
  modelHash: string;
  reviewedFix: {
    commitSha: string;
    reviewRef: string;
    newModelHash: string;
  };
  conformanceFixtures: readonly string[];
  replayFixtures: readonly string[];
  freshVerification: FreshUncachedFullVerification;
  activation: ScopedActivationRecord;
  approvers: readonly string[];
  expectedRuntime: ExpectedAuditRuntimePolicy;
  expectedProfiles: readonly ExpectedAuditExecutionProfile[];
  expectedTools: Record<string, string>;
  now: Date;
};

export type CacheRecoveryRequest = {
  gate: string;
  inputModelHash: string;
  reviewedFix: {
    commitSha: string;
    reviewRef: string;
    newInputModelHash: string;
  };
  invalidationFixtures: readonly string[];
  freshVerification: FreshUncachedFullVerification;
  activation: ScopedActivationRecord;
  approvers: readonly string[];
  expectedRuntime: ExpectedAuditRuntimePolicy;
  expectedProfiles: readonly ExpectedAuditExecutionProfile[];
  expectedTools: Record<string, string>;
  now: Date;
};

export type AuditSafetyEvaluationInput = {
  repo: string;
  baseBranch: string;
  policyHash: string;
  audit: SafetyLedgerAuditBinding;
  configuredProviders: readonly string[];
  modelHash: string;
  windowSize?: number;
  timeoutMs: number;
  startedAtMs?: number;
  now: () => number;
  requiredPlatforms: readonly NativePlatform[];
  expectedProfiles: readonly ExpectedAuditExecutionProfile[];
  expectedRuntime: ExpectedAuditRuntimePolicy;
  expectedTools: Record<string, string>;
  legAttempts: readonly AuditLegAttempt[];
  candidatePrs: readonly CandidatePrRecord[];
  observations: readonly AuditTargetObservation[];
  replayRunner?: CulpritReplayRunner;
  priorSelectionQuarantines?: readonly SelectionQuarantineRecord[];
  priorCacheQuarantines?: readonly CacheQuarantineRecord[];
  recoveryActivations?: readonly SafetyLedgerRecoveryScope[];
  missResetAt?: string | null;
  cacheResetAt?: string | null;
  ledgerRuntimeBinding: SafetyLedgerRuntimeBinding;
  ledgerExecutionBinding: SafetyLedgerExecutionBinding;
};

export type SelectedTargetFailure = {
  gate: string;
  targetId: string;
  provider?: string;
  detectedAt: string;
  reason: string;
};

export type AuditSafetyEvaluationResult = {
  trusted: boolean;
  selectionMisses: SelectionMissIncident[];
  staleCachedPasses: StaleCachedPassIncident[];
  failedTargets: SelectedTargetFailure[];
  flakes: FlakeIncident[];
  lookupMisses: LookupMissEvent[];
  unresolved: UnresolvedIncident[];
  unavailableSelfHostedAttempts: UnavailableSelfHostedAttempt[];
  failedSelfHostedAttempts: FailedSelfHostedAttempt[];
  legEvaluation: AuditLegEvaluation;
  windowPrCount: number;
  selectionMissRate: number | null;
  providerIncidence: Record<string, SafetyLedgerProviderIncidence>;
  selectionQuarantines: SelectionQuarantineRecord[];
  cacheQuarantines: CacheQuarantineRecord[];
  payload: SafetyLedgerPayload;
};
