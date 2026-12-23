import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { canonicalJson } from "../canonicalJson.ts";
import type { SupermanConfig } from "../config.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import { compareText } from "./forceFull.ts";
import { sha256Prefixed } from "./runtimeIdentity.ts";
import type { SafetyLedgerSummary } from "./types.ts";

const VALID_STATES = new Set(["on", "off", "quarantined", "missing", "untrustworthy"]);
const VALID_PROVIDER_STATES: ReadonlySet<unknown> = new Set(["on", "off", "quarantined"]);
const DEFAULT_MAX_AGE_HOURS = 48;
const MAX_FUTURE_SKEW_MS = 60_000;
const MS_PER_HOUR = 3_600_000;
const MAX_LEDGER_BYTES = 1_048_576;
const DEFAULT_LEDGER_REL = ".superman-ci/safety-ledger.json";

type SignedLedgerVerificationContext = {
  repo: string;
  maxAgeHours: number;
  nowMs: number;
  policyHash?: string;
  activeProviders?: readonly string[];
  missResetAt?: string | null;
  cacheResetAt?: string | null;
};

export type ResolveSafetyLedgerOptions = {
  root: string;
  repo: string;
  maxAgeHours?: number;
  maxBytes?: number;
  policyHash?: string;
  activeProviders?: readonly string[];
  missResetAt?: string | null;
  cacheResetAt?: string | null;
  now?: () => Date;
  env?: Record<string, string | undefined>;
  override?: SafetyLedgerSummary;
  requireSigned?: boolean;
  verifySignedEnvelope?: (
    doc: Record<string, unknown>,
    context: SignedLedgerVerificationContext,
  ) => SafetyLedgerSummary;
};

type ParseSafetyLedgerOptions = SignedLedgerVerificationContext & {
  requireSigned?: boolean;
  verifySignedEnvelope?: (
    doc: Record<string, unknown>,
    context: SignedLedgerVerificationContext,
  ) => SafetyLedgerSummary;
};

export function computeAffectedPolicyHash(affectedConfig: SupermanConfig["affected"]): string {
  return sha256Prefixed(canonicalJson(affectedConfig ?? null));
}

function untrustworthy(reason: string): SafetyLedgerSummary {
  return { state: "untrustworthy", selectionMissRate: null, cacheQuarantines: [], reason };
}

function parseNonEmptyStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string" && item.length > 0)) return undefined;
  return raw as string[];
}

function parseStringList(raw: unknown): string[] | undefined {
  if (raw === undefined) return [];
  const parsed = parseNonEmptyStringArray(raw);
  return parsed ? [...new Set(parsed)].sort(compareText) : undefined;
}

export function parseStrictUtcTimestamp(str: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/u.exec(str);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCMonth() !== month - 1) {
    return undefined;
  }
  if (Number(match[8]) > 23 || Number(match[9]) > 59) return undefined;
  return Date.parse(str);
}

function validateLedgerTimestamp(rawUpdatedAt: unknown, maxAgeHours: number, nowMs: number): string | undefined {
  if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0 || maxAgeHours > DEFAULT_MAX_AGE_HOURS) {
    return `invalid safety ledger maxAgeHours: ${String(maxAgeHours)} (must be in (0, 48])`;
  }
  const updatedStr = nonEmptyText(rawUpdatedAt);
  if (!updatedStr) return "safety ledger missing updatedAt timestamp";
  const updatedMs = parseStrictUtcTimestamp(updatedStr);
  if (updatedMs === undefined) return `safety ledger has invalid updatedAt timestamp: ${updatedStr}`;
  if (updatedMs > nowMs + MAX_FUTURE_SKEW_MS) {
    return `safety ledger updatedAt is future-dated: ${updatedStr}`;
  }
  const ageMs = nowMs - updatedMs;
  if (ageMs > maxAgeHours * MS_PER_HOUR) {
    return `safety ledger expired (age ${Math.round(ageMs / MS_PER_HOUR)}h > ${maxAgeHours}h max)`;
  }
  return undefined;
}

