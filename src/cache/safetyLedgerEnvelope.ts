import { type KeyObject, sign, verify } from "node:crypto";
import { compareText } from "../affected/forceFull.ts";
import { parseStrictUtcTimestamp } from "../affected/safetyLedger.ts";
import type { SafetyLedgerSummary } from "../affected/types.ts";
import { canonicalJson } from "../canonicalJson.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import { isHexSha, isSha256Digest } from "./key.ts";
import { parseEd25519PublicKey, type RemoteWriteProvenance, validateRemoteWriteProvenance } from "./remoteSigning.ts";
import type { LatestTrustedAuditIdentity } from "./types.ts";

export type { LatestTrustedAuditIdentity } from "./types.ts";

export const SAFETY_LEDGER_ENVELOPE_SCHEMA = "superman.safety-ledger/1" as const;

const MAX_LEDGER_AGE_HOURS = 48;
const MAX_FUTURE_SKEW_MS = 60_000;
const MS_PER_HOUR = 3_600_000;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u;
const VALID_LEDGER_STATES: ReadonlySet<unknown> = new Set(["on", "off", "quarantined"]);
const VALID_PROVIDER_STATES: ReadonlySet<unknown> = new Set(["on", "off", "quarantined"]);

export type SafetyLedgerProviderState = "on" | "off" | "quarantined";

export type SafetyLedgerProviderIncidence = {
  prCount: number;
  affectedPrCount: number;
  missPrCount: number;
  rate: number | null;
};

export type SafetyLedgerAuditBinding = {
  workflow: string;
  runId: string;
  attempt: number;
  runNumber: number;
  commitSha: string;
  completedAt: string;
  artifactDigest: string;
};

export type SafetyLedgerCompiledBinding = {
  denortDigest: string;
  compilerDigest: string;
  buildInputsDigest: string;
  artifactDigest: string;
};

export type SafetyLedgerRuntimeBinding = {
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
  compiledIdentity?: SafetyLedgerCompiledBinding;
};

export type SafetyLedgerExecutionBinding = {
  profileId: string;
  profilePolicyHash: string;
  platform: string;
  environmentKind: "existing-native" | "existing-image";
  imageDigest?: string;
  nativeInventoryHash?: string;
  runnerSoftware: string;
  accessVerified: boolean;
};

