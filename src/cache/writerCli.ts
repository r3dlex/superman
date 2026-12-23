import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { SafetyLedgerSummary } from "../affected/types.ts";
import { hostRuntimeIdentity } from "../exec.ts";
import { asObject, hasDangerousKeys, nonEmptyText } from "../json.ts";
import { isSafeRepoPath } from "../templates/config.ts";
import { findSymlinkSegment } from "../vault.ts";
import { readLockouts } from "./eligibility.ts";
import { isSha256Digest } from "./key.ts";
import type { RemoteCacheConfig, RemoteFetch } from "./remoteTransport.ts";
import {
  type ApprovedExecutionProfile,
  type ApprovedRuntimeSpec,
  type ExpectedProducerRun,
  type OperatorSeparationEvidence,
  publishRemoteCacheEntry,
  type WriterRoleContext,
} from "./remoteWriter.ts";
import {
  type LatestTrustedAuditIdentity,
  type SafetyLedgerExecutionBinding,
  type SafetyLedgerPayload,
  type SafetyLedgerRuntimeBinding,
  verifySafetyLedgerEnvelope,
} from "./safetyLedgerEnvelope.ts";
import { publishSignedSafetyLedger } from "./safetyLedgerWriter.ts";
import type { ExecutionIdentityInput, GateCacheEntry, RuntimeCacheIdentity, StalePassLockoutRecord } from "./types.ts";

const PAYLOAD_FILE = "writer-payload.json";
const MAX_POLICY_BYTES = 1_048_576;
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const WRITER_USAGE = "usage: superman cache publish --policy <path> --artifacts <dir> --receipt <path>\n";
const HEX_SHA_40 = /^[a-f0-9]{40}$/u;
const ARG_FLAG_INDICES = [0, 2, 4] as const;

type WriterRuntimeObservation = {
  engine: "deno" | "node";
  version: string;
  form: "source" | "compiled" | "unknown";
};

export type CachePublishOptions = {
  cwd: string;
  env?: Record<string, string | undefined>;
  fetchFn?: RemoteFetch;
  now?: () => Date;
  allowInsecureLoopback?: boolean;
  runtimeProbe?: () => WriterRuntimeObservation;
};

export type CachePublishResult = {
  code: 0 | 1 | 2;
  stdout: string;
  stderr: string;
  receipt?: string;
};

type ParsedArgs = { policyPath: string; artifactsDir: string; receiptPath: string };

type TrustedWriterPolicy = {
  repo: string;
  baseBranch: string;
  config: RemoteCacheConfig;
  approvedProfiles: ApprovedExecutionProfile[];
  approvedRuntimes: ApprovedRuntimeSpec[];
  operatorSeparation: OperatorSeparationEvidence;
  expectedRuntimeForm: "source" | "compiled";
  expectedDenoVersion: string;
  publishSafetyLedgerRemote?: boolean;
  safetyLedgerEnvelopePath?: string;
  safetyLedgerEnvelope?: unknown;
  policyHash?: string;
  missResetAt?: string | null;
  cacheResetAt?: string | null;
  activeProviders?: string[];
  expectedRuntime?: SafetyLedgerRuntimeBinding;
  expectedExecution?: SafetyLedgerExecutionBinding;
  maxAgeHours?: number;
  latestTrustedAudit?: LatestTrustedAuditIdentity;
  lockoutsPath?: string;
  globalLockoutReason?: string;
};

type LoadedPayload = {
  payload: ProducerPayload;
  payloadDir: string;
  actualArtifactDigest: string;
};

type CacheEntryItem = {
  entry: GateCacheEntry;
  artifactFile?: string;
  producerReceipt: Record<string, unknown>;
  producerExecutionIdentity: ExecutionIdentityInput;
  producerRuntimeIdentity: RuntimeCacheIdentity;
};

type ProducerPayload = {
  artifactFile?: string;
  producerReceipt?: Record<string, unknown>;
  safetyLedgerPayload?: SafetyLedgerPayload;
  cacheEntries?: unknown[];
};

const PUBLISH_FLAGS = new Map<string, keyof ParsedArgs>([
  ["--policy", "policyPath"],
  ["--artifacts", "artifactsDir"],
  ["--receipt", "receiptPath"],
]);

function isSafeFilePath(value: unknown): value is string {
  return typeof value === "string" && value !== "." && !value.endsWith("/") && isSafeRepoPath(value);
}

function isCleanArgValue(value: string | undefined, isFile: boolean): value is string {
  if (!value || value.startsWith("-")) return false;
  return isFile ? isSafeFilePath(value) : value !== "." && isSafeRepoPath(value);
}

function defaultRuntimeProbe(): WriterRuntimeObservation {
  const identity = hostRuntimeIdentity();
  if (identity.denoVersion) {
    return {
      engine: "deno",
      version: identity.denoVersion,
      form: identity.standalone ? "compiled" : "source",
    };
  }
  return { engine: "node", version: process.versions.node, form: "unknown" };
}

