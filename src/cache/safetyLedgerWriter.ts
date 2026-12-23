import { parseStrictUtcTimestamp } from "../affected/safetyLedger.ts";
import type { SafetyLedgerSummary } from "../affected/types.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import { isHexSha, isSha256Digest, normalizeSha256Digest } from "./key.ts";
import { loadSigningPrivateKeyFromEnv } from "./remoteSigning.ts";
import {
  buildSignedRemoteGetHeaders,
  canAttemptRemoteRead,
  cancelResponseBody,
  fetchWithTimeout,
  type RemoteCacheConfig,
  type RemoteFetch,
  type RemoteReaderOptions,
  readBoundedBody,
  resolveRemoteReaderRuntime,
  resolveRemoteRepoPrefix,
  resolveRemoteWriteCredentials,
  validateRemoteCacheUrl,
} from "./remoteTransport.ts";
import {
  type ApprovedExecutionProfile,
  type ApprovedRuntimeSpec,
  buildRemoteWriteProvenance,
  type ExpectedProducerRun,
  normalizePlatformId,
  type OperatorSeparationEvidence,
  putSignedRemoteJson,
  validateProducerReceiptHeader,
  validateReceiptIdentities,
  validateTrustedWriterBoundary,
  type WriterRoleContext,
} from "./remoteWriter.ts";
import {
  type LatestTrustedAuditIdentity,
  type SafetyLedgerPayload,
  type SignedSafetyLedgerEnvelope,
  signSafetyLedgerEnvelope,
  type VerifySafetyLedgerEnvelopeOptions,
  validateLatestTrustedAudit,
  validateSafetyLedgerPayload,
  verifySafetyLedgerEnvelope,
} from "./safetyLedgerEnvelope.ts";

export { validateReceiptIdentities } from "./remoteWriter.ts";

const SAFE_RUN_ID_PATTERN = /^[A-Za-z0-9._-]+$/u;
const SAFETY_WRITER_ROLES = ["cache-writer", "safety-ledger-writer"] as const;
const MAX_LEDGER_AGE_HOURS = 48;
const MAX_FUTURE_SKEW_MS = 60_000;
const MS_PER_HOUR = 3_600_000;

export type PublishSignedSafetyLedgerParams = {
  config: RemoteCacheConfig;
  writerContext: WriterRoleContext;
  env: Record<string, string | undefined>;
  payload: SafetyLedgerPayload;
  expectedRun: ExpectedProducerRun;
  actualArtifactDigest: string;
  producerReceipt?: Record<string, unknown>;
  approvedProfiles: readonly ApprovedExecutionProfile[];
  approvedRuntimes: readonly ApprovedRuntimeSpec[];
  operatorSeparation: OperatorSeparationEvidence;
  publishRemote?: boolean;
  region?: string;
  allowInsecureLoopback?: boolean;
  timeoutMs?: number;
  fetchFn?: RemoteFetch;
  now?: () => Date;
};

export type PublishSignedSafetyLedgerOutcome =
  | {
      ok: true;
      objectKey?: string;
      url?: string;
      keyId: string;
      signature: string;
      envelope: SignedSafetyLedgerEnvelope;
      serialized: string;
    }
  | {
      ok: false;
      kind: "role-refused" | "provenance-refused" | "credential-missing" | "transport-error";
      reason: string;
    };

export type RemoteSafetyLedgerReaderOptions = RemoteReaderOptions;

export type RemoteSafetyLedgerQuery = Omit<VerifySafetyLedgerEnvelopeOptions, "trustedPublicKey" | "nowMs">;

function untrustworthy(reason: string): SafetyLedgerSummary {
  return { state: "untrustworthy", selectionMissRate: null, cacheQuarantines: [], reason };
}

function validateWriterFreshTimestamp(field: string, raw: string, nowMs: number): string | undefined {
  const ms = parseStrictUtcTimestamp(raw) as number;
  if (ms > nowMs + MAX_FUTURE_SKEW_MS) return `safety ledger ${field} is future-dated`;
  if (nowMs - ms > MAX_LEDGER_AGE_HOURS * MS_PER_HOUR) return `safety ledger ${field} expired`;
  return undefined;
}

