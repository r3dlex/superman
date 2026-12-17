/**
 * Product quality-record reader, source-bound profile read-back, same-scope
 * mutation evaluator, broad-floor guard, and baseline transition validator
 * (spec §5.3–§5.4, M05, Ticket 02 carried bullets 6–7).
 */
import { createHash } from "node:crypto";
import { canonicalJson } from "../canonicalJson.ts";
import { asObject, nonEmptyText } from "../json.ts";
import { isSafeRelativePath } from "./mutationEngine.ts";

export type QualityProfileKind = "bounded" | "product" | "broad";
type ReadBackRole = "proposed" | "approved-base";
type MutationOutcomeStatus = "Killed" | "Survived" | "NoCoverage" | "Timeout";
type DispositionKind = "equivalent" | "temporal";
type DispositionStatus = "Survived" | "NoCoverage" | "Timeout";
export type FileByteReader = (relPath: string) => Buffer | undefined;

export type MutationCounts = {
  Killed: number;
  Survived: number;
  NoCoverage: number;
  Timeout: number;
  CompileError: number;
  RuntimeError: number;
  Ignored: number;
  Pending: number;
  Equivalent?: number;
  CompilerRejected?: number;
  totalMutants: number;
};

type ReceiptProvenance = {
  receiptDigest: string;
  verdict: "pass" | "fail" | "deferred";
  inputIntegrityStatus: "pass" | "fail";
  gateStatus: "pass" | "fail" | "n/a" | "unarmed" | "deferred";
  reportPresent: boolean;
};

type DispositionAssumption = {
  path: string;
  sha256: string;
};

export type ReviewedDisposition = {
  identity: string;
  file: string;
  kind: DispositionKind;
  status: DispositionStatus;
  approved: string;
  behaviour: string;
  domain: string;
  argument: string;
  evidence: string;
  assumptions: DispositionAssumption[];
};

export type QualityProfileRecord = {
  profile: QualityProfileKind;
  engine: string;
  scope: string;
  lane: string;
  qualityInputsHash: string;
  sourceDigest: string;
  files: Record<string, string>;
  mutationScore: number;
  jscpdPct?: number;
  counts: MutationCounts;
  receiptRef: ReceiptProvenance;
  dispositions: ReviewedDisposition[];
  decision?: string;
  evaluatedSha?: string;
};

export type LegacyQualityRecord = {
  jscpdPct: number;
  mutationScore: number;
  qualityInputsHash: string;
  decision?: string;
};

export type VersionedQualityRecord = {
  version: 1;
  profiles: Partial<Record<string, QualityProfileRecord>>;
  decision?: string;
};

export type QualityRecordReadResult =
  | { ok: true; format: "versioned"; record: VersionedQualityRecord }
  | { ok: true; format: "legacy"; record: LegacyQualityRecord }
  | { ok: false; errors: string[] };

export type ProfileLookupResult = { status: "uninitialized" } | { status: "present"; profile: QualityProfileRecord };

export type ProfileReadBackOptions = {
  record: QualityProfileRecord;
  role: ReadBackRole;
  expectedProfile: QualityProfileKind;
  expectedScope?: string;
  expectedEngine?: string;
  readFile: FileByteReader;
};

export type ProfileReadBackResult = {
  ok: boolean;
  role: ReadBackRole;
  computedScore?: number;
  errors: string[];
};

type TemporalEvidence = {
  healthyControls: boolean;
  attributedToMutation: boolean;
  diagnosticReplays: number;
  withinLaneBudget: boolean;
  terminationContract: boolean;
};

type MutantOutcome = {
  identity: string;
  file: string;
  status: MutationOutcomeStatus;
  critical?: boolean;
  failOpenControl?: boolean;
  temporalEvidence?: TemporalEvidence;
};

export type SameScopeMutationOptions = {
  base?: MutationCounts;
  candidate: MutationCounts;
  outcomes?: readonly MutantOutcome[];
  dispositions?: readonly ReviewedDisposition[];
  readFile?: FileByteReader;
};

export type SameScopeMutationResult = {
  ok: boolean;
  baseScore?: number;
  candidateScore?: number;
  preservedCounts: MutationCounts;
  resolved: { identity: string; file: string; kind: DispositionKind; rawStatus: DispositionStatus }[];
  errors: string[];
};

export type BroadFloorOptions = {
  acceptedBroad: QualityProfileRecord | undefined;
  baseReadFile?: FileByteReader;
  candidate: QualityProfileRecord;
  candidateReadFile: FileByteReader;
  expectedScope?: string;
  expectedEngine?: string;
};

export type BroadFloorResult = {
  ok: boolean;
  mode: "initialize" | "enforce";
  floorScore?: number;
  candidateScore?: number;
  errors: string[];
};

export type QualityTransitionOptions = {
  baseText: string | undefined;
  proposedText: string | undefined;
  prKind: "ticket" | "spec" | "chore";
  baseReadFile: FileByteReader;
  proposedReadFile: FileByteReader;
};

type QualityTransitionProfileSummary = {
  profile: string;
  action: "unchanged" | "tightened" | "initialized" | "refreshed" | "removed";
  baseScore?: number;
  proposedScore?: number;
};

export type QualityTransitionResult = {
  ok: boolean;
  profiles: QualityTransitionProfileSummary[];
  errors: string[];
};

