import { canonicalJson } from "../canonicalJson.ts";
import { exec } from "../exec.ts";
import type { GitTarget } from "../git.ts";
import type { InputIntegrityRecord } from "../receipt.ts";
import { isRegularFileMode, unpackTarget } from "./effectiveConfig.ts";
import { sha256Hex } from "./qualityRecord.ts";

export const MUTATION_SHARD_ALGORITHM = "lpt-blob-bytes/1";
export const MUTATION_SHARD_LEG_ORDER = ["darwin-arm64", "linux-x64", "linux-arm64"] as const;
export const NIGHTLY_SHARD_STRYKER_MS = 50 * 60_000;
export const SLOW_SHARD_STRYKER_MS = 45 * 60_000;
export const SLOW_SHARD_JOB_CAP_MS = 60 * 60_000;

export type MutationShardLeg = (typeof MUTATION_SHARD_LEG_ORDER)[number];

export type ShardCounts = {
  Killed: number;
  Survived: number;
  NoCoverage: number;
  Timeout: number;
  CompileError: number;
  RuntimeError: number;
  Ignored: number;
  Pending: number;
  excluded: number;
  totalMutants: number;
};

export type ShardMergeEntry = {
  shardIndex: number;
  job: string;
  leg: MutationShardLeg;
  headSha: string;
  baseSha: string;
  testedMergeSha: string;
  evaluatedSha: string;
  runId: number;
  attempt: number;
  executionIdentity: Record<string, unknown>;
  runtimeIdentity: Record<string, unknown>;
  inputIntegrity: InputIntegrityRecord;
  tools: Record<string, unknown>;
  ownedFiles: string[];
  counts: ShardCounts;
  totalMutants: number;
  excluded: number;
  criticalCaseIds: string[];
  changedLineChecked?: true;
  changedOwnedFiles?: string[];
  newOwnedFiles?: string[];
  changedLineBlockingSurvivors?: 0;
};

export type ShardMergeMetadata = {
  algorithm: typeof MUTATION_SHARD_ALGORITHM;
  shardCount: number;
  partitionDigest: string;
  shardWeights: number[];
  legOrder: MutationShardLeg[];
  qualityInputsHash: string;
  headSha: string;
  baseSha: string;
  testedMergeSha: string;
  evaluatedSha: string;
  prKind: "spec" | "ticket" | "chore";
  runId: number;
  attempt: number;
  repository: string;
  workflow: string;
  mode: "proposed" | "tightening";
  counts: ShardCounts;
  totalMutants: number;
  excluded: number;
  mutationScore: number;
  shards: ShardMergeEntry[];
};

export type MutationShardSpec = {
  shardIndex: number;
  shardCount: number;
};

export type MutationShardControls = {
  mutationShard?: MutationShardSpec;
  shardLegOrder?: readonly string[];
  shardLeg?: readonly string[];
  legOrder?: readonly string[];
  shardWeights?: readonly number[];
};

export type MutationShardAssignment = {
  id: number;
  leg: MutationShardLeg;
  wave: number;
  files: string[];
  totalBytes: number;
};

export type MutationShardPartition = {
  algorithm: typeof MUTATION_SHARD_ALGORITHM;
  evaluatedSha: string;
  scope: string[];
  shards: MutationShardAssignment[];
  partitionDigest: string;
};

type ShardBlobEntry = { path: string; size: number };

export type PartitionBlobsInput = {
  blobs: readonly ShardBlobEntry[];
  temporalFiles?: readonly string[];
  evaluatedSha: string;
  shardCount: number;
  legOrder?: readonly string[];
  shardWeights?: readonly number[];
};

type PartitionCorpusInput = {
  evaluatedSha: string;
  scope: readonly string[];
  blobSizes: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  shardCount: number;
  temporalFiles?: ReadonlySet<string> | readonly string[];
  legOrder?: readonly string[];
  shardWeights?: readonly number[];
};

type PartitionCorpusResult = { ok: true; partition: MutationShardPartition } | { ok: false; reason: string };

type SelectedMutationShard =
  | { ok: true; shard: MutationShardAssignment; ownedFiles: string[]; notMeasured: string[] }
  | { ok: false; reason: string };

type SizedScopeFile = { path: string; bytes: number };

const SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const SHARD_SPEC_RE = /^(0|[1-9]\d*)\/([1-9]\d*)$/u;
const TREE_LONG_HEADER_RE = /^([0-7]{6})\s+(\S+)\s+(?:[a-f0-9]{40}|[a-f0-9]{64})\s+(\d+|-)$/u;
const MAX_GIT_BYTES = 16_777_216;
const SHARD_WEIGHT_TOKEN_RE = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