export type SafetyLedgerRecoveryScope = {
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

export type SafetyLedgerPayload = {
  version: 1;
  ledgerKind: "optimization-safety";
  repo: string;
  baseBranch: string;
  state: "on" | "off" | "quarantined";
  updatedAt: string;
  policyHash: string;
  audit: SafetyLedgerAuditBinding;
  providers: Record<string, SafetyLedgerProviderState>;
  providerQuarantines: string[];
  cacheQuarantines: string[];
  selectionMissRate: number | null;
  windowPrCount: number;
  providerIncidence: Record<string, SafetyLedgerProviderIncidence>;
  missResetAt: string | null;
  cacheResetAt: string | null;
  recoveryActivations: SafetyLedgerRecoveryScope[];
  runtimeIdentity: SafetyLedgerRuntimeBinding;
  executionBinding: SafetyLedgerExecutionBinding;
  unresolvedIncidents: number;
  unavailableSelfHostedAttempts: number;
  reason?: string;
};

export type SignedSafetyLedgerEnvelope = {
  schema: typeof SAFETY_LEDGER_ENVELOPE_SCHEMA;
  algorithm: "Ed25519";
  keyId: string;
  signedAt: string;
  payload: SafetyLedgerPayload;
  provenance: RemoteWriteProvenance;
  signature: string;
};

export type VerifySafetyLedgerEnvelopeOptions = {
  trustedPublicKey: string;
  latestTrustedAudit?: LatestTrustedAuditIdentity;
  repo: string;
  baseBranch?: string;
  maxAgeHours?: number;
  nowMs: number;
  policyHash?: string;
  activeProviders?: readonly string[];
  missResetAt?: string | null;
  cacheResetAt?: string | null;
  expectedRuntime?: SafetyLedgerRuntimeBinding;
  expectedExecution?: SafetyLedgerExecutionBinding;
};

function untrustworthy(reason: string): SafetyLedgerSummary {
  return { state: "untrustworthy", selectionMissRate: null, cacheQuarantines: [], reason };
}

function isNonNegativeInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

function isUnitRate(value: unknown): value is number {
  return Number.isFinite(value) && (value as number) >= 0 && (value as number) <= 1;
}

function isNonEmptyStringArray(raw: unknown): raw is string[] {
  return Array.isArray(raw) && raw.every((item) => nonEmptyText(item) !== undefined);
}

function checkTimestampBound(
  field: string,
  raw: unknown,
  nowMs: number,
  maxAgeHours: number,
): { ok: true; ms: number; text: string } | { ok: false; reason: string } {
  const text = nonEmptyText(raw);
  if (!text) return { ok: false, reason: `safety ledger missing ${field}` };
  const ms = parseStrictUtcTimestamp(text);
  if (ms === undefined) return { ok: false, reason: `safety ledger has invalid ${field}: ${text}` };
  if (ms > nowMs + MAX_FUTURE_SKEW_MS) return { ok: false, reason: `safety ledger ${field} is future-dated: ${text}` };
  if (nowMs - ms > maxAgeHours * MS_PER_HOUR) {
    return { ok: false, reason: `safety ledger ${field} expired (exceeds ${maxAgeHours}h max)` };
  }
  return { ok: true, ms, text };
}

export function validateSafetyLedgerRuntimeBinding(
  raw: unknown,
  expected?: SafetyLedgerRuntimeBinding,
): string | undefined {
  const obj = asObject(raw);
  if (!obj) return "safety ledger runtimeIdentity must be an object";
  if (obj.engine !== "deno") return "safety ledger runtimeIdentity requires actual deno engine";
  if (!nonEmptyText(obj.version)) return "safety ledger runtimeIdentity missing version";
  if (obj.channel !== "stable") return "safety ledger runtimeIdentity requires stable channel";
  if (obj.launchForm !== "source" && obj.launchForm !== "compiled") {
    return "safety ledger runtimeIdentity invalid launchForm";
  }
  for (const field of [
    "hostExecutableDigest",
    "effectiveConfigDigest",
    "capabilityPolicyDigest",
    "declarationsDigest",
    "toolsDigest",
  ] as const) {
    if (!isSha256Digest(obj[field])) return `safety ledger runtimeIdentity invalid ${field}`;
  }
  if (obj.nodeToolHostVersion !== undefined && !nonEmptyText(obj.nodeToolHostVersion)) {
    return "safety ledger runtimeIdentity invalid nodeToolHostVersion";
  }
  if (obj.nodeToolHostDigest !== undefined && !isSha256Digest(obj.nodeToolHostDigest)) {
    return "safety ledger runtimeIdentity invalid nodeToolHostDigest";
  }
  if (obj.realNodeHostVerified === false) {
    return "safety ledger runtimeIdentity cannot use an unverified Node compatibility host";
  }
  if (
    (obj.nodeToolHostVersion !== undefined || obj.nodeToolHostDigest !== undefined) &&
    obj.realNodeHostVerified !== true
  ) {
    return "safety ledger runtimeIdentity requires realNodeHostVerified=true for Node tool host";
  }
  if (obj.launchForm === "compiled") {
    const compiled = asObject(obj.compiledIdentity);
    if (
      !compiled ||
      !isSha256Digest(compiled.denortDigest) ||
      !isSha256Digest(compiled.compilerDigest) ||
      !isSha256Digest(compiled.buildInputsDigest) ||
      !isSha256Digest(compiled.artifactDigest)
    ) {
      return "safety ledger compiled runtimeIdentity requires valid denort, compiler, buildInputs, and artifact digests";
    }
  } else if (obj.compiledIdentity !== undefined) {
    return "safety ledger source runtimeIdentity cannot carry compiledIdentity";
  }
  if (expected && canonicalJson(obj) !== canonicalJson(expected)) {
    return "safety ledger runtimeIdentity mismatches expected runtime binding";
  }
  return undefined;
}

export function validateSafetyLedgerExecutionBinding(
  raw: unknown,
  expected?: SafetyLedgerExecutionBinding,
): string | undefined {
  const obj = asObject(raw);
  if (!obj) return "safety ledger executionBinding must be an object";
  if (!nonEmptyText(obj.profileId)) return "safety ledger executionBinding missing profileId";
  if (!isSha256Digest(obj.profilePolicyHash)) return "safety ledger executionBinding invalid profilePolicyHash";
  if (!nonEmptyText(obj.platform)) return "safety ledger executionBinding missing platform";
  if (!nonEmptyText(obj.runnerSoftware)) return "safety ledger executionBinding missing runnerSoftware";
  if (obj.accessVerified !== true) return "safety ledger executionBinding requires verified access boundary";
  if (obj.environmentKind === "existing-image") {
    if (!isSha256Digest(obj.imageDigest)) {
      return "safety ledger executionBinding existing-image requires valid imageDigest";
    }
    if (obj.nativeInventoryHash !== undefined) {
      return "safety ledger executionBinding existing-image cannot carry nativeInventoryHash";
    }
  } else if (obj.environmentKind === "existing-native") {
    if (obj.imageDigest !== undefined) {
      return "safety ledger executionBinding existing-native cannot carry imageDigest";
    }
    if (!isSha256Digest(obj.nativeInventoryHash)) {
      return "safety ledger executionBinding existing-native requires valid nativeInventoryHash";
    }
  } else {
    return "safety ledger executionBinding invalid environmentKind";
  }
  if (expected && canonicalJson(obj) !== canonicalJson(expected)) {
    return "safety ledger executionBinding mismatches expected execution binding";
  }
  return undefined;
}

function validateAuditBinding(raw: unknown): string | undefined {
  const obj = asObject(raw);
  if (!obj) return "safety ledger audit binding must be an object";
  if (!nonEmptyText(obj.workflow)) return "safety ledger audit binding missing workflow";
  if (!nonEmptyText(obj.runId)) return "safety ledger audit binding missing runId";
  if (!isPositiveInt(obj.attempt)) return "safety ledger audit binding invalid attempt";
  if (!isPositiveInt(obj.runNumber)) return "safety ledger audit binding invalid runNumber";
  if (!isHexSha(obj.commitSha)) return "safety ledger audit binding invalid commitSha";
  const completedAt = nonEmptyText(obj.completedAt);
  if (!completedAt || parseStrictUtcTimestamp(completedAt) === undefined) {
    return "safety ledger audit binding invalid completedAt";
  }
  if (!isSha256Digest(obj.artifactDigest)) return "safety ledger audit binding invalid artifactDigest";
  return undefined;
}

function validateRecoveryActivations(raw: unknown, nowMs: number): string | undefined {
  if (!Array.isArray(raw)) return "safety ledger recoveryActivations must be an array";
  for (const entry of raw) {
    const obj = asObject(entry);
    if (!obj) return "safety ledger recoveryActivations contains non-object entry";
    if (obj.kind !== "selection" && obj.kind !== "cache") {
      return "safety ledger recovery activation kind must be selection or cache";
    }
    if (!nonEmptyText(obj.target)) return "safety ledger recovery activation missing target";
    const activatedAt = nonEmptyText(obj.activatedAt);
    const activatedMs = activatedAt ? parseStrictUtcTimestamp(activatedAt) : undefined;
    if (activatedMs === undefined) return "safety ledger recovery activation invalid activatedAt";
    if (activatedMs > nowMs + MAX_FUTURE_SKEW_MS) {
      return "safety ledger recovery activation activatedAt is future-dated";
    }
    if (!isHexSha(obj.fixCommitSha)) return "safety ledger recovery activation invalid fixCommitSha";
    if (!nonEmptyText(obj.reviewRef)) return "safety ledger recovery activation missing reviewRef";
    if (!isHexSha(obj.evidenceReceiptSha)) return "safety ledger recovery activation invalid evidenceReceiptSha";
    if (!isHexSha(obj.evaluatedSha)) return "safety ledger recovery activation invalid evaluatedSha";
    if (!isNonEmptyStringArray(obj.conformanceFixtures) || obj.conformanceFixtures.length === 0) {
      return "safety ledger recovery activation requires conformanceFixtures";
    }
    if (!nonEmptyText(obj.newModelHash)) return "safety ledger recovery activation missing newModelHash";
  }
  return undefined;
}

function validateProviderIncidence(raw: unknown): string | undefined {
  const obj = asObject(raw);
  if (!obj) return "safety ledger providerIncidence must be an object";
  for (const [provider, rawStat] of Object.entries(obj)) {
    const stat = asObject(rawStat);
    if (!stat) return `safety ledger providerIncidence for ${provider} must be an object`;
    if (
      !isNonNegativeInt(stat.prCount) ||
      !isNonNegativeInt(stat.affectedPrCount) ||
      !isNonNegativeInt(stat.missPrCount) ||
      stat.affectedPrCount > stat.prCount ||
      stat.missPrCount > stat.affectedPrCount
    ) {
      return `safety ledger providerIncidence for ${provider} has invalid counts`;
    }
    const validRate = stat.affectedPrCount === 0 ? stat.rate === null : isUnitRate(stat.rate);
    if (!validRate) return `safety ledger providerIncidence for ${provider} has invalid rate`;
  }
  return undefined;
}

function validateOptionalReset(field: "missResetAt" | "cacheResetAt", raw: unknown, nowMs: number): string | undefined {
  if (raw === null) return undefined;
  const text = nonEmptyText(raw);
  const ms = text ? parseStrictUtcTimestamp(text) : undefined;
  if (ms === undefined) return `safety ledger has invalid ${field}`;
  if (ms > nowMs + MAX_FUTURE_SKEW_MS) return `safety ledger ${field} is future-dated`;
  return undefined;
}

function validateProvidersMap(raw: unknown): string | undefined {
  const obj = asObject(raw);
  if (!obj) return "safety ledger providers must be an object";
  for (const [id, status] of Object.entries(obj)) {
    if (!nonEmptyText(id) || !VALID_PROVIDER_STATES.has(status)) {
      return `safety ledger providers has invalid status for ${id}`;
    }
  }
  return undefined;
}

export function validateSafetyLedgerPayload(raw: unknown, nowMs: number): string | undefined {
  if (!Number.isFinite(nowMs)) return "invalid verification clock timestamp";
  const doc = asObject(raw);
  if (!doc) return "safety ledger payload must be an object";
  if (doc.version !== 1) return `unsupported safety ledger payload version: ${String(doc.version)}`;
  if (doc.ledgerKind !== "optimization-safety") return "safety ledger payload must declare optimization-safety kind";
  if (!nonEmptyText(doc.repo)) return "safety ledger payload missing repo";
  if (!nonEmptyText(doc.baseBranch)) return "safety ledger payload missing baseBranch";
  if (!VALID_LEDGER_STATES.has(doc.state)) return `invalid safety ledger state: ${String(doc.state)}`;
  const updatedText = nonEmptyText(doc.updatedAt);
  if (!updatedText || parseStrictUtcTimestamp(updatedText) === undefined) {
    return "safety ledger payload invalid updatedAt";
  }
  if (!isSha256Digest(doc.policyHash)) return "safety ledger payload invalid policyHash";
  if (!isNonEmptyStringArray(doc.providerQuarantines)) {
    return "safety ledger providerQuarantines must be an array of non-empty strings";
  }
  if (!isNonEmptyStringArray(doc.cacheQuarantines)) {
    return "safety ledger cacheQuarantines must be an array of non-empty strings";
  }
  if (doc.selectionMissRate !== null && !isUnitRate(doc.selectionMissRate)) {
    return "safety ledger selectionMissRate must be null or in [0, 1]";
  }
  if (!isNonNegativeInt(doc.windowPrCount)) return "safety ledger windowPrCount must be a non-negative integer";
  if (!isNonNegativeInt(doc.unresolvedIncidents)) {
    return "safety ledger unresolvedIncidents must be a non-negative integer";
  }
  if (!isNonNegativeInt(doc.unavailableSelfHostedAttempts)) {
    return "safety ledger unavailableSelfHostedAttempts must be a non-negative integer";
  }
  return (
    validateAuditBinding(doc.audit) ??
    validateProvidersMap(doc.providers) ??
    validateProviderIncidence(doc.providerIncidence) ??
    validateOptionalReset("missResetAt", doc.missResetAt, nowMs) ??
    validateOptionalReset("cacheResetAt", doc.cacheResetAt, nowMs) ??
    validateRecoveryActivations(doc.recoveryActivations, nowMs) ??
    validateSafetyLedgerRuntimeBinding(doc.runtimeIdentity) ??
    validateSafetyLedgerExecutionBinding(doc.executionBinding)
  );
}

function validateProvenanceMatchesPayload(
  provenance: RemoteWriteProvenance,
  payload: SafetyLedgerPayload,
): string | undefined {
  if (
    provenance.repo !== payload.repo ||
    provenance.branch !== payload.baseBranch ||
    provenance.runId !== payload.audit.runId ||
    provenance.attempt !== payload.audit.attempt ||
    provenance.commitSha !== payload.audit.commitSha ||
    provenance.artifactDigest !== payload.audit.artifactDigest
  ) {
    return "safety ledger provenance mismatches payload repository or audit identity";
  }
  if (
    provenance.profileId !== payload.executionBinding.profileId ||
    provenance.profilePolicyHash !== payload.executionBinding.profilePolicyHash ||
    provenance.platform !== payload.executionBinding.platform
  ) {
    return "safety ledger provenance mismatches payload executionBinding";
  }
  if (
    provenance.runtimeEngine !== payload.runtimeIdentity.engine ||
    provenance.runtimeVersion !== payload.runtimeIdentity.version ||
    provenance.runtimeLaunchForm !== payload.runtimeIdentity.launchForm ||
    provenance.runtimeExecutableDigest !== payload.runtimeIdentity.hostExecutableDigest
  ) {
    return "safety ledger provenance mismatches payload runtimeIdentity";
  }
  return undefined;
}

function validateVerificationClock(maxAgeHours: number, nowMs: number): string | undefined {
  if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0 || maxAgeHours > MAX_LEDGER_AGE_HOURS) {
    return `invalid safety ledger maxAgeHours: ${String(maxAgeHours)} (must be in (0, 48])`;
  }
  if (!Number.isFinite(nowMs)) return "invalid verification clock timestamp";
  return undefined;
}