const SCORE_TOLERANCE = 0.01 + 1e-9;
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const COMMIT_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const DECISION_REF = /^[\w./-]+#\d+$/u;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;
const PROFILE_KINDS: readonly QualityProfileKind[] = ["bounded", "product", "broad"];
const PROFILE_KIND_SET = new Set<string>(PROFILE_KINDS);
const LEGACY_KEYS = new Set(["jscpdPct", "mutationScore", "qualityInputsHash", "decision"]);
const VERSIONED_KEYS = new Set(["version", "profiles", "decision"]);
const PROFILE_KEYS = new Set([
  "profile",
  "engine",
  "scope",
  "lane",
  "qualityInputsHash",
  "sourceDigest",
  "files",
  "mutationScore",
  "jscpdPct",
  "counts",
  "receiptRef",
  "dispositions",
  "decision",
  "evaluatedSha",
]);
const COUNT_KEYS = [
  "Killed",
  "Survived",
  "NoCoverage",
  "Timeout",
  "CompileError",
  "RuntimeError",
  "Ignored",
  "Pending",
  "totalMutants",
] as const;
const OPTIONAL_COUNT_KEYS = ["Equivalent", "CompilerRejected"] as const;
const INVALIDATING_COUNT_KEYS = ["CompileError", "RuntimeError", "Ignored", "Pending"] as const;
const RAW_DISPOSITION_STATUSES: readonly DispositionStatus[] = ["Survived", "NoCoverage", "Timeout"];
const RECEIPT_REF_KEYS = new Set(["receiptDigest", "verdict", "inputIntegrityStatus", "gateStatus", "reportPresent"]);
const RECEIPT_VERDICTS = new Set<unknown>(["pass", "fail", "deferred"]);
const INTEGRITY_STATUSES = new Set<unknown>(["pass", "fail"]);
const GATE_STATUSES = new Set<unknown>(["pass", "fail", "n/a", "unarmed", "deferred"]);
const DISPOSITION_KEYS = new Set([
  "identity",
  "file",
  "kind",
  "status",
  "approved",
  "behaviour",
  "domain",
  "argument",
  "evidence",
  "assumptions",
]);
const DISPOSITION_TEXT_KEYS = ["identity", "behaviour", "domain", "argument", "evidence"] as const;
const ASSUMPTION_KEYS = new Set(["path", "sha256"]);
const NARROWED_LANES = new Set(["pr", "pull-request"]);
const NARROWED_SCOPE_PATTERN = /(?:changed-hunks|changed-lines|(?:^|[^a-z0-9])(?:pr|pull-request)(?:[^a-z0-9]|$))/iu;

/** Computes lowercase hex SHA-256 of raw bytes or UTF-8 text. */
export function sha256Hex(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Computes the canonical sorted file-hash digest binding a profile's file map. */
export function computeSourceDigest(files: Record<string, string>): string {
  return sha256Hex(canonicalJson(files));
}

function isPercentage(value: unknown): value is number {
  return Number.isFinite(value) && (value as number) >= 0 && (value as number) <= 100;
}

function isNonNegativeInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}

function isDecisionRef(value: unknown): value is string {
  return typeof value === "string" && DECISION_REF.test(value);
}

function isNarrowedPrOrigin(lane: string, scope: string): boolean {
  return NARROWED_LANES.has(lane.trim().toLowerCase()) || NARROWED_SCOPE_PATTERN.test(scope);
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
  errors: string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) errors.push(`${label}: unknown field "${key}"`);
  }
}

function validateCountsSchema(raw: unknown, label: string, errors: string[]): void {
  const counts = asObject(raw);
  if (!counts) {
    errors.push(`${label}.counts: must be an object`);
    return;
  }
  const allowedKeys = new Set<string>([...COUNT_KEYS, ...OPTIONAL_COUNT_KEYS]);
  checkAllowedKeys(counts, allowedKeys, `${label}.counts`, errors);
  for (const key of COUNT_KEYS) {
    if (!isNonNegativeInt(counts[key])) {
      errors.push(`${label}.counts.${key}: must be a non-negative integer`);
    }
  }
  for (const key of OPTIONAL_COUNT_KEYS) {
    if (counts[key] !== undefined && !isNonNegativeInt(counts[key])) {
      errors.push(`${label}.counts.${key}: must be a non-negative integer`);
    }
  }
}

function validateReceiptRefSchema(raw: unknown, label: string, errors: string[]): void {
  const ref = asObject(raw);
  if (!ref) {
    errors.push(`${label}.receiptRef: must be an object`);
    return;
  }
  checkAllowedKeys(ref, RECEIPT_REF_KEYS, `${label}.receiptRef`, errors);
  if (!isSha256Hex(ref.receiptDigest)) errors.push(`${label}.receiptRef.receiptDigest: must be 64-char hex`);
  if (!RECEIPT_VERDICTS.has(ref.verdict)) {
    errors.push(`${label}.receiptRef.verdict: invalid receipt verdict`);
  }
  if (!INTEGRITY_STATUSES.has(ref.inputIntegrityStatus)) {
    errors.push(`${label}.receiptRef.inputIntegrityStatus: invalid input integrity status`);
  }
  if (!GATE_STATUSES.has(ref.gateStatus)) {
    errors.push(`${label}.receiptRef.gateStatus: invalid gate status`);
  }
  if (typeof ref.reportPresent !== "boolean") {
    errors.push(`${label}.receiptRef.reportPresent: must be boolean`);
  }
}

function validateAssumptionSchema(raw: unknown, label: string, errors: string[]): void {
  const item = asObject(raw);
  if (!item) {
    errors.push(`${label}: must be an object`);
    return;
  }
  checkAllowedKeys(item, ASSUMPTION_KEYS, label, errors);
  if (!isSafeRelativePath(item.path)) errors.push(`${label}.path: must be a safe relative path`);
  if (!isSha256Hex(item.sha256)) errors.push(`${label}.sha256: must be 64-char hex`);
}

function validateDispositionSchema(raw: unknown, label: string, errors: string[]): void {
  const disp = asObject(raw);
  if (!disp) {
    errors.push(`${label}: must be an object`);
    return;
  }
  checkAllowedKeys(disp, DISPOSITION_KEYS, label, errors);
  for (const key of DISPOSITION_TEXT_KEYS) {
    if (!nonEmptyText(disp[key])) errors.push(`${label}.${key}: must be a non-empty string`);
  }
  if (!isSafeRelativePath(disp.file)) errors.push(`${label}.file: must be a safe relative path`);
  if (disp.kind !== "equivalent" && disp.kind !== "temporal") {
    errors.push(`${label}.kind: must be "equivalent" or "temporal"`);
  }
  if (disp.status !== "Survived" && disp.status !== "NoCoverage" && disp.status !== "Timeout") {
    errors.push(`${label}.status: must be Survived, NoCoverage, or Timeout`);
  }
  if (typeof disp.approved !== "string" || !ISO_DATE.test(disp.approved)) {
    errors.push(`${label}.approved: must be YYYY-MM-DD`);
  }
  if (!Array.isArray(disp.assumptions)) {
    errors.push(`${label}.assumptions: must be an array`);
    return;
  }
  for (const [idx, assumption] of disp.assumptions.entries()) {
    validateAssumptionSchema(assumption, `${label}.assumptions[${idx}]`, errors);
  }
}