function safeSymlinkCheck(root: string, relPath: string): { ok: true } | { ok: false; reason: string } {
  try {
    const link = findSymlinkSegment(root, relPath);
    if (link) return { ok: false, reason: `symlink refused at ${link}` };
    return { ok: true };
  } catch {
    return { ok: false, reason: `cannot inspect path: ${relPath}` };
  }
}

function parsePublishArgs(args: readonly string[]): ParsedArgs | undefined {
  if (args.length !== 6) return undefined;
  const out: Partial<ParsedArgs> = {};
  for (const i of ARG_FLAG_INDICES) {
    const key = PUBLISH_FLAGS.get(args[i]);
    const val = args[i + 1];
    if (!key || out[key] !== undefined || !isCleanArgValue(val, key !== "artifactsDir")) return undefined;
    out[key] = val;
  }
  return out as ParsedArgs;
}

function readConfinedFileBytes(
  root: string,
  relPath: string,
  maxBytes: number,
): { ok: true; bytes: Buffer } | { ok: false; reason: string } {
  if (!isSafeFilePath(relPath)) return { ok: false, reason: `unsafe path: ${relPath}` };
  const linkCheck = safeSymlinkCheck(root, relPath);
  if (!linkCheck.ok) return linkCheck;
  const full = resolve(root, relPath);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(full);
  } catch {
    return { ok: false, reason: `missing file: ${relPath}` };
  }
  if (!stat.isFile()) return { ok: false, reason: `not a regular file: ${relPath}` };
  if (stat.size > maxBytes) return { ok: false, reason: `file exceeds ${maxBytes} bytes: ${relPath}` };
  try {
    const realRoot = realpathSync(root);
    const realFull = realpathSync(full);
    if (!realFull.startsWith(`${realRoot}${sep}`)) {
      return { ok: false, reason: `path escapes root: ${relPath}` };
    }
    return { ok: true, bytes: readFileSync(full) };
  } catch {
    return { ok: false, reason: `cannot read file: ${relPath}` };
  }
}

function sha256PrefixedBytes(bytes: Buffer): string {
  return `sha256-${createHash("sha256").update(bytes).digest("hex")}`;
}

function isWithinPath(candidate: string, dir: string): boolean {
  return candidate === dir || candidate.startsWith(`${dir}${sep}`);
}

function validateOptionalLedgerBindingFields(obj: Record<string, unknown>): string | undefined {
  for (const resetField of ["missResetAt", "cacheResetAt"] as const) {
    const val = obj[resetField];
    if (val !== undefined && val !== null && !nonEmptyText(val)) {
      return `writer policy ${resetField} must be a non-empty string or null`;
    }
  }
  if (
    obj.activeProviders !== undefined &&
    (!Array.isArray(obj.activeProviders) || !obj.activeProviders.every((p) => nonEmptyText(p) !== undefined))
  ) {
    return "writer policy activeProviders must be an array of non-empty strings";
  }
  if (obj.expectedRuntime !== undefined && !asObject(obj.expectedRuntime)) {
    return "writer policy expectedRuntime must be an object";
  }
  if (obj.expectedExecution !== undefined && !asObject(obj.expectedExecution)) {
    return "writer policy expectedExecution must be an object";
  }
  if (obj.maxAgeHours !== undefined && (!Number.isFinite(obj.maxAgeHours) || (obj.maxAgeHours as number) <= 0)) {
    return "writer policy maxAgeHours must be a positive number";
  }
  return undefined;
}

function validateOptionalPolicyFields(
  cwd: string,
  absArtifacts: string,
  obj: Record<string, unknown>,
): string | undefined {
  for (const field of ["safetyLedgerEnvelopePath", "lockoutsPath"] as const) {
    const raw = obj[field];
    if (raw === undefined) continue;
    if (!isSafeFilePath(raw) || isWithinPath(resolve(cwd, raw), absArtifacts)) {
      return `${field} must be a safe file path outside the untrusted artifacts directory`;
    }
  }
  if (obj.policyHash !== undefined && !nonEmptyText(obj.policyHash)) {
    return "writer policy policyHash must be a non-empty string";
  }
  if (obj.latestTrustedAudit !== undefined && !asObject(obj.latestTrustedAudit)) {
    return "writer policy latestTrustedAudit must be an object";
  }
  if (obj.globalLockoutReason !== undefined && typeof obj.globalLockoutReason !== "string") {
    return "writer policy globalLockoutReason must be a string";
  }
  return validateOptionalLedgerBindingFields(obj);
}

