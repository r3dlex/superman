import type { KeyObject } from "node:crypto";
import { parseEd25519PrivateKey, type RemoteWriteProvenance } from "../../src/cache/remoteSigning.ts";
import type {
  ApprovedExecutionProfile,
  ApprovedRuntimeSpec,
  ExpectedProducerRun,
  OperatorSeparationEvidence,
  WriterRoleContext,
} from "../../src/cache/remoteWriter.ts";
import { sha } from "./gateCacheFixtures.ts";

type NativePlatform = "darwin-arm64" | "linux-x64" | "linux-arm64";
type CompiledDigestSet = {
  denortDigest: string;
  compilerDigest: string;
  buildInputsDigest: string;
  artifactDigest: string;
};
type ExpectedAuditRuntimePolicy = {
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
  compiledIdentity?: CompiledDigestSet;
};
type AuditRuntimeEvidence = {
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
  nodeToolHostVersion?: string;
  nodeToolHostDigest?: string;
  realNodeHostVerified?: boolean;
  verifiedBy?: string;
  historicalNodeEvidence?: boolean;
  compiledIdentity?: CompiledDigestSet;
};
type NativeInventory = { recordedAt: string; host: string; runnerVersion: string };
type ExpectedAuditExecutionProfile = {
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
  nativeInventory?: NativeInventory;
};
type AuditExecutionEvidence = {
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
  nativeInventory?: NativeInventory;
  access: {
    tokenPermission: string;
    persistedCredentials: boolean;
    privilegedSecrets: boolean;
  };
  tools: Record<string, string>;
  hostedFallback?: boolean;
  requiresNewVmInfrastructure?: boolean;
};
type AuditLegAttempt = {
  runId: string;
  attempt: number;
  leg: string;
  platform: NativePlatform;
  status: "pass" | "fail" | "unavailable" | "queued-timeout" | "offline" | "cancelled" | "infra-failed";
  occurredAt: string;
  receiptSha: string;
  reason?: string;
  executionEvidence?: AuditExecutionEvidence;
  runtimeEvidence?: AuditRuntimeEvidence;
};
type CandidatePrRecord = {
  pr: number;
  branch: string;
  baseSha: string;
  headSha: string;
  squashSha: string;
  mergedAt: string;
  mode: "affected" | "full";
  providers: readonly string[];
  receiptsPresent: boolean;
};
type SafetyLedgerRuntimeBinding = {
  engine: "deno";
  version: string;
  channel: "stable";
  launchForm: "source" | "compiled";
  hostExecutableDigest: string;
  effectiveConfigDigest: string;
  capabilityPolicyDigest: string;
  declarationsDigest: string;
  toolsDigest: string;
  nodeToolHostVersion?: string;
  nodeToolHostDigest?: string;
  realNodeHostVerified?: boolean;
  compiledIdentity?: CompiledDigestSet;
};
type SafetyLedgerExecutionBinding = {
  profileId: string;
  profilePolicyHash: string;
  platform: string;
  environmentKind: "existing-native" | "existing-image";
  imageDigest?: string;
  nativeInventoryHash?: string;
  runnerSoftware: string;
  accessVerified: boolean;
};
type LatestTrustedAuditIdentity = {
  workflow: string;
  runId: string;
  attempt: number;
  runNumber: number;
  commitSha: string;
  completedAt: string;
  conclusion: "success" | "failure";
  source: "forge-verified" | "remote-unverified";
  artifactDigest?: string;
};
type SafetyLedgerRecoveryScope = {
  kind: "selection" | "cache";
  target: string;
  activatedAt: string;
  fixCommitSha: string;
  reviewRef: string;
  evidenceReceiptSha: string;
  evaluatedSha: string;
  conformanceFixtures: string[];
  newModelHash: string;
};
type SafetyLedgerPayload = {
  version: 1;
  ledgerKind: "optimization-safety";
  repo: string;
  baseBranch: string;
  state: "on" | "off" | "quarantined";
  updatedAt: string;
  policyHash: string;
  audit: {
    workflow: string;
    runId: string;
    attempt: number;
    runNumber: number;
    commitSha: string;
    completedAt: string;
    artifactDigest: string;
  };
  providers: Record<string, "on" | "off" | "quarantined">;
  providerQuarantines: string[];
  cacheQuarantines: string[];
  selectionMissRate: number | null;
  windowPrCount: number;
  providerIncidence: Record<
    string,
    { prCount: number; affectedPrCount: number; missPrCount: number; rate: number | null }
  >;
  missResetAt: string | null;
  cacheResetAt: string | null;
  recoveryActivations: SafetyLedgerRecoveryScope[];
  runtimeIdentity: SafetyLedgerRuntimeBinding;
  executionBinding: SafetyLedgerExecutionBinding;
  unresolvedIncidents: number;
  unavailableSelfHostedAttempts: number;
  reason?: string;
};
type FreshUncachedFullVerification = {
  uncachedFull: boolean;
  verdict: "pass" | "fail";
  receiptSha: string;
  evaluatedSha: string;
  executedAt: string;
  hasCompleteReceipts: boolean;
  runtimeEvidence?: AuditRuntimeEvidence;
  executionEvidence?: AuditExecutionEvidence;
};
type ScopedActivationRecord = {
  activationScope: "selection" | "cache";
  activatedTarget: string;
  activatedAt: string;
  reviewedActivationRef: string;
  approvedBy: string;
  recoveryRoute?: "existing-self-hosted" | "hosted-fallback" | "new-vm";
};
type SelectionQuarantineRecord = {
  version: 1;
  scope: "provider" | "repository";
  provider: string;
  modelHash: string;
  detectedAt: string;
  incidentId: string;
  reason: string;
  status: "quarantined" | "recovered";
};
type CacheQuarantineRecord = {
  version: 1;
  gate: string;
  inputModelHash: string;
  cacheKey: string;
  detectedAt: string;
  incidentId: string;
  reason: string;
  status: "quarantined" | "recovered";
};
type SelectionRecoveryRequest = {
  provider: string;
  modelHash: string;
  reviewedFix: { commitSha: string; reviewRef: string; newModelHash: string };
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
type CacheRecoveryRequest = {
  gate: string;
  inputModelHash: string;
  reviewedFix: { commitSha: string; reviewRef: string; newInputModelHash: string };
  invalidationFixtures: readonly string[];
  freshVerification: FreshUncachedFullVerification;
  activation: ScopedActivationRecord;
  approvers: readonly string[];
  expectedRuntime: ExpectedAuditRuntimePolicy;
  expectedProfiles: readonly ExpectedAuditExecutionProfile[];
  expectedTools: Record<string, string>;
  now: Date;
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
};
type AuditSafetyEvaluationInput = {
  repo: string;
  baseBranch: string;
  policyHash: string;
  audit: SafetyLedgerPayload["audit"];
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
  replayRunner?: (step: {
    candidate: CandidatePrRecord;
    revision: "base" | "head";
    commitSha: string;
    gate: string;
    targetId: string;
    provider?: string;
  }) => Promise<{
    outcome: "pass" | "fail" | "flake" | "error" | "timeout" | "missing-evidence";
    reason?: string;
    runtimeEvidence?: AuditRuntimeEvidence;
    executionEvidence?: AuditExecutionEvidence;
  }>;
  priorSelectionQuarantines?: readonly SelectionQuarantineRecord[];
  priorCacheQuarantines?: readonly CacheQuarantineRecord[];
  recoveryActivations?: readonly SafetyLedgerRecoveryScope[];
  missResetAt?: string | null;
  cacheResetAt?: string | null;
  ledgerRuntimeBinding: SafetyLedgerRuntimeBinding;
  ledgerExecutionBinding: SafetyLedgerExecutionBinding;
};

const AUDIT_NOW_ISO = "2026-12-16T12:00:00.000Z";
export const AUDIT_NOW_MS = Date.parse(AUDIT_NOW_ISO);
export const AUDIT_NOW = () => new Date(AUDIT_NOW_MS);
const AUDIT_WORKFLOW = ".github/workflows/superman.yml";
export const AUDIT_REPO = "acme/widgets";
export const REQUIRED_PLATFORMS: readonly NativePlatform[] = ["darwin-arm64", "linux-x64", "linux-arm64"];

export function makeExpectedRuntime(overrides: Partial<ExpectedAuditRuntimePolicy> = {}): ExpectedAuditRuntimePolicy {
  return {
    version: "2.9.8",
    channel: "stable",
    launchForm: "source",
    hostExecutableDigest: sha("2"),
    effectiveConfigDigest: sha("3"),
    capabilityPolicyDigest: sha("4"),
    declarationsDigest: sha("5"),
    toolsDigest: sha("6"),
    requireRealNodeToolHost: true,
    nodeToolHostVersion: "26.15.0",
    nodeToolHostDigest: sha("7"),
    ...overrides,
  };
}

export function makeRuntimeEvidence(overrides: Partial<AuditRuntimeEvidence> = {}): AuditRuntimeEvidence {
  return {
    engine: "deno",
    version: "2.9.8",
    channel: "stable",
    launchForm: "source",
    hostExecutableDigest: sha("2"),
    effectiveConfigDigest: sha("3"),
    capabilityPolicyDigest: sha("4"),
    declarationsDigest: sha("5"),
    toolsDigest: sha("6"),
    nodeToolHostVersion: "26.15.0",
    nodeToolHostDigest: sha("7"),
    realNodeHostVerified: true,
    ...overrides,
  };
}

export function makeExpectedProfiles(): ExpectedAuditExecutionProfile[] {
  return [
    {
      profileId: "darwin-arm64-native",
      profilePolicyHash: sha("a"),
      platform: "darwin-arm64",
      os: "macos",
      arch: "arm64",
      runnerGroup: "default",
      runsOn: ["self-hosted", "macOS", "ARM64", "r3dlex-org"],
      environmentKind: "existing-native",
      nativeInventory: { recordedAt: "2026-12-10T00:00:00.000Z", host: "mac-studio-1", runnerVersion: "2.338.2" },
    },
    {
      profileId: "linux-x64-native",
      profilePolicyHash: sha("8"),
      platform: "linux-x64",
      os: "linux",
      arch: "x64",
      runnerGroup: "default",
      runsOn: ["self-hosted", "Linux", "X64", "r3dlex-org"],
      environmentKind: "existing-native",
      nativeInventory: { recordedAt: "2026-12-10T00:00:00.000Z", host: "linux-x64-1", runnerVersion: "2.338.2" },
    },
    {
      profileId: "linux-arm64-image",
      profilePolicyHash: sha("b"),
      platform: "linux-arm64",
      os: "linux",
      arch: "arm64",
      runnerGroup: "default",
      runsOn: ["self-hosted", "Linux", "ARM64", "r3dlex-linux-arm64"],
      environmentKind: "existing-image",
      imageDigest: sha("c"),
      imageProvenance: "oci://r3dlex/runner-arm64@2026-12-10",
    },
  ];
}

export function makeExpectedTools(): Record<string, string> {
  return { deno: "2.9.8", archgate: "0.61.0", tsrs: "0.20.1-ts7.1.0-beta" };
}

export function makeExecutionEvidence(
  platform: NativePlatform = "linux-x64",
  overrides: Partial<AuditExecutionEvidence> = {},
): AuditExecutionEvidence {
  const profile = makeExpectedProfiles().find((p) => p.platform === platform) as ExpectedAuditExecutionProfile;
  return {
    profileId: profile.profileId,
    profilePolicyHash: profile.profilePolicyHash,
    platform: profile.platform,
    os: profile.os,
    arch: profile.arch,
    runnerEnvironment: "self-hosted",
    runnerName: `r3dlex-${platform}-1`,
    runnerGroup: profile.runnerGroup,
    runsOn: [...profile.runsOn],
    environmentKind: profile.environmentKind,
    ...(profile.imageDigest ? { imageDigest: profile.imageDigest, imageProvenance: profile.imageProvenance } : {}),
    ...(profile.nativeInventory ? { nativeInventory: { ...profile.nativeInventory } } : {}),
    access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
    tools: makeExpectedTools(),
    ...overrides,
  };
}

export function makePassingLegAttempts(): AuditLegAttempt[] {
  return REQUIRED_PLATFORMS.map((platform, idx) => ({
    runId: "100",
    attempt: 1,
    leg: `gates (${platform})`,
    platform,
    status: "pass",
    occurredAt: "2026-12-16T10:00:00.000Z",
    receiptSha: String(idx + 1).repeat(40),
    executionEvidence: makeExecutionEvidence(platform),
    runtimeEvidence: makeRuntimeEvidence(),
  }));
}

export function makeLedgerRuntimeBinding(
  overrides: Partial<SafetyLedgerRuntimeBinding> = {},
): SafetyLedgerRuntimeBinding {
  return {
    engine: "deno",
    version: "2.9.8",
    channel: "stable",
    launchForm: "source",
    hostExecutableDigest: sha("2"),
    effectiveConfigDigest: sha("3"),
    capabilityPolicyDigest: sha("4"),
    declarationsDigest: sha("5"),
    toolsDigest: sha("6"),
    nodeToolHostVersion: "26.15.0",
    nodeToolHostDigest: sha("7"),
    realNodeHostVerified: true,
    ...overrides,
  };
}

export function makeLedgerExecutionBinding(
  overrides: Partial<SafetyLedgerExecutionBinding> = {},
): SafetyLedgerExecutionBinding {
  return {
    profileId: "linux-x64-native",
    profilePolicyHash: sha("8"),
    platform: "linux-x64",
    environmentKind: "existing-native",
    nativeInventoryHash: sha("9"),
    runnerSoftware: "actions-runner-2.338.2",
    accessVerified: true,
    ...overrides,
  };
}

export function makeLatestTrustedAudit(
  overrides: Partial<LatestTrustedAuditIdentity> = {},
): LatestTrustedAuditIdentity {
  return {
    workflow: AUDIT_WORKFLOW,
    runId: "100",
    attempt: 1,
    runNumber: 10,
    commitSha: "a".repeat(40),
    completedAt: "2026-12-16T10:00:00.000Z",
    conclusion: "success",
    source: "forge-verified",
    ...overrides,
  };
}

export function makeSafetyLedgerPayload(
  policyHash: string,
  overrides: Partial<SafetyLedgerPayload> = {},
): SafetyLedgerPayload {
  return {
    version: 1,
    ledgerKind: "optimization-safety",
    repo: AUDIT_REPO,
    baseBranch: "main",
    state: "on",
    updatedAt: "2026-12-16T10:00:00.000Z",
    policyHash,
    audit: {
      workflow: AUDIT_WORKFLOW,
      runId: "100",
      attempt: 1,
      runNumber: 10,
      commitSha: "a".repeat(40),
      completedAt: "2026-12-16T10:00:00.000Z",
      artifactDigest: sha("1"),
    },
    providers: { ts: "on", glob: "on" },
    providerQuarantines: [],
    cacheQuarantines: [],
    selectionMissRate: 0,
    windowPrCount: 10,
    providerIncidence: {
      ts: { prCount: 10, affectedPrCount: 10, missPrCount: 0, rate: 0 },
    },
    missResetAt: null,
    cacheResetAt: null,
    recoveryActivations: [],
    runtimeIdentity: makeLedgerRuntimeBinding(),
    executionBinding: makeLedgerExecutionBinding(),
    unresolvedIncidents: 0,
    unavailableSelfHostedAttempts: 0,
    ...overrides,
  };
}

export function makeWriterProvenance(
  payload: SafetyLedgerPayload,
  overrides: Partial<RemoteWriteProvenance> = {},
): RemoteWriteProvenance {
  return {
    repo: payload.repo,
    ref: `refs/heads/${payload.baseBranch}`,
    branch: payload.baseBranch,
    eventName: "schedule",
    runId: payload.audit.runId,
    attempt: payload.audit.attempt,
    commitSha: payload.audit.commitSha,
    artifactDigest: payload.audit.artifactDigest,
    profileId: payload.executionBinding.profileId,
    profilePolicyHash: payload.executionBinding.profilePolicyHash,
    platform: payload.executionBinding.platform,
    runtimeEngine: payload.runtimeIdentity.engine,
    runtimeVersion: payload.runtimeIdentity.version,
    runtimeLaunchForm: payload.runtimeIdentity.launchForm,
    runtimeExecutableDigest: payload.runtimeIdentity.hostExecutableDigest,
    ...overrides,
  };
}

export function signLedgerFixtureWith<TEnvelope extends { schema: string }>(
  signFn: (params: {
    payload: SafetyLedgerPayload;
    provenance: RemoteWriteProvenance;
    privateKey: KeyObject;
    privateKeyPublicId: string;
    trustedPublicKey: string;
    signedAt: string;
  }) => { ok: true; envelope: TEnvelope; serialized: string } | { ok: false; reason: string },
  params: {
    payload: SafetyLedgerPayload;
    privateKeyPem: string;
    publicKeyPem: string;
    signedAt?: string;
    provenanceOverrides?: Partial<RemoteWriteProvenance>;
  },
): { envelope: TEnvelope; serialized: string } {
  const priv = parseEd25519PrivateKey(params.privateKeyPem);
  if (!priv.ok) throw new Error(priv.reason);
  const signed = signFn({
    payload: params.payload,
    provenance: makeWriterProvenance(params.payload, params.provenanceOverrides),
    privateKey: priv.key,
    privateKeyPublicId: priv.publicKeyId,
    trustedPublicKey: params.publicKeyPem,
    signedAt: params.signedAt ?? "2026-12-16T10:05:00.000Z",
  });
  if (!signed.ok) throw new Error(signed.reason);
  return { envelope: signed.envelope, serialized: signed.serialized };
}

export function makeWriterContext(overrides: Partial<WriterRoleContext> = {}): WriterRoleContext {
  return {
    role: "safety-ledger-writer",
    executionClass: "data-only-writer",
    environmentName: "superman-cache-write",
    eventName: "schedule",
    projectHooksDisabled: true,
    sourceExecutionDisabled: true,
    ...overrides,
  };
}

export function makeOperatorSeparation(
  overrides: Partial<OperatorSeparationEvidence> = {},
): OperatorSeparationEvidence {
  return {
    credentialSeparationVerified: true,
    protectedWriterStorageVerified: true,
    persistentHostLimitsRecorded: true,
    ...overrides,
  };
}

export function makeExpectedProducerRun(
  payload: SafetyLedgerPayload,
  overrides: Partial<ExpectedProducerRun> = {},
): ExpectedProducerRun {
  return {
    repo: payload.repo,
    baseBranch: payload.baseBranch,
    runId: payload.audit.runId,
    attempt: payload.audit.attempt,
    commitSha: payload.audit.commitSha,
    ref: `refs/heads/${payload.baseBranch}`,
    eventName: "schedule",
    artifactDigest: payload.audit.artifactDigest,
    ...overrides,
  };
}

export function makeApprovedWriterProfiles(): ApprovedExecutionProfile[] {
  return [
    {
      profileId: "linux-x64-native",
      profilePolicyHash: sha("8"),
      platform: "linux-x64",
      environmentKind: "existing-native",
    },
    {
      profileId: "darwin-arm64-native",
      profilePolicyHash: sha("a"),
      platform: "macos-arm64",
      environmentKind: "existing-native",
    },
    {
      profileId: "linux-arm64-image",
      profilePolicyHash: sha("b"),
      platform: "linux-arm64",
      environmentKind: "existing-image",
      imageDigest: sha("c"),
    },
  ];
}

export function makeApprovedWriterRuntimes(): ApprovedRuntimeSpec[] {
  return [
    {
      engine: "deno",
      version: "2.9.8",
      channel: "stable",
      launchForm: "source",
      hostExecutableDigest: sha("2"),
    },
  ];
}

export function makeHexCommit(index: number): string {
  return index.toString(16).padStart(40, "0");
}

export function makeCandidatePr(index: number, overrides: Partial<CandidatePrRecord> = {}): CandidatePrRecord {
  const baseSha = makeHexCommit(index);
  const headSha = makeHexCommit(index + 1);
  return {
    pr: 100 + index,
    branch: `ticket/demo-${index}`,
    baseSha,
    headSha,
    squashSha: headSha,
    mergedAt: new Date(Date.parse("2026-12-15T00:00:00.000Z") + index * 60_000).toISOString(),
    mode: "affected",
    providers: ["ts"],
    receiptsPresent: true,
    ...overrides,
  };
}

export function makeLinearPrWindow(count: number, providers: readonly string[] = ["ts"]): CandidatePrRecord[] {
  return Array.from({ length: count }, (_, idx) => makeCandidatePr(idx + 1, { providers: [...providers] }));
}

export function makeBaseAuditEvaluationInput(
  overrides: Partial<AuditSafetyEvaluationInput> = {},
): AuditSafetyEvaluationInput {
  return {
    repo: AUDIT_REPO,
    baseBranch: "main",
    policyHash: sha("f"),
    audit: {
      workflow: AUDIT_WORKFLOW,
      runId: "100",
      attempt: 1,
      runNumber: 10,
      commitSha: "a".repeat(40),
      completedAt: "2026-12-16T10:00:00.000Z",
      artifactDigest: sha("1"),
    },
    configuredProviders: ["ts", "elixir"],
    modelHash: sha("d"),
    windowSize: 50,
    timeoutMs: 60_000,
    startedAtMs: AUDIT_NOW_MS,
    now: () => AUDIT_NOW_MS,
    requiredPlatforms: REQUIRED_PLATFORMS,
    expectedProfiles: makeExpectedProfiles(),
    expectedRuntime: makeExpectedRuntime(),
    expectedTools: makeExpectedTools(),
    legAttempts: makePassingLegAttempts(),
    candidatePrs: makeLinearPrWindow(2),
    observations: [],
    ledgerRuntimeBinding: makeLedgerRuntimeBinding(),
    ledgerExecutionBinding: makeLedgerExecutionBinding(),
    ...overrides,
  };
}

export function makeFreshVerification(
  overrides: Partial<FreshUncachedFullVerification> = {},
): FreshUncachedFullVerification {
  return {
    uncachedFull: true,
    verdict: "pass",
    receiptSha: "e".repeat(40),
    evaluatedSha: "f".repeat(40),
    executedAt: "2026-12-16T11:00:00.000Z",
    hasCompleteReceipts: true,
    runtimeEvidence: makeRuntimeEvidence(),
    executionEvidence: makeExecutionEvidence("linux-x64"),
    ...overrides,
  };
}

export function makeSelectionQuarantine(overrides: Partial<SelectionQuarantineRecord> = {}): SelectionQuarantineRecord {
  return {
    version: 1,
    scope: "provider",
    provider: "ts",
    modelHash: sha("d"),
    detectedAt: "2026-12-16T10:00:00.000Z",
    incidentId: "miss-100-1-1",
    reason: "confirmed selection miss in PR #102 for ts/test/app.test.ts",
    status: "quarantined",
    ...overrides,
  };
}

export function makeCacheQuarantine(overrides: Partial<CacheQuarantineRecord> = {}): CacheQuarantineRecord {
  return {
    version: 1,
    gate: "G5",
    inputModelHash: sha("d"),
    cacheKey: sha("5"),
    detectedAt: "2026-12-16T10:00:00.000Z",
    incidentId: "stale-100-1-1",
    reason: "confirmed stale cached pass for G5/repo:jscpd",
    status: "quarantined",
    ...overrides,
  };
}

export function makeSelectionRecoveryRequest(
  overrides: Partial<SelectionRecoveryRequest> = {},
): SelectionRecoveryRequest {
  return {
    provider: "ts",
    modelHash: sha("d"),
    reviewedFix: {
      commitSha: "b".repeat(40),
      reviewRef: "PR #201",
      newModelHash: sha("e"),
    },
    conformanceFixtures: ["test/affected.tsProvider.test.ts"],
    replayFixtures: ["test/audit.replayAndEvidence.test.ts"],
    freshVerification: makeFreshVerification(),
    activation: {
      activationScope: "selection",
      activatedTarget: "ts",
      activatedAt: "2026-12-16T11:30:00.000Z",
      reviewedActivationRef: "spec/activate-ts-selection",
      approvedBy: "br4vesirrobin",
      recoveryRoute: "existing-self-hosted",
    },
    approvers: ["br4vesirrobin"],
    expectedRuntime: makeExpectedRuntime(),
    expectedProfiles: makeExpectedProfiles(),
    expectedTools: makeExpectedTools(),
    now: AUDIT_NOW(),
    ...overrides,
  };
}

export function makeCacheRecoveryRequest(overrides: Partial<CacheRecoveryRequest> = {}): CacheRecoveryRequest {
  return {
    gate: "G5",
    inputModelHash: sha("d"),
    reviewedFix: {
      commitSha: "c".repeat(40),
      reviewRef: "PR #202",
      newInputModelHash: sha("e"),
    },
    invalidationFixtures: ["test/gateCache.invalidation.test.ts"],
    freshVerification: makeFreshVerification(),
    activation: {
      activationScope: "cache",
      activatedTarget: "G5",
      activatedAt: "2026-12-16T11:30:00.000Z",
      reviewedActivationRef: "spec/activate-g5-cache",
      approvedBy: "br4vesirrobin",
      recoveryRoute: "existing-self-hosted",
    },
    approvers: ["br4vesirrobin"],
    expectedRuntime: makeExpectedRuntime(),
    expectedProfiles: makeExpectedProfiles(),
    expectedTools: makeExpectedTools(),
    now: AUDIT_NOW(),
    ...overrides,
  };
}