function validateFilesSchema(raw: unknown, label: string, errors: string[]): void {
  const files = asObject(raw);
  if (!files) {
    errors.push(`${label}.files: must be an object`);
    return;
  }
  const entries = Object.entries(files);
  if (entries.length === 0) {
    errors.push(`${label}.files: must bind at least one source file`);
    return;
  }
  for (const [relPath, digest] of entries) {
    if (!isSafeRelativePath(relPath)) errors.push(`${label}.files: path key "${relPath}" must be a safe relative path`);
    if (!isSha256Hex(digest)) errors.push(`${label}.files["${relPath}"]: digest must be 64-char hex`);
  }
}

function parseQualityProfileKey(key: string): { kind: QualityProfileKind; engine?: string } | undefined {
  if (PROFILE_KIND_SET.has(key)) return { kind: key as QualityProfileKind };
  const match = /^(bounded|product|broad):([a-z0-9][a-z0-9._-]*)$/u.exec(key);
  if (!match) return undefined;
  return { kind: match[1] as QualityProfileKind, engine: match[2] };
}

function validateProfileCoreSchema(
  obj: Record<string, unknown>,
  parsedKey: { kind: QualityProfileKind; engine?: string },
  label: string,
  errors: string[],
): void {
  if (obj.profile !== parsedKey.kind) errors.push(`${label}.profile: must equal "${parsedKey.kind}"`);
  if (!nonEmptyText(obj.engine)) errors.push(`${label}.engine: must be a non-empty string`);
  else if (parsedKey.engine !== undefined && obj.engine !== parsedKey.engine) {
    errors.push(`${label}.engine: must equal "${parsedKey.engine}"`);
  }
  if (!nonEmptyText(obj.scope)) errors.push(`${label}.scope: must be a non-empty string`);
  if (!nonEmptyText(obj.lane)) errors.push(`${label}.lane: must be a non-empty string`);
  if (!isSha256Hex(obj.qualityInputsHash)) errors.push(`${label}.qualityInputsHash: must be 64-char hex`);
  if (!isSha256Hex(obj.sourceDigest)) errors.push(`${label}.sourceDigest: must be 64-char hex`);
  if (!isPercentage(obj.mutationScore)) errors.push(`${label}.mutationScore: must be a percentage in [0, 100]`);
  if (obj.jscpdPct !== undefined && !isPercentage(obj.jscpdPct)) {
    errors.push(`${label}.jscpdPct: must be a percentage in [0, 100]`);
  }
  if (obj.decision !== undefined && !isDecisionRef(obj.decision)) {
    errors.push(`${label}.decision: must match <record>#<number>`);
  }
  if (obj.evaluatedSha !== undefined && (typeof obj.evaluatedSha !== "string" || !COMMIT_SHA.test(obj.evaluatedSha))) {
    errors.push(`${label}.evaluatedSha: must be a 40- or 64-char lowercase hex SHA`);
  }
}

function validateProfileSchema(
  key: string,
  parsedKey: { kind: QualityProfileKind; engine?: string },
  raw: unknown,
  errors: string[],
): void {
  const label = `profiles.${key}`;
  const obj = asObject(raw);
  if (!obj) {
    errors.push(`${label}: must be an object`);
    return;
  }
  checkAllowedKeys(obj, PROFILE_KEYS, label, errors);
  validateProfileCoreSchema(obj, parsedKey, label, errors);
  validateFilesSchema(obj.files, label, errors);
  validateCountsSchema(obj.counts, label, errors);
  validateReceiptRefSchema(obj.receiptRef, label, errors);
  if (!Array.isArray(obj.dispositions)) {
    errors.push(`${label}.dispositions: must be an array`);
    return;
  }
  for (const [idx, disposition] of obj.dispositions.entries()) {
    validateDispositionSchema(disposition, `${label}.dispositions[${idx}]`, errors);
  }
}

function validateLegacyRecord(doc: Record<string, unknown>): QualityRecordReadResult {
  const errors: string[] = [];
  checkAllowedKeys(doc, LEGACY_KEYS, "legacy record", errors);
  if (!isPercentage(doc.jscpdPct)) errors.push("legacy record: jscpdPct must be a percentage in [0, 100]");
  if (!isPercentage(doc.mutationScore)) errors.push("legacy record: mutationScore must be a percentage in [0, 100]");
  if (!isSha256Hex(doc.qualityInputsHash)) errors.push("legacy record: qualityInputsHash must be 64-char hex");
  if (doc.decision !== undefined && !isDecisionRef(doc.decision)) {
    errors.push("legacy record: decision must match <record>#<number>");
  }
  return errors.length ? { ok: false, errors } : { ok: true, format: "legacy", record: doc as LegacyQualityRecord };
}

function validateVersionedRecord(doc: Record<string, unknown>): QualityRecordReadResult {
  const errors: string[] = [];
  checkAllowedKeys(doc, VERSIONED_KEYS, "quality record", errors);
  if (doc.version !== 1) errors.push(`quality record: unsupported schema version ${String(doc.version)}`);
  if (doc.decision !== undefined && !isDecisionRef(doc.decision)) {
    errors.push("quality record: decision must match <record>#<number>");
  }
  const profiles = asObject(doc.profiles);
  if (!profiles) {
    errors.push("quality record: profiles must be an object");
    return { ok: false, errors };
  }
  for (const [key, value] of Object.entries(profiles)) {
    const parsedKey = parseQualityProfileKey(key);
    if (!parsedKey) {
      errors.push(`quality record: invalid profile name "${key}" (expected bounded, product, or broad)`);
    } else {
      validateProfileSchema(key, parsedKey, value, errors);
    }
  }
  return errors.length
    ? { ok: false, errors }
    : { ok: true, format: "versioned", record: doc as unknown as VersionedQualityRecord };
}