function loadTrustedPolicy(
  cwd: string,
  policyPath: string,
  artifactsDir: string,
): { ok: true; policy: TrustedWriterPolicy } | { ok: false; reason: string } {
  const absPolicy = resolve(cwd, policyPath);
  const absArtifacts = resolve(cwd, artifactsDir);
  if (isWithinPath(absPolicy, absArtifacts)) {
    return { ok: false, reason: "writer policy path must live outside the untrusted artifacts directory" };
  }
  const raw = readConfinedFileBytes(cwd, policyPath, MAX_POLICY_BYTES);
  if (!raw.ok) return raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.bytes.toString("utf8"));
  } catch {
    return { ok: false, reason: `policy is not valid JSON: ${policyPath}` };
  }
  const obj = asObject(parsed);
  if (!obj || hasDangerousKeys(obj)) return { ok: false, reason: "writer policy must be a safe JSON object" };
  if (
    !nonEmptyText(obj.repo) ||
    !nonEmptyText(obj.baseBranch) ||
    !asObject(obj.config) ||
    !asObject(obj.operatorSeparation) ||
    !Array.isArray(obj.approvedProfiles) ||
    !obj.approvedProfiles.every((entry) => asObject(entry) !== undefined) ||
    !Array.isArray(obj.approvedRuntimes) ||
    !obj.approvedRuntimes.every((entry) => asObject(entry) !== undefined) ||
    (obj.expectedRuntimeForm !== "source" && obj.expectedRuntimeForm !== "compiled") ||
    !nonEmptyText(obj.expectedDenoVersion)
  ) {
    return { ok: false, reason: "writer policy is missing required trust-anchor fields" };
  }
  const optErr = validateOptionalPolicyFields(cwd, absArtifacts, obj);
  if (optErr) return { ok: false, reason: optErr };
  return { ok: true, policy: obj as unknown as TrustedWriterPolicy };
}

function findPayloadRelativePaths(absDir: string): { ok: true; relPaths: string[] } | { ok: false; reason: string } {
  try {
    if (lstatSync(join(absDir, PAYLOAD_FILE)).isFile()) return { ok: true, relPaths: [PAYLOAD_FILE] };
  } catch {}
  let entries: { name: string; isDirectory: () => boolean; isSymbolicLink: () => boolean }[];
  try {
    entries = readdirSync(absDir, { withFileTypes: true });
  } catch {
    return { ok: false, reason: "cannot read artifacts directory" };
  }
  const found: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const candidate = `${entry.name}/${PAYLOAD_FILE}`;
    try {
      if (lstatSync(join(absDir, candidate)).isFile()) found.push(candidate);
    } catch {}
  }
  if (found.length === 0) return { ok: false, reason: `missing artifact file: ${PAYLOAD_FILE}` };
  return { ok: true, relPaths: found.sort() };
}

function readSingleProducerPayload(
  absDir: string,
  relPath: string,
): { ok: true; item: LoadedPayload } | { ok: false; reason: string } {
  const raw = readConfinedFileBytes(absDir, relPath, MAX_PAYLOAD_BYTES);
  if (!raw.ok) return raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.bytes.toString("utf8"));
  } catch {
    return { ok: false, reason: `${PAYLOAD_FILE} is not valid JSON` };
  }
  const obj = asObject(parsed);
  if (!obj || hasDangerousKeys(obj)) return { ok: false, reason: `${PAYLOAD_FILE} must be a safe JSON object` };
  const payloadDir = dirname(resolve(absDir, relPath));
  let digestBytes = raw.bytes;
  if (obj.artifactFile !== undefined) {
    if (!isSafeFilePath(obj.artifactFile)) {
      return { ok: false, reason: "artifactFile must be a safe relative path" };
    }
    const extra = readConfinedFileBytes(payloadDir, obj.artifactFile, MAX_PAYLOAD_BYTES);
    if (!extra.ok) return extra;
    digestBytes = extra.bytes;
  }
  return {
    ok: true,
    item: {
      payload: obj as ProducerPayload,
      payloadDir,
      actualArtifactDigest: sha256PrefixedBytes(digestBytes),
    },
  };
}

function loadProducerPayloads(
  cwd: string,
  artifactsDir: string,
): { ok: true; payloads: LoadedPayload[]; combinedDigest: string } | { ok: false; reason: string } {
  const dirLink = safeSymlinkCheck(cwd, artifactsDir);
  if (!dirLink.ok) return dirLink;
  const absDir = resolve(cwd, artifactsDir);
  try {
    const realRoot = realpathSync(cwd);
    const realDir = realpathSync(absDir);
    if (!isWithinPath(realDir, realRoot)) {
      return { ok: false, reason: `artifacts directory escapes root: ${artifactsDir}` };
    }
  } catch {
    return { ok: false, reason: `cannot read artifacts directory: ${artifactsDir}` };
  }
  const located = findPayloadRelativePaths(absDir);
  if (!located.ok) return located;
  const payloads: LoadedPayload[] = [];
  for (const relPath of located.relPaths) {
    const loaded = readSingleProducerPayload(absDir, relPath);
    if (!loaded.ok) return loaded;
    payloads.push(loaded.item);
  }
  const combinedDigest =
    payloads.length === 1
      ? (payloads[0] as LoadedPayload).actualArtifactDigest
      : sha256PrefixedBytes(Buffer.from(payloads.map((item) => item.actualArtifactDigest).join("\n"), "utf8"));
  return { ok: true, payloads, combinedDigest };
}

function buildWriterContext(env: Record<string, string | undefined>): WriterRoleContext {
  return {
    role: nonEmptyText(env.SUPERMAN_JOB_ROLE) ?? "",
    executionClass: nonEmptyText(env.SUPERMAN_EXECUTION_CLASS) ?? "",
    environmentName: nonEmptyText(env.SUPERMAN_WRITER_ENVIRONMENT) ?? "",
    eventName: nonEmptyText(env.GITHUB_EVENT_NAME) ?? "",
    projectHooksDisabled: env.SUPERMAN_PROJECT_HOOKS_DISABLED === "1",
    sourceExecutionDisabled: env.SUPERMAN_SOURCE_EXECUTION === "0",
  };
}