function compareByBytesDesc(left: SizedScopeFile, right: SizedScopeFile): number {
  if (right.bytes !== left.bytes) return right.bytes - left.bytes;
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
}

function isCanonicalShardLeg(value: string): value is MutationShardLeg {
  return (MUTATION_SHARD_LEG_ORDER as readonly string[]).includes(value);
}

export function parseMutationShardLegOrder(raw: string): MutationShardLeg[] | undefined {
  if (raw.length === 0) return undefined;
  const tokens = raw.split(",");
  const legs: MutationShardLeg[] = [];
  for (const token of tokens) {
    if (!isCanonicalShardLeg(token)) return undefined;
    legs.push(token);
  }
  return legs;
}

export function parseMutationShardWeights(raw: string): number[] | undefined {
  if (raw.length === 0) return undefined;
  const weights: number[] = [];
  for (const token of raw.split(",")) {
    if (!SHARD_WEIGHT_TOKEN_RE.test(token)) return undefined;
    const value = Number(token);
    if (!Number.isFinite(value) || value <= 0) return undefined;
    weights.push(value);
  }
  return weights;
}

export function normalizeShardLegOrder(
  shardCount: number,
  legOrder: readonly string[] | undefined,
): { ok: true; legs: MutationShardLeg[] } | { ok: false; reason: string } {
  if (legOrder === undefined) return { ok: true, legs: [...MUTATION_SHARD_LEG_ORDER] };
  if (legOrder.length === 0) return { ok: false, reason: "G6: mutation shard leg order cannot be empty" };
  if (legOrder.length > shardCount) {
    return {
      ok: false,
      reason: `G6: mutation shard leg order length ${legOrder.length} exceeds shard count ${shardCount}`,
    };
  }
  const legs: MutationShardLeg[] = [];
  for (const leg of legOrder) {
    if (!isCanonicalShardLeg(leg)) return { ok: false, reason: `G6: unknown mutation shard leg: ${String(leg)}` };
    legs.push(leg);
  }
  return { ok: true, legs };
}

export function normalizeShardWeights(
  shardCount: number,
  shardWeights: readonly number[] | undefined,
): { ok: true; weights: number[] } | { ok: false; reason: string } {
  if (!Number.isSafeInteger(shardCount) || shardCount < 1) {
    return { ok: false, reason: `G6: invalid mutation shard count: ${String(shardCount)}` };
  }
  if (shardWeights === undefined) {
    return { ok: true, weights: Array.from({ length: shardCount }, () => 1) };
  }
  if (shardWeights.length !== shardCount) {
    return {
      ok: false,
      reason: `G6: mutation shard weight count ${shardWeights.length} does not match shard count ${shardCount}`,
    };
  }
  const weights: number[] = [];
  for (const weight of shardWeights) {
    if (typeof weight !== "number" || !Number.isFinite(weight) || weight <= 0) {
      return { ok: false, reason: "G6: mutation shard weights must be positive finite numbers" };
    }
    weights.push(weight);
  }
  return { ok: true, weights };
}

export function isValidMutationShardSpec(spec: MutationShardSpec): boolean {
  return (
    Number.isSafeInteger(spec.shardCount) &&
    Number.isSafeInteger(spec.shardIndex) &&
    spec.shardIndex >= 0 &&
    spec.shardIndex < spec.shardCount
  );
}

export function parseMutationShardSpec(raw: string): MutationShardSpec | undefined {
  const match = SHARD_SPEC_RE.exec(raw);
  if (!match) return undefined;
  const spec = { shardIndex: Number(match[1]), shardCount: Number(match[2]) };
  return isValidMutationShardSpec(spec) ? spec : undefined;
}

function canonicalizeScope(scope: readonly string[]): { ok: true; files: string[] } | { ok: false; reason: string } {
  if (scope.length === 0) {
    return { ok: false, reason: "G6: mutation shard scope cannot be empty" };
  }
  const files = [...scope].sort();
  const seen = new Set<string>();
  for (const file of files) {
    if (!file) return { ok: false, reason: "G6: mutation shard scope contains an empty path" };
    if (seen.has(file)) {
      return { ok: false, reason: `G6: mutation shard scope contains duplicate path ${file}` };
    }
    seen.add(file);
  }
  return { ok: true, files };
}

function isSizeMap(
  value: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
): value is ReadonlyMap<string, number> {
  return value instanceof Map;
}

function readValidBlobSize(
  blobSizes: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  path: string,
): number | undefined {
  const raw = isSizeMap(blobSizes)
    ? (blobSizes.get(path) ?? -1)
    : Object.hasOwn(blobSizes, path)
      ? blobSizes[path]
      : -1;
  return Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
}