/** Reads and strictly validates a versioned or legacy scalar quality record JSON string. */
export function readQualityRecord(text: string): QualityRecordReadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, errors: ["quality record is not valid JSON"] };
  }
  const doc = asObject(parsed);
  if (!doc) return { ok: false, errors: ["quality record must be a JSON object"] };
  const isVersioned = Object.hasOwn(doc, "version") || Object.hasOwn(doc, "profiles");
  return isVersioned ? validateVersionedRecord(doc) : validateLegacyRecord(doc);
}

/** Looks up one profile; absent or legacy records return uninitialized, never 0 or an inherited baseline. */
export function lookupQualityProfile(
  record: VersionedQualityRecord | LegacyQualityRecord | undefined,
  profile: QualityProfileKind,
): ProfileLookupResult {
  if (!record || !("profiles" in record)) return { status: "uninitialized" };
  const found = record.profiles[profile];
  return found ? { status: "present", profile: found } : { status: "uninitialized" };
}

export function lookupEngineQualityProfile(
  record: VersionedQualityRecord | LegacyQualityRecord | undefined,
  profile: QualityProfileKind,
  engine: string,
): ProfileLookupResult {
  if (!record || !("profiles" in record)) return { status: "uninitialized" };
  const scoped = record.profiles[`${profile}:${engine}`];
  if (scoped) return { status: "present", profile: scoped };
  const legacy = record.profiles[profile];
  return legacy && legacy.engine === engine ? { status: "present", profile: legacy } : { status: "uninitialized" };
}

function validateSourceBytes(
  record: QualityProfileRecord,
  readFile: FileByteReader,
  prefix: string,
  errors: string[],
): void {
  const entries = Object.entries(record.files);
  if (entries.length === 0) {
    errors.push(`${prefix} files map must not be empty`);
    return;
  }
  if (record.sourceDigest !== computeSourceDigest(record.files)) {
    errors.push(`${prefix} sourceDigest does not match canonical sorted file hashes`);
  }
  for (const [relPath, expectedSha] of entries) {
    if (!isSafeRelativePath(relPath)) {
      errors.push(`${prefix} unsafe source file path "${relPath}"`);
      continue;
    }
    const bytes = readFile(relPath);
    if (bytes === undefined) {
      errors.push(`${prefix} missing bound source file "${relPath}"`);
    } else if (sha256Hex(bytes) !== expectedSha) {
      errors.push(`${prefix} source bytes mismatch for "${relPath}"`);
    }
  }
}

function validateReceiptProvenance(ref: ReceiptProvenance, prefix: string, errors: string[]): void {
  if (!isSha256Hex(ref.receiptDigest)) errors.push(`${prefix} invalid receiptDigest`);
  if (!ref.reportPresent) errors.push(`${prefix} missing mutation report (reportPresent must be true)`);
  if (ref.verdict !== "pass") errors.push(`${prefix} receipt verdict is "${ref.verdict}", must be "pass"`);
  if (ref.inputIntegrityStatus !== "pass") {
    errors.push(`${prefix} receipt inputIntegrityStatus is "${ref.inputIntegrityStatus}", must be "pass"`);
  }
  if (ref.gateStatus !== "pass") errors.push(`${prefix} receipt gateStatus is "${ref.gateStatus}", must be "pass"`);
}

function validateMutationCounts(counts: MutationCounts, prefix: string, errors: string[]): number | undefined {
  let integersValid = true;
  for (const key of COUNT_KEYS) {
    if (!isNonNegativeInt(counts[key])) {
      errors.push(`${prefix} counts.${key} must be a non-negative integer`);
      integersValid = false;
    }
  }
  for (const key of OPTIONAL_COUNT_KEYS) {
    if (counts[key] !== undefined && !isNonNegativeInt(counts[key])) {
      errors.push(`${prefix} counts.${key} must be a non-negative integer`);
      integersValid = false;
    }
  }
  if (!integersValid) return undefined;
  for (const key of INVALIDATING_COUNT_KEYS) {
    if (counts[key] > 0) errors.push(`${prefix} invalidating mutation outcome ${key}=${counts[key]} must be 0`);
  }
  const sum = counts.Killed + counts.Survived + counts.NoCoverage + counts.Timeout + (counts.Equivalent ?? 0);
  if (sum === 0) {
    errors.push(`${prefix} totalMutants must be positive`);
    return undefined;
  }
  if (counts.totalMutants !== sum) {
    errors.push(`${prefix} counts.totalMutants (${counts.totalMutants}) disagrees with raw sum (${sum})`);
  }
  return sum;
}

function validateDispositionAssumptions(
  disp: ReviewedDisposition,
  readFile: FileByteReader | undefined,
  prefix: string,
  errors: string[],
): void {
  for (const assumption of disp.assumptions) {
    if (!isSafeRelativePath(assumption.path)) {
      errors.push(`${prefix} disposition "${disp.identity}" has unsafe assumption path "${assumption.path}"`);
      continue;
    }
    const bytes = readFile?.(assumption.path);
    if (bytes === undefined) {
      errors.push(`${prefix} disposition "${disp.identity}" missing assumption file "${assumption.path}"`);
    } else if (sha256Hex(bytes) !== assumption.sha256) {
      errors.push(`${prefix} stale disposition "${disp.identity}": assumption "${assumption.path}" bytes changed`);
    }
  }
}