function verifyStageAndRuntimeEnv(
  env: Record<string, string | undefined>,
  policy: TrustedWriterPolicy,
  eventName: "push" | "schedule",
  observed: WriterRuntimeObservation,
): string | undefined {
  if (observed.engine === "deno") {
    if (observed.form !== policy.expectedRuntimeForm) {
      return `observed deno runtimeForm mismatch: expected ${policy.expectedRuntimeForm}, got ${observed.form}`;
    }
    if (observed.version !== policy.expectedDenoVersion) {
      return `observed deno version mismatch: expected ${policy.expectedDenoVersion}, got ${observed.version}`;
    }
  }
  if (nonEmptyText(env.SUPERMAN_RUNTIME_FORM) !== policy.expectedRuntimeForm) {
    return `writer runtimeForm mismatch: expected ${policy.expectedRuntimeForm}`;
  }
  if (nonEmptyText(env.SUPERMAN_WRITER_DENO_VERSION) !== policy.expectedDenoVersion) {
    return `writer deno version mismatch: expected ${policy.expectedDenoVersion}`;
  }
  if (eventName === "push" && env.SUPERMAN_PRODUCER_GATES_RESULT !== "success") {
    return `push cache-writer requires gates result success, got ${env.SUPERMAN_PRODUCER_GATES_RESULT ?? "unset"}`;
  }
  if (eventName === "schedule") {
    const nightly = env.SUPERMAN_PRODUCER_NIGHTLY_RESULT;
    if (nightly !== "success" && nightly !== "failure") {
      return `schedule cache-writer requires nightly result success or failure, got ${nightly ?? "unset"}`;
    }
  }
  return undefined;
}

function deriveExpectedRunFromEnv(
  env: Record<string, string | undefined>,
  policy: TrustedWriterPolicy,
  actualArtifactDigest: string,
  observed: WriterRuntimeObservation,
): { ok: true; expectedRun: ExpectedProducerRun } | { ok: false; reason: string } {
  const repo = nonEmptyText(env.GITHUB_REPOSITORY);
  if (repo !== policy.repo) return { ok: false, reason: `producer repository mismatch: expected ${policy.repo}` };
  const eventName = nonEmptyText(env.GITHUB_EVENT_NAME);
  if (eventName !== "push" && eventName !== "schedule") {
    return { ok: false, reason: `unsupported producer event: ${eventName ?? "unset"}` };
  }
  const expectedRef = `refs/heads/${policy.baseBranch}`;
  if (nonEmptyText(env.GITHUB_REF) !== expectedRef) {
    return { ok: false, reason: `producer ref must match ${expectedRef}` };
  }
  const runId = nonEmptyText(env.GITHUB_RUN_ID);
  if (!runId) return { ok: false, reason: "GITHUB_RUN_ID is required" };
  const attempt = Number(nonEmptyText(env.GITHUB_RUN_ATTEMPT));
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    return { ok: false, reason: "GITHUB_RUN_ATTEMPT must be a positive integer" };
  }
  const commitSha = nonEmptyText(env.GITHUB_SHA);
  if (!commitSha || !HEX_SHA_40.test(commitSha)) {
    return { ok: false, reason: "GITHUB_SHA must be a 40-character hex SHA" };
  }
  const stageErr = verifyStageAndRuntimeEnv(env, policy, eventName, observed);
  if (stageErr) return { ok: false, reason: stageErr };
  return {
    ok: true,
    expectedRun: {
      repo: policy.repo,
      baseBranch: policy.baseBranch,
      runId,
      attempt,
      commitSha,
      ref: expectedRef,
      eventName,
      artifactDigest: actualArtifactDigest,
    },
  };
}

