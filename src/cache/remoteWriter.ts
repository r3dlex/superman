import type { SafetyLedgerSummary } from "../affected/types.ts";
import { asObject, nonEmptyText } from "../json.ts";
import { evaluateRemotePublishPermission } from "./eligibility.ts";
import { isHexSha, isSha256Digest, validateStageIdentities } from "./key.ts";
import { loadSigningPrivateKeyFromEnv, type RemoteWriteProvenance, signRemoteCacheEnvelope } from "./remoteSigning.ts";
import {
  buildRemoteObjectLocation,
  defaultRemoteFetch,
  fetchWithTimeout,
  type RemoteCacheConfig,
  type RemoteFetch,
  resolveRemoteRegion,
  resolveRemoteWriteCredentials,
  validateRemoteCacheUrl,
} from "./remoteTransport.ts";
import { signAwsV4Request } from "./sigv4.ts";
import { validateCacheEntry } from "./store.ts";
import type { ExecutionIdentityInput, GateCacheEntry, RuntimeCacheIdentity, StalePassLockoutRecord } from "./types.ts";

export type WriterRoleContext = {
  role: string;
  executionClass: string;
  environmentName: string;
  eventName: string;
  projectHooksDisabled: boolean;
  sourceExecutionDisabled: boolean;
};

export type ExpectedProducerRun = {
  repo: string;
  baseBranch: string;
  runId: string;
  attempt: number;
  commitSha: string;
  ref: string;
  eventName: "push" | "schedule";
  artifactDigest: string;
};

export type ApprovedExecutionProfile = {
  profileId: string;
  profilePolicyHash: string;
  platform: string;
  environmentKind: "existing-native" | "existing-image";
  imageDigest?: string;
};

export type ApprovedRuntimeSpec = {
  engine: "deno" | "node";
  version: string;
  channel: string;
  launchForm: "source" | "compiled";
  hostExecutableDigest: string;
};

export type OperatorSeparationEvidence = {
  credentialSeparationVerified: boolean;
  protectedWriterStorageVerified: boolean;
  persistentHostLimitsRecorded: boolean;
};

export type PublishRemoteCacheParams = {
  config: RemoteCacheConfig;
  writerContext: WriterRoleContext;
  env: Record<string, string | undefined>;
  entry: GateCacheEntry;
  safetyLedger: SafetyLedgerSummary;
  lockouts?: readonly StalePassLockoutRecord[];
  globalLockoutReason?: string;
  expectedRun: ExpectedProducerRun;
  actualArtifactDigest: string;
  producerReceipt: Record<string, unknown>;
  producerExecutionIdentity: ExecutionIdentityInput;
  producerRuntimeIdentity: RuntimeCacheIdentity;
  consumerExecutionIdentity?: ExecutionIdentityInput;
  consumerRuntimeIdentity?: RuntimeCacheIdentity;
  approvedProfiles: readonly ApprovedExecutionProfile[];
  approvedRuntimes: readonly ApprovedRuntimeSpec[];
  operatorSeparation: OperatorSeparationEvidence;
  region?: string;
  allowInsecureLoopback?: boolean;
  timeoutMs?: number;
  fetchFn?: RemoteFetch;
  now?: () => Date;
};

export type PublishRemoteCacheOutcome =
  | {
      ok: true;
      objectKey: string;
      url: string;
      keyId: string;
      signature: string;
      serialized: string;
    }
  | {
      ok: false;
      kind: "role-refused" | "eligibility-refused" | "provenance-refused" | "credential-missing" | "transport-error";
      reason: string;
    };

const WRITER_ENVIRONMENT = "superman-cache-write";
const DEFAULT_WRITE_TIMEOUT_MS = 10_000;