function validateSingleDisposition(
  disp: ReviewedDisposition,
  readFile: FileByteReader | undefined,
  prefix: string,
  errors: string[],
): boolean {
  const initialErrors = errors.length;
  if (disp.kind === "equivalent") {
    if (disp.status === "Timeout") {
      errors.push(`${prefix} equivalent disposition "${disp.identity}" cannot bind Timeout status`);
    }
    if (disp.assumptions.length === 0) {
      errors.push(`${prefix} equivalent disposition "${disp.identity}" requires at least one assumption`);
    }
  } else if (disp.status !== "Timeout") {
    errors.push(`${prefix} temporal disposition "${disp.identity}" must bind Timeout status`);
  }
  validateDispositionAssumptions(disp, readFile, prefix, errors);
  return errors.length === initialErrors;
}

function validateProfileDispositions(
  record: QualityProfileRecord,
  readFile: FileByteReader,
  prefix: string,
  errors: string[],
): void {
  const seen = new Set<string>();
  const byStatus: Record<DispositionStatus, number> = { Survived: 0, NoCoverage: 0, Timeout: 0 };
  for (const disp of record.dispositions) {
    if (!Object.hasOwn(record.files, disp.file)) {
      errors.push(`${prefix} disposition "${disp.identity}" references unbound file "${disp.file}"`);
    }
    const key = `${disp.file}\0${disp.identity}`;
    if (seen.has(key)) {
      errors.push(`${prefix} duplicate disposition for "${disp.file}" (${disp.identity})`);
      continue;
    }
    seen.add(key);
    validateSingleDisposition(disp, readFile, prefix, errors);
    byStatus[disp.status] += 1;
  }
  for (const status of RAW_DISPOSITION_STATUSES) {
    if (byStatus[status] > record.counts[status]) {
      errors.push(
        `${prefix} ${status} dispositions (${byStatus[status]}) exceed raw ${status} count (${record.counts[status]})`,
      );
    }
  }
}

/** Validates source-bound read-back of a profile record identically for proposed and approved-base roles. */
export function validateProfileReadBack(options: ProfileReadBackOptions): ProfileReadBackResult {
  const { record, role, expectedProfile, expectedScope, expectedEngine, readFile } = options;
  const prefix = `[${role}]`;
  const errors: string[] = [];
  if (record.profile !== expectedProfile) {
    errors.push(`${prefix} profile mismatch: expected "${expectedProfile}", got "${record.profile}"`);
  }
  if (expectedScope !== undefined && record.scope !== expectedScope) {
    errors.push(`${prefix} scope mismatch: expected "${expectedScope}", got "${record.scope}"`);
  }
  if (expectedEngine !== undefined && record.engine !== expectedEngine) {
    errors.push(`${prefix} engine mismatch: expected "${expectedEngine}", got "${record.engine}"`);
  }
  if ((record.profile === "broad" || expectedProfile === "broad") && isNarrowedPrOrigin(record.lane, record.scope)) {
    errors.push(`${prefix} broad profile cannot accept narrowed PR lane/scope (${record.lane}/${record.scope})`);
  }
  validateSourceBytes(record, readFile, prefix, errors);
  validateReceiptProvenance(record.receiptRef, prefix, errors);
  const total = validateMutationCounts(record.counts, prefix, errors);
  let computedScore: number | undefined;
  if (total !== undefined) {
    computedScore = (record.counts.Killed / total) * 100;
    if (Math.abs(computedScore - record.mutationScore) > SCORE_TOLERANCE) {
      errors.push(
        `${prefix} mutationScore (${record.mutationScore}) disagrees with conservative score (${computedScore.toFixed(4)})`,
      );
    }
  }
  validateProfileDispositions(record, readFile, prefix, errors);
  return { ok: errors.length === 0, role, computedScore, errors };
}

function checkTemporalEvidence(evidence: TemporalEvidence | undefined): string | undefined {
  if (!evidence) return "missing confirmed temporal evidence";
  if (!evidence.healthyControls) return "unhealthy controls invalidate timeout attribution";
  if (!evidence.attributedToMutation) return "timeout is not attributed to the mutation";
  if (
    !Number.isInteger(evidence.diagnosticReplays) ||
    evidence.diagnosticReplays < 1 ||
    evidence.diagnosticReplays > 2
  ) {
    return "confirmed temporal fault requires 1 or 2 diagnostic replays";
  }
  if (!evidence.withinLaneBudget) return "diagnostic replay exceeded lane budget";
  if (!evidence.terminationContract) return "temporal fault resolves termination-contract faults only";
  return undefined;
}

type IndexedDisposition = { disp: ReviewedDisposition; valid: boolean };

function indexDispositions(
  dispositions: readonly ReviewedDisposition[],
  readFile: FileByteReader | undefined,
  errors: string[],
): Map<string, IndexedDisposition> {
  const index = new Map<string, IndexedDisposition>();
  for (const disp of dispositions) {
    const key = `${disp.file}\0${disp.identity}`;
    if (index.has(key)) {
      errors.push(`duplicate disposition for "${disp.file}" (${disp.identity})`);
      continue;
    }
    const valid = validateSingleDisposition(disp, readFile, "[disposition]", errors);
    index.set(key, { disp, valid });
  }
  return index;
}

type OutcomeEvalContext = {
  dispMap: Map<string, IndexedDisposition>;
  seenOutcomes: Set<string>;
  outcomeCounts: Record<DispositionStatus, number>;
  resolved: SameScopeMutationResult["resolved"];
  errors: string[];
  resolvedTimeouts: number;
};