function validateResetTimestamp(
  field: "missResetAt" | "cacheResetAt",
  rawValue: unknown,
  expected: string | null | undefined,
  nowMs: number,
): string | undefined {
  if (rawValue !== undefined && rawValue !== null) {
    const resetStr = nonEmptyText(rawValue);
    const parsedMs = resetStr ? parseStrictUtcTimestamp(resetStr) : undefined;
    if (parsedMs === undefined) return `safety ledger has invalid ${field} timestamp: ${String(rawValue)}`;
    if (parsedMs > nowMs + MAX_FUTURE_SKEW_MS) return `safety ledger ${field} is future-dated: ${String(rawValue)}`;
  }
  const actual = rawValue === undefined ? null : (rawValue as string | null);
  if (expected !== undefined && actual !== expected) {
    return `safety ledger ${field} mismatch: expected ${String(expected)}, got ${String(actual)}`;
  }
  return undefined;
}

function validatePolicyHash(rawPolicyHash: unknown, expected: string | undefined): string | undefined {
  if (rawPolicyHash !== undefined && !nonEmptyText(rawPolicyHash)) {
    return "safety ledger policyHash must be a non-empty string";
  }
  if (expected !== undefined && nonEmptyText(rawPolicyHash) !== expected) {
    return `safety ledger policyHash mismatch: expected ${expected}, got ${String(rawPolicyHash)}`;
  }
  return undefined;
}

function validateProviderIdentities(
  doc: Record<string, unknown>,
  activeProviders: readonly string[] | undefined,
): string | undefined {
  const providerQuarantines = parseStringList(doc.providerQuarantines);
  if (!providerQuarantines) return "safety ledger providerQuarantines must be an array of non-empty strings";
  for (const id of activeProviders ?? []) {
    if (providerQuarantines.includes(id)) return `safety ledger quarantines active provider: ${id}`;
  }
  if (doc.providers === undefined) return undefined;
  if (Array.isArray(doc.providers)) {
    const allowed = parseStringList(doc.providers);
    if (!allowed) return "safety ledger providers array must contain non-empty strings";
    for (const id of activeProviders ?? []) {
      if (!allowed.includes(id)) return `safety ledger providers do not authorize active provider: ${id}`;
    }
    return undefined;
  }
  const providerMap = asObject(doc.providers);
  if (!providerMap) return "safety ledger providers must be an array or object";
  for (const [id, status] of Object.entries(providerMap)) {
    if (!VALID_PROVIDER_STATES.has(status)) {
      return `safety ledger providers map has invalid status for ${id}: ${String(status)}`;
    }
  }
  for (const id of activeProviders ?? []) {
    if (providerMap[id] !== "on") {
      return `safety ledger provider ${id} is not active (status: ${String(providerMap[id])})`;
    }
  }
  return undefined;
}