function validateWriterBoundary(
  writerContext: WriterRoleContext,
  env: Record<string, string | undefined>,
  baseBranch: string,
): string | undefined {
  if (writerContext.role !== "cache-writer") {
    return `writer operation refused for non-writer role: ${writerContext.role}`;
  }
  if (writerContext.executionClass !== "data-only-writer") {
    return `writer operation requires data-only-writer executionClass, got ${writerContext.executionClass}`;
  }
  if (!writerContext.projectHooksDisabled || !writerContext.sourceExecutionDisabled) {
    return "writer operation requires project hooks and source execution to be disabled";
  }
  if (writerContext.environmentName !== WRITER_ENVIRONMENT) {
    return `writer operation requires protected environment ${WRITER_ENVIRONMENT}`;
  }
  if (writerContext.eventName !== "push" && writerContext.eventName !== "schedule") {
    return `writer operation refuses event ${writerContext.eventName}`;
  }
  const envRole = nonEmptyText(env.SUPERMAN_JOB_ROLE);
  if (envRole !== "cache-writer") {
    return "SUPERMAN_JOB_ROLE must be cache-writer to enter remote cache writer";
  }
  if (env.SUPERMAN_SOURCE_EXECUTION === "1" || env.SUPERMAN_SOURCE_EXECUTION === "true") {
    return "source-execution jobs cannot enter the remote cache writer";
  }
  const envEvent = nonEmptyText(env.GITHUB_EVENT_NAME);
  if (envEvent !== "push" && envEvent !== "schedule") {
    return `GITHUB_EVENT_NAME ${String(envEvent)} is not authorized for remote cache writes`;
  }
  if (envEvent !== writerContext.eventName) {
    return "GITHUB_EVENT_NAME mismatches writerContext.eventName";
  }
  const expectedRef = `refs/heads/${baseBranch}`;
  if (nonEmptyText(env.GITHUB_REF) !== expectedRef) {
    return `GITHUB_REF must be ${expectedRef} for remote cache writes`;
  }
  return undefined;
}

function receiptContainsFreshPassingResult(receipt: Record<string, unknown>, entry: GateCacheEntry): boolean {
  if (!Array.isArray(receipt.results)) return false;
  const objects = receipt.results.map(asObject).filter((item): item is Record<string, unknown> => item !== undefined);
  const hasFreshG2 = objects.some((obj) => obj.gate === "G2" && obj.status === "pass" && obj.cached === undefined);
  const exactMatches = objects.filter((obj) => obj.gate === entry.gate && obj.target === entry.target);
  if (exactMatches.length > 0) {
    const exactFreshPass = exactMatches.every((obj) => obj.status === "pass" && obj.cached === undefined);
    return entry.gate.startsWith("G2-") ? hasFreshG2 && exactFreshPass : exactFreshPass;
  }
  if (entry.gate.startsWith("G2-")) return hasFreshG2;
  return objects.some(
    (obj) => obj.gate === entry.gate && obj.target === undefined && obj.status === "pass" && obj.cached === undefined,
  );
}