function evaluateSingleOutcome(outcome: MutantOutcome, ctx: OutcomeEvalContext): void {
  const key = `${outcome.file}\0${outcome.identity}`;
  if (ctx.seenOutcomes.has(key)) {
    ctx.errors.push(`duplicate mutant outcome for "${outcome.file}" (${outcome.identity})`);
    return;
  }
  ctx.seenOutcomes.add(key);
  if (outcome.status === "Killed") return;
  ctx.outcomeCounts[outcome.status] += 1;
  if (outcome.failOpenControl) {
    ctx.errors.push(
      `named fail-open fault "${outcome.identity}" in "${outcome.file}" requires intended behavioral kill (status: ${outcome.status})`,
    );
    return;
  }
  const entry = ctx.dispMap.get(key);
  if (outcome.status === "Timeout") {
    const evidenceError = checkTemporalEvidence(outcome.temporalEvidence);
    if (evidenceError || !entry?.valid || entry.disp.kind !== "temporal") {
      ctx.errors.push(
        `unresolved Timeout "${outcome.identity}" in "${outcome.file}": ${evidenceError ?? "missing fresh temporal disposition"}`,
      );
      return;
    }
    ctx.resolvedTimeouts += 1;
    ctx.resolved.push({ identity: outcome.identity, file: outcome.file, kind: "temporal", rawStatus: "Timeout" });
    return;
  }
  if (entry?.valid && entry.disp.status === outcome.status) {
    ctx.resolved.push({
      identity: outcome.identity,
      file: outcome.file,
      kind: "equivalent",
      rawStatus: outcome.status,
    });
    return;
  }
  if (outcome.critical) {
    ctx.errors.push(`unresolved mandatory critical ${outcome.status} "${outcome.identity}" in "${outcome.file}"`);
  }
}

function evaluateSameScopeScores(
  options: SameScopeMutationOptions,
  errors: string[],
): { baseScore?: number; candidateScore?: number } {
  const candTotal = validateMutationCounts(options.candidate, "[candidate]", errors);
  const candidateScore = candTotal !== undefined ? (options.candidate.Killed / candTotal) * 100 : undefined;
  let baseScore: number | undefined;
  if (options.base) {
    const baseTotal = validateMutationCounts(options.base, "[base]", errors);
    if (baseTotal !== undefined) {
      baseScore = (options.base.Killed / baseTotal) * 100;
      if (candTotal && options.candidate.Killed * baseTotal < options.base.Killed * candTotal) {
        errors.push(
          `same-scope mutation regression: ${options.candidate.Killed}/${candTotal} < base ${options.base.Killed}/${baseTotal}`,
        );
      }
    }
  }
  return { baseScore, candidateScore };
}

/** Evaluates same-scope mutation non-regression, critical blockers, dispositions, and temporal/fail-open contracts. */
export function evaluateSameScopeMutation(options: SameScopeMutationOptions): SameScopeMutationResult {
  const errors: string[] = [];
  const { baseScore, candidateScore } = evaluateSameScopeScores(options, errors);
  const dispMap = indexDispositions(options.dispositions ?? [], options.readFile, errors);
  const ctx: OutcomeEvalContext = {
    dispMap,
    seenOutcomes: new Set<string>(),
    outcomeCounts: { Survived: 0, NoCoverage: 0, Timeout: 0 },
    resolved: [],
    errors,
    resolvedTimeouts: 0,
  };
  for (const outcome of options.outcomes ?? []) evaluateSingleOutcome(outcome, ctx);
  for (const status of RAW_DISPOSITION_STATUSES) {
    if (ctx.outcomeCounts[status] > options.candidate[status]) {
      errors.push(
        `reported ${status} outcomes (${ctx.outcomeCounts[status]}) exceed raw ${status} count (${options.candidate[status]})`,
      );
    }
  }
  if (options.candidate.Timeout > ctx.resolvedTimeouts) {
    errors.push(
      `${options.candidate.Timeout - ctx.resolvedTimeouts} unexplained Timeout outcome(s) invalidate measurement`,
    );
  }
  return {
    ok: errors.length === 0,
    baseScore,
    candidateScore,
    preservedCounts: { ...options.candidate },
    resolved: ctx.resolved,
    errors,
  };
}

function compareBroadFloorMetrics(cand: QualityProfileRecord, floor: QualityProfileRecord, errors: string[]): void {
  if (cand.counts.Killed * floor.counts.totalMutants < floor.counts.Killed * cand.counts.totalMutants) {
    errors.push(
      `broad floor regression: ${cand.counts.Killed}/${cand.counts.totalMutants} below accepted ${floor.counts.Killed}/${floor.counts.totalMutants}`,
    );
  }
  if (floor.jscpdPct === undefined) return;
  if (cand.jscpdPct === undefined) {
    errors.push(`broad duplication missing: jscpdPct is required to compare against accepted ${floor.jscpdPct}`);
  } else if (cand.jscpdPct > floor.jscpdPct) {
    errors.push(`broad duplication regression: jscpdPct ${cand.jscpdPct} exceeds accepted ${floor.jscpdPct}`);
  }
}

/** Enforces an accepted broad floor (even when stored number is unchanged) or initializes the first broad profile. */
export function evaluateBroadFloor(options: BroadFloorOptions): BroadFloorResult {
  const candCheck = validateProfileReadBack({
    record: options.candidate,
    role: "proposed",
    expectedProfile: "broad",
    expectedScope: options.expectedScope ?? options.acceptedBroad?.scope,
    expectedEngine: options.expectedEngine ?? options.acceptedBroad?.engine,
    readFile: options.candidateReadFile,
  });
  const errors = [...candCheck.errors];
  if (!options.acceptedBroad) {
    return {
      ok: errors.length === 0,
      mode: "initialize",
      floorScore: undefined,
      candidateScore: candCheck.computedScore,
      errors,
    };
  }
  let floorScore: number | undefined;
  if (!options.baseReadFile) {
    errors.push("[approved-base] baseReadFile is required to validate accepted broad profile");
  } else {
    const baseCheck = validateProfileReadBack({
      record: options.acceptedBroad,
      role: "approved-base",
      expectedProfile: "broad",
      expectedScope: options.expectedScope,
      expectedEngine: options.expectedEngine,
      readFile: options.baseReadFile,
    });
    floorScore = baseCheck.computedScore;
    errors.push(...baseCheck.errors);
  }
  compareBroadFloorMetrics(options.candidate, options.acceptedBroad, errors);
  return { ok: errors.length === 0, mode: "enforce", floorScore, candidateScore: candCheck.computedScore, errors };
}