export function validateLatestTrustedAudit(
  latest: LatestTrustedAuditIdentity | undefined,
  maxAgeHours: number,
  nowMs: number,
): string | undefined {
  const clockErr = validateVerificationClock(maxAgeHours, nowMs);
  if (clockErr) return clockErr;
  if (!latest) return "missing forge-verified latest trusted audit identity";
  if (latest.source !== "forge-verified") {
    return "unverified remote latest pointer is insufficient; forge-verified latest trusted audit is required";
  }
  if (!nonEmptyText(latest.workflow) || !nonEmptyText(latest.runId)) {
    return "latest trusted audit identity missing workflow or runId";
  }
  if (!isPositiveInt(latest.attempt) || !isPositiveInt(latest.runNumber)) {
    return "latest trusted audit identity has invalid attempt or runNumber";
  }
  if (!isHexSha(latest.commitSha)) return "latest trusted audit identity has invalid commitSha";
  if (latest.artifactDigest !== undefined && !isSha256Digest(latest.artifactDigest)) {
    return "latest trusted audit identity has invalid artifactDigest";
  }
  const completed = checkTimestampBound("latestTrustedAudit.completedAt", latest.completedAt, nowMs, maxAgeHours);
  if (!completed.ok) return completed.reason;
  if (latest.conclusion !== "success") return "latest forge-verified trusted audit did not succeed";
  return undefined;
}