export function buildRemoteSafetyLedgerLocation(params: {
  baseUrl: string;
  bucketPrefix: string;
  repo: string;
  runId: string;
  attempt: number;
}): { ok: true; objectKey: string; url: string } | { ok: false; reason: string } {
  const repoPrefix = resolveRemoteRepoPrefix(params.bucketPrefix, params.repo, "remote safety ledger");
  if (!repoPrefix.ok) return repoPrefix;
  if (!SAFE_RUN_ID_PATTERN.test(params.runId) || params.runId === "." || params.runId === "..") {
    return { ok: false, reason: "remote safety ledger runId is invalid" };
  }
  if (!Number.isSafeInteger(params.attempt) || params.attempt < 1) {
    return { ok: false, reason: "remote safety ledger attempt must be a positive integer" };
  }
  const objectKey = `${repoPrefix.prefix}/safety-ledger/${params.runId}-${params.attempt}.json`;
  return { ok: true, objectKey, url: `${params.baseUrl}/${objectKey}` };
}

function validateSafetyLedgerWriterProvenance(
  params: PublishSignedSafetyLedgerParams,
  nowMs: number,
): string | undefined {
  const { payload, expectedRun, actualArtifactDigest, approvedProfiles, approvedRuntimes, operatorSeparation } = params;
  if (
    !operatorSeparation.credentialSeparationVerified ||
    !operatorSeparation.protectedWriterStorageVerified ||
    !operatorSeparation.persistentHostLimitsRecorded
  ) {
    return "operator credential-separation, protected storage, and persistent-host limit evidence is required";
  }
  const payloadErr =
    validateSafetyLedgerPayload(payload, nowMs) ??
    validateWriterFreshTimestamp("updatedAt", payload.updatedAt, nowMs) ??
    validateWriterFreshTimestamp("audit.completedAt", payload.audit.completedAt, nowMs);
  if (payloadErr) return payloadErr;
  if (payload.unresolvedIncidents > 0 && payload.state === "on") {
    return "safety ledger cannot enable optimization while unresolved incidents exist";
  }
  if (payload.state === "on" && payload.providerQuarantines.some((id) => id === "*" || id === "all")) {
    return "safety ledger cannot enable optimization with wildcard provider quarantine";
  }
  if (!nonEmptyText(expectedRun.repo) || !nonEmptyText(expectedRun.baseBranch) || !nonEmptyText(expectedRun.runId)) {
    return "expected audit run identity is incomplete";
  }
  if (!Number.isSafeInteger(expectedRun.attempt) || expectedRun.attempt < 1) {
    return "expected audit attempt must be a positive integer";
  }
  if (!isHexSha(expectedRun.commitSha)) return "expected audit commitSha is invalid";
  if (expectedRun.eventName !== params.writerContext.eventName) {
    return "expected audit eventName mismatches writerContext.eventName";
  }
  const expectedRef = `refs/heads/${expectedRun.baseBranch}`;
  if (expectedRun.ref !== expectedRef) return `expected audit ref ${expectedRun.ref} does not match ${expectedRef}`;
  if (!isSha256Digest(expectedRun.artifactDigest) || !isSha256Digest(actualArtifactDigest)) {
    return "audit artifact digest must be a valid sha256 digest";
  }
  if (expectedRun.artifactDigest !== actualArtifactDigest) return "audit artifact digest mismatch";
  if (
    payload.repo !== expectedRun.repo ||
    payload.baseBranch !== expectedRun.baseBranch ||
    payload.audit.runId !== expectedRun.runId ||
    payload.audit.attempt !== expectedRun.attempt ||
    payload.audit.commitSha !== expectedRun.commitSha ||
    payload.audit.artifactDigest !== expectedRun.artifactDigest
  ) {
    return "safety ledger payload mismatches expected producing audit run";
  }
  const matchedRuntime = approvedRuntimes.find(
    (rt) =>
      rt.engine === payload.runtimeIdentity.engine &&
      rt.version === payload.runtimeIdentity.version &&
      rt.channel === payload.runtimeIdentity.channel &&
      rt.launchForm === payload.runtimeIdentity.launchForm &&
      rt.hostExecutableDigest === payload.runtimeIdentity.hostExecutableDigest,
  );
  if (!matchedRuntime) return "safety ledger runtime identity is not in the approved deno runtime set";
  const expectedPlatform = normalizePlatformId(payload.executionBinding.platform);
  const matchedProfile = approvedProfiles.find(
    (profile) =>
      profile.profileId === payload.executionBinding.profileId &&
      profile.profilePolicyHash === payload.executionBinding.profilePolicyHash &&
      normalizePlatformId(profile.platform) === expectedPlatform &&
      profile.environmentKind === payload.executionBinding.environmentKind &&
      normalizeSha256Digest(payload.executionBinding.imageDigest) === normalizeSha256Digest(profile.imageDigest),
  );
  if (!matchedProfile) return "safety ledger execution profile is not in the approved self-hosted profile set";
  if (params.producerReceipt !== undefined) {
    const receiptHeaderErr = validateProducerReceiptHeader(params.producerReceipt, expectedRun, payload.state !== "on");
    if (receiptHeaderErr) return receiptHeaderErr;
    const receiptExec = asObject(params.producerReceipt.executionIdentity);
    if (!receiptExec) return "producer receipt missing executionIdentity";
    return validateReceiptIdentities(
      {
        producerReceipt: params.producerReceipt,
        expectedRun,
        producerExecutionIdentity: payload.executionBinding,
        producerRuntimeIdentity: payload.runtimeIdentity,
      },
      receiptExec,
      matchedProfile,
    );
  }
  return undefined;
}

