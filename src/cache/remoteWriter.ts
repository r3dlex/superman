import type { SafetyLedgerSummary } from "../affected/types.ts";
import { canonicalJson } from "../canonicalJson.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import { evaluateRemotePublishPermission } from "./eligibility.ts";
import { isHexSha, isSha256Digest, normalizeSha256Digest, validateStageIdentities } from "./key.ts";
import { loadSigningPrivateKeyFromEnv, type RemoteWriteProvenance, signRemoteCacheEnvelope } from "./remoteSigning.ts";
import {
  buildRemoteObjectLocation,
  cancelResponseBody,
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
  profileHash?: string;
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

export function validateTrustedWriterBoundary(
  writerContext: WriterRoleContext,
  env: Record<string, string | undefined>,
  baseBranch: string,
  allowedRoles: readonly string[] = ["cache-writer"],
): string | undefined {
  if (!allowedRoles.includes(writerContext.role)) {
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
  if (envRole !== writerContext.role) {
    return `SUPERMAN_JOB_ROLE must be ${writerContext.role} to enter remote cache writer`;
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

const CANONICAL_UNTARGETED_TARGET: Partial<Record<string, string>> = {
  "G2-test": "repo:test",
  "G2-typecheck": "repo:typecheck",
  G3: "repo:knip",
  G5: "repo:jscpd",
  G10: "repo:biome",
};

export function normalizePlatformId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  return raw.startsWith("darwin-") ? `macos-${raw.slice("darwin-".length)}` : raw;
}

function isFreshPassingResultForEntry(obj: Record<string, unknown>, entry: GateCacheEntry): boolean {
  if (obj.status !== "pass" || obj.cached !== undefined) return false;
  const cacheAttempt = asObject(asObject(obj.evidence)?.cacheAttempt);
  if (cacheAttempt) {
    if (cacheAttempt.hit === true) return false;
    if (cacheAttempt.key !== undefined && cacheAttempt.key !== entry.key) return false;
  }
  return true;
}

function isAggregateFreshG2Pass(obj: Record<string, unknown>): boolean {
  if (obj.status !== "pass" || obj.cached !== undefined) return false;
  const cacheAttempt = asObject(asObject(obj.evidence)?.cacheAttempt);
  return cacheAttempt?.hit !== true;
}

function receiptContainsFreshPassingResult(receipt: Record<string, unknown>, entry: GateCacheEntry): boolean {
  if (!Array.isArray(receipt.results)) return false;
  const objects = receipt.results.map(asObject).filter((item): item is Record<string, unknown> => item !== undefined);
  if (objects.some((obj) => obj.status === "fail" || obj.status === "deferred")) return false;
  const exactMatches = objects.filter((obj) => obj.gate === entry.gate && obj.target === entry.target);
  if (exactMatches.some((obj) => !isFreshPassingResultForEntry(obj, entry))) return false;
  if (entry.gate.startsWith("G2-")) {
    const g2Entries = objects.filter((obj) => obj.gate === "G2");
    if (g2Entries.length === 0 || !g2Entries.every(isAggregateFreshG2Pass)) return false;
    if (exactMatches.length > 0) return true;
    if (objects.some((obj) => typeof obj.gate === "string" && obj.gate.startsWith("G2-"))) return false;
    return entry.target === CANONICAL_UNTARGETED_TARGET[entry.gate];
  }
  const untargetedMatches = objects.filter((obj) => obj.gate === entry.gate && obj.target === undefined);
  if (untargetedMatches.some((obj) => !isFreshPassingResultForEntry(obj, entry))) return false;
  if (exactMatches.length > 0) return true;
  if (objects.some((obj) => obj.gate === entry.gate && obj.target !== undefined)) return false;
  return untargetedMatches.length > 0 && entry.target === CANONICAL_UNTARGETED_TARGET[entry.gate];
}

export function validateProducerReceiptHeader(
  producerReceipt: Record<string, unknown>,
  expectedRun: ExpectedProducerRun,
  allowFailVerdict = false,
): string | undefined {
  const expectedReceiptKind = expectedRun.eventName === "schedule" ? "gate.nightly" : "gate.ci";
  const verdictOk = allowFailVerdict
    ? producerReceipt.verdict === "pass" || producerReceipt.verdict === "fail"
    : producerReceipt.verdict === "pass";
  if (
    producerReceipt.schema !== "superman.receipt/1" ||
    producerReceipt.kind !== expectedReceiptKind ||
    producerReceipt.repo !== expectedRun.repo ||
    producerReceipt.branch !== expectedRun.baseBranch ||
    producerReceipt.prKind !== undefined ||
    producerReceipt.testedMergeSha !== expectedRun.commitSha ||
    producerReceipt.headSha !== expectedRun.commitSha ||
    producerReceipt.evaluatedSha !== expectedRun.commitSha ||
    !verdictOk
  ) {
    return "producer receipt failed identity or passing-verdict verification";
  }
  const integrity = asObject(producerReceipt.inputIntegrity);
  if (integrity?.status !== "pass") {
    return "producer receipt lacks passing inputIntegrity";
  }
  return undefined;
}

export function validateReceiptIdentities(
  params: {
    producerReceipt: Record<string, unknown>;
    expectedRun: ExpectedProducerRun;
    producerExecutionIdentity: { platform: string; profilePolicyHash: string };
    producerRuntimeIdentity: {
      engine: string;
      version: string;
      channel: string;
      launchForm: string;
      hostExecutableDigest: string;
    };
  },
  receiptExec: Record<string, unknown>,
  matchedProfile: ApprovedExecutionProfile,
): string | undefined {
  const { producerReceipt, expectedRun, producerExecutionIdentity, producerRuntimeIdentity } = params;
  if (nonEmptyText(receiptExec.profileId) !== matchedProfile.profileId) {
    return "producer receipt executionIdentity profileId mismatches approved profile";
  }
  const receiptRunId =
    typeof receiptExec.runId === "string" || typeof receiptExec.runId === "number"
      ? String(receiptExec.runId)
      : undefined;
  if (
    receiptRunId !== expectedRun.runId ||
    receiptExec.attempt !== expectedRun.attempt ||
    receiptExec.ref !== expectedRun.ref ||
    receiptExec.eventName !== expectedRun.eventName ||
    normalizePlatformId(receiptExec.platform) !== normalizePlatformId(producerExecutionIdentity.platform)
  ) {
    return "producer receipt executionIdentity mismatches expected run or execution profile";
  }
  if (receiptExec.repository !== expectedRun.repo) {
    return "producer receipt executionIdentity repository mismatches expected repo";
  }
  const expectedProfileHash =
    matchedProfile.profileHash !== undefined
      ? normalizeSha256Digest(matchedProfile.profileHash)
      : producerExecutionIdentity.profilePolicyHash;
  if (!expectedProfileHash || normalizeSha256Digest(receiptExec.profileHash) !== expectedProfileHash) {
    return "producer receipt executionIdentity profileHash mismatches approved profile";
  }
  if (receiptExec.environmentKind !== matchedProfile.environmentKind) {
    return "producer receipt executionIdentity environmentKind mismatches approved profile";
  }
  if (matchedProfile.environmentKind === "existing-image") {
    const expectedImageDigest = normalizeSha256Digest(matchedProfile.imageDigest);
    if (!expectedImageDigest || normalizeSha256Digest(receiptExec.imageDigest) !== expectedImageDigest) {
      return "producer receipt executionIdentity imageDigest mismatches approved profile";
    }
  } else if (receiptExec.imageDigest !== undefined) {
    return "producer receipt executionIdentity imageDigest is unexpected for native profile";
  }
  const receiptRt = asObject(producerReceipt.runtimeIdentity);
  if (!receiptRt) return "producer receipt missing runtimeIdentity";
  if (receiptRt.allowAll === true) {
    return "producer receipt runtimeIdentity cannot hold blanket allowAll permission";
  }
  const rtEngine = receiptRt.host ?? receiptRt.engine;
  const rtForm = receiptRt.form ?? receiptRt.launchForm;
  const rtExec = receiptRt.executableSha256 ?? receiptRt.hostExecutableDigest;
  if (
    rtEngine !== producerRuntimeIdentity.engine ||
    receiptRt.version !== producerRuntimeIdentity.version ||
    rtForm !== producerRuntimeIdentity.launchForm ||
    normalizeSha256Digest(rtExec) !== producerRuntimeIdentity.hostExecutableDigest
  ) {
    return "producer receipt runtimeIdentity mismatches producer runtime identity";
  }
  if (receiptRt.channel !== undefined && receiptRt.channel !== producerRuntimeIdentity.channel) {
    return "producer receipt runtimeIdentity channel mismatches producer runtime identity";
  }
  if (receiptRt.nodeHost !== undefined && asObject(receiptRt.nodeHost)?.nodeDenoGlobal !== "undefined") {
    return "producer receipt runtimeIdentity nodeHost failed real-Node verification";
  }
  return undefined;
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
  if (expectedRun.eventName !== params.writerContext.eventName) {
    return { ok: false, reason: "expected producer eventName mismatches writerContext.eventName" };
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
  const receiptHeaderErr = validateProducerReceiptHeader(producerReceipt, expectedRun);
  if (receiptHeaderErr) return { ok: false, reason: receiptHeaderErr };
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

  const receiptExec = asObject(producerReceipt.executionIdentity);
  if (!receiptExec) {
    return { ok: false, reason: "producer receipt missing executionIdentity" };
  }
  const receiptProfileId = nonEmptyText(receiptExec.profileId);
  if (!receiptProfileId) {
    return { ok: false, reason: "producer receipt executionIdentity profileId mismatches approved profile" };
  }
  const expectedPlatform = normalizePlatformId(producerExecutionIdentity.platform);
  const matchedProfile = approvedProfiles.find((profile) => {
    if (
      profile.profileId !== receiptProfileId ||
      profile.profilePolicyHash !== producerExecutionIdentity.profilePolicyHash ||
      normalizePlatformId(profile.platform) !== expectedPlatform
    ) {
      return false;
    }
    if (profile.environmentKind === "existing-image") {
      const approvedDigest = normalizeSha256Digest(profile.imageDigest);
      return (
        approvedDigest !== undefined &&
        normalizeSha256Digest(producerExecutionIdentity.imageIdentity?.digest) === approvedDigest
      );
    }
    return producerExecutionIdentity.imageIdentity === undefined;
  });
  if (!matchedProfile) {
    return { ok: false, reason: "producer execution profile is not in the approved profile set" };
  }

  const receiptIdentityErr = validateReceiptIdentities(params, receiptExec, matchedProfile);
  if (receiptIdentityErr) return { ok: false, reason: receiptIdentityErr };

  if (consumerRuntimeIdentity) {
    if (consumerRuntimeIdentity.profileApproved !== true) {
      return { ok: false, reason: "consumer runtime identity lacks explicit profile approval" };
    }
    const consumerRtErr = validateStageIdentities(producerExecutionIdentity, consumerRuntimeIdentity);
    if (consumerRtErr) return { ok: false, reason: consumerRtErr };
    if (canonicalJson(consumerRuntimeIdentity) !== canonicalJson(producerRuntimeIdentity)) {
      return { ok: false, reason: "consumer runtime identity mismatches producer runtime identity" };
    }
  }
  if (consumerExecutionIdentity) {
    const consumerExecErr = validateStageIdentities(consumerExecutionIdentity, producerRuntimeIdentity);
    if (consumerExecErr) return { ok: false, reason: consumerExecErr };
    if (canonicalJson(consumerExecutionIdentity) !== canonicalJson(producerExecutionIdentity)) {
      return { ok: false, reason: "consumer execution identity mismatches producer execution identity" };
    }
  }
  return { ok: true, profileId: matchedProfile.profileId };
}

export function buildRemoteWriteProvenance(
  expectedRun: ExpectedProducerRun,
  binding: {
    profileId: string;
    profilePolicyHash: string;
    platform: string;
    runtimeEngine: "deno" | "node";
    runtimeVersion: string;
    runtimeLaunchForm: "source" | "compiled";
    runtimeExecutableDigest: string;
  },
): RemoteWriteProvenance {
  return {
    repo: expectedRun.repo,
    ref: expectedRun.ref,
    branch: expectedRun.baseBranch,
    eventName: expectedRun.eventName,
    runId: expectedRun.runId,
    attempt: expectedRun.attempt,
    commitSha: expectedRun.commitSha,
    artifactDigest: expectedRun.artifactDigest,
    profileId: binding.profileId,
    profilePolicyHash: binding.profilePolicyHash,
    platform: binding.platform,
    runtimeEngine: binding.runtimeEngine,
    runtimeVersion: binding.runtimeVersion,
    runtimeLaunchForm: binding.runtimeLaunchForm,
    runtimeExecutableDigest: binding.runtimeExecutableDigest,
  };
}

export async function putSignedRemoteJson<T extends { keyId: string; signature: string }>(params: {
  location: { objectKey: string; url: string };
  signed: { envelope: T; serialized: string };
  env: Record<string, string | undefined>;
  region?: string;
  credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
  now: Date;
  fetchFn?: RemoteFetch;
  timeoutMs?: number;
  label: string;
}): Promise<
  | { ok: true; objectKey: string; url: string; keyId: string; signature: string; serialized: string }
  | { ok: false; kind: "transport-error"; reason: string }
> {
  let signedHeaders: Record<string, string>;
  try {
    signedHeaders = signAwsV4Request({
      method: "PUT",
      url: params.location.url,
      region: resolveRemoteRegion(params.env, params.region),
      service: "s3",
      accessKeyId: params.credentials.accessKeyId,
      secretAccessKey: params.credentials.secretAccessKey,
      sessionToken: params.credentials.sessionToken,
      headers: { "content-type": "application/json" },
      body: params.signed.serialized,
      now: params.now,
    }).headers;
  } catch {
    return { ok: false, kind: "transport-error", reason: `failed signing ${params.label} PUT request` };
  }
  const response = await fetchWithTimeout(
    params.fetchFn ?? defaultRemoteFetch,
    params.location.url,
    { method: "PUT", headers: signedHeaders, body: params.signed.serialized },
    params.timeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS,
  );
  if (!response.ok) return { ok: false, kind: "transport-error", reason: response.reason };
  await cancelResponseBody(response.response);
  if (response.response.status < 200 || response.response.status >= 300) {
    return {
      ok: false,
      kind: "transport-error",
      reason: `${params.label} PUT failed with HTTP ${response.response.status}`,
    };
  }
  return {
    ok: true,
    objectKey: params.location.objectKey,
    url: params.location.url,
    keyId: params.signed.envelope.keyId,
    signature: params.signed.envelope.signature,
    serialized: params.signed.serialized,
  };
}

export async function publishRemoteCacheEntry(params: PublishRemoteCacheParams): Promise<PublishRemoteCacheOutcome> {
  const roleErr = validateTrustedWriterBoundary(params.writerContext, params.env, params.expectedRun.baseBranch);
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
  if (!Number.isFinite(now.getTime())) {
    return { ok: false, kind: "transport-error", reason: "remote cache writer timestamp is invalid" };
  }
  const provenance = buildRemoteWriteProvenance(params.expectedRun, {
    profileId: provenanceCheck.profileId,
    profilePolicyHash: params.producerExecutionIdentity.profilePolicyHash,
    platform: params.producerExecutionIdentity.platform,
    runtimeEngine: params.producerRuntimeIdentity.engine,
    runtimeVersion: params.producerRuntimeIdentity.version,
    runtimeLaunchForm: params.producerRuntimeIdentity.launchForm,
    runtimeExecutableDigest: params.producerRuntimeIdentity.hostExecutableDigest,
  });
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

  return putSignedRemoteJson({
    location,
    signed,
    env: params.env,
    region: params.region,
    credentials: writeCreds,
    now,
    fetchFn: params.fetchFn,
    timeoutMs: params.timeoutMs,
    label: "remote cache",
  });
}