function envelopeSigningPayload(envelope: Omit<SignedSafetyLedgerEnvelope, "signature">): string {
  return canonicalJson({
    schema: envelope.schema,
    algorithm: envelope.algorithm,
    keyId: envelope.keyId,
    signedAt: envelope.signedAt,
    payload: envelope.payload,
    provenance: envelope.provenance,
  });
}

export function signSafetyLedgerEnvelope(params: {
  payload: SafetyLedgerPayload;
  provenance: RemoteWriteProvenance;
  privateKey: KeyObject;
  privateKeyPublicId: string;
  trustedPublicKey: string;
  signedAt: string;
}): { ok: true; envelope: SignedSafetyLedgerEnvelope; serialized: string } | { ok: false; reason: string } {
  const signedMs = parseStrictUtcTimestamp(params.signedAt);
  if (signedMs === undefined) {
    return { ok: false, reason: "safety ledger envelope signedAt must be a valid UTC ISO timestamp" };
  }
  const payloadErr = validateSafetyLedgerPayload(params.payload, signedMs);
  if (payloadErr) return { ok: false, reason: payloadErr };
  const provErr = validateRemoteWriteProvenance(params.provenance);
  if (provErr) return { ok: false, reason: provErr };
  const matchErr = validateProvenanceMatchesPayload(params.provenance, params.payload);
  if (matchErr) return { ok: false, reason: matchErr };
  const pub = parseEd25519PublicKey(params.trustedPublicKey);
  if (!pub.ok) return pub;
  if (params.privateKeyPublicId !== pub.keyId) {
    return { ok: false, reason: "safety ledger signing key does not match configured publicKey" };
  }
  const unsigned: Omit<SignedSafetyLedgerEnvelope, "signature"> = {
    schema: SAFETY_LEDGER_ENVELOPE_SCHEMA,
    algorithm: "Ed25519",
    keyId: pub.keyId,
    signedAt: params.signedAt,
    payload: params.payload,
    provenance: params.provenance,
  };
  let signature: string;
  try {
    signature = sign(null, Buffer.from(envelopeSigningPayload(unsigned), "utf8"), params.privateKey).toString("base64");
  } catch {
    return { ok: false, reason: "safety ledger envelope signing failed" };
  }
  const envelope: SignedSafetyLedgerEnvelope = { ...unsigned, signature };
  return { ok: true, envelope, serialized: canonicalJson(envelope) };
}