function resolveSizedFiles(
  sortedScope: readonly string[],
  blobSizes: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
): { ok: true; entries: SizedScopeFile[] } | { ok: false; reason: string } {
  const entries: SizedScopeFile[] = [];
  for (const path of sortedScope) {
    const bytes = readValidBlobSize(blobSizes, path);
    if (bytes === undefined) {
      return { ok: false, reason: `G6: missing or invalid Git blob size for ${path}` };
    }
    entries.push({ path, bytes });
  }
  return { ok: true, entries };
}

function initializeShards(shardCount: number, legs: readonly MutationShardLeg[]): MutationShardAssignment[] {
  const legCount = legs.length;
  return Array.from({ length: shardCount }, (_, id) => {
    const files: string[] = [];
    return {
      id,
      leg: legs[id % legCount],
      wave: legCount === 1 ? 0 : Math.floor(id / legCount),
      files,
      totalBytes: 0,
    };
  });
}

function assignEntriesLpt(
  shards: MutationShardAssignment[],
  entries: readonly SizedScopeFile[],
  weights: readonly number[],
): void {
  for (const entry of entries) {
    let bestIndex = 0;
    let bestScore = shards[0].totalBytes / weights[0];
    for (let index = 1; index < shards.length; index += 1) {
      const score = shards[index].totalBytes / weights[index];
      if (score < bestScore) {
        bestIndex = index;
        bestScore = score;
      }
    }
    const best = shards[bestIndex];
    best.files.push(entry.path);
    best.totalBytes += entry.bytes;
  }
}

function partitionSizedScope(params: {
  evaluatedSha: string;
  scope: readonly string[];
  entries: readonly SizedScopeFile[];
  temporalFiles: readonly string[];
  shardCount: number;
  legOrder: readonly string[] | undefined;
  shardWeights: readonly number[] | undefined;
  allowSparseShards: boolean;
}): PartitionCorpusResult {
  if (!SHA_RE.test(params.evaluatedSha)) {
    return { ok: false, reason: `G6: invalid evaluatedSha for mutation shard partition: ${params.evaluatedSha}` };
  }
  if (!Number.isSafeInteger(params.shardCount) || params.shardCount < 1) {
    return { ok: false, reason: `G6: invalid mutation shard count: ${String(params.shardCount)}` };
  }
  const canonical = canonicalizeScope(params.scope);
  if (!canonical.ok) return canonical;
  if (!params.allowSparseShards && params.shardCount > canonical.files.length) {
    return {
      ok: false,
      reason: `G6: mutation shard count ${params.shardCount} exceeds declared scope size ${canonical.files.length}`,
    };
  }
  const legValidation = normalizeShardLegOrder(params.shardCount, params.legOrder);
  if (!legValidation.ok) return legValidation;
  const weightValidation = normalizeShardWeights(params.shardCount, params.shardWeights);
  if (!weightValidation.ok) return weightValidation;
  const entryByPath = new Map(params.entries.map((entry) => [entry.path, entry]));
  const sizedEntries: SizedScopeFile[] = [];
  for (const path of canonical.files) {
    const entry = entryByPath.get(path);
    if (!entry) return { ok: false, reason: `G6: missing or invalid Git blob size for ${path}` };
    sizedEntries.push(entry);
  }

  const temporalSet = new Set(params.temporalFiles);
  const temporalEntries = sizedEntries.filter((entry) => temporalSet.has(entry.path)).sort(compareByBytesDesc);
  const remainingEntries = sizedEntries.filter((entry) => !temporalSet.has(entry.path)).sort(compareByBytesDesc);

  const shards = initializeShards(params.shardCount, legValidation.legs);
  assignEntriesLpt(shards, temporalEntries, weightValidation.weights);
  assignEntriesLpt(shards, remainingEntries, weightValidation.weights);
  for (const shard of shards) {
    shard.files.sort();
  }

  const partitionDigest = sha256Hex(
    canonicalJson({
      algorithm: MUTATION_SHARD_ALGORITHM,
      evaluatedSha: params.evaluatedSha,
      scope: canonical.files,
      shards: shards.map(({ id, leg, files }) => ({ id, leg, files })),
    }),
  );

  return {
    ok: true,
    partition: {
      algorithm: MUTATION_SHARD_ALGORITHM,
      evaluatedSha: params.evaluatedSha,
      scope: canonical.files,
      shards,
      partitionDigest,
    },
  };
}