function validateOutputPath(cwd: string, relPath: string): string | undefined {
  if (!isSafeFilePath(relPath)) return `unsafe output path: ${relPath}`;
  const linkCheck = safeSymlinkCheck(cwd, relPath);
  if (!linkCheck.ok) return linkCheck.reason;
  const full = resolve(cwd, relPath);
  try {
    const existing = lstatSync(full);
    if (!existing.isFile()) return `output path is not a regular file: ${relPath}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return `cannot inspect output path: ${relPath}`;
  }
  return undefined;
}

function writeConfinedJson(cwd: string, relPath: string, content: string): string | undefined {
  const pathErr = validateOutputPath(cwd, relPath);
  if (pathErr) return pathErr;
  const full = resolve(cwd, relPath);
  try {
    const parent = dirname(full);
    mkdirSync(parent, { recursive: true });
    if (!isWithinPath(realpathSync(parent), realpathSync(cwd))) {
      return `output path escapes root: ${relPath}`;
    }
    writeFileSync(full, content, "utf8");
    return undefined;
  } catch {
    return `cannot write output file: ${relPath}`;
  }
}

function untrustworthyLedger(reason: string): SafetyLedgerSummary {
  return { state: "untrustworthy", selectionMissRate: null, cacheQuarantines: [], reason };
}

function loadTrustedSafetyLedger(cwd: string, policy: TrustedWriterPolicy, nowMs: number): SafetyLedgerSummary {
  const publicKey = nonEmptyText(policy.config.publicKey);
  if (!publicKey) return untrustworthyLedger("writer policy config.publicKey is required to verify safety ledger");
  if (!isSha256Digest(policy.policyHash)) {
    return untrustworthyLedger("writer policy policyHash must be a valid sha256 digest");
  }
  let rawEnvelope: unknown = policy.safetyLedgerEnvelope;
  if (policy.safetyLedgerEnvelopePath !== undefined) {
    if (rawEnvelope !== undefined) {
      return untrustworthyLedger("writer policy cannot specify both safetyLedgerEnvelope and safetyLedgerEnvelopePath");
    }
    const loaded = readConfinedFileBytes(cwd, policy.safetyLedgerEnvelopePath, MAX_POLICY_BYTES);
    if (!loaded.ok) return untrustworthyLedger(loaded.reason);
    try {
      rawEnvelope = JSON.parse(loaded.bytes.toString("utf8"));
    } catch {
      return untrustworthyLedger(`safety ledger envelope is not valid JSON: ${policy.safetyLedgerEnvelopePath}`);
    }
    if (hasDangerousKeys(rawEnvelope)) {
      return untrustworthyLedger("safety ledger envelope contains disallowed keys");
    }
  }
  if (rawEnvelope === undefined) {
    return untrustworthyLedger("writer policy requires a trusted safetyLedgerEnvelope to publish cache entries");
  }
  return verifySafetyLedgerEnvelope(rawEnvelope, {
    trustedPublicKey: publicKey,
    latestTrustedAudit: policy.latestTrustedAudit,
    repo: policy.repo,
    baseBranch: policy.baseBranch,
    policyHash: policy.policyHash,
    missResetAt: policy.missResetAt,
    cacheResetAt: policy.cacheResetAt,
    activeProviders: policy.activeProviders,
    expectedRuntime: policy.expectedRuntime,
    expectedExecution: policy.expectedExecution,
    maxAgeHours: policy.maxAgeHours,
    nowMs,
  });
}

function loadTrustedLockouts(
  cwd: string,
  policy: TrustedWriterPolicy,
): { ok: true; lockouts?: StalePassLockoutRecord[] } | { ok: false; reason: string } {
  if (policy.lockoutsPath === undefined) return { ok: true };
  const linkCheck = safeSymlinkCheck(cwd, policy.lockoutsPath);
  if (!linkCheck.ok) return linkCheck;
  const full = resolve(cwd, policy.lockoutsPath);
  try {
    if (!lstatSync(full).isFile())
      return { ok: false, reason: `lockoutsPath is not a regular file: ${policy.lockoutsPath}` };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, lockouts: [] };
    return { ok: false, reason: `cannot inspect lockoutsPath: ${policy.lockoutsPath}` };
  }
  const loaded = readLockouts(full);
  return loaded.ok ? { ok: true, lockouts: loaded.records } : loaded;
}

function validateCacheEntryItem(raw: unknown): { ok: true; item: CacheEntryItem } | { ok: false; reason: string } {
  const obj = asObject(raw);
  const producerExec = asObject(obj?.producerExecutionIdentity);
  const producerRt = asObject(obj?.producerRuntimeIdentity);
  if (!obj || !asObject(obj.entry) || !asObject(obj.producerReceipt) || !producerExec || !producerRt) {
    return { ok: false, reason: "invalid cacheEntries item in producer payload" };
  }
  if (!asObject(producerExec.hostCharacteristics)) {
    return { ok: false, reason: "cacheEntries item producerExecutionIdentity.hostCharacteristics must be an object" };
  }
  if (producerExec.imageIdentity !== undefined && !asObject(producerExec.imageIdentity)) {
    return { ok: false, reason: "cacheEntries item producerExecutionIdentity.imageIdentity must be an object" };
  }
  if (obj.safetyLedger !== undefined || obj.lockouts !== undefined || obj.globalLockoutReason !== undefined) {
    return {
      ok: false,
      reason: "untrusted cacheEntries item cannot supply safetyLedger, lockouts, or globalLockoutReason",
    };
  }
  if (obj.artifactFile !== undefined && !isSafeFilePath(obj.artifactFile)) {
    return { ok: false, reason: "cacheEntries item artifactFile must be a safe relative path" };
  }
  return { ok: true, item: obj as unknown as CacheEntryItem };
}

type PublishCounts = {
  safetyLedgerPublished: boolean;
  signedLedgerPath?: string;
  signedLedgerSha256?: string;
  cacheEntriesPublished: number;
  errors: string[];
  toolError: boolean;
};

function validateSafetyLedgerInput(
  payload: ProducerPayload,
  expectedRun: ExpectedProducerRun,
  env: Record<string, string | undefined>,
): { ok: true; ledger: SafetyLedgerPayload; producerReceipt: Record<string, unknown> } | { ok: false; reason: string } {
  const ledgerObj = asObject(payload.safetyLedgerPayload);
  if (!ledgerObj) return { ok: false, reason: "safetyLedgerPayload must be a JSON object" };
  const producerReceipt = asObject(payload.producerReceipt);
  if (!producerReceipt) return { ok: false, reason: "safetyLedgerPayload requires a producerReceipt object" };
  if (
    expectedRun.eventName === "schedule" &&
    env.SUPERMAN_PRODUCER_NIGHTLY_RESULT === "failure" &&
    ledgerObj.state === "on"
  ) {
    return { ok: false, reason: "failed nightly cannot publish safety ledger state on" };
  }
  return { ok: true, ledger: ledgerObj as unknown as SafetyLedgerPayload, producerReceipt };
}

type SafetyPublishParams = {
  policy: TrustedWriterPolicy;
  payload: ProducerPayload;
  expectedRun: ExpectedProducerRun;
  actualArtifactDigest: string;
  writerContext: WriterRoleContext;
  env: Record<string, string | undefined>;
  receiptPath: string;
  options: CachePublishOptions;
};

async function publishSafetyLedgerPart(params: SafetyPublishParams, counts: PublishCounts): Promise<void> {
  const { policy, payload, expectedRun, actualArtifactDigest, writerContext, env, receiptPath, options } = params;
  if (payload.safetyLedgerPayload === undefined) return;
  const validated = validateSafetyLedgerInput(payload, expectedRun, env);
  if (!validated.ok) {
    counts.errors.push(validated.reason);
    return;
  }
  const publishRemote = policy.publishSafetyLedgerRemote !== false;
  const outcome = await publishSignedSafetyLedger({
    config: policy.config,
    writerContext,
    env,
    payload: validated.ledger,
    expectedRun,
    actualArtifactDigest,
    producerReceipt: validated.producerReceipt,
    approvedProfiles: policy.approvedProfiles,
    approvedRuntimes: policy.approvedRuntimes,
    operatorSeparation: policy.operatorSeparation,
    publishRemote,
    allowInsecureLoopback: options.allowInsecureLoopback,
    fetchFn: options.fetchFn,
    now: options.now,
  });
  if (!outcome.ok) {
    counts.errors.push(outcome.reason);
    if (outcome.kind === "credential-missing" || outcome.kind === "transport-error") counts.toolError = true;
    return;
  }
  if (!publishRemote) {
    const outRel = `${receiptPath}.signed-ledger.json`;
    const writeErr = writeConfinedJson(options.cwd, outRel, `${outcome.serialized}\n`);
    if (writeErr) {
      counts.errors.push(writeErr);
      counts.toolError = true;
      return;
    }
    counts.signedLedgerPath = outRel;
  }
  counts.signedLedgerSha256 = sha256PrefixedBytes(Buffer.from(outcome.serialized, "utf8"));
  counts.safetyLedgerPublished = true;
}

type EntriesPublishParams = {
  policy: TrustedWriterPolicy;
  payload: ProducerPayload;
  payloadDir: string;
  expectedRun: ExpectedProducerRun;
  actualArtifactDigest: string;
  writerContext: WriterRoleContext;
  env: Record<string, string | undefined>;
  options: CachePublishOptions;
};

type TrustedCacheTrustContext = {
  safetyLedger: SafetyLedgerSummary;
  lockouts?: readonly StalePassLockoutRecord[];
  globalLockoutReason?: string;
};

async function publishSingleCacheEntry(
  raw: unknown,
  params: EntriesPublishParams,
  trusted: TrustedCacheTrustContext,
  counts: PublishCounts,
): Promise<void> {
  const checked = validateCacheEntryItem(raw);
  if (!checked.ok) {
    counts.errors.push(checked.reason);
    return;
  }
  const { item } = checked;
  let itemDigest = params.actualArtifactDigest;
  if (item.artifactFile !== undefined) {
    const bytes = readConfinedFileBytes(params.payloadDir, item.artifactFile, MAX_PAYLOAD_BYTES);
    if (!bytes.ok) {
      counts.errors.push(bytes.reason);
      return;
    }
    itemDigest = sha256PrefixedBytes(bytes.bytes);
  }
  const outcome = await publishRemoteCacheEntry({
    config: params.policy.config,
    writerContext: params.writerContext,
    env: params.env,
    entry: item.entry,
    safetyLedger: trusted.safetyLedger,
    lockouts: trusted.lockouts,
    globalLockoutReason: trusted.globalLockoutReason,
    expectedRun: { ...params.expectedRun, artifactDigest: itemDigest },
    actualArtifactDigest: itemDigest,
    producerReceipt: item.producerReceipt,
    producerExecutionIdentity: item.producerExecutionIdentity,
    producerRuntimeIdentity: item.producerRuntimeIdentity,
    approvedProfiles: params.policy.approvedProfiles,
    approvedRuntimes: params.policy.approvedRuntimes,
    operatorSeparation: params.policy.operatorSeparation,
    allowInsecureLoopback: params.options.allowInsecureLoopback,
    fetchFn: params.options.fetchFn,
    now: params.options.now,
  });
  if (outcome.ok) counts.cacheEntriesPublished += 1;
  else {
    counts.errors.push(outcome.reason);
    if (outcome.kind === "credential-missing" || outcome.kind === "transport-error") counts.toolError = true;
  }
}

async function loadTrustContextForEntries(
  policy: TrustedWriterPolicy,
  options: CachePublishOptions,
  counts: PublishCounts,
): Promise<TrustedCacheTrustContext | undefined> {
  const nowMs = (options.now?.() ?? new Date()).getTime();
  const safetyLedger = loadTrustedSafetyLedger(options.cwd, policy, nowMs);
  const loadedLockouts = loadTrustedLockouts(options.cwd, policy);
  if (!loadedLockouts.ok) {
    counts.errors.push(loadedLockouts.reason);
    return undefined;
  }
  return {
    safetyLedger,
    lockouts: loadedLockouts.lockouts,
    globalLockoutReason: nonEmptyText(policy.globalLockoutReason),
  };
}

async function publishAllCacheEntries(params: {
  policy: TrustedWriterPolicy;
  payloads: readonly LoadedPayload[];
  expectedRun: ExpectedProducerRun;
  writerContext: WriterRoleContext;
  env: Record<string, string | undefined>;
  options: CachePublishOptions;
  ledgerHolder: LoadedPayload | undefined;
  counts: PublishCounts;
}): Promise<void> {
  const { payloads, expectedRun, policy, options, ledgerHolder, counts } = params;
  const entryPayloads = payloads.filter((item) => item.payload.cacheEntries !== undefined);
  if (entryPayloads.length === 0) return;
  const hasInvalid = entryPayloads.some((item) => !Array.isArray(item.payload.cacheEntries));
  const hasEntries = entryPayloads.some(
    (item) => Array.isArray(item.payload.cacheEntries) && item.payload.cacheEntries.length > 0,
  );
  if (hasInvalid) counts.errors.push("cacheEntries must be an array");
  if (!hasEntries) return;
  if (expectedRun.eventName !== "push") {
    counts.errors.push("cache entries may only publish on passing main push runs");
    return;
  }
  if (ledgerHolder !== undefined) {
    const inlineLedger = asObject(ledgerHolder.payload.safetyLedgerPayload);
    if (inlineLedger?.state !== "on" || !counts.safetyLedgerPublished) {
      counts.errors.push("cannot publish cache entries alongside a non-on or unpublished safetyLedgerPayload");
      return;
    }
  }
  const trusted = await loadTrustContextForEntries(policy, options, counts);
  if (!trusted) return;
  for (const item of entryPayloads) {
    if (!Array.isArray(item.payload.cacheEntries)) continue;
    for (const raw of item.payload.cacheEntries) {
      await publishSingleCacheEntry(
        raw,
        {
          policy,
          payload: item.payload,
          payloadDir: item.payloadDir,
          expectedRun,
          actualArtifactDigest: item.actualArtifactDigest,
          writerContext: params.writerContext,
          env: params.env,
          options,
        },
        trusted,
        counts,
      );
    }
  }
}

async function executePublishParts(params: {
  policy: TrustedWriterPolicy;
  payloads: readonly LoadedPayload[];
  combinedDigest: string;
  env: Record<string, string | undefined>;
  receiptPath: string;
  observed: WriterRuntimeObservation;
  options: CachePublishOptions;
}): Promise<PublishCounts> {
  const counts: PublishCounts = {
    safetyLedgerPublished: false,
    cacheEntriesPublished: 0,
    errors: [],
    toolError: false,
  };
  const derived = deriveExpectedRunFromEnv(params.env, params.policy, params.combinedDigest, params.observed);
  if (!derived.ok) {
    counts.errors.push(derived.reason);
    return counts;
  }
  const ledgerPayloads = params.payloads.filter((item) => item.payload.safetyLedgerPayload !== undefined);
  if (ledgerPayloads.length > 1) {
    counts.errors.push("multiple payloads supplied safetyLedgerPayload; at most one authoritative ledger is allowed");
    return counts;
  }
  const hasNonArrayEntries = params.payloads.some(
    (item) => item.payload.cacheEntries !== undefined && !Array.isArray(item.payload.cacheEntries),
  );
  const hasEntries = params.payloads.some(
    (item) => Array.isArray(item.payload.cacheEntries) && item.payload.cacheEntries.length > 0,
  );
  if (ledgerPayloads.length === 0 && !hasEntries && !hasNonArrayEntries) {
    counts.errors.push("producer payload has no safetyLedgerPayload or cacheEntries");
    return counts;
  }
  const writerContext = buildWriterContext(params.env);
  const ledgerHolder = ledgerPayloads[0];
  if (ledgerHolder) {
    await publishSafetyLedgerPart(
      {
        policy: params.policy,
        payload: ledgerHolder.payload,
        expectedRun: { ...derived.expectedRun, artifactDigest: ledgerHolder.actualArtifactDigest },
        actualArtifactDigest: ledgerHolder.actualArtifactDigest,
        writerContext,
        env: params.env,
        receiptPath: params.receiptPath,
        options: params.options,
      },
      counts,
    );
  }
  await publishAllCacheEntries({
    policy: params.policy,
    payloads: params.payloads,
    expectedRun: derived.expectedRun,
    writerContext,
    env: params.env,
    options: params.options,
    ledgerHolder,
    counts,
  });
  return counts;
}

function formatWriterReceipt(params: {
  policy: TrustedWriterPolicy;
  env: Record<string, string | undefined>;
  combinedDigest: string;
  payloads: readonly LoadedPayload[];
  observed: WriterRuntimeObservation;
  counts: PublishCounts;
  code: 0 | 1 | 2;
}): string {
  const { policy, env, combinedDigest, payloads, observed, counts, code } = params;
  const artifactDigests = payloads.map((item) => item.actualArtifactDigest);
  return `${JSON.stringify(
    {
      kind: "cache-writer",
      verdict: code === 0 ? "pass" : "fail",
      repo: policy.repo,
      eventName: nonEmptyText(env.GITHUB_EVENT_NAME) ?? "unknown",
      ref: nonEmptyText(env.GITHUB_REF) ?? "unknown",
      runId: nonEmptyText(env.GITHUB_RUN_ID) ?? "unknown",
      attempt: nonEmptyText(env.GITHUB_RUN_ATTEMPT) ?? "unknown",
      commitSha: nonEmptyText(env.GITHUB_SHA) ?? "unknown",
      artifactDigest: combinedDigest,
      ...(artifactDigests.length > 1 ? { artifactDigests } : {}),
      expectedWriterRuntime: {
        form: policy.expectedRuntimeForm,
        denoVersion: policy.expectedDenoVersion,
      },
      writerRuntime: {
        engine: observed.engine,
        version: observed.version,
        form: observed.form,
        envForm: nonEmptyText(env.SUPERMAN_RUNTIME_FORM) ?? "unknown",
        envDenoVersion: nonEmptyText(env.SUPERMAN_WRITER_DENO_VERSION) ?? "unknown",
      },
      safetyLedgerPublished: counts.safetyLedgerPublished,
      ...(counts.signedLedgerPath ? { signedLedgerPath: counts.signedLedgerPath } : {}),
      ...(counts.signedLedgerSha256 ? { signedLedgerSha256: counts.signedLedgerSha256 } : {}),
      cacheEntriesPublished: counts.cacheEntriesPublished,
      errors: counts.errors,
    },
    null,
    2,
  )}\n`;
}

export async function runCachePublishCommand(
  args: readonly string[],
  options: CachePublishOptions,
): Promise<CachePublishResult> {
  const parsed = parsePublishArgs(args);
  if (!parsed) return { code: 2, stdout: "", stderr: WRITER_USAGE };
  const env = options.env ?? process.env;
  const loadedPolicy = loadTrustedPolicy(options.cwd, parsed.policyPath, parsed.artifactsDir);
  if (!loadedPolicy.ok) return { code: 2, stdout: "", stderr: `cache publish: ${loadedPolicy.reason}\n` };
  const loadedPayloads = loadProducerPayloads(options.cwd, parsed.artifactsDir);
  if (!loadedPayloads.ok) return { code: 2, stdout: "", stderr: `cache publish: ${loadedPayloads.reason}\n` };
  const receiptErr = validateOutputPath(options.cwd, parsed.receiptPath);
  if (receiptErr) return { code: 2, stdout: "", stderr: `cache publish: ${receiptErr}\n` };
  const hasLedgerPayload = loadedPayloads.payloads.some((item) => item.payload.safetyLedgerPayload !== undefined);
  if (loadedPolicy.policy.publishSafetyLedgerRemote === false && hasLedgerPayload) {
    const ledgerErr = validateOutputPath(options.cwd, `${parsed.receiptPath}.signed-ledger.json`);
    if (ledgerErr) return { code: 2, stdout: "", stderr: `cache publish: ${ledgerErr}\n` };
  }

  const observed = (options.runtimeProbe ?? defaultRuntimeProbe)();
  const counts = await executePublishParts({
    policy: loadedPolicy.policy,
    payloads: loadedPayloads.payloads,
    combinedDigest: loadedPayloads.combinedDigest,
    env,
    receiptPath: parsed.receiptPath,
    observed,
    options,
  });
  const code: 0 | 1 | 2 = counts.errors.length === 0 ? 0 : counts.toolError ? 2 : 1;
  const receiptBody = formatWriterReceipt({
    policy: loadedPolicy.policy,
    env,
    combinedDigest: loadedPayloads.combinedDigest,
    payloads: loadedPayloads.payloads,
    observed,
    counts,
    code,
  });
  const writeErr = writeConfinedJson(options.cwd, parsed.receiptPath, receiptBody);
  if (writeErr) return { code: 2, stdout: "", stderr: `cache publish: ${writeErr}\n` };
  const receipt = resolve(options.cwd, parsed.receiptPath);
  if (code !== 0) {
    return { code, stdout: "", stderr: `${counts.errors.map((e) => `cache publish: ${e}`).join("\n")}\n`, receipt };
  }
  return { code: 0, stdout: "cache publish: ok\n", stderr: "", receipt };
}
