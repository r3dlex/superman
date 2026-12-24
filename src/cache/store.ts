import { randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { compareText } from "../affected/forceFull.ts";
import { parseStrictUtcTimestamp } from "../affected/safetyLedger.ts";
import { sorted } from "../core/canonicalJson.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import { type GitTarget, gitCommonDirectory } from "../git.ts";
import { isCacheEligibleGate } from "./eligibility.ts";
import { hashBytes, isHexSha, isSha256Digest } from "./key.ts";
import type { CacheTier, CorpusScope, GateCacheEntry, RefKind } from "./types.ts";

export const CACHE_ENTRY_SCHEMA = "superman.gate-cache-entry/1";
const MAX_CACHE_ENTRY_BYTES = 1_048_576;

export type LocalCacheLocation =
  { ok: true; dir: string; commonGitDir: string; lockoutsPath: string } | { ok: false; reason: string };

export type ActionsNamespaceResolution = {
  refKind: "main" | "pr";
  writeNamespace: string;
  readNamespaces: string[];
};

export type ActionsPrefixParams = {
  os: string;
  arch: string;
  namespace?: string;
  gate: string;
  target: string;
};

export type ExpectedCacheEntry = {
  key: string;
  gate: string;
  target: string;
  repo: string;
  tier?: CacheTier;
  allowedNamespaces?: readonly string[];
  consumerRefKind: RefKind;
  corpusScope: CorpusScope;
};

export type CacheReadOutcome =
  { hit: true; entry: GateCacheEntry } | { hit: false; rejected?: boolean; rejectionReason?: string };

function sanitizeSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^[.-]+|[.-]+$/gu, "");
  return cleaned || "unnamed";
}

function keyHexOf(key: string): string {
  return key.startsWith("sha256-") ? key.slice(7) : hashBytes(key).slice(7);
}

export async function resolveLocalCacheDirectory(cwd: string, target?: GitTarget): Promise<LocalCacheLocation> {
  const rawCommon = await gitCommonDirectory(cwd, target);
  if (!rawCommon) {
    return { ok: false, reason: "cannot resolve common Git metadata directory for local cache" };
  }
  const absCommon = resolve(cwd, rawCommon);
  let commonGitDir: string;
  try {
    commonGitDir = realpathSync(absCommon);
  } catch {
    return { ok: false, reason: `common Git metadata directory does not exist: ${rawCommon}` };
  }
  const dir = join(commonGitDir, "superman", "cache");
  return { ok: true, dir, commonGitDir, lockoutsPath: join(dir, "lockouts.json") };
}

function parsePullRequestRefNumber(githubRef: string | undefined): string | undefined {
  if (!githubRef) return undefined;
  const match = /^refs\/pull\/(\d+)\/(?:merge|head)$/u.exec(githubRef.trim());
  return match?.[1];
}

export function resolveActionsNamespace(params: {
  branch: string;
  baseBranch: string;
  eventName?: string;
  prNumber?: string;
  githubRef?: string;
  githubHeadRef?: string;
}): ActionsNamespaceResolution {
  const refPrNumber = parsePullRequestRefNumber(params.githubRef);
  const effectivePrNumber = nonEmptyText(params.prNumber) ?? refPrNumber;
  const headRef = nonEmptyText(params.githubHeadRef);
  const isMain =
    params.branch === params.baseBranch &&
    !params.eventName?.startsWith("pull_request") &&
    effectivePrNumber === undefined &&
    headRef === undefined;
  if (isMain) {
    return { refKind: "main", writeNamespace: "main", readNamespaces: ["main"] };
  }
  const prId = effectivePrNumber
    ? `pr-${sanitizeSegment(effectivePrNumber)}`
    : `pr-${sanitizeSegment(headRef ?? (params.branch || "detached"))}`;
  return { refKind: "pr", writeNamespace: prId, readNamespaces: [prId, "main"] };
}

export function formatActionsRestorePrefix(params: ActionsPrefixParams & { namespace: string }): string {
  const targetHash = hashBytes(params.target).slice(7, 19);
  return `superman-v1-${sanitizeSegment(params.os)}-${sanitizeSegment(params.arch)}-${sanitizeSegment(params.namespace)}-${sanitizeSegment(params.gate)}-${targetHash}`;
}