function validateProducerProvenance(
  params: PublishRemoteCacheParams,
): { ok: true; profileId: string } | { ok: false; reason: string } {
  const {
    entry,
    expectedRun,
    actualArtifactDigest,
    producerReceipt,
    producerExecutionIdentity,
    producerRuntimeIdentity,
    consumerExecutionIdentity,
    consumerRuntimeIdentity,
    approvedProfiles,
    approvedRuntimes,
    operatorSeparation,
  } = params;

  if (
    !operatorSeparation.credentialSeparationVerified ||
    !operatorSeparation.protectedWriterStorageVerified ||
    !operatorSeparation.persistentHostLimitsRecorded
  ) {
    return {
      ok: false,
      reason: "operator credential-separation, protected storage, and persistent-host limit evidence is required",
    };
  }
  if (!nonEmptyText(expectedRun.repo) || !nonEmptyText(expectedRun.baseBranch) || !nonEmptyText(expectedRun.runId)) {
    return { ok: false, reason: "expected producer run identity is incomplete" };
  }
  if (!Number.isSafeInteger(expectedRun.attempt) || expectedRun.attempt < 1) {
    return { ok: false, reason: "expected producer attempt must be a positive integer" };
  }
  if (!isHexSha(expectedRun.commitSha)) {
    return { ok: false, reason: "expected producer commitSha is invalid" };
  }
  const expectedRef = `refs/heads/${expectedRun.baseBranch}`;
  if (expectedRun.ref !== expectedRef) {
    return { ok: false, reason: `producer ref ${expectedRun.ref} does not match ${expectedRef}` };
  }
  if (!isSha256Digest(expectedRun.artifactDigest) || !isSha256Digest(actualArtifactDigest)) {
    return { ok: false, reason: "producer artifact digest must be a valid sha256 digest" };
  }
  if (expectedRun.artifactDigest !== actualArtifactDigest) {
    return { ok: false, reason: "producer artifact digest mismatch" };
  }
  if (entry.producerBranch !== expectedRun.baseBranch) {
    return { ok: false, reason: "cache entry producerBranch does not match baseBranch" };
  }
  if (
    entry.producerSha !== expectedRun.commitSha ||
    entry.producerRunId !== expectedRun.runId ||
    entry.producerAttempt !== expectedRun.attempt
  ) {
    return { ok: false, reason: "cache entry provenance does not match expected producing run" };
  }
  if (
    producerReceipt.schema !== "superman.receipt/1" ||
    (producerReceipt.kind !== "gate.ci" && producerReceipt.kind !== "gate.nightly") ||
    producerReceipt.repo !== expectedRun.repo ||
    producerReceipt.headSha !== expectedRun.commitSha ||
    producerReceipt.evaluatedSha !== expectedRun.commitSha ||
    producerReceipt.verdict !== "pass"
  ) {
    return { ok: false, reason: "producer receipt failed identity or passing-verdict verification" };
  }
  const integrity = asObject(producerReceipt.inputIntegrity);
  if (integrity?.status !== "pass") {
    return { ok: false, reason: "producer receipt lacks passing inputIntegrity" };
  }
  if (!receiptContainsFreshPassingResult(producerReceipt, entry)) {
    return { ok: false, reason: `producer receipt lacks fresh passing result for ${entry.gate}/${entry.target}` };
  }

  const stageIdentityErr = validateStageIdentities(producerExecutionIdentity, producerRuntimeIdentity);
  if (stageIdentityErr) return { ok: false, reason: stageIdentityErr };
  if (producerRuntimeIdentity.profileApproved !== true) {
    return { ok: false, reason: "producer runtime identity lacks explicit profile approval" };
  }

  const matchedRuntime = approvedRuntimes.find(
    (rt) =>
      rt.engine === producerRuntimeIdentity.engine &&
      rt.version === producerRuntimeIdentity.version &&
      rt.channel === producerRuntimeIdentity.channel &&
      rt.launchForm === producerRuntimeIdentity.launchForm &&
      rt.hostExecutableDigest === producerRuntimeIdentity.hostExecutableDigest,
  );
  if (!matchedRuntime) {
    return { ok: false, reason: "producer runtime identity is not in the approved runtime set" };
  }

  const matchedProfile = approvedProfiles.find(
    (profile) =>
      profile.profilePolicyHash === producerExecutionIdentity.profilePolicyHash &&
      profile.platform === producerExecutionIdentity.platform &&
      (profile.environmentKind === "existing-image"
        ? nonEmptyText(profile.imageDigest) !== undefined &&
          producerExecutionIdentity.imageIdentity?.digest === profile.imageDigest
        : producerExecutionIdentity.imageIdentity === undefined),
  );
  if (!matchedProfile) {
    return { ok: false, reason: "producer execution profile is not in the approved profile set" };
  }

  if (consumerRuntimeIdentity) {
    if (
      consumerRuntimeIdentity.engine !== producerRuntimeIdentity.engine ||
      consumerRuntimeIdentity.version !== producerRuntimeIdentity.version ||
      consumerRuntimeIdentity.launchForm !== producerRuntimeIdentity.launchForm ||
      consumerRuntimeIdentity.hostExecutableDigest !== producerRuntimeIdentity.hostExecutableDigest
    ) {
      return { ok: false, reason: "consumer runtime identity mismatches producer runtime identity" };
    }
  }
  if (consumerExecutionIdentity) {
    if (
      consumerExecutionIdentity.platform !== producerExecutionIdentity.platform ||
      consumerExecutionIdentity.profilePolicyHash !== producerExecutionIdentity.profilePolicyHash ||
      consumerExecutionIdentity.imageIdentity?.digest !== producerExecutionIdentity.imageIdentity?.digest
    ) {
      return { ok: false, reason: "consumer execution identity mismatches producer execution identity" };
    }
  }
  return { ok: true, profileId: matchedProfile.profileId };
}

