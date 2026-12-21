import { canonicalJson } from "../canonicalJson.ts";
import { exec } from "../exec.ts";
import type { GitTarget } from "../git.ts";
import { isRegularFileMode, unpackTarget } from "./effectiveConfig.ts";
import { sha256Hex } from "./qualityRecord.ts";

export const MUTATION_SHARD_ALGORITHM = "lpt-blob-bytes/1";
export const MUTATION_SHARD_LEG_ORDER = ["darwin-arm64", "linux-x64", "linux-arm64"] as const;
export const NIGHTLY_SHARD_STRYKER_MS = 50 * 60_000;

type MutationShardLeg = (typeof MUTATION_SHARD_LEG_ORDER)[number];

export type MutationShardSpec = {
  shardIndex: number;
  shardCount: number;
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

type PartitionCorpusInput = {
  evaluatedSha: string;
  scope: readonly string[];
  blobSizes: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  shardCount: number;
  temporalFiles?: ReadonlySet<string> | readonly string[];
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

function compareByBytesDesc(left: SizedScopeFile, right: SizedScopeFile): number {
  return right.bytes - left.bytes;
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

function initializeShards(shardCount: number): MutationShardAssignment[] {
  const legCount = MUTATION_SHARD_LEG_ORDER.length;
  const shards: MutationShardAssignment[] = [];
  for (let id = 0; id < shardCount; id += 1) {
    shards.push({
      id,
      leg: MUTATION_SHARD_LEG_ORDER[id % legCount],
      wave: Math.floor(id / legCount),
      files: [],
      totalBytes: 0,
    });
  }
  return shards;
}

function assignEntriesLpt(shards: MutationShardAssignment[], entries: readonly SizedScopeFile[]): void {
  for (const entry of entries) {
    let best = shards[0];
    for (let index = 1; index < shards.length; index += 1) {
      const candidate = shards[index];
      if (candidate.totalBytes < best.totalBytes) {
        best = candidate;
      }
    }
    best.files.push(entry.path);
    best.totalBytes += entry.bytes;
  }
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

  const temporalSet = new Set(input.temporalFiles ?? []);
  const temporalEntries = sized.entries.filter((entry) => temporalSet.has(entry.path)).sort(compareByBytesDesc);
  const remainingEntries = sized.entries.filter((entry) => !temporalSet.has(entry.path)).sort(compareByBytesDesc);

  const shards = initializeShards(input.shardCount);
  assignEntriesLpt(shards, temporalEntries);
  assignEntriesLpt(shards, remainingEntries);
  for (const shard of shards) {
    shard.files.sort();
  }

  const partitionDigest = sha256Hex(
    canonicalJson({
      algorithm: MUTATION_SHARD_ALGORITHM,
      evaluatedSha: input.evaluatedSha,
      scope: canonical.files,
      shards: shards.map(({ id, leg, files }) => ({ id, leg, files })),
    }),
  );

  return {
    ok: true,
    partition: {
      algorithm: MUTATION_SHARD_ALGORITHM,
      evaluatedSha: input.evaluatedSha,
      scope: canonical.files,
      shards,
      partitionDigest,
    },
  };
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
    if (tab < 0) return undefined;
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