function verifyEnvelopeSignature(
  obj: Record<string, unknown>,
  trustedPublicKey: string,
  maxAgeHours: number,
  nowMs: number,
): { ok: true; payload: SafetyLedgerPayload; provenance: RemoteWriteProvenance } | { ok: false; reason: string } {
  const pub = parseEd25519PublicKey(trustedPublicKey);
  if (!pub.ok) return pub;
  if (obj.schema !== SAFETY_LEDGER_ENVELOPE_SCHEMA) {
    return { ok: false, reason: `unsupported safety ledger envelope schema: ${String(obj.schema)}` };
  }
  if (obj.algorithm !== "Ed25519") {
    return { ok: false, reason: `unsupported safety ledger signature algorithm: ${String(obj.algorithm)}` };
  }
  if (obj.keyId !== pub.keyId) {
    return { ok: false, reason: "safety ledger envelope keyId does not match configured publicKey" };
  }
  const signedCheck = checkTimestampBound("signedAt", obj.signedAt, nowMs, maxAgeHours);
  if (!signedCheck.ok) return signedCheck;
  const provErr = validateRemoteWriteProvenance(obj.provenance);
  if (provErr) return { ok: false, reason: provErr };
  const payloadErr = validateSafetyLedgerPayload(obj.payload, nowMs);
  if (payloadErr) return { ok: false, reason: payloadErr };
  const payload = obj.payload as SafetyLedgerPayload;
  const provenance = obj.provenance as RemoteWriteProvenance;
  const matchErr = validateProvenanceMatchesPayload(provenance, payload);
  if (matchErr) return { ok: false, reason: matchErr };
  const signature = nonEmptyText(obj.signature);
  if (!signature || !BASE64_PATTERN.test(signature)) {
    return { ok: false, reason: "safety ledger envelope has malformed signature" };
  }
  const sigBytes = Buffer.from(signature, "base64");
  if (sigBytes.length !== 64) {
    return { ok: false, reason: "safety ledger envelope signature length is invalid" };
  }
  const unsigned: Omit<SignedSafetyLedgerEnvelope, "signature"> = {
    schema: SAFETY_LEDGER_ENVELOPE_SCHEMA,
    algorithm: "Ed25519",
    keyId: pub.keyId,
    signedAt: signedCheck.text,
    payload,
    provenance,
  };
  try {
    const valid = verify(null, Buffer.from(envelopeSigningPayload(unsigned), "utf8"), pub.key, sigBytes);
    if (!valid) return { ok: false, reason: "safety ledger envelope signature verification failed" };
  } catch {
    return { ok: false, reason: "safety ledger envelope signature verification failed" };
  }
  return { ok: true, payload, provenance };
}