export async function publishRemoteCacheEntry(params: PublishRemoteCacheParams): Promise<PublishRemoteCacheOutcome> {
  const roleErr = validateWriterBoundary(params.writerContext, params.env, params.expectedRun.baseBranch);
  if (roleErr) return { ok: false, kind: "role-refused", reason: roleErr };

  const eligibility = evaluateRemotePublishPermission({
    gate: params.entry.gate,
    safetyLedger: params.safetyLedger,
    lockouts: params.lockouts,
    globalLockoutReason: params.globalLockoutReason,
    runtimeProfileApproved: params.producerRuntimeIdentity.profileApproved,
    corpusScope: params.entry.corpusScope,
  });
  if (!eligibility.allowed) {
    return { ok: false, kind: "eligibility-refused", reason: eligibility.reasons.join("; ") };
  }

  const entryCheck = validateCacheEntry(params.entry, {
    key: params.entry.key,
    gate: params.entry.gate,
    target: params.entry.target,
    repo: params.expectedRun.repo,
    tier: "remote",
    allowedNamespaces: ["main"],
    consumerRefKind: "main",
    corpusScope: params.entry.corpusScope,
  });
  if (!entryCheck.ok) {
    return { ok: false, kind: "provenance-refused", reason: entryCheck.reason };
  }

  const provenanceCheck = validateProducerProvenance(params);
  if (!provenanceCheck.ok) {
    return { ok: false, kind: "provenance-refused", reason: provenanceCheck.reason };
  }

  const urlCheck = validateRemoteCacheUrl(params.config.url, params.allowInsecureLoopback);
  if (!urlCheck.ok) return { ok: false, kind: "credential-missing", reason: urlCheck.reason };
  const trustedPublicKey = nonEmptyText(params.config.publicKey);
  if (!trustedPublicKey) {
    return { ok: false, kind: "credential-missing", reason: "remote cache publicKey is not configured" };
  }

  const writeCreds = resolveRemoteWriteCredentials(params.env);
  if (!writeCreds) {
    return { ok: false, kind: "credential-missing", reason: "remote cache write credentials are missing" };
  }
  const signingKey = loadSigningPrivateKeyFromEnv(params.env);
  if (!signingKey.ok) {
    return { ok: false, kind: "credential-missing", reason: signingKey.reason };
  }

  const location = buildRemoteObjectLocation({
    baseUrl: urlCheck.baseUrl,
    bucketPrefix: params.config.bucketPrefix,
    repo: params.expectedRun.repo,
    key: entryCheck.entry.key,
  });
  if (!location.ok) return { ok: false, kind: "provenance-refused", reason: location.reason };

  const now = (params.now ?? (() => new Date()))();
  const provenance: RemoteWriteProvenance = {
    repo: params.expectedRun.repo,
    ref: params.expectedRun.ref,
    branch: params.expectedRun.baseBranch,
    eventName: params.expectedRun.eventName,
    runId: params.expectedRun.runId,
    attempt: params.expectedRun.attempt,
    commitSha: params.expectedRun.commitSha,
    artifactDigest: params.expectedRun.artifactDigest,
    profileId: provenanceCheck.profileId,
    profilePolicyHash: params.producerExecutionIdentity.profilePolicyHash,
    platform: params.producerExecutionIdentity.platform,
    runtimeEngine: params.producerRuntimeIdentity.engine,
    runtimeVersion: params.producerRuntimeIdentity.version,
    runtimeLaunchForm: params.producerRuntimeIdentity.launchForm,
    runtimeExecutableDigest: params.producerRuntimeIdentity.hostExecutableDigest,
  };
  const signed = signRemoteCacheEnvelope({
    entry: entryCheck.entry,
    provenance,
    privateKey: signingKey.key,
    privateKeyPublicId: signingKey.publicKeyId,
    trustedPublicKey,
    signedAt: now.toISOString(),
  });
  if (!signed.ok) {
    return { ok: false, kind: "credential-missing", reason: signed.reason };
  }

  const signedReq = signAwsV4Request({
    method: "PUT",
    url: location.url,
    region: resolveRemoteRegion(params.env, params.region),
    service: "s3",
    accessKeyId: writeCreds.accessKeyId,
    secretAccessKey: writeCreds.secretAccessKey,
    sessionToken: writeCreds.sessionToken,
    headers: { "content-type": "application/json" },
    body: signed.serialized,
    now,
  });
  const fetchFn = params.fetchFn ?? defaultRemoteFetch;
  const timeoutMs = params.timeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;
  const response = await fetchWithTimeout(
    fetchFn,
    location.url,
    { method: "PUT", headers: signedReq.headers, body: signed.serialized },
    timeoutMs,
  );
  if (!response.ok) return { ok: false, kind: "transport-error", reason: response.reason };
  if (response.response.status < 200 || response.response.status >= 300) {
    return {
      ok: false,
      kind: "transport-error",
      reason: `remote cache PUT failed with HTTP ${response.response.status}`,
    };
  }
  return {
    ok: true,
    objectKey: location.objectKey,
    url: location.url,
    keyId: signed.envelope.keyId,
    signature: signed.envelope.signature,
    serialized: signed.serialized,
  };
}