function validateEntryIdentity(obj: Record<string, unknown>, expected: ExpectedCacheEntry): string | undefined {
  if (obj.schema !== CACHE_ENTRY_SCHEMA) return `unsupported cache entry schema: ${String(obj.schema)}`;
  if (!isSha256Digest(obj.key) || obj.key !== expected.key) return "cache entry key mismatch";
  if (!isSha256Digest(obj.innerKeyDigest) || obj.innerKeyDigest !== expected.key) {
    return "cache entry innerKeyDigest mismatch";
  }
  if (obj.gate !== expected.gate) return "cache entry gate mismatch";
  if (!isCacheEligibleGate(expected.gate)) return `cache entry gate ${expected.gate} is not eligible for reuse`;
  if (obj.target !== expected.target) return "cache entry target mismatch";
  if (obj.repo !== expected.repo) return "cache entry repo mismatch";
  return undefined;
}

function validateEntryProvenance(obj: Record<string, unknown>, expected: ExpectedCacheEntry): string | undefined {
  if (obj.tier !== "local" && obj.tier !== "actions" && obj.tier !== "remote") return "invalid cache entry tier";
  if (expected.tier && obj.tier !== expected.tier) return `cache entry tier ${obj.tier} != expected ${expected.tier}`;
  const namespace = nonEmptyText(obj.namespace);
  if (!namespace) return "cache entry missing namespace";
  if (expected.allowedNamespaces && !expected.allowedNamespaces.includes(namespace)) {
    return `cache entry namespace ${namespace} is outside allowed namespaces`;
  }
  const refKind = obj.producerRefKind;
  if (refKind !== "main" && refKind !== "pr" && refKind !== "local") {
    return "cache entry invalid producerRefKind";
  }
  if (obj.tier === "remote" && (namespace !== "main" || refKind !== "main")) {
    return "remote cache entries must originate from main namespace and main ref";
  }
  if (obj.tier === "actions" && namespace === "main" && refKind !== "main") {
    return "main Actions cache namespace cannot contain a non-main entry";
  }
  if (expected.consumerRefKind === "main" && obj.tier === "actions" && namespace !== "main") {
    return "main cannot consume a PR Actions cache entry";
  }
  if (!nonEmptyText(obj.producerBranch)) return "cache entry missing producerBranch";
  if (!isHexSha(obj.producerSha)) {
    return "cache entry invalid producerSha";
  }
  if (!nonEmptyText(obj.producerRunId)) return "cache entry missing producerRunId";
  if (!Number.isSafeInteger(obj.producerAttempt) || (obj.producerAttempt as number) < 1) {
    return "cache entry invalid producerAttempt";
  }
  if (obj.producerWorkerId !== undefined && !nonEmptyText(obj.producerWorkerId)) {
    return "cache entry invalid producerWorkerId";
  }
  if (typeof obj.recordedAt !== "string" || parseStrictUtcTimestamp(obj.recordedAt) === undefined) {
    return "cache entry invalid recordedAt";
  }
  return undefined;
}

export function validateCacheEntry(
  raw: unknown,
  expected: ExpectedCacheEntry,
): { ok: true; entry: GateCacheEntry } | { ok: false; reason: string } {
  const obj = asObject(raw);
  if (!obj) return { ok: false, reason: "cache entry must be a JSON object" };
  const idErr = validateEntryIdentity(obj, expected);
  if (idErr) return { ok: false, reason: idErr };
  const provErr = validateEntryProvenance(obj, expected);
  if (provErr) return { ok: false, reason: provErr };
  if (expected.gate === "G5" && obj.corpusScope !== "full-corpus") {
    return { ok: false, reason: `G5 cache entry must cover full-corpus, got ${String(obj.corpusScope)}` };
  }
  if (obj.corpusScope !== expected.corpusScope) {
    return { ok: false, reason: `cache entry corpusScope ${String(obj.corpusScope)} != ${expected.corpusScope}` };
  }
  const result = asObject(obj.result);
  if (result?.status !== "pass") {
    return { ok: false, reason: "cache entry must record a passing result" };
  }
  return { ok: true, entry: obj as GateCacheEntry };
}