function validateScopeAndFreshness(
  payload: SafetyLedgerPayload,
  options: VerifySafetyLedgerEnvelopeOptions,
  maxAgeHours: number,
): string | undefined {
  const updatedCheck = checkTimestampBound("updatedAt", payload.updatedAt, options.nowMs, maxAgeHours);
  if (!updatedCheck.ok) return updatedCheck.reason;
  const auditCompletedCheck = checkTimestampBound(
    "audit.completedAt",
    payload.audit.completedAt,
    options.nowMs,
    maxAgeHours,
  );
  if (!auditCompletedCheck.ok) return auditCompletedCheck.reason;
  const latestErr = validateLatestTrustedAudit(options.latestTrustedAudit, maxAgeHours, options.nowMs);
  if (latestErr) return latestErr;
  const latest = options.latestTrustedAudit as LatestTrustedAuditIdentity;
  if (
    payload.audit.workflow !== latest.workflow ||
    payload.audit.runId !== latest.runId ||
    payload.audit.attempt !== latest.attempt ||
    payload.audit.runNumber !== latest.runNumber ||
    payload.audit.commitSha !== latest.commitSha ||
    payload.audit.completedAt !== latest.completedAt ||
    (latest.artifactDigest !== undefined && payload.audit.artifactDigest !== latest.artifactDigest)
  ) {
    return `safety ledger audit run ${payload.audit.runId}#${payload.audit.attempt} is obsolete relative to latest trusted audit ${latest.runId}#${latest.attempt}`;
  }
  if (payload.repo !== options.repo) {
    return `safety ledger repo mismatch: expected ${options.repo}, got ${payload.repo}`;
  }
  if (options.baseBranch !== undefined && payload.baseBranch !== options.baseBranch) {
    return `safety ledger baseBranch mismatch: expected ${options.baseBranch}, got ${payload.baseBranch}`;
  }
  if (options.policyHash !== undefined && payload.policyHash !== options.policyHash) {
    return `safety ledger policyHash mismatch: expected ${options.policyHash}, got ${payload.policyHash}`;
  }
  if (options.missResetAt !== undefined && payload.missResetAt !== options.missResetAt) {
    return `safety ledger missResetAt mismatch: expected ${String(options.missResetAt)}, got ${String(payload.missResetAt)}`;
  }
  if (options.cacheResetAt !== undefined && payload.cacheResetAt !== options.cacheResetAt) {
    return `safety ledger cacheResetAt mismatch: expected ${String(options.cacheResetAt)}, got ${String(payload.cacheResetAt)}`;
  }
  const rtErr = validateSafetyLedgerRuntimeBinding(payload.runtimeIdentity, options.expectedRuntime);
  if (rtErr) return rtErr;
  const execErr = validateSafetyLedgerExecutionBinding(payload.executionBinding, options.expectedExecution);
  if (execErr) return execErr;
  for (const id of options.activeProviders ?? []) {
    if (payload.providerQuarantines.includes(id)) return `safety ledger quarantines active provider: ${id}`;
    if (payload.providers[id] !== "on") {
      return `safety ledger provider ${id} is not active (status: ${String(payload.providers[id])})`;
    }
  }
  if (payload.state === "on" && payload.providerQuarantines.some((id) => id === "*" || id === "all")) {
    return "safety ledger cannot enable optimization with wildcard provider quarantine";
  }
  if (payload.unresolvedIncidents > 0 && payload.state === "on") {
    return "safety ledger cannot enable optimization while unresolved incidents exist";
  }
  return undefined;
}

export function verifySafetyLedgerEnvelope(
  raw: unknown,
  options: VerifySafetyLedgerEnvelopeOptions,
): SafetyLedgerSummary {
  const maxAgeHours = options.maxAgeHours ?? MAX_LEDGER_AGE_HOURS;
  const clockErr = validateVerificationClock(maxAgeHours, options.nowMs);
  if (clockErr) return untrustworthy(clockErr);
  const obj = asObject(raw);
  if (!obj) return untrustworthy("safety ledger envelope must be a JSON object");
  const sigCheck = verifyEnvelopeSignature(obj, options.trustedPublicKey, maxAgeHours, options.nowMs);
  if (!sigCheck.ok) return untrustworthy(sigCheck.reason);
  const scopeErr = validateScopeAndFreshness(sigCheck.payload, options, maxAgeHours);
  if (scopeErr) return untrustworthy(scopeErr);
  const reason = nonEmptyText(sigCheck.payload.reason);
  return {
    state: sigCheck.payload.state,
    selectionMissRate: sigCheck.payload.selectionMissRate,
    cacheQuarantines: [...new Set(sigCheck.payload.cacheQuarantines)].sort(compareText),
    ...(reason ? { reason } : {}),
  };
}
