import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseStrictUtcTimestamp } from "../affected/safetyLedger.ts";
import type { SafetyLedgerSummary } from "../affected/types.ts";
import { sorted } from "../core/canonicalJson.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import { isHexSha } from "./key.ts";
import type { CacheEligibleGate, CacheTier, CorpusScope, StalePassLockoutRecord } from "./types.ts";

export const ELIGIBLE_CACHE_GATES: ReadonlySet<CacheEligibleGate> = new Set<CacheEligibleGate>([
  "G2-typecheck",
  "G2-test",
  "G3",
  "G5",
  "G10",
]);

const MAX_FUTURE_SKEW_MS = 60_000;
const MAX_LOCKOUT_FILE_BYTES = 1_048_576;

export function isCacheEligibleGate(gate: string): gate is CacheEligibleGate {
  return ELIGIBLE_CACHE_GATES.has(gate as CacheEligibleGate);
}

export function isGateQuarantined(gate: string, quarantines: readonly string[]): boolean {
  for (const entry of quarantines) {
    if (entry === "*" || entry === "all" || entry === gate) return true;
    if (entry === "G2" && gate.startsWith("G2-")) return true;
    if (entry === "G2-coverage" && gate === "G2-test") return true;
  }
  return false;
}

function isValidClearedProvenance(obj: Record<string, unknown>, detectedMs: number, inputModelHash: string): boolean {
  const clearedAt = nonEmptyText(obj.clearedAt);
  const clearedMs = clearedAt ? parseStrictUtcTimestamp(clearedAt) : undefined;
  if (clearedMs === undefined || clearedMs < detectedMs) return false;
  const clearedBy = asObject(obj.clearedBy);
  if (!clearedBy) return false;
  const fixtures = clearedBy.invalidationFixtures;
  return (
    isHexSha(clearedBy.commitSha) &&
    nonEmptyText(clearedBy.reviewRef) !== undefined &&
    nonEmptyText(clearedBy.newInputModelHash) !== undefined &&
    clearedBy.newInputModelHash !== inputModelHash &&
    Array.isArray(fixtures) &&
    fixtures.length > 0 &&
    fixtures.every((item) => nonEmptyText(item) !== undefined) &&
    isHexSha(clearedBy.receiptSha) &&
    isHexSha(clearedBy.evaluatedSha)
  );
}

function parseLockoutRecord(raw: unknown): StalePassLockoutRecord | undefined {
  const obj = asObject(raw);
  if (obj?.version !== 1) return undefined;
  const gate = nonEmptyText(obj.gate);
  const inputModelHash = nonEmptyText(obj.inputModelHash);
  const key = nonEmptyText(obj.key);
  const detectedAt = nonEmptyText(obj.detectedAt);
  const reason = nonEmptyText(obj.reason);
  const status = obj.status;
  if (!gate || !inputModelHash || !key || !detectedAt || !reason || (status !== "locked" && status !== "cleared")) {
    return undefined;
  }
  const detectedMs = parseStrictUtcTimestamp(detectedAt);
  if (detectedMs === undefined) return undefined;
  if (status === "cleared" && !isValidClearedProvenance(obj, detectedMs, inputModelHash)) {
    return undefined;
  }
  return obj as StalePassLockoutRecord;
}

export function readLockouts(
  lockoutFilePath: string,
  maxBytes = MAX_LOCKOUT_FILE_BYTES,
): { ok: true; records: StalePassLockoutRecord[] } | { ok: false; reason: string } {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(lockoutFilePath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { ok: true, records: [] }
      : { ok: false, reason: "stale-pass lockout store is unreadable" };
  }
  if (!stat.isFile()) return { ok: false, reason: "stale-pass lockout store must be a regular file (not symlink)" };
  if (stat.size > maxBytes) return { ok: false, reason: "stale-pass lockout store exceeds maximum size limit" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(lockoutFilePath, "utf8"));
  } catch {
    return { ok: false, reason: "malformed stale-pass lockout store" };
  }
  const doc = asObject(parsed);
  if (doc?.version !== 1 || !Array.isArray(doc.lockouts)) {
    return { ok: false, reason: "invalid stale-pass lockout store schema" };
  }
  const records: StalePassLockoutRecord[] = [];
  for (const item of doc.lockouts) {
    const rec = parseLockoutRecord(item);
    if (!rec) return { ok: false, reason: "invalid record in stale-pass lockout store" };
    records.push(rec);
  }
  return { ok: true, records };
}