function readSafeJsonFile(
  rootDir: string,
  filePath: string,
  maxBytes = MAX_CACHE_ENTRY_BYTES,
): { ok: true; value: unknown } | { ok: false; missing?: true; reason: string } {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(filePath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { ok: false, missing: true, reason: "cache entry missing" }
      : { ok: false, reason: "cache entry is unreadable" };
  }
  if (!stat.isFile()) return { ok: false, reason: "cache entry must be a regular file (not symlink)" };
  if (stat.size > maxBytes) return { ok: false, reason: "cache entry exceeds maximum size limit" };
  try {
    const realRoot = realpathSync(rootDir);
    const realFile = realpathSync(filePath);
    if (!realFile.startsWith(`${realRoot}${sep}`)) {
      return { ok: false, reason: "cache entry escapes cache root" };
    }
    return { ok: true, value: JSON.parse(readFileSync(realFile, "utf8")) };
  } catch {
    return { ok: false, reason: "malformed or unreadable cache entry JSON" };
  }
}

function ensureConfinedDir(realRoot: string, segments: readonly string[]): string {
  let cursor = realRoot;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    const st = lstatSync(cursor, { throwIfNoEntry: false });
    if (st) {
      const realCursor = realpathSync(cursor);
      if (!realCursor.startsWith(`${realRoot}${sep}`)) throw new Error("cache directory escapes root");
    } else {
      mkdirSync(cursor);
    }
  }
  return cursor;
}