export async function publishSignedSafetyLedger(
  params: PublishSignedSafetyLedgerParams,
): Promise<PublishSignedSafetyLedgerOutcome> {
  const roleErr = validateTrustedWriterBoundary(
    params.writerContext,
    params.env,
    params.expectedRun.baseBranch,
    SAFETY_WRITER_ROLES,
  );
  if (roleErr) return { ok: false, kind: "role-refused", reason: roleErr };

  const now = (params.now ?? (() => new Date()))();
  if (!Number.isFinite(now.getTime())) {
    return { ok: false, kind: "transport-error", reason: "safety ledger writer timestamp is invalid" };
  }
  const provErr = validateSafetyLedgerWriterProvenance(params, now.getTime());
  if (provErr) return { ok: false, kind: "provenance-refused", reason: provErr };

  const trustedPublicKey = nonEmptyText(params.config.publicKey);
  if (!trustedPublicKey) {
    return { ok: false, kind: "credential-missing", reason: "safety ledger publicKey is not configured" };
  }
  const signingKey = loadSigningPrivateKeyFromEnv(params.env);
  if (!signingKey.ok) return { ok: false, kind: "credential-missing", reason: signingKey.reason };
  const provenance = buildRemoteWriteProvenance(params.expectedRun, {
    profileId: params.payload.executionBinding.profileId,
    profilePolicyHash: params.payload.executionBinding.profilePolicyHash,
    platform: params.payload.executionBinding.platform,
    runtimeEngine: params.payload.runtimeIdentity.engine,
    runtimeVersion: params.payload.runtimeIdentity.version,
    runtimeLaunchForm: params.payload.runtimeIdentity.launchForm,
    runtimeExecutableDigest: params.payload.runtimeIdentity.hostExecutableDigest,
  });
  const signed = signSafetyLedgerEnvelope({
    payload: params.payload,
    provenance,
    privateKey: signingKey.key,
    privateKeyPublicId: signingKey.publicKeyId,
    trustedPublicKey,
    signedAt: now.toISOString(),
  });
  if (!signed.ok) return { ok: false, kind: "credential-missing", reason: signed.reason };

  if (params.publishRemote === false) {
    return {
      ok: true,
      keyId: signed.envelope.keyId,
      signature: signed.envelope.signature,
      envelope: signed.envelope,
      serialized: signed.serialized,
    };
  }

  const urlCheck = validateRemoteCacheUrl(params.config.url, params.allowInsecureLoopback);
  if (!urlCheck.ok) return { ok: false, kind: "credential-missing", reason: urlCheck.reason };
  const writeCreds = resolveRemoteWriteCredentials(params.env);
  if (!writeCreds) {
    return { ok: false, kind: "credential-missing", reason: "remote safety ledger write credentials are missing" };
  }
  const location = buildRemoteSafetyLedgerLocation({
    baseUrl: urlCheck.baseUrl,
    bucketPrefix: params.config.bucketPrefix,
    repo: params.expectedRun.repo,
    runId: params.expectedRun.runId,
    attempt: params.expectedRun.attempt,
  });
  if (!location.ok) return { ok: false, kind: "provenance-refused", reason: location.reason };

  const uploaded = await putSignedRemoteJson({
    location,
    signed,
    env: params.env,
    region: params.region,
    credentials: writeCreds,
    now,
    fetchFn: params.fetchFn,
    timeoutMs: params.timeoutMs,
    label: "remote safety ledger",
  });
  return uploaded.ok ? { ...uploaded, envelope: signed.envelope } : uploaded;
}