function parseSafetyLedgerDocument(rawText: string, options: ParseSafetyLedgerOptions): SafetyLedgerSummary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return untrustworthy("malformed safety ledger JSON");
  }
  const doc = asObject(parsed);
  if (!doc) return untrustworthy("safety ledger must be a JSON object");
  if (doc.schema === "superman.safety-ledger/1") {
    if (!options.verifySignedEnvelope) {
      return untrustworthy("signed safety ledger requires Ed25519 signature and latest trusted audit verification");
    }
    return options.verifySignedEnvelope(doc, {
      repo: options.repo,
      maxAgeHours: options.maxAgeHours,
      nowMs: options.nowMs,
      policyHash: options.policyHash,
      activeProviders: options.activeProviders,
      missResetAt: options.missResetAt,
      cacheResetAt: options.cacheResetAt,
    });
  }
  if (options.requireSigned) {
    return untrustworthy("unsigned safety ledger is refused when signature verification is required");
  }
  if (doc.version !== 1) return untrustworthy(`unsupported safety ledger version: ${String(doc.version)}`);
  const repo = nonEmptyText(doc.repo);
  if (!repo || repo !== options.repo) {
    return untrustworthy(`safety ledger repo mismatch: expected ${options.repo}, got ${String(doc.repo)}`);
  }
  const state = nonEmptyText(doc.state);
  if (!state || !VALID_STATES.has(state)) {
    return untrustworthy(`invalid safety ledger state: ${String(doc.state)}`);
  }
  const identityErr =
    validateLedgerTimestamp(doc.updatedAt, options.maxAgeHours, options.nowMs) ??
    validatePolicyHash(doc.policyHash, options.policyHash) ??
    validateProviderIdentities(doc, options.activeProviders) ??
    validateResetTimestamp("missResetAt", doc.missResetAt, options.missResetAt, options.nowMs) ??
    validateResetTimestamp("cacheResetAt", doc.cacheResetAt, options.cacheResetAt, options.nowMs);
  if (identityErr) return untrustworthy(identityErr);
  const quarantines = parseStringList(doc.cacheQuarantines);
  if (!quarantines) return untrustworthy("safety ledger cacheQuarantines must be an array of non-empty strings");
  const rawRate = doc.selectionMissRate;
  const selectionMissRate =
    rawRate === null || rawRate === undefined
      ? null
      : Number.isFinite(rawRate) && (rawRate as number) >= 0 && (rawRate as number) <= 1
        ? (rawRate as number)
        : undefined;
  if (selectionMissRate === undefined) {
    return untrustworthy("safety ledger selectionMissRate must be null or in [0, 1]");
  }
  const reason = nonEmptyText(doc.reason);
  return {
    state: state as SafetyLedgerSummary["state"],
    selectionMissRate,
    cacheQuarantines: quarantines,
    ...(reason ? { reason } : {}),
  };
}

export function resolveSafetyLedger(options: ResolveSafetyLedgerOptions): SafetyLedgerSummary {
  if (options.override) {
    return {
      ...options.override,
      cacheQuarantines: [...options.override.cacheQuarantines].sort(compareText),
    };
  }
  const explicitPath = nonEmptyText(options.env?.SUPERMAN_SAFETY_LEDGER);
  const displayPath = explicitPath ?? DEFAULT_LEDGER_REL;
  const candidatePath = explicitPath ? resolve(options.root, explicitPath) : join(options.root, DEFAULT_LEDGER_REL);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(candidatePath, { throwIfNoEntry: false });
  } catch {
    return untrustworthy(`cannot stat safety ledger path: ${displayPath}`);
  }
  if (!stat) {
    return {
      state: "missing",
      selectionMissRate: null,
      cacheQuarantines: [],
      reason: `safety ledger file missing: ${displayPath}`,
    };
  }
  if (!stat.isFile()) {
    return untrustworthy(`safety ledger path is not a regular file: ${displayPath}`);
  }
  const maxBytes = options.maxBytes ?? MAX_LEDGER_BYTES;
  if (stat.size > maxBytes) {
    return untrustworthy(`safety ledger exceeds maximum size limit: ${displayPath}`);
  }
  let rawText: string;
  try {
    if (!explicitPath) {
      const rootReal = realpathSync(options.root);
      const fileReal = realpathSync(candidatePath);
      const expectedPrefix = `${join(rootReal, ".superman-ci")}${sep}`;
      if (!fileReal.startsWith(expectedPrefix)) {
        return untrustworthy(`safety ledger escapes .superman-ci directory: ${displayPath}`);
      }
    }
    rawText = readFileSync(candidatePath, "utf8");
  } catch {
    return untrustworthy(`cannot read safety ledger file: ${candidatePath}`);
  }
  const maxAgeHours = options.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS;
  const nowMs = (options.now ?? (() => new Date()))().getTime();
  if (!Number.isFinite(nowMs)) {
    return untrustworthy("invalid safety ledger clock timestamp");
  }
  return parseSafetyLedgerDocument(rawText, {
    repo: options.repo,
    maxAgeHours,
    nowMs,
    policyHash: options.policyHash,
    activeProviders: options.activeProviders,
    missResetAt: options.missResetAt,
    cacheResetAt: options.cacheResetAt,
    requireSigned: options.requireSigned,
    verifySignedEnvelope: options.verifySignedEnvelope,
  });
}