function writeConfinedCacheEntry(
  rootDir: string,
  segments: readonly string[],
  fileName: string,
  entry: GateCacheEntry,
): boolean {
  const absRoot = resolve(rootDir);
  let temp: string | undefined;
  try {
    mkdirSync(absRoot, { recursive: true });
    const realRoot = realpathSync(absRoot);
    const parent = ensureConfinedDir(realRoot, segments);
    const dest = join(parent, fileName);
    const destStat = lstatSync(dest, { throwIfNoEntry: false });
    if (destStat && !destStat.isFile()) return false;
    temp = join(parent, `.cache-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
    writeFileSync(temp, `${JSON.stringify(sorted(entry), null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    renameSync(temp, dest);
    return true;
  } catch {
    return false;
  } finally {
    if (temp) rmSync(temp, { force: true });
  }
}

export function localEntryPath(cacheDir: string, gate: string, key: string): string {
  return join(cacheDir, "entries", sanitizeSegment(gate), `${keyHexOf(key)}.json`);
}

export function actionsEntryPath(actionsDir: string, namespace: string, prefix: string, key: string): string {
  return join(actionsDir, sanitizeSegment(namespace), sanitizeSegment(prefix), `${keyHexOf(key)}.json`);
}

export function readLocalCacheEntry(
  cacheDir: string,
  expected: ExpectedCacheEntry,
  maxBytes = MAX_CACHE_ENTRY_BYTES,
): CacheReadOutcome {
  if (!isCacheEligibleGate(expected.gate)) {
    return { hit: false, rejected: true, rejectionReason: `${expected.gate} is not eligible for local cache reuse` };
  }
  const filePath = localEntryPath(cacheDir, expected.gate, expected.key);
  const loaded = readSafeJsonFile(cacheDir, filePath, maxBytes);
  if (!loaded.ok) {
    return loaded.missing ? { hit: false } : { hit: false, rejected: true, rejectionReason: loaded.reason };
  }
  const validated = validateCacheEntry(loaded.value, {
    ...expected,
    tier: "local",
    allowedNamespaces: ["local"],
  });
  return validated.ok
    ? { hit: true, entry: validated.entry }
    : { hit: false, rejected: true, rejectionReason: validated.reason };
}

export function writeLocalCacheEntry(cacheDir: string, entry: GateCacheEntry): boolean {
  if (!isCacheEligibleGate(entry.gate) || entry.result.status !== "pass") return false;
  if (entry.gate === "G5" && entry.corpusScope !== "full-corpus") return false;
  return writeConfinedCacheEntry(
    cacheDir,
    ["entries", sanitizeSegment(entry.gate)],
    `${keyHexOf(entry.key)}.json`,
    entry,
  );
}

export function evictLocalCacheEntries(cacheDir: string): void {
  rmSync(join(cacheDir, "entries"), { recursive: true, force: true });
}

function readActionsNamespaceCandidates(
  actionsDir: string,
  namespace: string,
  expected: ExpectedCacheEntry,
  prefixParams: ActionsPrefixParams,
): CacheReadOutcome {
  const prefix = formatActionsRestorePrefix({ ...prefixParams, namespace });
  const prefixDir = join(actionsDir, sanitizeSegment(namespace), sanitizeSegment(prefix));
  let entries: string[];
  try {
    entries = readdirSync(prefixDir);
  } catch {
    return { hit: false };
  }
  const candidates = entries
    .filter((name) => name.endsWith(".json"))
    .sort(compareText)
    .map((name) => join(prefixDir, name));
  let lastRejection: string | undefined;
  for (const file of candidates) {
    const loaded = readSafeJsonFile(actionsDir, file);
    if (!loaded.ok) {
      lastRejection = loaded.reason;
      continue;
    }
    const validated = validateCacheEntry(loaded.value, {
      ...expected,
      tier: "actions",
      allowedNamespaces: [namespace],
    });
    if (validated.ok) return { hit: true, entry: validated.entry };
    lastRejection = validated.reason;
  }
  return lastRejection ? { hit: false, rejected: true, rejectionReason: lastRejection } : { hit: false };
}

export function readActionsCacheEntry(
  actionsDir: string,
  expected: ExpectedCacheEntry & { allowedNamespaces: readonly string[] },
  prefixParams: ActionsPrefixParams,
): CacheReadOutcome {
  if (!isCacheEligibleGate(expected.gate)) {
    return { hit: false, rejected: true, rejectionReason: `${expected.gate} is not eligible for Actions cache reuse` };
  }
  const namespaces =
    expected.consumerRefKind === "main"
      ? expected.allowedNamespaces.filter((ns) => ns === "main")
      : [...expected.allowedNamespaces];
  let lastRejection: string | undefined;
  for (const ns of namespaces) {
    const outcome = readActionsNamespaceCandidates(actionsDir, ns, expected, prefixParams);
    if (outcome.hit) return outcome;
    if (outcome.rejected) lastRejection = outcome.rejectionReason;
  }
  return lastRejection ? { hit: false, rejected: true, rejectionReason: lastRejection } : { hit: false };
}

export function writeActionsCacheEntry(
  actionsDir: string,
  entry: GateCacheEntry,
  prefixParams: ActionsPrefixParams,
): boolean {
  if (!isCacheEligibleGate(entry.gate) || entry.result.status !== "pass") return false;
  if (entry.gate === "G5" && entry.corpusScope !== "full-corpus") return false;
  const prefix = formatActionsRestorePrefix({ ...prefixParams, namespace: entry.namespace });
  return writeConfinedCacheEntry(
    actionsDir,
    [sanitizeSegment(entry.namespace), sanitizeSegment(prefix)],
    `${keyHexOf(entry.key)}.json`,
    entry,
  );
}

function readDirNamesSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function hasJsonEntryInDir(dir: string): boolean {
  return readDirNamesSafe(dir).some((name) => name.endsWith(".json"));
}

export function detectPlantedNonEligibleEntry(params: {
  gate: string;
  localDir?: string;
  actionsDir?: string;
  namespaces?: readonly string[];
}): boolean {
  const safeGate = sanitizeSegment(params.gate);
  if (params.localDir && hasJsonEntryInDir(join(params.localDir, "entries", safeGate))) return true;
  if (params.actionsDir) {
    for (const ns of params.namespaces ?? ["main"]) {
      const nsDir = join(params.actionsDir, sanitizeSegment(ns));
      for (const name of readDirNamesSafe(nsDir)) {
        if (name.includes(`-${safeGate}-`) && hasJsonEntryInDir(join(nsDir, name))) return true;
      }
    }
  }
  return false;
}