export function createRemoteSafetyLedgerReader(
  options: RemoteSafetyLedgerReaderOptions,
): (query: RemoteSafetyLedgerQuery) => Promise<SafetyLedgerSummary> {
  const { env, fetchFn, timeoutMs, maxBytes, region, publicRead } = resolveRemoteReaderRuntime(options);

  return async (query) => {
    const nowDate = (options.now ?? (() => new Date()))();
    const nowMs = nowDate.getTime();
    if (!Number.isFinite(nowMs)) {
      return untrustworthy("invalid reader clock timestamp");
    }
    const maxAgeHours = query.maxAgeHours ?? MAX_LEDGER_AGE_HOURS;
    const latestErr = validateLatestTrustedAudit(query.latestTrustedAudit, maxAgeHours, nowMs);
    if (latestErr) return untrustworthy(latestErr);
    const latest = query.latestTrustedAudit as LatestTrustedAuditIdentity;

    const readiness = canAttemptRemoteRead({
      config: options.config,
      env,
      publicRead,
      allowInsecureLoopback: options.allowInsecureLoopback,
    });
    if (!readiness.ready) return untrustworthy(readiness.reason);

    const location = buildRemoteSafetyLedgerLocation({
      baseUrl: readiness.baseUrl,
      bucketPrefix: options.config.bucketPrefix,
      repo: query.repo,
      runId: latest.runId,
      attempt: latest.attempt,
    });
    if (!location.ok) return untrustworthy(location.reason);

    const signed = buildSignedRemoteGetHeaders({
      url: location.url,
      region,
      env,
      now: nowDate,
      label: "remote safety ledger GET",
    });
    if (!signed.ok) return untrustworthy(signed.reason);
    const { headers } = signed;

    const fetched = await fetchWithTimeout(fetchFn, location.url, { method: "GET", headers }, timeoutMs);
    if (!fetched.ok) return untrustworthy(fetched.reason);
    const { response } = fetched;
    if (response.status === 404) {
      await cancelResponseBody(response);
      return {
        state: "missing",
        selectionMissRate: null,
        cacheQuarantines: [],
        reason: `remote safety ledger not found for audit run ${latest.runId}#${latest.attempt}`,
      };
    }
    if (response.status !== 200) {
      await cancelResponseBody(response);
      return untrustworthy(`remote safety ledger returned HTTP ${response.status}`);
    }
    const parsedLen = Number(response.headers.get("content-length"));
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await cancelResponseBody(response);
      return untrustworthy("remote safety ledger exceeds maximum size limit");
    }
    const bodyRead = await readBoundedBody(response, maxBytes);
    if (!bodyRead.ok) return untrustworthy(bodyRead.reason);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(bodyRead.text);
    } catch {
      return untrustworthy("remote safety ledger is malformed JSON");
    }
    return verifySafetyLedgerEnvelope(parsedJson, {
      trustedPublicKey: readiness.publicKey,
      latestTrustedAudit: latest,
      repo: query.repo,
      baseBranch: query.baseBranch,
      maxAgeHours,
      nowMs,
      policyHash: query.policyHash,
      activeProviders: query.activeProviders,
      missResetAt: query.missResetAt,
      cacheResetAt: query.cacheResetAt,
      expectedRuntime: query.expectedRuntime,
      expectedExecution: query.expectedExecution,
    });
  };
}