function validateLegacyTransition(
  base: LegacyQualityRecord,
  proposed: LegacyQualityRecord,
  prKind: "ticket" | "spec",
  errors: string[],
): void {
  if (prKind === "spec") {
    if (canonicalJson(base) !== canonicalJson(proposed) && !proposed.decision) {
      errors.push("spec-kind baseline refresh requires a decision citation");
    }
    return;
  }
  if (base.qualityInputsHash !== proposed.qualityInputsHash) {
    errors.push("legacy qualityInputsHash changed: spec-kind PR required");
  }
  if (base.decision !== proposed.decision) {
    errors.push("legacy decision changed: spec-kind PR required");
  }
  if (proposed.mutationScore < base.mutationScore) {
    errors.push(`legacy mutationScore lowered ${base.mutationScore} -> ${proposed.mutationScore}`);
  }
  if (proposed.jscpdPct > base.jscpdPct) {
    errors.push(`legacy jscpdPct raised ${base.jscpdPct} -> ${proposed.jscpdPct}`);
  }
}

const TICKET_IMMUTABLE_KEYS = ["scope", "engine", "lane", "qualityInputsHash", "decision"] as const;

function validateTicketImmutableFields(
  profileKey: string,
  base: QualityProfileRecord,
  proposed: QualityProfileRecord,
  errors: string[],
): void {
  for (const key of TICKET_IMMUTABLE_KEYS) {
    if (base[key] !== proposed[key]) {
      errors.push(`profile "${profileKey}": changing ${key} requires a spec-kind PR`);
    }
  }
  if (canonicalJson(base.dispositions) !== canonicalJson(proposed.dispositions)) {
    errors.push(`profile "${profileKey}": changing dispositions requires a spec-kind PR`);
  }
  for (const relPath of Object.keys(base.files)) {
    if (!Object.hasOwn(proposed.files, relPath)) {
      errors.push(`profile "${profileKey}": ticket PRs cannot drop bound file "${relPath}" from files`);
    }
  }
}

function evaluateTicketJscpd(
  profileKey: string,
  base: QualityProfileRecord,
  proposed: QualityProfileRecord,
  errors: string[],
): boolean {
  if (base.jscpdPct === undefined && proposed.jscpdPct === undefined) return false;
  if (base.jscpdPct === undefined || proposed.jscpdPct === undefined) {
    errors.push(`profile "${profileKey}": adding or removing jscpdPct requires a spec-kind PR`);
    return false;
  }
  if (proposed.jscpdPct > base.jscpdPct) errors.push(`profile "${profileKey}": jscpdPct raised`);
  return proposed.jscpdPct < base.jscpdPct;
}

function validateTicketProfileTightening(
  profileKey: string,
  kind: QualityProfileKind,
  base: QualityProfileRecord,
  proposed: QualityProfileRecord,
  errors: string[],
): void {
  if (kind === "broad") {
    errors.push(
      `profile "${profileKey}": ticket PRs cannot modify broad profile; only spec-kind PRs or broad audits own it`,
    );
    return;
  }
  validateTicketImmutableFields(profileKey, base, proposed, errors);
  const lhs = proposed.counts.Killed * base.counts.totalMutants;
  const rhs = base.counts.Killed * proposed.counts.totalMutants;
  if (lhs < rhs) errors.push(`profile "${profileKey}": mutation score lowered`);
  const jscpdTightened = evaluateTicketJscpd(profileKey, base, proposed, errors);
  if (lhs <= rhs && !jscpdTightened) {
    errors.push(`profile "${profileKey}": ticket PRs may only update profile evidence with a valid tightening`);
  }
}

type ProfileTransitionContext = {
  prKind: "ticket" | "spec";
  base?: VersionedQualityRecord;
  proposed?: VersionedQualityRecord;
  baseDecision?: string;
  topDecision?: string;
  baseReadFile: FileByteReader;
  proposedReadFile: FileByteReader;
  errors: string[];
};

function validateTransitionReadBack(
  parsedKey: { kind: QualityProfileKind; engine?: string },
  base: QualityProfileRecord | undefined,
  proposed: QualityProfileRecord | undefined,
  ctx: ProfileTransitionContext,
): void {
  if (base) {
    ctx.errors.push(
      ...validateProfileReadBack({
        record: base,
        role: "approved-base",
        expectedProfile: parsedKey.kind,
        expectedEngine: parsedKey.engine,
        readFile: ctx.baseReadFile,
      }).errors,
    );
  }
  if (proposed) {
    ctx.errors.push(
      ...validateProfileReadBack({
        record: proposed,
        role: "proposed",
        expectedProfile: parsedKey.kind,
        expectedEngine: parsedKey.engine,
        readFile: ctx.proposedReadFile,
      }).errors,
    );
  }
}

function evaluateBothProfiles(
  profileKey: string,
  kind: QualityProfileKind,
  base: QualityProfileRecord,
  proposed: QualityProfileRecord,
  ctx: ProfileTransitionContext,
): QualityTransitionProfileSummary {
  if (canonicalJson(base) === canonicalJson(proposed)) {
    return {
      profile: profileKey,
      action: "unchanged",
      baseScore: base.mutationScore,
      proposedScore: proposed.mutationScore,
    };
  }
  if (ctx.prKind === "spec") {
    const citation = proposed.decision ?? ctx.topDecision;
    if (!citation) ctx.errors.push(`profile "${profileKey}": spec-kind refresh requires a decision citation`);
    return {
      profile: profileKey,
      action: "refreshed",
      baseScore: base.mutationScore,
      proposedScore: proposed.mutationScore,
    };
  }
  validateTicketProfileTightening(profileKey, kind, base, proposed, ctx.errors);
  return {
    profile: profileKey,
    action: "tightened",
    baseScore: base.mutationScore,
    proposedScore: proposed.mutationScore,
  };
}