function writeLockoutFile(lockoutFilePath: string, records: readonly StalePassLockoutRecord[]): void {
  const dir = dirname(lockoutFilePath);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.lockouts-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, `${JSON.stringify(sorted({ version: 1, lockouts: records }), null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    renameSync(temp, lockoutFilePath);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function recordConfirmedStalePass(
  lockoutFilePath: string,
  incident: { gate: string; inputModelHash: string; key: string; detectedAt: string; reason: string },
): StalePassLockoutRecord {
  const existing = readLockouts(lockoutFilePath);
  if (!existing.ok) throw new Error(`cannot update corrupt lockout store: ${existing.reason}`);
  if (parseStrictUtcTimestamp(incident.detectedAt) === undefined) {
    throw new Error(`invalid stale-pass detectedAt timestamp: ${incident.detectedAt}`);
  }
  const record: StalePassLockoutRecord = {
    version: 1,
    gate: incident.gate,
    inputModelHash: incident.inputModelHash,
    key: incident.key,
    detectedAt: incident.detectedAt,
    reason: incident.reason,
    status: "locked",
  };
  writeLockoutFile(lockoutFilePath, [...existing.records, record]);
  return record;
}

export type ClearLockoutRequest = {
  gate: string;
  inputModelHash: string;
  reviewedFix: {
    commitSha: string;
    reviewRef: string;
    newInputModelHash: string;
  };
  invalidationFixtures: readonly string[];
  freshUncachedFullEvidence: {
    receiptSha: string;
    evaluatedSha: string;
    uncachedFull: boolean;
    verdict: "pass" | "fail";
    executedAt: string;
  };
  resetAt?: string;
  now: Date;
};

function validateClearanceProof(target: StalePassLockoutRecord, request: ClearLockoutRequest): string[] {
  const reasons: string[] = [];
  const detectedMs = parseStrictUtcTimestamp(target.detectedAt) as number;
  const nowMs = request.now.getTime();
  if (!Number.isFinite(nowMs)) {
    reasons.push("invalid clearance timestamp (now)");
  }
  const { reviewedFix, invalidationFixtures, freshUncachedFullEvidence, resetAt } = request;
  if (!isHexSha(reviewedFix.commitSha)) reasons.push("reviewedFix.commitSha must be a valid commit SHA");
  if (!nonEmptyText(reviewedFix.reviewRef)) reasons.push("reviewedFix.reviewRef is required");
  if (!nonEmptyText(reviewedFix.newInputModelHash) || reviewedFix.newInputModelHash === target.inputModelHash) {
    reasons.push("reviewedFix.newInputModelHash must differ from the locked inputModelHash");
  }
  if (invalidationFixtures.length === 0 || invalidationFixtures.some((item) => !nonEmptyText(item))) {
    reasons.push("at least one relevant invalidation fixture is required");
  }
  if (!freshUncachedFullEvidence.uncachedFull) {
    reasons.push("freshUncachedFullEvidence.uncachedFull must be true");
  }
  if (freshUncachedFullEvidence.verdict !== "pass") {
    reasons.push("freshUncachedFullEvidence.verdict must be pass");
  }
  if (!isHexSha(freshUncachedFullEvidence.receiptSha)) {
    reasons.push("freshUncachedFullEvidence.receiptSha must be a valid SHA");
  }
  if (!isHexSha(freshUncachedFullEvidence.evaluatedSha)) {
    reasons.push("freshUncachedFullEvidence.evaluatedSha must be a valid commit SHA");
  }
  const executedMs = parseStrictUtcTimestamp(freshUncachedFullEvidence.executedAt);
  if (executedMs === undefined || executedMs <= detectedMs || executedMs > nowMs + MAX_FUTURE_SKEW_MS) {
    reasons.push("freshUncachedFullEvidence.executedAt must be after detection and not future-dated");
  }
  if (resetAt !== undefined) {
    const resetMs = parseStrictUtcTimestamp(resetAt);
    if (resetMs === undefined || resetMs < detectedMs || resetMs > nowMs + MAX_FUTURE_SKEW_MS) {
      reasons.push("resetAt cannot precede detection or be future-dated");
    }
  }
  return reasons;
}

export function clearStalePassLockout(
  lockoutFilePath: string,
  request: ClearLockoutRequest,
): { ok: true; cleared: StalePassLockoutRecord } | { ok: false; reasons: string[] } {
  const loaded = readLockouts(lockoutFilePath);
  if (!loaded.ok) return { ok: false, reasons: [loaded.reason] };
  const idx = loaded.records.findIndex(
    (rec) => rec.status === "locked" && rec.gate === request.gate && rec.inputModelHash === request.inputModelHash,
  );
  if (idx === -1) {
    return { ok: false, reasons: [`no active stale-pass lockout for ${request.gate}/${request.inputModelHash}`] };
  }
  const target = loaded.records[idx] as StalePassLockoutRecord;
  const reasons = validateClearanceProof(target, request);
  if (reasons.length > 0) return { ok: false, reasons };
  const cleared: StalePassLockoutRecord = {
    ...target,
    status: "cleared",
    clearedAt: request.now.toISOString(),
    clearedBy: {
      commitSha: request.reviewedFix.commitSha,
      reviewRef: request.reviewedFix.reviewRef,
      newInputModelHash: request.reviewedFix.newInputModelHash,
      invalidationFixtures: [...request.invalidationFixtures],
      receiptSha: request.freshUncachedFullEvidence.receiptSha,
      evaluatedSha: request.freshUncachedFullEvidence.evaluatedSha,
    },
  };
  const updated = loaded.records.map((rec, i) => (i === idx ? cleared : rec));
  try {
    writeLockoutFile(lockoutFilePath, updated);
  } catch {
    return { ok: false, reasons: ["cannot write stale-pass lockout store"] };
  }
  return { ok: true, cleared };
}

export function findActiveLockout(
  gate: string,
  records: readonly StalePassLockoutRecord[],
  globalLockoutReason?: string,
): { reason: string; record?: StalePassLockoutRecord } | undefined {
  if (globalLockoutReason) return { reason: globalLockoutReason };
  for (const rec of records) {
    if (rec.status !== "locked") continue;
    if (
      rec.gate === gate ||
      rec.gate === "*" ||
      (rec.gate === "G2" && gate.startsWith("G2-")) ||
      (rec.gate === "G2-coverage" && gate === "G2-test")
    ) {
      return { reason: `stale-pass lockout active for ${rec.gate}: ${rec.reason}`, record: rec };
    }
  }
  return undefined;
}

export type CachePermissionInput = {
  gate: string;
  stage: "pre-pr" | "ci" | "nightly";
  safetyLedger: SafetyLedgerSummary;
  cacheEnabled: boolean;
  lockouts?: readonly StalePassLockoutRecord[];
  globalLockoutReason?: string;
  runtimeProfileApproved?: boolean;
  corpusScope?: CorpusScope;
  tier?: CacheTier;
};

export type CachePermissionResult = {
  readAllowed: boolean;
  writeAllowed: boolean;
  uncachedFullRequired: boolean;
  policyRefusal?: string;
  reasons: string[];
};

export function evaluateCachePermission(input: CachePermissionInput): CachePermissionResult {
  if (input.runtimeProfileApproved === false) {
    const msg = "missing required runtime/profile approval (§5.10)";
    return { readAllowed: false, writeAllowed: false, uncachedFullRequired: true, policyRefusal: msg, reasons: [msg] };
  }
  if (!isCacheEligibleGate(input.gate)) {
    const msg =
      input.gate === "G6"
        ? "G6 mutation never writes or consumes reusable pass entries on any tier"
        : `${input.gate} is not cache-eligible and must execute fresh`;
    return { readAllowed: false, writeAllowed: false, uncachedFullRequired: false, reasons: [msg] };
  }
  if (input.gate === "G5" && input.corpusScope !== "full-corpus") {
    return {
      readAllowed: false,
      writeAllowed: false,
      uncachedFullRequired: false,
      reasons: ["G5 cache reuse requires complete approved full-corpus scope"],
    };
  }
  if (input.stage === "nightly") {
    return {
      readAllowed: false,
      writeAllowed: false,
      uncachedFullRequired: true,
      reasons: ["nightly reads no gate or coverage result cache"],
    };
  }
  if (input.tier === "local" && input.stage !== "pre-pr") {
    return {
      readAllowed: false,
      writeAllowed: false,
      uncachedFullRequired: false,
      reasons: ["local cache tier is disabled outside pre-pr"],
    };
  }
  if (input.safetyLedger.state !== "on") {
    return {
      readAllowed: false,
      writeAllowed: false,
      uncachedFullRequired: true,
      reasons: [input.safetyLedger.reason ?? `safety ledger state ${input.safetyLedger.state} disables cache reuse`],
    };
  }
  if (isGateQuarantined(input.gate, input.safetyLedger.cacheQuarantines)) {
    return {
      readAllowed: false,
      writeAllowed: false,
      uncachedFullRequired: true,
      reasons: [`${input.gate} is quarantined in the safety ledger`],
    };
  }
  const lockout = findActiveLockout(input.gate, input.lockouts ?? [], input.globalLockoutReason);
  if (lockout) {
    return {
      readAllowed: false,
      writeAllowed: false,
      uncachedFullRequired: true,
      reasons: [lockout.reason],
    };
  }
  if (!input.cacheEnabled) {
    return {
      readAllowed: false,
      writeAllowed: false,
      uncachedFullRequired: false,
      reasons: ["gate cache is disabled in configuration"],
    };
  }
  return {
    readAllowed: true,
    writeAllowed: input.tier !== "remote",
    uncachedFullRequired: false,
    reasons: [],
  };
}

export function evaluateRemotePublishPermission(input: {
  gate: string;
  safetyLedger: SafetyLedgerSummary;
  lockouts?: readonly StalePassLockoutRecord[];
  globalLockoutReason?: string;
  runtimeProfileApproved?: boolean;
  corpusScope?: CorpusScope;
}): { allowed: boolean; reasons: string[] } {
  const perm = evaluateCachePermission({
    gate: input.gate,
    stage: "ci",
    safetyLedger: input.safetyLedger,
    cacheEnabled: true,
    lockouts: input.lockouts,
    globalLockoutReason: input.globalLockoutReason,
    runtimeProfileApproved: input.runtimeProfileApproved,
    corpusScope: input.corpusScope,
    tier: "actions",
  });
  return { allowed: perm.writeAllowed, reasons: perm.reasons };
}