export function partitionMutationBlobs(input: PartitionBlobsInput): PartitionCorpusResult {
  const blobs = input.blobs;
  if (!Array.isArray(blobs)) return { ok: false, reason: "G6: mutation shard blobs must be an array" };
  const paths: string[] = [];
  const entries: SizedScopeFile[] = [];
  for (const blob of blobs) {
    if (typeof blob?.path !== "string" || blob.path.length === 0) {
      return { ok: false, reason: "G6: mutation shard scope contains an empty path" };
    }
    if (!Number.isSafeInteger(blob.size) || blob.size < 0) {
      return { ok: false, reason: `G6: missing or invalid Git blob size for ${blob.path}` };
    }
    paths.push(blob.path);
    entries.push({ path: blob.path, bytes: blob.size });
  }
  return partitionSizedScope({
    evaluatedSha: input.evaluatedSha,
    scope: paths,
    entries,
    temporalFiles: input.temporalFiles ?? [],
    shardCount: input.shardCount,
    legOrder: input.legOrder,
    shardWeights: input.shardWeights,
    allowSparseShards: false,
  });
}

export function partitionMutationCorpus(input: PartitionCorpusInput): PartitionCorpusResult {
  if (!SHA_RE.test(input.evaluatedSha)) {
    return { ok: false, reason: `G6: invalid evaluatedSha for mutation shard partition: ${input.evaluatedSha}` };
  }
  if (!Number.isSafeInteger(input.shardCount) || input.shardCount < 1) {
    return { ok: false, reason: `G6: invalid mutation shard count: ${String(input.shardCount)}` };
  }
  const canonical = canonicalizeScope(input.scope);
  if (!canonical.ok) return canonical;
  const sized = resolveSizedFiles(canonical.files, input.blobSizes);
  if (!sized.ok) return sized;
  const hasExplicitParameters = input.legOrder !== undefined || input.shardWeights !== undefined;
  return partitionSizedScope({
    evaluatedSha: input.evaluatedSha,
    scope: canonical.files,
    entries: sized.entries,
    temporalFiles: input.temporalFiles ? [...input.temporalFiles] : [],
    shardCount: input.shardCount,
    legOrder: input.legOrder,
    shardWeights: input.shardWeights,
    allowSparseShards: !hasExplicitParameters,
  });
}

export function selectMutationShard(partition: MutationShardPartition, shardIndex: number): SelectedMutationShard {
  if (!isValidMutationShardSpec({ shardIndex, shardCount: partition.shards.length })) {
    return {
      ok: false,
      reason: `G6: mutation shard index ${String(shardIndex)} out of range for ${partition.shards.length} shard(s)`,
    };
  }
  const shard = partition.shards[shardIndex];
  const ownedSet = new Set(shard.files);
  const notMeasured = partition.scope.filter((file) => !ownedSet.has(file));
  return { ok: true, shard, ownedFiles: [...shard.files], notMeasured };
}

export function parseTreeBlobSizes(stdout: string): Map<string, number> | undefined {
  const sizes = new Map<string, number>();
  for (const record of stdout.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab === -1) return undefined;
    const header = record.slice(0, tab);
    const path = record.slice(tab + 1);
    const match = TREE_LONG_HEADER_RE.exec(header);
    if (!match || !path) return undefined;
    const [, mode, type, sizeText] = match;
    if (type !== "blob" || !isRegularFileMode(mode)) continue;
    const bytes = Number(sizeText);
    if (!Number.isSafeInteger(bytes)) return undefined;
    sizes.set(path, bytes);
  }
  return sizes;
}

export async function loadTreeBlobSizes(
  cwd: string,
  evaluatedSha: string,
  target?: GitTarget,
): Promise<{ ok: true; sizes: Map<string, number> } | { ok: false; reason: string }> {
  const { host, env } = unpackTarget(target);
  const res = await exec(
    ["git", "ls-tree", "-r", "-l", "-z", evaluatedSha],
    { cwd, env: { ...(env ?? process.env) }, maxBytes: MAX_GIT_BYTES },
    host,
  );
  if (res.error) {
    return { ok: false, reason: `G6: failed to read Git blob sizes at ${evaluatedSha}: ${res.error.message}` };
  }
  if (res.status !== 0) {
    const detail = res.stderr.trim() || `git exit ${String(res.status)}`;
    return { ok: false, reason: `G6: failed to read Git blob sizes at ${evaluatedSha}: ${detail}` };
  }
  const sizes = parseTreeBlobSizes(res.stdout);
  if (!sizes) {
    return { ok: false, reason: `G6: malformed git ls-tree output for ${evaluatedSha}` };
  }
  return { ok: true, sizes };
}