function evaluateAddedProfile(
  profileKey: string,
  proposed: QualityProfileRecord,
  ctx: ProfileTransitionContext,
): QualityTransitionProfileSummary {
  const citation = proposed.decision ?? ctx.topDecision;
  if (ctx.prKind === "ticket") ctx.errors.push(`profile "${profileKey}": ticket PRs cannot initialize a new profile`);
  else if (!citation) ctx.errors.push(`profile "${profileKey}": spec-kind initialization requires a decision citation`);
  return { profile: profileKey, action: "initialized", proposedScore: proposed.mutationScore };
}

function evaluateRemovedProfile(
  profileKey: string,
  base: QualityProfileRecord,
  ctx: ProfileTransitionContext,
): QualityTransitionProfileSummary {
  if (ctx.prKind === "ticket") ctx.errors.push(`profile "${profileKey}": ticket PRs cannot remove a profile`);
  else if (ctx.proposed && !ctx.topDecision) {
    ctx.errors.push(`profile "${profileKey}": spec-kind removal requires a decision citation`);
  }
  return { profile: profileKey, action: "removed", baseScore: base.mutationScore };
}

function evaluateProfileTransition(
  profileKey: string,
  parsedKey: { kind: QualityProfileKind; engine?: string },
  ctx: ProfileTransitionContext,
): QualityTransitionProfileSummary | undefined {
  const base = ctx.base?.profiles[profileKey];
  const proposed = ctx.proposed?.profiles[profileKey];
  if (!base && !proposed) return undefined;
  validateTransitionReadBack(parsedKey, base, proposed, ctx);
  if (!base) return evaluateAddedProfile(profileKey, proposed as QualityProfileRecord, ctx);
  if (!proposed) return evaluateRemovedProfile(profileKey, base, ctx);
  return evaluateBothProfiles(profileKey, parsedKey.kind, base, proposed, ctx);
}

function orderedProfileKeys(ctx: ProfileTransitionContext): string[] {
  const present = new Set([...Object.keys(ctx.base?.profiles ?? {}), ...Object.keys(ctx.proposed?.profiles ?? {})]);
  const extras = [...present].filter((key) => !PROFILE_KIND_SET.has(key)).sort();
  return [...PROFILE_KINDS, ...extras];
}

function compareVersionedTransition(ctx: ProfileTransitionContext): QualityTransitionResult {
  if (ctx.prKind === "ticket" && ctx.baseDecision !== ctx.topDecision) {
    ctx.errors.push("quality record: ticket PRs cannot change top-level decision");
  }
  const profiles: QualityTransitionProfileSummary[] = [];
  for (const key of orderedProfileKeys(ctx)) {
    const parsedKey = parseQualityProfileKey(key) as { kind: QualityProfileKind; engine?: string };
    const summary = evaluateProfileTransition(key, parsedKey, ctx);
    if (summary) profiles.push(summary);
  }
  return { ok: ctx.errors.length === 0, profiles, errors: ctx.errors };
}

type ParsedSide = Extract<QualityRecordReadResult, { ok: true }>;

function parseTransitionSide(
  text: string | undefined,
  role: ReadBackRole,
  errors: string[],
): ParsedSide | null | undefined {
  if (text === undefined) return undefined;
  const parsed = readQualityRecord(text);
  if (!parsed.ok) {
    for (const err of parsed.errors) errors.push(`[${role}] ${err}`);
    return null;
  }
  return parsed;
}

function evaluateLegacyOnlyTransition(
  base: ParsedSide | undefined,
  proposed: ParsedSide | undefined,
  prKind: "ticket" | "spec",
  errors: string[],
): QualityTransitionResult {
  if (!base) {
    if (!(proposed as Extract<ParsedSide, { format: "legacy" }>).record.decision) {
      errors.push("spec-kind legacy initialization requires a decision citation");
    }
  } else if (proposed) {
    validateLegacyTransition(
      (base as Extract<ParsedSide, { format: "legacy" }>).record,
      (proposed as Extract<ParsedSide, { format: "legacy" }>).record,
      prKind,
      errors,
    );
  }
  return { ok: errors.length === 0, profiles: [], errors };
}

function evaluateParsedTransition(
  base: ParsedSide | undefined,
  proposed: ParsedSide | undefined,
  options: QualityTransitionOptions,
  errors: string[],
): QualityTransitionResult {
  const prKind = options.prKind as "ticket" | "spec";
  if (prKind === "ticket" && (!base || !proposed)) {
    return { ok: false, profiles: [], errors: ["ticket PRs cannot create or delete superman.ratchet.json"] };
  }
  if (base && proposed && base.format !== proposed.format && prKind === "ticket") {
    return { ok: false, profiles: [], errors: ["changing quality record schema requires a spec-kind PR"] };
  }
  if (proposed?.format === "versioned" || base?.format === "versioned") {
    if (proposed?.format === "legacy" && !proposed.record.decision) {
      errors.push("spec-kind migration to legacy requires a decision citation");
    }
    const baseVer = base?.format === "versioned" ? base.record : undefined;
    const propVer = proposed?.format === "versioned" ? proposed.record : undefined;
    return compareVersionedTransition({
      prKind,
      base: baseVer,
      proposed: propVer,
      baseDecision: baseVer?.decision,
      topDecision: propVer?.decision,
      baseReadFile: options.baseReadFile,
      proposedReadFile: options.proposedReadFile,
      errors,
    });
  }
  return evaluateLegacyOnlyTransition(base, proposed, prKind, errors);
}

/** Compares approved-base and proposed quality records with dual read-back and PR-kind policy enforcement. */
export function compareQualityRecordTransition(options: QualityTransitionOptions): QualityTransitionResult {
  if (options.prKind === "chore") {
    return { ok: false, profiles: [], errors: ["chore PRs may not modify quality records"] };
  }
  if (options.baseText === undefined && options.proposedText === undefined) {
    return { ok: true, profiles: [], errors: [] };
  }
  const errors: string[] = [];
  const base = parseTransitionSide(options.baseText, "approved-base", errors);
  const proposed = parseTransitionSide(options.proposedText, "proposed", errors);
  if (base === null || proposed === null) return { ok: false, profiles: [], errors };
  return evaluateParsedTransition(base, proposed, options, errors);
}
