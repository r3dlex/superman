import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { resolveGithubBranchRef } from "../affected/gitDiff.ts";
import type { SupermanConfig } from "../config.ts";
import { type ExecHost, exec } from "../exec.ts";
import { currentBranch, showBlob } from "../git.ts";
import { matchesAny } from "../glob.ts";
import { asObject, nonEmptyText } from "../json.ts";
import { type InputIntegrityRecord, type ReceiptInput, type ReceiptResultInput, writeReceipt } from "../receipt.ts";
import { loadRepoConfig } from "../repoConfig.ts";
import { readSchema, validateSchema } from "../schema.ts";
import { applyProfileIdentity, type ExecutionProfile, parseExecutionProfiles } from "./executionProfiles.ts";
import { validateCiHbm } from "./gateRunner.ts";
import { parseAddedLinesFromUnifiedDiff } from "./mutationScope.ts";
import { addedLineRanges } from "./mutationSelection.ts";
import {
  loadTreeBlobSizes,
  MUTATION_SHARD_ALGORITHM,
  MUTATION_SHARD_LEG_ORDER,
  type MutationShardAssignment,
  type MutationShardLeg,
  type MutationShardPartition,
  normalizeShardLegOrder,
  normalizeShardWeights,
  partitionMutationCorpus,
  type ShardMergeEntry,
  type ShardMergeMetadata,
  type ShardCounts as SharedShardCounts,
} from "./mutationShard.ts";
import { classifyBranch } from "./pathPolicy.ts";
import { lookupEngineQualityProfile, type QualityProfileRecord, readQualityRecord } from "./qualityRecord.ts";
import { inspectStrykerSlowLane } from "./stageMutation.ts";
import {
  buildExecutionIdentity,
  buildRuntimeIdentity,
  type ProbedNodeHost,
  probeNodeToolHost,
} from "./stageQuality.ts";
import { STRYKER_ENGINE_NAME } from "./strykerEngine.ts";

export const MAX_SHARD_RECEIPT_BYTES = 1024 * 1024;
export const MAX_EXPECTED_SHARDS = 64;
const ALLOW_ALL_FLAG = "--allow-all";
const ALLOW_ALL_SHORT_FLAG = "-A";

export type NightlyMergeOptions = {
  cwd: string;
  shards: string;
  expectedShards: number;
  receipt: string;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  now?: () => Date;
};

export type NightlyMergeOutcome = {
  code: 0 | 1 | 2;
  stdout: string;
  stderr: string;
  receipt?: string;
};

type GitTarget = { host?: ExecHost; env: Record<string, string | undefined> };
type CountKey =
  | "Killed"
  | "Survived"
  | "NoCoverage"
  | "Timeout"
  | "CompileError"
  | "RuntimeError"
  | "Ignored"
  | "Pending"
  | "excluded"
  | "totalMutants";
type ShardCounts = Record<CountKey, number>;
type CriticalSpec = { id: string; module: string; case: string; runner: string };
type MergeIdentity = {
  baseSha: string;
  headSha: string;
  testedMergeSha: string;
  evaluatedSha: string;
  branch: string;
};
type MergeFailure = {
  kind: "incomplete-report" | "critical-survivor" | "policy-refusal";
  reason: string;
  quality?: Record<string, unknown>;
  inputIntegrity?: { status: "fail"; scope: "whole-tree"; reason: string };
  identities?: MergeIdentity;
};
type RuntimeDigestPin = { name: string; sha256: string };
type CompiledRuntimePin = { denortSha256: string; artifactSha256: string; buildRecipeSha256: string };
type PlatformRuntimePin = { binarySha256: string; compiled?: CompiledRuntimePin };
type ShardRuntimePolicy = {
  denoVersion: string;
  entrypoint: string;
  nodeMajor: string;
  digests: RuntimeDigestPin[];
  platforms: Record<string, PlatformRuntimePin>;
};
type MergePolicy = {
  scopePatterns: string[];
  pins: Record<string, string>;
  critical: CriticalSpec[];
  profiles: ExecutionProfile[];
  runtime: ShardRuntimePolicy;
  temporalFiles: string[];
  ratchetFloor: number;
};
type RawShardFile = { name: string; index: number; receipt: Record<string, unknown> };
type ParsedShardIdentity = { file: RawShardFile; identity: MergeIdentity; runId: number };
type ValidatedShard = {
  index: number;
  receipt: Record<string, unknown>;
  qualityShard: Record<string, unknown>;
  counts: ShardCounts;
  ownedFiles: string[];
  notMeasured: string[];
  mutationScore: number;
  results: Record<string, unknown>[];
  g6Result: Record<string, unknown>;
  tools: Record<string, unknown>;
  executionIdentity: Record<string, unknown>;
  runtimeIdentity: Record<string, unknown>;
};
type AggregateResult = {
  identity: MergeIdentity;
  counts: ShardCounts;
  score: number;
  excluded: number;
  partitionDigest: string;
  scope: string[];
  quality: Record<string, unknown>;
  shardCount: number;
  tools: Record<string, unknown>;
};
type Clock = { now: () => Date; startedAt: string; startedMs: number };

type DetailFailure = (detail: string, extra?: Omit<MergeFailure, "kind" | "reason">) => MergeFailure;

class MergeToolError extends Error {}

const SHA256_RE = /^[a-f0-9]{64}$/u;
const GIT_RECEIPT_RE = /^(?:receipt[^/]*\.json|superman\/(?:receipts\/)?[^/]+\.json)$/u;
const PROJECT_RECEIPT_RE = /^\.superman-ci\/(?:[^/]+\/)*[^/]+\.json$/u;
const RECEIPT_REFUSED = "receipt cannot overwrite tracked inputs, Git metadata, or paths outside allowed roots";
const COUNT_KEYS: readonly CountKey[] = [
  "Killed",
  "Survived",
  "NoCoverage",
  "Timeout",
  "CompileError",
  "RuntimeError",
  "Ignored",
  "Pending",
  "excluded",
  "totalMutants",
];
const INVALIDATING_KEYS = ["CompileError", "RuntimeError", "Ignored", "Pending"] as const;
const DEFAULT_SCOPE = ["src/**/*.ts", "!**/*.test.ts"];
const MAX_GIT_BYTES = 16_777_216;
const SHARD_JOB_CAP_MS = 60 * 60_000;
const ASSET_PLATFORMS = ["darwin-arm64", "linux-x64", "linux-arm64"] as const;
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;
const FORBIDDEN_GRANT_CLAIMS = new Set(["sandbox", "credential-separation", "exact-head-approval"]);
const DECLARED_SCOPE_PATH = ".superman/ci/bootstrap.json";
const PROFILES_PATH = ".superman/ci/execution-profiles.json";
const RATCHET_PATH = "superman.ratchet.json";
const TOOL_ASSETS_PATH = ".superman/ci/tool-assets.json";
const LOCK_PATH = "superman.lock.json";
const DISPOSITIONS_PATH = ".superman/ci/mutation-dispositions.json";

function beginClock(nowOption?: () => Date): Clock {
  const readNow = nowOption ?? (() => new Date());
  const started = readNow();
  return { now: readNow, startedAt: started.toISOString(), startedMs: started.getTime() };
}

function incomplete(detail: string, extra?: Omit<MergeFailure, "kind" | "reason">): MergeFailure {
  return { kind: "incomplete-report", reason: `G6: nightly corpus merge incomplete: ${detail}`, ...extra };
}

function slowIncomplete(detail: string, extra?: Omit<MergeFailure, "kind" | "reason">): MergeFailure {
  return { kind: "incomplete-report", reason: `G6: slow merge incomplete: ${detail}`, ...extra };
}

function slowCriticalFailure(detail: string, extra?: Omit<MergeFailure, "kind" | "reason">): MergeFailure {
  return { kind: "critical-survivor", reason: `G6: slow merge critical failure: ${detail}`, ...extra };
}

function slowPolicyFailure(detail: string, extra?: Omit<MergeFailure, "kind" | "reason">): MergeFailure {
  return {
    kind: "policy-refusal",
    reason: detail.startsWith("G6:") ? detail : `G6: slow merge: ${detail}`,
    ...extra,
  };
}

function criticalFailure(detail: string, extra?: Omit<MergeFailure, "kind" | "reason">): MergeFailure {
  return { kind: "critical-survivor", reason: `G6: nightly corpus critical failure: ${detail}`, ...extra };
}

function policyFailure(detail: string, extra?: Omit<MergeFailure, "kind" | "reason">): MergeFailure {
  return { kind: "policy-refusal", reason: detail.startsWith("G6:") ? detail : `G6: ${detail}`, ...extra };
}

function hasControlChar(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) as number;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function isValidPositiveInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

function isNonNegativeInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    return asObject(JSON.parse(raw));
  } catch {}
}

function versionMajor(raw: string): string | undefined {
  const match = /^v?(\d+)(?:\.|$)/u.exec(raw);
  return match?.[1];
}

function sameStringArray(left: unknown, right: readonly string[]): boolean {
  return Array.isArray(left) && left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function normalizeLegPlatform(leg: string): string {
  return leg === "darwin-arm64" ? "macos-arm64" : leg;
}

function inMutationScope(patterns: readonly string[], file: string): boolean {
  const positive = patterns.filter((pattern) => !pattern.startsWith("!"));
  const negative = patterns.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1));
  return matchesAny(positive, file) && !matchesAny(negative, file);
}

async function runGit(root: string, target: GitTarget, args: readonly string[]): Promise<string> {
  const result = await exec(["git", ...args], { cwd: root, env: target.env, maxBytes: MAX_GIT_BYTES }, target.host);
  if (result.error) throw new MergeToolError(`git ${args[0]}: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = result.stderr.trim() || `exit ${String(result.status)}`;
    throw new MergeToolError(`git ${args[0]}: ${detail}`);
  }
  return result.stdout;
}

function nearestExistingAncestor(anchor: string): string {
  if (lstatSync(anchor, { throwIfNoEntry: false }) !== undefined) return anchor;
  return nearestExistingAncestor(dirname(anchor));
}

function canonicalReceiptPath(requested: string): string {
  const stat = lstatSync(requested, { throwIfNoEntry: false });
  if (stat !== undefined && !stat.isFile()) throw new MergeToolError(RECEIPT_REFUSED);
  const anchor = nearestExistingAncestor(requested);
  return resolve(realpathSync(anchor), relative(anchor, requested));
}

function insideRelative(base: string, absolute: string): string | undefined {
  const rel = relative(base, absolute);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return rel;
}

async function resolveReceiptPath(root: string, input: string, target: GitTarget): Promise<string> {
  const canonical = canonicalReceiptPath(resolve(root, input));
  const meta = (await runGit(root, target, ["rev-parse", "--absolute-git-dir", "--git-common-dir", "--show-toplevel"]))
    .trim()
    .split("\n");
  const [gitDirRaw, commonRaw, projectRaw] = meta;
  if (!gitDirRaw || !commonRaw || !projectRaw) {
    throw new MergeToolError("cannot resolve repository paths for receipt");
  }
  const project = realpathSync(projectRaw);
  const gitDir = realpathSync(gitDirRaw);
  const common = realpathSync(resolve(root, commonRaw));
  const projectRel = insideRelative(project, canonical);
  const gitRel = insideRelative(gitDir, canonical);
  const commonRel = insideRelative(common, canonical);
  const projectReceipt = PROJECT_RECEIPT_RE.test(projectRel ?? "");
  const gitReceipt = GIT_RECEIPT_RE.test(gitRel ?? "");
  if ((commonRel !== undefined && !gitReceipt) || (!gitReceipt && !projectReceipt)) {
    throw new MergeToolError(RECEIPT_REFUSED);
  }
  if (projectRel !== undefined) {
    let trackedRaw: string;
    try {
      trackedRaw = await runGit(root, target, ["ls-files", "-z"]);
    } catch {
      throw new MergeToolError(RECEIPT_REFUSED);
    }
    const tracked = new Set(trackedRaw.split("\0"));
    if (tracked.has(projectRel)) throw new MergeToolError(RECEIPT_REFUSED);
  }
  return canonical;
}

type ShardDirectoryOptions = { failure?: DetailFailure; strictSlowNames?: boolean };

function loadShardDirectory(
  root: string,
  shardsInput: string,
  expectedShards: number,
  options?: ShardDirectoryOptions,
): { ok: true; files: RawShardFile[] } | { ok: false; failure: MergeFailure } {
  const fail = options?.failure ?? incomplete;
  const dir = resolve(root, shardsInput);
  let dirStat: ReturnType<typeof lstatSync>;
  try {
    dirStat = lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: false, failure: fail(`shard directory missing: ${shardsInput}`) };
    }
    throw new MergeToolError(`cannot inspect shards directory ${shardsInput}: ${(error as Error).message}`);
  }
  if (dirStat.isSymbolicLink()) throw new MergeToolError(`shards path is a symlink: ${shardsInput}`);
  if (!dirStat.isDirectory()) throw new MergeToolError(`shards path is not a directory: ${shardsInput}`);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    throw new MergeToolError(`cannot read shards directory ${shardsInput}: ${(error as Error).message}`);
  }
  const sortedEntries = [...entries].sort();
  const receiptSchema = readSchema("receipt");
  const byIndex = new Map<number, RawShardFile>();
  for (const name of sortedEntries) {
    const full = join(dir, name);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(full);
    } catch (error) {
      throw new MergeToolError(`cannot inspect shard entry ${name}: ${(error as Error).message}`);
    }
    if (stat.isSymbolicLink()) {
      return { ok: false, failure: fail(`symlink ${name} is refused`) };
    }
    if (stat.isDirectory()) {
      return { ok: false, failure: fail(`unexpected subdirectory ${name} in flat shard directory`) };
    }
    if (!stat.isFile()) {
      return { ok: false, failure: fail(`unexpected non-regular entry ${name} in shard directory`) };
    }
    if (stat.size > MAX_SHARD_RECEIPT_BYTES) {
      return {
        ok: false,
        failure: fail(
          `oversized shard receipt ${name} (${String(stat.size)} > ${String(MAX_SHARD_RECEIPT_BYTES)} bytes)`,
        ),
      };
    }
    let expectedFileIndex: number | undefined;
    if (options?.strictSlowNames === true) {
      const match = /^g6-slow-shard-(0|[1-9]\d*)\.json$/u.exec(name);
      if (!match) {
        return { ok: false, failure: fail(`unexpected extra file ${name} in slow shard directory`) };
      }
      expectedFileIndex = Number(match[1]);
      if (!Number.isSafeInteger(expectedFileIndex) || expectedFileIndex >= expectedShards) {
        return {
          ok: false,
          failure: fail(
            `extra shard file ${name} with shard index ${String(expectedFileIndex)} (expected 0..${String(expectedShards - 1)})`,
          ),
        };
      }
    }
    let raw: string;
    try {
      raw = readFileSync(full, "utf8");
    } catch (error) {
      throw new MergeToolError(`cannot read shard receipt ${name}: ${(error as Error).message}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, failure: fail(`malformed JSON or non-JSON shard file ${name}`) };
    }
    const receipt = asObject(parsed);
    if (!receipt) {
      return { ok: false, failure: fail(`invalid shard receipt ${name}: root must be a JSON object`) };
    }
    const errors = validateSchema(receipt, receiptSchema);
    if (errors.length) {
      return {
        ok: false,
        failure: fail(
          `invalid shard receipt ${name}: ${errors.map((error) => `${error.pointer} ${error.message}`).join("; ")}`,
        ),
      };
    }
    const shard = asObject(asObject(receipt.quality)?.shard);
    if (!shard) {
      return { ok: false, failure: fail(`shard file ${name} missing shard report quality.shard`) };
    }
    const rawIndex = shard.shardIndex;
    if (!isNonNegativeInt(rawIndex)) {
      return { ok: false, failure: fail(`invalid shard index in ${name}`) };
    }
    if (rawIndex >= expectedShards) {
      return {
        ok: false,
        failure: fail(
          `extra shard file ${name} with shard index ${String(rawIndex)} (expected 0..${String(expectedShards - 1)})`,
        ),
      };
    }
    const duplicateOf = byIndex.get(rawIndex);
    if (duplicateOf) {
      return {
        ok: false,
        failure: fail(`duplicate shard index ${String(rawIndex)} in ${name} and ${duplicateOf.name}`),
      };
    }
    if (options?.strictSlowNames === true && expectedFileIndex !== undefined && rawIndex !== expectedFileIndex) {
      return {
        ok: false,
        failure: fail(
          `slow shard file ${name} shardIndex ${String(rawIndex)} does not match filename index ${String(expectedFileIndex)}`,
        ),
      };
    }
    byIndex.set(rawIndex, { name, index: rawIndex, receipt });
  }
  const missing = Array.from({ length: expectedShards }, (_, index) => index).filter((index) => !byIndex.has(index));
  if (missing.length > 0) {
    return {
      ok: false,
      failure: fail(
        `missing shard${missing.length === 1 ? "" : "s"} ${missing.join(", ")} of ${String(expectedShards)}`,
      ),
    };
  }
  return { ok: true, files: [...byIndex.values()].sort((left, right) => left.index - right.index) };
}

function extractIdentities(
  files: readonly RawShardFile[],
): { ok: true; identity: MergeIdentity; runId: number } | { ok: false; failure: MergeFailure } {
  const parsed: ParsedShardIdentity[] = [];
  for (const file of files) {
    const receipt = file.receipt;
    const index = file.index;
    const identity: Partial<MergeIdentity> = {};
    for (const key of ["baseSha", "headSha", "testedMergeSha", "evaluatedSha"] as const) {
      const raw = receipt[key];
      if (raw === undefined) {
        return { ok: false, failure: incomplete(`shard ${String(index)} missing ${key}`) };
      }
      identity[key] = raw as string;
    }
    if (identity.evaluatedSha !== identity.testedMergeSha) {
      return {
        ok: false,
        failure: incomplete(
          `shard ${String(index)} evaluatedSha ${String(identity.evaluatedSha)} does not equal testedMergeSha ${String(identity.testedMergeSha)}`,
        ),
      };
    }
    const execId = asObject(receipt.executionIdentity);
    if (!execId) {
      return { ok: false, failure: incomplete(`shard ${String(index)} missing executionIdentity`) };
    }
    if (execId.runId === undefined) {
      return { ok: false, failure: incomplete(`shard ${String(index)} missing executionIdentity.runId`) };
    }
    if (!isValidPositiveInt(execId.runId)) {
      return { ok: false, failure: incomplete(`shard ${String(index)} invalid executionIdentity.runId`) };
    }
    const branch = nonEmptyText(receipt.branch) ?? "";
    parsed.push({
      file,
      identity: { ...(identity as MergeIdentity), branch },
      runId: execId.runId,
    });
  }
  const [first, ...rest] = parsed as [ParsedShardIdentity, ...ParsedShardIdentity[]];
  for (const item of rest) {
    for (const key of ["baseSha", "headSha", "testedMergeSha", "evaluatedSha"] as const) {
      if (item.identity[key] !== first.identity[key]) {
        return {
          ok: false,
          failure: incomplete(
            `shard ${String(item.file.index)} ${key} ${item.identity[key]} disagrees with shard 0 ${first.identity[key]}`,
          ),
        };
      }
    }
    if (item.runId !== first.runId) {
      return {
        ok: false,
        failure: incomplete(
          `shard ${String(item.file.index)} executionIdentity.runId ${String(item.runId)} disagrees with shard 0 ${String(first.runId)}`,
        ),
      };
    }
  }
  return { ok: true, identity: first.identity, runId: first.runId };
}

async function readEvaluatedText(
  root: string,
  evaluatedSha: string,
  path: string,
  treeSizes: ReadonlyMap<string, number>,
  target: GitTarget,
): Promise<string | undefined> {
  if (!treeSizes.has(path)) return undefined;
  const blob = await showBlob(root, evaluatedSha, path, target);
  if (blob === undefined) throw new MergeToolError(`cannot read ${path} at ${evaluatedSha}`);
  return blob;
}

function parseCriticalSpecs(raw: unknown): { ok: true; specs: CriticalSpec[] } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, specs: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: "quality.mutation.critical must be an array" };
  const specs: CriticalSpec[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const obj = asObject(entry);
    const id = nonEmptyText(obj?.id);
    const module = nonEmptyText(obj?.module);
    const testCase = nonEmptyText(obj?.case);
    const runner = nonEmptyText(obj?.runner);
    if (!obj || !id || !module || !testCase || (runner !== "vitest" && runner !== "node-test")) {
      return { ok: false, reason: "quality.mutation.critical contains an invalid critical case" };
    }
    if (seen.has(id)) return { ok: false, reason: `duplicate critical case id ${id}` };
    seen.add(id);
    specs.push({ id, module, case: testCase, runner });
  }
  return { ok: true, specs };
}

function acceptedPlatformAsset(
  container: unknown,
  platform: string,
  version?: string,
): Record<string, unknown> | undefined {
  const tool = asObject(container);
  const asset = asObject(tool?.[platform]);
  if (!tool || !asset) return undefined;
  if (version !== undefined && nonEmptyText(tool.version) !== version) return undefined;
  const status = tool.status === "candidate" ? "candidate" : (asset.status ?? tool.status);
  const approval = nonEmptyText(asset.approval) ?? nonEmptyText(tool.approval);
  return status === "accepted" && approval !== undefined ? asset : undefined;
}

function compiledPolicyFor(
  assets: Record<string, unknown>,
  platform: string,
  denoVersion: string,
): CompiledRuntimePin | undefined {
  const denortAsset = acceptedPlatformAsset(assets.denort, platform, denoVersion);
  const supermanAsset = acceptedPlatformAsset(assets.superman, platform);
  const hashes = [denortAsset?.binarySha256, supermanAsset?.binarySha256, supermanAsset?.buildRecipeSha256].map(
    (value) => nonEmptyText(value),
  );
  if (hashes.some((value) => !SHA256_RE.test(value ?? ""))) return undefined;
  return {
    denortSha256: hashes[0] as string,
    artifactSha256: hashes[1] as string,
    buildRecipeSha256: hashes[2] as string,
  };
}

function parseRuntimePolicy(
  assets: Record<string, unknown>,
  nodePin: string | undefined,
): { ok: true; policy: ShardRuntimePolicy } | { ok: false; reason: string } {
  const denoObj = asObject(assets.deno);
  const denoVersion = nonEmptyText(denoObj?.version);
  if (!denoObj || !denoVersion) return { ok: false, reason: `invalid ${TOOL_ASSETS_PATH} deno version` };
  if (!nodePin) return { ok: false, reason: `${DECLARED_SCOPE_PATH}: tools.node pin is required for runtime identity` };
  const nodeMajor = versionMajor(nodePin);
  if (!nodeMajor)
    return { ok: false, reason: `${DECLARED_SCOPE_PATH}: tools.node pin is invalid for runtime identity` };
  const rawDigests = denoObj.digests;
  if (!Array.isArray(rawDigests) || rawDigests.length === 0) {
    return { ok: false, reason: `invalid ${TOOL_ASSETS_PATH} deno.digests` };
  }
  const digests: RuntimeDigestPin[] = [];
  for (const rawDigest of rawDigests) {
    const item = asObject(rawDigest);
    const name = nonEmptyText(item?.name);
    const sha256 = nonEmptyText(item?.sha256);
    if (!name || !sha256 || !SHA256_RE.test(sha256)) {
      return { ok: false, reason: `invalid ${TOOL_ASSETS_PATH} deno.digests entry` };
    }
    digests.push({ name, sha256 });
  }
  const platforms: Record<string, PlatformRuntimePin> = {};
  for (const platform of ASSET_PLATFORMS) {
    const asset = acceptedPlatformAsset(denoObj, platform, denoVersion);
    if (!asset) continue;
    const binarySha256 = nonEmptyText(asset.binarySha256);
    if (!binarySha256 || !SHA256_RE.test(binarySha256)) {
      return { ok: false, reason: `invalid ${TOOL_ASSETS_PATH} deno ${platform} binarySha256` };
    }
    const compiled = compiledPolicyFor(assets, platform, denoVersion);
    platforms[platform] = compiled ? { binarySha256, compiled } : { binarySha256 };
  }
  return {
    ok: true,
    policy: {
      denoVersion,
      entrypoint: nonEmptyText(denoObj.entrypoint) ?? "src/main.ts",
      nodeMajor,
      digests,
      platforms,
    },
  };
}

function parseDenoLockPin(doc: Record<string, unknown>): string | undefined {
  return nonEmptyText(asObject(doc.tools)?.deno);
}

async function loadPolicy(
  root: string,
  identity: MergeIdentity,
  treeSizes: ReadonlyMap<string, number>,
  target: GitTarget,
): Promise<{ ok: true; policy: MergePolicy; scope: string[] } | { ok: false; failure: MergeFailure }> {
  const failPolicy = (detail: string) => ({
    ok: false as const,
    failure: policyFailure(detail, { identities: identity }),
  });
  const bootstrapText = await readEvaluatedText(root, identity.evaluatedSha, DECLARED_SCOPE_PATH, treeSizes, target);
  if (bootstrapText === undefined) return failPolicy(`${DECLARED_SCOPE_PATH} is missing`);
  const bootstrap = parseJsonObject(bootstrapText);
  if (!bootstrap) return failPolicy(`malformed ${DECLARED_SCOPE_PATH}`);
  const toolsObj = asObject(bootstrap.tools);
  if (!toolsObj) return failPolicy(`${DECLARED_SCOPE_PATH}: tools must be an object`);
  const pins: Record<string, string> = {};
  for (const [name, rawValue] of Object.entries(toolsObj)) {
    const value = nonEmptyText(rawValue);
    if (!name || !value) return failPolicy(`${DECLARED_SCOPE_PATH}: invalid tool pin for ${name}`);
    pins[name] = value;
  }
  const mutation = asObject(asObject(bootstrap.quality)?.mutation);
  const rawScope = mutation?.scope;
  let scopePatterns: string[];
  if (rawScope === undefined) {
    scopePatterns = [...DEFAULT_SCOPE];
  } else if (
    Array.isArray(rawScope) &&
    rawScope.length > 0 &&
    rawScope.every((entry): entry is string => typeof entry === "string" && entry.length > 0)
  ) {
    scopePatterns = [...rawScope];
  } else {
    return failPolicy(`${DECLARED_SCOPE_PATH}: quality.mutation.scope must be a non-empty string array`);
  }
  if (!scopePatterns.some((pattern) => !pattern.startsWith("!"))) {
    return failPolicy(`${DECLARED_SCOPE_PATH}: quality.mutation.scope must include a positive pattern`);
  }
  const criticalParsed = parseCriticalSpecs(mutation?.critical);
  if (!criticalParsed.ok) return failPolicy(`${DECLARED_SCOPE_PATH}: ${criticalParsed.reason}`);

  const profilesText = await readEvaluatedText(root, identity.evaluatedSha, PROFILES_PATH, treeSizes, target);
  if (profilesText === undefined) return failPolicy(`${PROFILES_PATH} is missing`);
  const profilesDoc = parseJsonObject(profilesText);
  if (!profilesDoc) return failPolicy(`malformed ${PROFILES_PATH}`);
  const profiles = parseExecutionProfiles(profilesDoc);
  if (!profiles || profiles.length === 0) return failPolicy(`invalid ${PROFILES_PATH}`);
  if (new Set(profiles.map((profile) => profile.id)).size !== profiles.length) {
    return failPolicy(`${PROFILES_PATH} contains duplicate profile ids`);
  }

  const assetsText = await readEvaluatedText(root, identity.evaluatedSha, TOOL_ASSETS_PATH, treeSizes, target);
  if (assetsText === undefined) return failPolicy(`${TOOL_ASSETS_PATH} is missing`);
  const assets = parseJsonObject(assetsText);
  if (!assets) return failPolicy(`malformed ${TOOL_ASSETS_PATH}`);
  const runtimeParsed = parseRuntimePolicy(assets, pins.node);
  if (!runtimeParsed.ok) return failPolicy(runtimeParsed.reason);

  if (treeSizes.has(LOCK_PATH)) {
    const lockText = (await readEvaluatedText(root, identity.evaluatedSha, LOCK_PATH, treeSizes, target)) as string;
    const lockDoc = parseJsonObject(lockText);
    if (!lockDoc) return failPolicy(`malformed ${LOCK_PATH}`);
    const lockDeno = parseDenoLockPin(lockDoc);
    if (lockDeno !== undefined && lockDeno !== runtimeParsed.policy.denoVersion) {
      return failPolicy(`deno pin disagrees between ${TOOL_ASSETS_PATH} and ${LOCK_PATH}`);
    }
  }

  const ratchetText = await readEvaluatedText(root, identity.evaluatedSha, RATCHET_PATH, treeSizes, target);
  if (ratchetText === undefined) {
    return failPolicy(`${RATCHET_PATH} is missing; product mutation baseline is uninitialized`);
  }
  const ratchetParsed = readProductRatchetFloor(ratchetText);
  if (!ratchetParsed.ok) return failPolicy(ratchetParsed.reason);

  let temporalFiles: string[] = [];
  if (treeSizes.has(DISPOSITIONS_PATH)) {
    const dispText = (await readEvaluatedText(
      root,
      identity.evaluatedSha,
      DISPOSITIONS_PATH,
      treeSizes,
      target,
    )) as string;
    const doc = parseJsonObject(dispText);
    if (!doc) return failPolicy(`malformed ${DISPOSITIONS_PATH}`);
    if (doc.dispositions !== undefined && !Array.isArray(doc.dispositions)) {
      return failPolicy(`${DISPOSITIONS_PATH}: dispositions must be an array`);
    }
    const list = (doc.dispositions as unknown[] | undefined) ?? [];
    temporalFiles = list
      .map((entry) => asObject(entry))
      .filter((entry): entry is Record<string, unknown> => entry !== undefined && entry.kind === "temporal")
      .map((entry) => nonEmptyText(entry.file) ?? "");
  }

  const scope = [...treeSizes.keys()].filter((file) => inMutationScope(scopePatterns, file)).sort();
  return {
    ok: true,
    policy: {
      scopePatterns,
      pins,
      critical: criticalParsed.specs,
      profiles,
      runtime: runtimeParsed.policy,
      temporalFiles,
      ratchetFloor: ratchetParsed.floor,
    },
    scope,
  };
}

function readProductRatchetFloor(raw: string): { ok: true; floor: number } | { ok: false; reason: string } {
  const parsed = readQualityRecord(raw);
  if (!parsed.ok) return { ok: false, reason: `malformed ${RATCHET_PATH}: ${parsed.errors.join("; ")}` };
  if ("profiles" in parsed.record) {
    const profiles = parsed.record.profiles as Record<string, QualityProfileRecord | undefined>;
    if (profiles.product && profiles.product.engine !== STRYKER_ENGINE_NAME) {
      return { ok: false, reason: `malformed ${RATCHET_PATH}: unscoped "product" profile must use engine "stryker"` };
    }
    const looked = lookupEngineQualityProfile(parsed.record, "product", STRYKER_ENGINE_NAME);
    if (looked.status !== "present") {
      return { ok: false, reason: `${RATCHET_PATH}: product mutation baseline is uninitialized` };
    }
    return { ok: true, floor: looked.profile.mutationScore };
  }
  return { ok: true, floor: parsed.record.mutationScore };
}

function parseCounts(
  shard: Record<string, unknown>,
  index: number,
  fail: DetailFailure = incomplete,
): { ok: true; counts: ShardCounts } | { ok: false; failure: MergeFailure } {
  const raw = asObject(shard.counts);
  if (!raw) return { ok: false, failure: fail(`shard ${String(index)} missing shard report counts`) };
  const counts = {} as ShardCounts;
  for (const key of COUNT_KEYS) {
    const value = raw[key];
    if (!isNonNegativeInt(value)) {
      return {
        ok: false,
        failure: fail(`shard ${String(index)} count ${key} must be a non-negative integer`),
      };
    }
    counts[key] = value;
  }
  for (const key of INVALIDATING_KEYS) {
    if (counts[key] > 0) {
      return {
        ok: false,
        failure: fail(`shard ${String(index)} invalidating outcome ${key}=${String(counts[key])}`),
      };
    }
  }
  const activeTotal = counts.Killed + counts.Survived + counts.NoCoverage + counts.Timeout;
  if (!Number.isSafeInteger(activeTotal) || activeTotal !== counts.totalMutants) {
    return { ok: false, failure: fail(`shard ${String(index)} counts do not sum to totalMutants`) };
  }
  return { ok: true, counts };
}

function validateStringList(
  raw: unknown,
  label: string,
  index: number,
  fail: DetailFailure = incomplete,
): { ok: true; list: string[] } | { ok: false; failure: MergeFailure } {
  if (!Array.isArray(raw) || !raw.every((entry): entry is string => typeof entry === "string" && entry.length > 0)) {
    return { ok: false, failure: fail(`shard ${String(index)} ${label} must be a string array`) };
  }
  if (!raw.every((entry, position) => position === 0 || (raw[position - 1] as string) < entry)) {
    return { ok: false, failure: fail(`shard ${String(index)} ${label} must be sorted and unique`) };
  }
  return { ok: true, list: [...raw] };
}

function validateShardCountsAndScore(
  qualityShard: Record<string, unknown>,
  index: number,
  ownedLength: number,
  fail: DetailFailure = incomplete,
): { ok: true; counts: ShardCounts; mutationScore: number } | { ok: false; failure: MergeFailure } {
  const parsedCounts = parseCounts(qualityShard, index, fail);
  if (!parsedCounts.ok) return parsedCounts;
  const counts = parsedCounts.counts;
  if (ownedLength > 0 && counts.totalMutants + counts.excluded === 0) {
    return {
      ok: false,
      failure: fail(`shard ${String(index)} truncated shard report: non-empty ownedFiles with zero mutants`),
    };
  }
  if (ownedLength === 0 && counts.totalMutants !== 0) {
    return {
      ok: false,
      failure: fail(`shard ${String(index)} invalid shard counts: empty ownedFiles with mutants`),
    };
  }
  const mutationScore = counts.totalMutants > 0 ? (100 * counts.Killed) / counts.totalMutants : 100;
  if (
    !Number.isFinite(qualityShard.mutationScore) ||
    Math.abs((qualityShard.mutationScore as number) - mutationScore) > 1e-9
  ) {
    return {
      ok: false,
      failure: fail(`shard ${String(index)} shard mutationScore disagrees with shard counts`),
    };
  }
  return { ok: true, counts, mutationScore };
}

function validateShardDeadlines(
  qualityShard: Record<string, unknown>,
  index: number,
  fail: DetailFailure = incomplete,
): { ok: true } | { ok: false; failure: MergeFailure } {
  if (qualityShard.deadlineMs !== undefined) {
    if (
      !Number.isSafeInteger(qualityShard.deadlineMs) ||
      (qualityShard.deadlineMs as number) <= 0 ||
      (qualityShard.deadlineMs as number) >= SHARD_JOB_CAP_MS
    ) {
      return {
        ok: false,
        failure: fail(`shard ${String(index)} deadlineMs must be strictly below ${String(SHARD_JOB_CAP_MS)}`),
      };
    }
  }
  if (qualityShard.jobCapMs !== undefined && qualityShard.jobCapMs !== SHARD_JOB_CAP_MS) {
    return {
      ok: false,
      failure: fail(`shard ${String(index)} jobCapMs must equal ${String(SHARD_JOB_CAP_MS)}`),
    };
  }
  if (qualityShard.dryRunSkipped !== undefined && qualityShard.dryRunSkipped !== true) {
    return { ok: false, failure: fail(`shard ${String(index)} must skip the redundant dry run`) };
  }
  if (qualityShard.ownedBytes !== undefined) {
    if (!Number.isSafeInteger(qualityShard.ownedBytes) || (qualityShard.ownedBytes as number) < 0) {
      return { ok: false, failure: fail(`shard ${String(index)} invalid ownedBytes`) };
    }
  }
  return { ok: true };
}

function validateG6Agreement(
  g6Result: Record<string, unknown>,
  counts: ShardCounts,
  expectedScore: number,
  notMeasured: readonly string[],
  index: number,
  fail: DetailFailure = incomplete,
): { ok: true } | { ok: false; failure: MergeFailure } {
  if (g6Result.rawCounts !== undefined) {
    const rawCounts = asObject(g6Result.rawCounts) as Record<string, unknown>;
    if (COUNT_KEYS.some((key) => rawCounts[key] !== counts[key])) {
      return { ok: false, failure: fail(`shard ${String(index)} G6 rawCounts disagree with quality.shard counts`) };
    }
  }
  if (g6Result.score !== undefined) {
    if (!Number.isFinite(g6Result.score) || Math.abs((g6Result.score as number) - expectedScore) > 1e-9) {
      return { ok: false, failure: fail(`shard ${String(index)} G6 score disagrees with shard mutationScore`) };
    }
  }
  if (g6Result.notMeasured !== undefined && !sameStringArray(g6Result.notMeasured, notMeasured)) {
    return {
      ok: false,
      failure: fail(`shard ${String(index)} G6 notMeasured disagrees with quality.shard.notMeasured`),
    };
  }
  return { ok: true };
}

function validateShardToolPins(
  tools: Record<string, unknown>,
  policy: MergePolicy,
  options: { includeTrivy: boolean; label: string; failure: DetailFailure },
): { ok: true } | { ok: false; failure: MergeFailure } {
  const { includeTrivy, label, failure: fail } = options;
  for (const [toolName, pinned] of Object.entries(policy.pins)) {
    if (toolName === "trivy" && !includeTrivy) continue;
    const observed = nonEmptyText(tools[toolName]);
    if (!observed) {
      return { ok: false, failure: fail(`${label} missing pinned tool ${toolName}`) };
    }
    if (toolName === "node") {
      if (versionMajor(observed) !== versionMajor(policy.pins.node as string)) {
        return {
          ok: false,
          failure: fail(
            `${label} tool node version ${observed} disagrees with pinned major ${String(policy.pins.node)}`,
          ),
        };
      }
    } else if (observed !== pinned) {
      return {
        ok: false,
        failure: fail(`${label} tool ${toolName} version ${observed} disagrees with pinned ${pinned}`),
      };
    }
  }
  if (nonEmptyText(tools.stryker) === undefined) {
    return { ok: false, failure: fail(`${label} missing stryker tool identity`) };
  }
  return { ok: true };
}

function validateShardBasic(
  file: RawShardFile,
  expectedShards: number,
  policy: MergePolicy,
): { ok: true; shard: ValidatedShard } | { ok: false; failure: MergeFailure } {
  const receipt = file.receipt;
  const index = file.index;
  if (receipt.kind !== "gate.nightly" || receipt.stage !== "nightly") {
    return {
      ok: false,
      failure: incomplete(`shard ${String(index)} must be a gate.nightly nightly shard receipt`),
    };
  }
  if (receipt.satisfiesFullBar !== false) {
    return { ok: false, failure: incomplete(`shard ${String(index)} must record satisfiesFullBar false`) };
  }
  const results = receipt.results as Record<string, unknown>[];
  if (receipt.verdict !== "pass") {
    const firstFail = results.find((entry) => entry.status === "fail" || entry.status === "deferred");
    const detail = nonEmptyText(firstFail?.reason) ?? String(receipt.verdict);
    return {
      ok: false,
      failure:
        firstFail?.kind === "critical-survivor"
          ? criticalFailure(`shard ${String(index)} failed: ${detail}`)
          : incomplete(`shard ${String(index)} failed: ${detail}`),
    };
  }
  if (receipt.exitCode !== undefined && receipt.exitCode !== 0) {
    return { ok: false, failure: incomplete(`shard ${String(index)} failed: exitCode ${String(receipt.exitCode)}`) };
  }
  const failedResult = firstFailedResult(results, `shard ${String(index)}`, incomplete, criticalFailure);
  if (failedResult) return { ok: false, failure: failedResult };
  const g6Result = results.find((entry) => entry.gate === "G6" && entry.status === "pass");
  if (!g6Result) {
    return { ok: false, failure: incomplete(`shard ${String(index)} missing a passing G6 result`) };
  }

  const rawIntegrity = receipt.inputIntegrity;
  if (rawIntegrity === undefined) {
    return {
      ok: false,
      failure: incomplete(`shard ${String(index)} inputIntegrity is missing`, {
        inputIntegrity: { status: "fail", scope: "whole-tree", reason: "shard inputIntegrity is missing" },
      }),
    };
  }
  const integrity = asObject(rawIntegrity) as Record<string, unknown>;
  if (integrity.status !== "pass") {
    const reason = nonEmptyText(integrity.reason) ?? "input integrity failed";
    return {
      ok: false,
      failure: incomplete(`shard ${String(index)} inputIntegrity failed: ${reason}`, {
        inputIntegrity: { status: "fail", scope: "whole-tree", reason },
      }),
    };
  }
  if (integrity.scope !== "whole-tree") {
    return {
      ok: false,
      failure: incomplete(`shard ${String(index)} inputIntegrity.scope must be whole-tree`),
    };
  }

  const tools = asObject(receipt.tools);
  if (!tools) return { ok: false, failure: incomplete(`shard ${String(index)} missing tools identity`) };
  const toolPins = validateShardToolPins(tools, policy, {
    includeTrivy: results.some((entry) => entry.gate === "G11" && entry.status === "pass"),
    label: `shard ${String(index)}`,
    failure: incomplete,
  });
  if (!toolPins.ok) return toolPins;

  const executionIdentity = asObject(receipt.executionIdentity) as Record<string, unknown>;
  const runtimeIdentity = asObject(receipt.runtimeIdentity);
  if (!runtimeIdentity) return { ok: false, failure: incomplete(`shard ${String(index)} missing runtimeIdentity`) };

  const qualityShard = asObject(asObject(receipt.quality)?.shard) as Record<string, unknown>;
  if (qualityShard.algorithm !== MUTATION_SHARD_ALGORITHM) {
    return {
      ok: false,
      failure: incomplete(`shard ${String(index)} quality.shard.algorithm must be ${MUTATION_SHARD_ALGORITHM}`),
    };
  }
  if (qualityShard.shardCount !== expectedShards) {
    return {
      ok: false,
      failure: incomplete(
        `shard ${String(index)} shardCount ${String(qualityShard.shardCount)} disagrees with expected ${String(expectedShards)}`,
      ),
    };
  }
  const owned = validateStringList(qualityShard.ownedFiles, "quality.shard.ownedFiles", index);
  if (!owned.ok) return owned;
  const notMeasured = validateStringList(qualityShard.notMeasured, "quality.shard.notMeasured", index);
  if (!notMeasured.ok) return notMeasured;
  const countsCheck = validateShardCountsAndScore(qualityShard, index, owned.list.length);
  if (!countsCheck.ok) return countsCheck;
  const counts = countsCheck.counts;
  const expectedScore = countsCheck.mutationScore;
  const boundsCheck = validateShardDeadlines(qualityShard, index);
  if (!boundsCheck.ok) return boundsCheck;
  const agreement = validateG6Agreement(g6Result, counts, expectedScore, notMeasured.list, index);
  if (!agreement.ok) return agreement;

  return {
    ok: true,
    shard: {
      index,
      receipt,
      qualityShard,
      counts,
      ownedFiles: owned.list,
      notMeasured: notMeasured.list,
      mutationScore: expectedScore,
      results,
      g6Result,
      tools,
      executionIdentity,
      runtimeIdentity,
    },
  };
}

function sourcePathOf(moduleRef: string): string | undefined {
  if (!moduleRef.includes(":")) return moduleRef;
  if (!moduleRef.startsWith("file://")) return undefined;
  try {
    return decodeURIComponent(new URL(moduleRef).pathname);
  } catch {}
}

type RuntimeEvidenceCarrier = { index: number; runtimeIdentity: Record<string, unknown> };
type MessageOptions = { label?: string; failure?: DetailFailure };

function validateRuntimeEvidence(
  shard: RuntimeEvidenceCarrier,
  policy: MergePolicy,
  expectedLeg: string,
  evaluatedSha: string,
  options?: MessageOptions,
): { ok: true } | { ok: false; failure: MergeFailure } {
  const label = options?.label ?? `shard ${String(shard.index)}`;
  const fail = options?.failure ?? incomplete;
  const deny = (detail: string) => ({
    ok: false as const,
    failure: fail(`${label} runtimeIdentity ${detail}`),
  });
  const runtime = shard.runtimeIdentity;
  if (runtime.host !== "deno") {
    return deny(`host ${String(runtime.host)} must be deno`);
  }
  const runtimePolicy = policy.runtime;
  const version = nonEmptyText(runtime.version);
  const denoVersion = nonEmptyText(runtime.denoVersion);
  if (!version || !denoVersion) return deny("version and denoVersion are required");
  if (version !== denoVersion) return deny(`denoVersion ${denoVersion} disagrees with version ${version}`);
  if (version !== runtimePolicy.denoVersion) {
    return deny(`deno version ${version} disagrees with pinned ${runtimePolicy.denoVersion}`);
  }
  if (runtime.channel !== "stable") return deny(`channel ${String(runtime.channel)} must be stable`);
  const form = runtime.form;
  if (form !== "source" && form !== "compiled") return deny(`form ${String(form)} is invalid`);
  if (typeof runtime.standalone !== "boolean") return deny("standalone is required");
  if (form === "source" && runtime.standalone !== false) return deny("source form requires standalone false");
  if (form === "compiled" && runtime.standalone !== true) return deny("compiled form requires standalone true");

  if (runtime.source === "candidate-assertion" || runtime.candidateOnly === true || runtime.labelOnly === true) {
    return deny("candidate-only or label-only runtime assertion is refused");
  }
  if (
    runtime.historicalNodeEvidence === true ||
    runtime.boundedFixture === "SUP-005" ||
    runtime.evidenceKind === "historical-node" ||
    runtime.evidenceKind === "sup-005-bounded-fixture"
  ) {
    return deny("historical Node or bounded fixture evidence is refused");
  }
  if (runtime.verifiedBy === "process.versions.node" || runtime.verifiedBy === "node-compat-label") {
    return deny("Node-compatible labels cannot establish deno runtime identity");
  }
  if (runtime.grantClaims !== undefined) {
    if (!Array.isArray(runtime.grantClaims) || !runtime.grantClaims.every((claim) => typeof claim === "string")) {
      return deny("grantClaims must be a string array");
    }
    if ((runtime.grantClaims as string[]).some((claim) => FORBIDDEN_GRANT_CLAIMS.has(claim))) {
      return deny("grantClaims cannot assert sandbox, credential separation, or exact-head approval");
    }
  }
  if (
    runtime.claimsSandbox === true ||
    runtime.claimsCredentialSeparation === true ||
    runtime.claimsExactHeadApproval === true
  ) {
    return deny("runtime claims cannot assert sandbox, credential separation, or exact-head approval");
  }
  if (runtime.allowAll === true || runtime.promptEnabled === true) {
    return deny("blanket allow-all or interactive permission prompts are refused");
  }
  const flags = runtime.launchFlags;
  if (!Array.isArray(flags) || !flags.every((flag) => typeof flag === "string" && flag.trim().length > 0)) {
    return deny("launchFlags must be a non-empty string array");
  }
  if (flags.includes(ALLOW_ALL_FLAG) || flags.includes(ALLOW_ALL_SHORT_FLAG)) {
    return deny("launchFlags grants allow-all");
  }
  if (!flags.includes("--no-prompt")) return deny("launchFlags requires --no-prompt");

  const observedDigests = asObject(runtime.digests);
  if (!observedDigests) return deny("digests are required");
  for (const pin of runtimePolicy.digests) {
    if (observedDigests[pin.name] !== pin.sha256) {
      return deny(`digest ${pin.name} is missing or mismatched`);
    }
  }

  const platformPin = runtimePolicy.platforms[expectedLeg];
  if (!platformPin) return deny(`has no accepted pinned deno binary digest for ${expectedLeg}`);
  const executableSha256 = nonEmptyText(runtime.executableSha256) ?? "";
  if (!SHA256_RE.test(executableSha256)) {
    return deny("executableSha256 is required");
  }
  if (form === "source") {
    if (!nonEmptyText(runtime.v8) || !nonEmptyText(runtime.typescript)) {
      return deny("source form requires v8 and bundled typescript versions");
    }
    const mainModule = nonEmptyText(runtime.mainModule);
    const execPath = nonEmptyText(runtime.execPath);
    if (!mainModule || !execPath) return deny("source form requires mainModule and execPath");
    if (mainModule === execPath || mainModule === `file://${execPath}`) {
      return deny("source entrypoint cannot equal execPath");
    }
    const path = sourcePathOf(mainModule);
    if (!path || !SOURCE_EXTENSIONS.some((extension) => path.endsWith(extension))) {
      return deny(`source entrypoint ${mainModule} is not a source file`);
    }
    if (path !== runtimePolicy.entrypoint && !path.endsWith(`/${runtimePolicy.entrypoint}`)) {
      return deny(`source entrypoint ${mainModule} does not match ${runtimePolicy.entrypoint}`);
    }
    if (executableSha256 !== platformPin.binarySha256) {
      return deny(`executableSha256 does not match pinned ${expectedLeg} deno binary`);
    }
  } else {
    const compiled = platformPin.compiled;
    if (!compiled) return deny(`compiled form is not admitted by tool-assets for ${expectedLeg}`);
    const provenance = asObject(runtime.compiledProvenance);
    if (!provenance) return deny("compiled form is missing compiledProvenance");
    if (provenance.compilerVersion !== version) return deny("compiled compilerVersion disagrees with deno version");
    if (
      provenance.denortSha256 !== compiled.denortSha256 ||
      provenance.artifactSha256 !== compiled.artifactSha256 ||
      provenance.buildRecipeSha256 !== compiled.buildRecipeSha256
    ) {
      return deny("compiled provenance digests disagree with tool-assets");
    }
    if (provenance.measuredSourceSha !== evaluatedSha) {
      return deny("compiled measuredSourceSha disagrees with evaluatedSha");
    }
    if (provenance.nativeConformance !== "pass") return deny("compiled nativeConformance did not pass");
    if (executableSha256 !== compiled.artifactSha256) {
      return deny(`executableSha256 does not match pinned ${expectedLeg} compiled binary`);
    }
  }

  const nodeHost = asObject(runtime.nodeHost);
  if (!nodeHost) return deny("nodeHost evidence is required");
  const nodeVersion = nonEmptyText(nodeHost.version);
  if (!nodeVersion) return deny("nodeHost.version is required");
  if (versionMajor(nodeVersion) !== runtimePolicy.nodeMajor) {
    return deny(`nodeHost version ${nodeVersion} does not match pinned major ${runtimePolicy.nodeMajor}`);
  }
  if (nodeHost.nodeDenoGlobal !== "undefined" || nodeHost.shim === true || nodeHost.isDenoCompat === true) {
    return deny("nodeHost appears to be a deno shim, not real Node");
  }
  return { ok: true };
}

function validateShardProfiles(
  shard: Pick<ValidatedShard, "index" | "executionIdentity">,
  policy: MergePolicy,
  expectedLeg: string,
  options?: MessageOptions & { expectedStage?: "gate.nightly" | "gate.ci"; expectedJob?: string },
): { ok: true } | { ok: false; failure: MergeFailure } {
  const index = shard.index;
  const execId = shard.executionIdentity;
  const label = options?.label ?? `shard ${String(index)}`;
  const fail = options?.failure ?? incomplete;
  const expectedStage = options?.expectedStage ?? "gate.nightly";
  if (execId.stage !== expectedStage) {
    return { ok: false, failure: fail(`${label} executionIdentity.stage must be ${expectedStage}`) };
  }
  if (!isValidPositiveInt(execId.attempt)) {
    return { ok: false, failure: fail(`${label} missing or invalid executionIdentity.attempt`) };
  }
  for (const key of ["leg", "platform", "os", "arch", "artifactName", "workflow", "job", "runnerName"] as const) {
    if (nonEmptyText(execId[key]) === undefined) {
      return { ok: false, failure: fail(`${label} missing executionIdentity.${key}`) };
    }
  }
  if (options?.expectedJob !== undefined && execId.job !== options.expectedJob) {
    return {
      ok: false,
      failure: fail(`${label} executionIdentity.job ${String(execId.job)} must be ${options.expectedJob}`),
    };
  }
  if (execId.runnerEnvironment !== undefined && execId.runnerEnvironment !== "self-hosted") {
    return {
      ok: false,
      failure: fail(`${label} executionIdentity.runnerEnvironment must be self-hosted`),
    };
  }
  const access = asObject(execId.access);
  if (
    !access ||
    access.tokenPermission !== "read-only" ||
    access.persistedCredentials !== false ||
    access.privilegedSecrets !== false
  ) {
    return { ok: false, failure: fail(`${label} executionIdentity.access violates the read-only boundary`) };
  }
  const profileId = nonEmptyText(execId.profileId);
  const profileHash = nonEmptyText(execId.profileHash) ?? "";
  if (!profileId) {
    return { ok: false, failure: fail(`${label} missing executionIdentity.profileId`) };
  }
  if (!SHA256_RE.test(profileHash)) {
    return { ok: false, failure: fail(`${label} missing or invalid executionIdentity.profileHash`) };
  }
  const profile = policy.profiles.find((entry) => entry.id === profileId);
  if (!profile) {
    return { ok: false, failure: fail(`${label} unknown execution profile ${profileId}`) };
  }
  if (profile.profileHash !== profileHash) {
    return {
      ok: false,
      failure: fail(`${label} executionIdentity.profileHash disagrees with approved profile ${profileId}`),
    };
  }
  if (profile.available === false) {
    return { ok: false, failure: fail(`${label} execution profile ${profileId} is unavailable`) };
  }
  if (!profile.jobs.includes(execId.job as string)) {
    return {
      ok: false,
      failure: fail(`${label} execution profile ${profileId} does not serve job ${execId.job as string}`),
    };
  }
  if (execId.platform !== profile.platform || execId.os !== profile.os || execId.arch !== profile.arch) {
    return {
      ok: false,
      failure: fail(`${label} executionIdentity platform/os/arch disagrees with profile ${profileId}`),
    };
  }
  if (normalizeLegPlatform(execId.leg as string) !== normalizeLegPlatform(expectedLeg)) {
    return {
      ok: false,
      failure: fail(`${label} executionIdentity.leg ${execId.leg as string} disagrees with shard leg ${expectedLeg}`),
    };
  }
  if (normalizeLegPlatform(execId.leg as string) !== profile.platform) {
    return {
      ok: false,
      failure: fail(`${label} executionIdentity.leg disagrees with profile ${profileId} platform`),
    };
  }
  if (
    execId.trustProfile !== profile.trustProfile ||
    execId.environmentKind !== profile.environmentKind ||
    execId.runnerGroup !== profile.runnerGroup ||
    execId.runnerGroupId !== profile.runnerGroupId ||
    !sameStringArray(execId.runsOn, profile.runsOn)
  ) {
    return {
      ok: false,
      failure: fail(`${label} executionIdentity routing fields disagree with profile ${profileId}`),
    };
  }
  const runnerName = execId.runnerName as string;
  const approvedRunner = profile.approvedRunners.find((runner) => runner.name === runnerName);
  if (!approvedRunner || execId.runnerId !== approvedRunner.id) {
    return {
      ok: false,
      failure: fail(`${label} executionIdentity runner is not approved by profile ${profileId}`),
    };
  }
  if (profile.environmentKind === "existing-native") {
    const observed = asObject(execId.nativeInventory);
    const expected = profile.nativeInventory as Record<string, unknown>;
    if (
      !observed ||
      observed.recordedAt !== expected.recordedAt ||
      observed.host !== expected.host ||
      observed.runnerVersion !== expected.runnerVersion
    ) {
      return {
        ok: false,
        failure: fail(`${label} nativeInventory disagrees with profile ${profileId}`),
      };
    }
    if (execId.imageDigest !== undefined) {
      return {
        ok: false,
        failure: fail(`${label} existing-native profile cannot claim imageDigest`),
      };
    }
  } else if (execId.imageDigest !== profile.imageDigest || execId.imageProvenance !== profile.imageProvenance) {
    return {
      ok: false,
      failure: fail(`${label} image identity disagrees with profile ${profileId}`),
    };
  }
  return { ok: true };
}

function validateCriticalEvidence(params: {
  label: string;
  cases: unknown;
  ids: unknown;
  requireIds: boolean;
  policy: MergePolicy;
  identity: MergeIdentity;
  fail: (detail: string, extra?: Omit<MergeFailure, "kind" | "reason">) => MergeFailure;
}): { ok: true; ids: string[] } | { ok: false; failure: MergeFailure } {
  const { label, cases, ids, requireIds, policy, identity, fail } = params;
  const criticalFail = (detail: string): MergeFailure => fail(detail, { identities: identity });
  if (cases === undefined && policy.critical.length === 0) {
    if (!requireIds || ids === undefined) return { ok: true, ids: [] };
    if (!Array.isArray(ids) || !ids.every((entry): entry is string => typeof entry === "string" && entry.length > 0)) {
      return { ok: false, failure: criticalFail(`${label} critical acceptance case IDs must be a string array`) };
    }
    if (ids.length > 0 || new Set(ids).size !== ids.length) {
      return {
        ok: false,
        failure: criticalFail(`${label} has undeclared critical acceptance case id ${String(ids[0])}`),
      };
    }
    return { ok: true, ids: [] };
  }
  if (!Array.isArray(cases)) {
    return { ok: false, failure: criticalFail(`${label} missing critical acceptance case results`) };
  }
  const observed = new Map<string, { case: string; runner: string; status: string }>();
  for (const entry of cases) {
    const obj = asObject(entry);
    const id = nonEmptyText(obj?.id);
    const testCase = nonEmptyText(obj?.case);
    const runner = nonEmptyText(obj?.runner);
    const status = nonEmptyText(obj?.status);
    if (!obj || !id || !testCase || !runner || !status) {
      return { ok: false, failure: criticalFail(`${label} has an invalid critical acceptance case record`) };
    }
    if (observed.has(id)) {
      return { ok: false, failure: criticalFail(`${label} has duplicate critical acceptance case ${id}`) };
    }
    observed.set(id, { case: testCase, runner, status });
  }
  const expectedIds = new Set(policy.critical.map((item) => item.id));
  for (const item of policy.critical) {
    const found = observed.get(item.id);
    if (!found) {
      return { ok: false, failure: criticalFail(`${label} missing critical acceptance case ${item.id}`) };
    }
    if (found.status !== "pass") {
      return {
        ok: false,
        failure: criticalFail(`${label} critical acceptance case ${item.id} is unresolved (${found.status})`),
      };
    }
    if (found.case !== item.case || found.runner !== item.runner) {
      return { ok: false, failure: criticalFail(`${label} critical acceptance case ${item.id} is mismatched`) };
    }
  }
  for (const id of observed.keys()) {
    if (!expectedIds.has(id)) {
      return { ok: false, failure: criticalFail(`${label} has undeclared critical acceptance case ${id}`) };
    }
  }
  if (!requireIds) return { ok: true, ids: [] };
  if (ids === undefined && expectedIds.size === 0) return { ok: true, ids: [] };
  if (ids === undefined) {
    return { ok: false, failure: criticalFail(`${label} missing critical acceptance case IDs`) };
  }
  if (!Array.isArray(ids) || !ids.every((entry): entry is string => typeof entry === "string" && entry.length > 0)) {
    return { ok: false, failure: criticalFail(`${label} critical acceptance case IDs must be a string array`) };
  }
  const seenIds = new Set<string>();
  for (const id of ids) {
    if (seenIds.has(id)) {
      return { ok: false, failure: criticalFail(`${label} has duplicate critical acceptance case id ${id}`) };
    }
    seenIds.add(id);
  }
  for (const item of policy.critical) {
    if (!seenIds.has(item.id)) {
      return { ok: false, failure: criticalFail(`${label} missing critical acceptance case id ${item.id}`) };
    }
  }
  for (const id of seenIds) {
    if (!expectedIds.has(id)) {
      return { ok: false, failure: criticalFail(`${label} has undeclared critical acceptance case id ${id}`) };
    }
  }
  return { ok: true, ids: [...ids] };
}

function validateShardCritical(
  shard: ValidatedShard,
  policy: MergePolicy,
  identity: MergeIdentity,
): { ok: true } | { ok: false; failure: MergeFailure } {
  const result = validateCriticalEvidence({
    label: `shard ${String(shard.index)}`,
    cases: shard.qualityShard.criticalCases,
    ids: undefined,
    requireIds: false,
    policy,
    identity,
    fail: criticalFailure,
  });
  return result.ok ? { ok: true } : result;
}

function sumCounts(
  shards: readonly Pick<ValidatedShard, "counts">[],
  fail: DetailFailure = incomplete,
): { ok: true; counts: ShardCounts } | { ok: false; failure: MergeFailure } {
  const total = {} as ShardCounts;
  for (const key of COUNT_KEYS) total[key] = 0;
  for (const shard of shards) {
    for (const key of COUNT_KEYS) {
      const next = total[key] + shard.counts[key];
      if (!Number.isSafeInteger(next)) {
        return { ok: false, failure: fail("aggregate shard counts overflow safe integer range") };
      }
      total[key] = next;
    }
  }
  if (total.totalMutants <= 0) {
    return { ok: false, failure: fail("aggregate totalMutants must be positive") };
  }
  return { ok: true, counts: total };
}

function buildQualityAggregate(
  policy: MergePolicy,
  scope: string[],
  partitionDigest: string,
  shards: readonly ValidatedShard[],
  counts: ShardCounts,
  score: number,
): Record<string, unknown> {
  const shardMeta = shards.map((shard) => ({
    shardIndex: shard.index,
    shardCount: shards.length,
    leg: shard.qualityShard.leg,
    wave: shard.qualityShard.wave,
    ownedFiles: shard.ownedFiles,
    counts: shard.counts,
    mutationScore: shard.mutationScore,
    partitionDigest: shard.qualityShard.partitionDigest,
  }));
  return {
    lane: "corpus",
    algorithm: MUTATION_SHARD_ALGORITHM,
    partitionDigest,
    scope,
    shardCount: shards.length,
    shards: shardMeta,
    counts,
    score,
    mutationScore: score,
    totalMutants: counts.totalMutants,
    ratchet: { floor: policy.ratchetFloor, mutationScore: score, ok: score >= policy.ratchetFloor },
  };
}

function runtimeFingerprint(shard: Pick<ValidatedShard, "runtimeIdentity">): string {
  const runtime = shard.runtimeIdentity;
  return JSON.stringify({
    host: runtime.host,
    version: runtime.version,
    denoVersion: runtime.denoVersion,
    channel: runtime.channel,
    form: runtime.form,
    v8: runtime.v8,
    typescript: runtime.typescript,
  });
}

async function verifyMerge(
  root: string,
  shardsInput: string,
  expectedShards: number,
  target: GitTarget,
): Promise<
  | { ok: true; aggregate: AggregateResult; identity: MergeIdentity; policy: MergePolicy }
  | { ok: false; failure: MergeFailure }
> {
  const loaded = loadShardDirectory(root, shardsInput, expectedShards);
  if (!loaded.ok) return loaded;
  const identities = extractIdentities(loaded.files);
  if (!identities.ok) return identities;
  const identity = identities.identity;
  const treeBlobs = await loadTreeBlobSizes(root, identity.evaluatedSha, target);
  if (!treeBlobs.ok) throw new MergeToolError(treeBlobs.reason);
  const policyRes = await loadPolicy(root, identity, treeBlobs.sizes, target);
  if (!policyRes.ok) return policyRes;
  const policy = policyRes.policy;
  const declaredScope = policyRes.scope;
  const partitionRes = partitionMutationCorpus({
    evaluatedSha: identity.evaluatedSha,
    scope: declaredScope,
    blobSizes: treeBlobs.sizes,
    shardCount: expectedShards,
    temporalFiles: policy.temporalFiles,
  });
  if (!partitionRes.ok) {
    return { ok: false, failure: policyFailure(partitionRes.reason, { identities: identity }) };
  }
  const partition = partitionRes.partition;
  const scopeSet = new Set(declaredScope);
  const validated: ValidatedShard[] = [];
  const union = new Set<string>();
  for (const file of loaded.files) {
    const basic = validateShardBasic(file, expectedShards, policy);
    if (!basic.ok) {
      return { ok: false, failure: { ...basic.failure, identities: basic.failure.identities ?? identity } };
    }
    const shard = basic.shard;
    for (const owned of shard.ownedFiles) {
      if (!scopeSet.has(owned)) {
        return {
          ok: false,
          failure: incomplete(`shard ${String(shard.index)} ownedFiles contains out-of-scope extra file ${owned}`, {
            identities: identity,
          }),
        };
      }
      if (union.has(owned)) {
        return {
          ok: false,
          failure: incomplete(`shard ${String(shard.index)} ownedFiles overlap at ${owned}`, {
            identities: identity,
          }),
        };
      }
      union.add(owned);
    }
    validated.push(shard);
  }
  const omitted = declaredScope.filter((file) => !union.has(file));
  if (omitted.length > 0) {
    return {
      ok: false,
      failure: incomplete(`ownedFiles union omits declared scope file(s): ${omitted.join(", ")}`, {
        identities: identity,
      }),
    };
  }
  for (const shard of validated) {
    const expected = partition.shards[shard.index];
    const index = shard.index;
    if (shard.qualityShard.partitionDigest !== partition.partitionDigest) {
      return {
        ok: false,
        failure: incomplete(
          `shard ${String(index)} partitionDigest ${String(shard.qualityShard.partitionDigest)} does not match recomputed ${partition.partitionDigest}`,
          { identities: identity },
        ),
      };
    }
    if (shard.qualityShard.leg !== expected.leg || shard.qualityShard.wave !== expected.wave) {
      return {
        ok: false,
        failure: incomplete(`shard ${String(index)} leg/wave disagrees with recomputed partition`, {
          identities: identity,
        }),
      };
    }
    if (!sameStringArray(shard.ownedFiles, expected.files)) {
      return {
        ok: false,
        failure: incomplete(
          `shard ${String(index)} ownedFiles do not match the recomputed lpt-blob-bytes/1 partition`,
          {
            identities: identity,
          },
        ),
      };
    }
    const expectedNotMeasured = declaredScope.filter((file) => !expected.files.includes(file));
    if (!sameStringArray(shard.notMeasured, expectedNotMeasured)) {
      return {
        ok: false,
        failure: incomplete(`shard ${String(index)} notMeasured does not complement ownedFiles in declared scope S`, {
          identities: identity,
        }),
      };
    }
    if (shard.qualityShard.ownedBytes !== undefined && shard.qualityShard.ownedBytes !== expected.totalBytes) {
      return {
        ok: false,
        failure: incomplete(`shard ${String(index)} ownedBytes disagrees with recomputed partition`, {
          identities: identity,
        }),
      };
    }
    const profileCheck = validateShardProfiles(shard, policy, expected.leg);
    if (!profileCheck.ok) {
      return { ok: false, failure: { ...profileCheck.failure, identities: identity } };
    }
    const runtimeCheck = validateRuntimeEvidence(shard, policy, expected.leg, identity.evaluatedSha);
    if (!runtimeCheck.ok) {
      return { ok: false, failure: { ...runtimeCheck.failure, identities: identity } };
    }
    const criticalCheck = validateShardCritical(shard, policy, identity);
    if (!criticalCheck.ok) return criticalCheck;
  }
  const firstFingerprint = runtimeFingerprint(validated[0] as ValidatedShard);
  const mismatchedRuntime = validated.find((shard) => runtimeFingerprint(shard) !== firstFingerprint);
  if (mismatchedRuntime) {
    return {
      ok: false,
      failure: incomplete(`shard ${String(mismatchedRuntime.index)} runtimeIdentity profile disagrees with shard 0`, {
        identities: identity,
      }),
    };
  }
  const summed = sumCounts(validated);
  if (!summed.ok) return { ok: false, failure: { ...summed.failure, identities: identity } };
  const counts = summed.counts;
  const score = (100 * counts.Killed) / counts.totalMutants;
  const quality = buildQualityAggregate(policy, declaredScope, partition.partitionDigest, validated, counts, score);
  if (score < policy.ratchetFloor) {
    return {
      ok: false,
      failure: {
        kind: "policy-refusal",
        reason: `G6: whole-repo mutation ratchet ${String(score)} is below approved floor ${String(policy.ratchetFloor)}`,
        quality,
        identities: identity,
      },
    };
  }
  const first = validated[0] as ValidatedShard;
  return {
    ok: true,
    identity,
    policy,
    aggregate: {
      identity,
      counts,
      score,
      excluded: counts.excluded,
      partitionDigest: partition.partitionDigest,
      scope: declaredScope,
      quality,
      shardCount: validated.length,
      tools: first.tools,
    },
  };
}

function buildSuccessReceiptInput(params: {
  repo: string;
  aggregate: AggregateResult;
  policy: MergePolicy;
  root: string;
  env: Record<string, string | undefined>;
  startedAt: string;
  durationMs: number;
  nodeHost?: ProbedNodeHost;
}): ReceiptInput {
  const { repo, aggregate, policy, root, env, startedAt, durationMs, nodeHost } = params;
  const identity = aggregate.identity;
  const leg = nonEmptyText(env.SUPERMAN_LEG) ?? `${process.platform}-${process.arch}`;
  const executionIdentity = buildExecutionIdentity("nightly", identity.evaluatedSha, leg, env);
  applyProfileIdentity(executionIdentity, policy.profiles, env);
  const tools: Record<string, unknown> = { superman: "0.0.0", ...aggregate.tools };
  const strykerVersion = nonEmptyText(tools.stryker);
  const result: ReceiptResultInput = {
    gate: "G6",
    status: "pass",
    toolVersion: strykerVersion,
    engine: "stryker",
    version: strykerVersion,
    score: aggregate.score,
    rawCounts: aggregate.counts,
    notMeasured: [],
    metrics: { mutants: aggregate.counts.totalMutants, excluded: aggregate.excluded, shards: aggregate.shardCount },
    evidence: {
      algorithm: MUTATION_SHARD_ALGORITHM,
      partitionDigest: aggregate.partitionDigest,
      scope: aggregate.scope,
      shardCount: aggregate.shardCount,
    },
  };
  return {
    kind: "gate.nightly",
    stage: "nightly",
    scope: ["G6"],
    satisfiesFullBar: true,
    repo,
    baseSha: identity.baseSha,
    headSha: identity.headSha,
    testedMergeSha: identity.testedMergeSha,
    evaluatedSha: identity.evaluatedSha,
    branch: identity.branch || nonEmptyText(env.HEAD_REF) || undefined,
    tools,
    results: [result],
    feedback: "full",
    exitCode: 0,
    inputIntegrity: { status: "pass", scope: "whole-tree" },
    executionIdentity,
    runtimeIdentity: buildRuntimeIdentity({ scanRoot: root, nodeHost }),
    quality: aggregate.quality,
    verdict: "pass",
    startedAt,
    durationMs,
  };
}

function firstFailedResult(
  results: readonly Record<string, unknown>[],
  label: string,
  fail: DetailFailure,
  critical?: DetailFailure,
): MergeFailure | undefined {
  for (const entry of results) {
    if (entry.status !== "fail" && entry.status !== "deferred") continue;
    const detail = nonEmptyText(entry.reason) ?? String(entry.status);
    if (critical && entry.kind === "critical-survivor") return critical(`${label} failed: ${detail}`);
    return fail(`${label} failed: ${detail}`);
  }
  return undefined;
}

function mergeCommonOptionError(
  label: string,
  options: { expectedShards: number; shards: string; receipt: string },
): string | undefined {
  if (
    !Number.isSafeInteger(options.expectedShards) ||
    options.expectedShards < 1 ||
    options.expectedShards > MAX_EXPECTED_SHARDS
  ) {
    return `${label}: --expected-shards must be an integer between 1 and ${String(MAX_EXPECTED_SHARDS)}\n`;
  }
  if (!options.shards || !options.receipt || hasControlChar(options.shards) || hasControlChar(options.receipt)) {
    return `${label}: unsafe path argument\n`;
  }
  return undefined;
}

function writeReceiptOutcome(
  path: string,
  input: ReceiptInput,
  label: string,
): { ok: true } | { ok: false; stderr: string } {
  try {
    writeReceipt(path, input);
    return { ok: true };
  } catch (error) {
    return { ok: false, stderr: `${label}: cannot write receipt: ${(error as Error).message}\n` };
  }
}

async function prepareMergeExecution(
  options: {
    cwd: string;
    host?: ExecHost;
    env?: Record<string, string | undefined>;
    now?: () => Date;
    receipt: string;
  },
  label: string,
): Promise<
  | {
      ok: true;
      clock: Clock;
      env: Record<string, string | undefined>;
      target: GitTarget;
      root: string;
      config: SupermanConfig;
      receiptPath: string;
    }
  | { ok: false; stderr: string }
> {
  const clock = beginClock(options.now);
  const env = options.env ?? process.env;
  const target: GitTarget = { host: options.host, env };
  const repo = await loadRepoConfig(options.cwd, target, label);
  if (!repo.ok) return { ok: false, stderr: repo.stderr };
  try {
    const receiptPath = await resolveReceiptPath(repo.root, options.receipt, target);
    return { ok: true, clock, env, target, root: repo.root, config: repo.config, receiptPath };
  } catch (error) {
    if (error instanceof MergeToolError) return { ok: false, stderr: `${label}: ${error.message}\n` };
    throw error;
  }
}

function buildAggregateFailureReceiptInput(params: {
  kind: "gate.nightly" | "gate.ci";
  stage: "nightly" | "ci";
  feedback: "full" | "scoped";
  satisfiesFullBar: boolean;
  repo: string;
  failure: MergeFailure;
  identity: MergeIdentity;
  branch?: string;
  prKind?: "spec" | "ticket" | "chore";
  tools: Record<string, unknown>;
  startedAt: string;
  durationMs: number;
}): ReceiptInput {
  const {
    kind,
    stage,
    feedback,
    satisfiesFullBar,
    repo,
    failure,
    identity,
    branch,
    prKind,
    tools,
    startedAt,
    durationMs,
  } = params;
  const result: ReceiptResultInput = {
    gate: "G6",
    status: "fail",
    kind: failure.kind,
    reason: failure.reason,
  };
  return {
    kind,
    stage,
    scope: ["G6"],
    feedback,
    satisfiesFullBar,
    repo,
    baseSha: identity.baseSha,
    headSha: identity.headSha,
    testedMergeSha: identity.testedMergeSha,
    evaluatedSha: identity.evaluatedSha,
    ...(branch ? { branch } : {}),
    ...(prKind ? { prKind } : {}),
    tools,
    results: [result],
    ...(failure.quality ? { quality: failure.quality } : {}),
    ...(failure.inputIntegrity ? { inputIntegrity: failure.inputIntegrity } : {}),
    exitCode: 1,
    verdict: "fail",
    startedAt,
    durationMs,
  };
}

function buildFailureReceiptInput(params: {
  repo: string;
  failure: MergeFailure;
  identity: MergeIdentity;
  env: Record<string, string | undefined>;
  startedAt: string;
  durationMs: number;
}): ReceiptInput {
  const { repo, failure, identity, env, startedAt, durationMs } = params;
  return buildAggregateFailureReceiptInput({
    kind: "gate.nightly",
    stage: "nightly",
    feedback: "full",
    satisfiesFullBar: false,
    repo,
    failure,
    identity,
    branch: identity.branch || nonEmptyText(env.HEAD_REF) || undefined,
    tools: { superman: "0.0.0" },
    startedAt,
    durationMs,
  });
}

async function fallbackIdentityFor(
  root: string,
  target: GitTarget,
  env: Record<string, string | undefined>,
): Promise<MergeIdentity> {
  const headCommit = (await runGit(root, target, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  let baseSha = headCommit;
  try {
    baseSha = (await runGit(root, target, ["rev-parse", "--verify", "--end-of-options", "HEAD^1^{commit}"])).trim();
  } catch {}
  const branch = (await currentBranch(root, target)) || nonEmptyText(env.HEAD_REF) || "";
  return { baseSha, headSha: headCommit, testedMergeSha: headCommit, evaluatedSha: headCommit, branch };
}

export async function runNightlyMerge(options: NightlyMergeOptions): Promise<NightlyMergeOutcome> {
  const label = "gate nightly-merge";
  const optionError = mergeCommonOptionError(label, options);
  if (optionError) return { code: 2, stdout: "", stderr: optionError };
  const prepared = await prepareMergeExecution(options, label);
  if (!prepared.ok) return { code: 2, stdout: "", stderr: prepared.stderr };
  const { clock, env, target, root, config, receiptPath } = prepared;
  try {
    const verifyRes = await verifyMerge(root, options.shards, options.expectedShards, target);
    const durationMs = Math.max(0, Math.round(clock.now().getTime() - clock.startedMs));
    let receiptInput: ReceiptInput;
    let stdout = "";
    let stderr = "";
    let code: 0 | 1;
    if (verifyRes.ok) {
      const nodeHost = await probeNodeToolHost(root, env, options.host);
      receiptInput = buildSuccessReceiptInput({
        repo: config.forge.repo,
        aggregate: verifyRes.aggregate,
        policy: verifyRes.policy,
        root,
        env,
        startedAt: clock.startedAt,
        durationMs,
        nodeHost,
      });
      stdout = "G6: pass\n";
      code = 0;
    } else {
      const identity = verifyRes.failure.identities ?? (await fallbackIdentityFor(root, target, env));
      receiptInput = buildFailureReceiptInput({
        repo: config.forge.repo,
        failure: verifyRes.failure,
        identity,
        env,
        startedAt: clock.startedAt,
        durationMs,
      });
      stderr = `${verifyRes.failure.reason}\n`;
      code = 1;
    }
    const written = writeReceiptOutcome(receiptPath, receiptInput, label);
    if (!written.ok) return { code: 2, stdout: "", stderr: written.stderr };
    return { code, stdout, stderr, receipt: receiptPath };
  } catch (error) {
    if (error instanceof MergeToolError) {
      return { code: 2, stdout: "", stderr: `${label}: ${error.message}\n` };
    }
    throw error;
  }
}

export type SlowMergeOptions = {
  cwd: string;
  shards: string;
  expectedShards: number;
  receipt: string;
  base?: string;
  shardLegOrder?: readonly string[];
  shardLeg?: readonly string[];
  legOrder?: readonly string[];
  shardWeights?: readonly number[];
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  now?: () => Date;
};

export type SlowMergeOutcome = {
  code: 0 | 1 | 2;
  stdout: string;
  stderr: string;
  receipt?: string;
};

type SlowMode = "proposed" | "tightening";
type SlowPrKind = "spec" | "ticket" | "chore";

type SlowOwnExecution = {
  runId: number;
  attempt: number;
  repository: string;
  workflow: string;
};

type SlowValidatedShard = {
  index: number;
  qualityShard: Record<string, unknown>;
  counts: SharedShardCounts;
  ownedFiles: string[];
  notMeasured: string[];
  mutationScore: number;
  leg: MutationShardLeg;
  tools: Record<string, unknown>;
  executionIdentity: Record<string, unknown>;
  runtimeIdentity: Record<string, unknown>;
  inputIntegrity: InputIntegrityRecord;
  criticalCaseIds: string[];
  changedOwnedFiles?: string[];
  newOwnedFiles?: string[];
};

type SlowAggregateResult = {
  identity: MergeIdentity;
  prKind: SlowPrKind;
  mode: SlowMode;
  counts: SharedShardCounts;
  score: number;
  excluded: number;
  partitionDigest: string;
  quality: Record<string, unknown>;
  shards: SlowValidatedShard[];
  tools: Record<string, unknown>;
  strykerVersion: string;
};

type SlowTighteningExpectation = {
  changed: ReadonlySet<string>;
  added: ReadonlySet<string>;
};

function runtimePlatformLeg(): string {
  return `${process.platform}-${process.arch}`;
}

function isCanonicalShardLeg(value: unknown): value is MutationShardLeg {
  return typeof value === "string" && (MUTATION_SHARD_LEG_ORDER as readonly string[]).includes(value);
}

async function runGitAllowFailure(
  root: string,
  target: GitTarget,
  args: readonly string[],
): Promise<{ ok: true; stdout: string } | { ok: false }> {
  const result = await exec(["git", ...args], { cwd: root, env: target.env, maxBytes: MAX_GIT_BYTES }, target.host);
  if (result.error) throw new MergeToolError(`git ${args[0]}: ${result.error.message}`);
  return result.status === 0 ? { ok: true, stdout: result.stdout } : { ok: false };
}

function classifySlowPrKind(
  branch: string,
  config: SupermanConfig,
): { ok: true; prKind: SlowPrKind } | { ok: false; reason: string } {
  const classification = classifyBranch(branch, {
    baseSpecSlugs: [],
    baseBranch: config.forge.baseBranch,
    specTemplate: config.branches?.spec,
    ticketTemplate: config.branches?.ticket ?? "ticket/{slug}-{nn}",
  });
  if (classification.kind === "spec" || classification.kind === "ticket" || classification.kind === "chore") {
    return { ok: true, prKind: classification.kind };
  }
  const detail = classification.kind === "unknown" ? classification.error : `branch ${JSON.stringify(branch)}`;
  return { ok: false, reason: `cannot classify PR kind: ${detail}` };
}

function validateOwnSlowExecution(
  executionIdentity: Record<string, unknown>,
  policy: MergePolicy,
  expectedLeg: string,
  env: Record<string, string | undefined>,
): { ok: true; own: SlowOwnExecution } | { ok: false; failure: MergeFailure } {
  if (!isCanonicalShardLeg(expectedLeg)) {
    return {
      ok: false,
      failure: slowPolicyFailure(`runtime platform ${expectedLeg} is not a supported self-hosted leg`),
    };
  }
  if (!isValidPositiveInt(executionIdentity.runId)) {
    return {
      ok: false,
      failure: slowPolicyFailure("executionIdentity.runId must be a positive safe integer"),
    };
  }
  if (!isValidPositiveInt(executionIdentity.attempt)) {
    return {
      ok: false,
      failure: slowPolicyFailure("executionIdentity.attempt must be a positive safe integer"),
    };
  }
  const rawAttempt = nonEmptyText(env.GITHUB_RUN_ATTEMPT);
  if (!rawAttempt || !/^[1-9]\d*$/u.test(rawAttempt) || !Number.isSafeInteger(Number(rawAttempt))) {
    return {
      ok: false,
      failure: slowPolicyFailure("executionIdentity.attempt requires a positive safe integer GITHUB_RUN_ATTEMPT"),
    };
  }
  const repository = nonEmptyText(executionIdentity.repository);
  if (!repository) {
    return { ok: false, failure: slowPolicyFailure("executionIdentity.repository must be non-empty") };
  }
  const workflow = nonEmptyText(executionIdentity.workflow);
  if (!workflow) {
    return { ok: false, failure: slowPolicyFailure("executionIdentity.workflow must be non-empty") };
  }
  const profileCheck = validateShardProfiles({ index: 0, executionIdentity }, policy, expectedLeg, {
    expectedStage: "gate.ci",
    expectedJob: "g6-slow",
    label: "slow-merge",
    failure: slowPolicyFailure,
  });
  if (!profileCheck.ok) return profileCheck;
  return {
    ok: true,
    own: {
      runId: executionIdentity.runId,
      attempt: executionIdentity.attempt,
      repository,
      workflow,
    },
  };
}

function validateOwnSlowRuntime(runtime: Record<string, unknown>): MergeFailure | undefined {
  if (runtime.host === "node") {
    return nonEmptyText(runtime.version) ? undefined : slowPolicyFailure("own runtimeIdentity node version is missing");
  }
  if (runtime.host !== "deno") {
    return slowPolicyFailure(`own runtimeIdentity host ${String(runtime.host)} must be deno or node`);
  }
  const nodeHost = asObject(runtime.nodeHost);
  if (!nodeHost || !nonEmptyText(nodeHost.version)) {
    return slowPolicyFailure("own runtimeIdentity requires real nodeHost evidence");
  }
  if (nodeHost.nodeDenoGlobal !== "undefined" || nodeHost.shim === true || nodeHost.isDenoCompat === true) {
    return slowPolicyFailure("own runtimeIdentity nodeHost must be real Node with nodeDenoGlobal undefined");
  }
  return undefined;
}

type SlowShardValidationParams = {
  file: RawShardFile;
  expectedShards: number;
  identity: MergeIdentity;
  ownPrKind: SlowPrKind;
  own: SlowOwnExecution;
  policy: MergePolicy;
  partitionShard: MutationShardAssignment;
  partitionDigest: string;
  expectedWeights: readonly number[];
  qualityInputsHash: string;
  mode: SlowMode;
  tighteningExpectation?: SlowTighteningExpectation;
};

function validateSlowShard(
  params: SlowShardValidationParams,
): { ok: true; shard: SlowValidatedShard } | { ok: false; failure: MergeFailure } {
  const {
    file,
    expectedShards,
    identity,
    ownPrKind,
    own,
    policy,
    partitionShard,
    partitionDigest,
    expectedWeights,
    qualityInputsHash,
    mode,
    tighteningExpectation,
  } = params;
  const index = file.index;
  const receipt = file.receipt;
  const fail = slowIncomplete;
  if (receipt.kind !== "gate.ci") {
    return { ok: false, failure: fail(`slow shard ${String(index)} kind must be gate.ci`) };
  }
  if (receipt.stage !== "ci") {
    return { ok: false, failure: fail(`slow shard ${String(index)} stage must be ci`) };
  }
  if (!sameStringArray(receipt.scope, ["G6"])) {
    return { ok: false, failure: fail(`slow shard ${String(index)} scope must be ["G6"]`) };
  }
  if (receipt.feedback !== "scoped") {
    return { ok: false, failure: fail(`slow shard ${String(index)} feedback must be scoped`) };
  }
  if (receipt.satisfiesFullBar !== false) {
    return { ok: false, failure: fail(`slow shard ${String(index)} must record satisfiesFullBar false`) };
  }
  const results = receipt.results as Record<string, unknown>[];
  if (receipt.verdict !== "partial-feedback") {
    const failed = results.find((entry) => entry.status === "fail" || entry.status === "deferred");
    const detail = nonEmptyText(failed?.reason) ?? String(receipt.verdict);
    return {
      ok: false,
      failure:
        receipt.verdict === "fail"
          ? fail(`slow shard ${String(index)} failed or cancelled: ${detail}`)
          : fail(
              `slow shard ${String(index)} must record verdict partial-feedback, not ${String(receipt.verdict)}: ${detail}`,
            ),
    };
  }
  if (receipt.exitCode !== undefined && receipt.exitCode !== 0) {
    return {
      ok: false,
      failure: fail(`slow shard ${String(index)} failed: exitCode ${String(receipt.exitCode)}`),
    };
  }
  const failedResult = firstFailedResult(results, `slow shard ${String(index)}`, fail);
  if (failedResult) return { ok: false, failure: failedResult };
  const g6Results = results.filter((entry) => entry.gate === "G6");
  if (g6Results.length !== 1 || g6Results[0]?.status !== "pass") {
    return {
      ok: false,
      failure: fail(`slow shard ${String(index)} must carry exactly one passing G6 result`),
    };
  }
  const g6Result = g6Results[0] as Record<string, unknown>;

  const quality = asObject(receipt.quality);
  if (!quality) return { ok: false, failure: fail(`slow shard ${String(index)} missing quality`) };
  if (quality.lane !== "slow") {
    return { ok: false, failure: fail(`slow shard ${String(index)} quality.lane must be slow`) };
  }
  const qualityShard = asObject(quality.shard);
  if (!qualityShard) {
    return { ok: false, failure: fail(`slow shard ${String(index)} missing shard report quality.shard`) };
  }
  if (qualityShard.algorithm !== MUTATION_SHARD_ALGORITHM) {
    return {
      ok: false,
      failure: fail(`slow shard ${String(index)} quality.shard.algorithm must be ${MUTATION_SHARD_ALGORITHM}`),
    };
  }
  if (qualityShard.shardCount !== expectedShards) {
    return {
      ok: false,
      failure: fail(
        `slow shard ${String(index)} shardCount ${String(qualityShard.shardCount)} disagrees with expected ${String(expectedShards)}`,
      ),
    };
  }
  if (qualityShard.shardIndex !== index) {
    return {
      ok: false,
      failure: fail(
        `slow shard ${String(index)} quality.shard.shardIndex ${String(qualityShard.shardIndex)} disagrees with shard index`,
      ),
    };
  }

  for (const key of ["baseSha", "headSha", "testedMergeSha", "evaluatedSha"] as const) {
    const actual = receipt[key];
    if (actual === undefined) {
      return { ok: false, failure: fail(`slow shard ${String(index)} missing ${key}`) };
    }
    if (actual !== identity[key]) {
      return {
        ok: false,
        failure: fail(
          `slow shard ${String(index)} ${key} ${String(actual)} disagrees with slow-merge ${identity[key]}`,
        ),
      };
    }
  }
  const branch = nonEmptyText(receipt.branch);
  if (!branch || branch !== identity.branch) {
    return {
      ok: false,
      failure: fail(
        `slow shard ${String(index)} branch ${String(receipt.branch)} disagrees with slow-merge ${identity.branch}`,
      ),
    };
  }
  if (receipt.prKind !== ownPrKind) {
    return {
      ok: false,
      failure: fail(
        `slow shard ${String(index)} prKind ${String(receipt.prKind)} disagrees with slow-merge ${ownPrKind}`,
      ),
    };
  }

  const execId = asObject(receipt.executionIdentity);
  if (!execId) return { ok: false, failure: fail(`slow shard ${String(index)} missing executionIdentity`) };
  if (!isValidPositiveInt(execId.runId)) {
    return {
      ok: false,
      failure: fail(`slow shard ${String(index)} executionIdentity.runId must be a positive safe integer`),
    };
  }
  if (!isValidPositiveInt(execId.attempt)) {
    return {
      ok: false,
      failure: fail(`slow shard ${String(index)} executionIdentity.attempt must be a positive safe integer`),
    };
  }
  const repository = nonEmptyText(execId.repository);
  if (!repository) {
    return { ok: false, failure: fail(`slow shard ${String(index)} executionIdentity.repository must be non-empty`) };
  }
  const workflow = nonEmptyText(execId.workflow);
  if (!workflow) {
    return { ok: false, failure: fail(`slow shard ${String(index)} executionIdentity.workflow must be non-empty`) };
  }
  if (execId.runId !== own.runId) {
    return {
      ok: false,
      failure: fail(
        `slow shard ${String(index)} executionIdentity.runId ${String(execId.runId)} disagrees with slow-merge ${String(own.runId)}`,
      ),
    };
  }
  if (execId.attempt !== own.attempt) {
    return {
      ok: false,
      failure: fail(
        `slow shard ${String(index)} executionIdentity.attempt ${String(execId.attempt)} disagrees with slow-merge ${String(own.attempt)}`,
      ),
    };
  }
  if (repository !== own.repository) {
    return {
      ok: false,
      failure: fail(
        `slow shard ${String(index)} executionIdentity.repository ${repository} disagrees with slow-merge ${own.repository}`,
      ),
    };
  }
  if (workflow !== own.workflow) {
    return {
      ok: false,
      failure: fail(
        `slow shard ${String(index)} executionIdentity.workflow ${workflow} disagrees with slow-merge ${own.workflow}`,
      ),
    };
  }
  const runtimeIdentity = asObject(receipt.runtimeIdentity);
  if (!runtimeIdentity) return { ok: false, failure: fail(`slow shard ${String(index)} missing runtimeIdentity`) };

  const rawIntegrity = receipt.inputIntegrity;
  if (rawIntegrity === undefined) {
    return {
      ok: false,
      failure: fail(`slow shard ${String(index)} inputIntegrity is missing`, {
        inputIntegrity: { status: "fail", scope: "whole-tree", reason: "slow shard inputIntegrity is missing" },
      }),
    };
  }
  const integrity = asObject(rawIntegrity);
  if (!integrity || integrity.status !== "pass") {
    const reason = nonEmptyText(integrity?.reason) ?? "input integrity failed";
    return {
      ok: false,
      failure: fail(`slow shard ${String(index)} inputIntegrity failed: ${reason}`, {
        inputIntegrity: { status: "fail", scope: "whole-tree", reason },
      }),
    };
  }
  if (integrity.scope !== "whole-tree") {
    return {
      ok: false,
      failure: fail(`slow shard ${String(index)} inputIntegrity.scope must be whole-tree`, {
        inputIntegrity: {
          status: "fail",
          scope: "whole-tree",
          reason: `slow shard ${String(index)} inputIntegrity.scope must be whole-tree`,
        },
      }),
    };
  }

  const tools = asObject(receipt.tools);
  if (!tools) return { ok: false, failure: fail(`slow shard ${String(index)} missing tools identity`) };
  const toolPins = validateShardToolPins(tools, policy, {
    includeTrivy: false,
    label: `slow shard ${String(index)}`,
    failure: fail,
  });
  if (!toolPins.ok) return toolPins;

  const leg = qualityShard.leg;
  if (!isCanonicalShardLeg(leg)) {
    return {
      ok: false,
      failure: fail(
        `slow shard ${String(index)} quality.shard.leg ${String(leg)} is not a canonical leg; expected ${partitionShard.leg}`,
      ),
    };
  }
  if (leg !== partitionShard.leg) {
    return {
      ok: false,
      failure: fail(
        `slow shard ${String(index)} quality.shard.leg ${leg} disagrees with recomputed partition leg ${partitionShard.leg}`,
      ),
    };
  }
  if (qualityShard.partitionDigest !== partitionDigest) {
    return {
      ok: false,
      failure: fail(
        `slow shard ${String(index)} partitionDigest ${String(qualityShard.partitionDigest)} does not match recomputed ${partitionDigest}`,
      ),
    };
  }
  const rawWeights = qualityShard.shardWeights;
  if (
    !Array.isArray(rawWeights) ||
    rawWeights.length !== expectedWeights.length ||
    rawWeights.some((weight, position) => typeof weight !== "number" || weight !== expectedWeights[position])
  ) {
    return {
      ok: false,
      failure: fail(
        `slow shard ${String(index)} quality.shard.shardWeights ${JSON.stringify(rawWeights)} disagrees with slow-merge weights ${JSON.stringify(expectedWeights)}`,
      ),
    };
  }
  const recordedHash = nonEmptyText(qualityShard.qualityInputsHash);
  if (!recordedHash || recordedHash !== qualityInputsHash) {
    return {
      ok: false,
      failure: fail(
        `slow shard ${String(index)} qualityInputsHash ${String(qualityShard.qualityInputsHash)} does not match canonical ${qualityInputsHash}`,
      ),
    };
  }

  const profileCheck = validateShardProfiles({ index, executionIdentity: execId }, policy, partitionShard.leg, {
    expectedStage: "gate.ci",
    expectedJob: `g6-slow-shard (${String(index)})`,
    label: `slow shard ${String(index)}`,
    failure: fail,
  });
  if (!profileCheck.ok) return profileCheck;
  const runtimeCheck = validateRuntimeEvidence(
    { index, runtimeIdentity },
    policy,
    partitionShard.leg,
    identity.evaluatedSha,
    { label: `slow shard ${String(index)}`, failure: fail },
  );
  if (!runtimeCheck.ok) return runtimeCheck;

  const owned = validateStringList(qualityShard.ownedFiles, "quality.shard.ownedFiles", index, fail);
  if (!owned.ok) return owned;
  const notMeasured = validateStringList(qualityShard.notMeasured, "quality.shard.notMeasured", index, fail);
  if (!notMeasured.ok) return notMeasured;
  const countsCheck = validateShardCountsAndScore(qualityShard, index, owned.list.length, fail);
  if (!countsCheck.ok) return countsCheck;
  const counts = countsCheck.counts;
  if (qualityShard.totalMutants !== undefined && qualityShard.totalMutants !== counts.totalMutants) {
    return {
      ok: false,
      failure: fail(`slow shard ${String(index)} totalMutants disagrees with quality.shard counts`),
    };
  }
  if (qualityShard.excluded !== undefined && qualityShard.excluded !== counts.excluded) {
    return {
      ok: false,
      failure: fail(`slow shard ${String(index)} excluded disagrees with quality.shard counts`),
    };
  }
  const boundsCheck = validateShardDeadlines(qualityShard, index, fail);
  if (!boundsCheck.ok) return boundsCheck;
  const agreement = validateG6Agreement(g6Result, counts, countsCheck.mutationScore, notMeasured.list, index, fail);
  if (!agreement.ok) return agreement;

  const critical = validateCriticalEvidence({
    label: `slow shard ${String(index)}`,
    cases: qualityShard.criticalCases,
    ids: qualityShard.criticalCaseIds,
    requireIds: true,
    policy,
    identity,
    fail: slowCriticalFailure,
  });
  if (!critical.ok) return critical;

  let changedOwnedFiles: string[] | undefined;
  let newOwnedFiles: string[] | undefined;
  if (mode === "tightening") {
    if (qualityShard.changedLineChecked !== true) {
      return {
        ok: false,
        failure: fail(`slow shard ${String(index)} must record changedLineChecked true on tightening`),
      };
    }
    if (qualityShard.changedLineBlockingSurvivors !== 0) {
      return {
        ok: false,
        failure: fail(`slow shard ${String(index)} changedLineBlockingSurvivors must be 0 on tightening`),
      };
    }
    const changed = validateStringList(qualityShard.changedOwnedFiles, "quality.shard.changedOwnedFiles", index, fail);
    if (!changed.ok) return changed;
    const added = validateStringList(qualityShard.newOwnedFiles, "quality.shard.newOwnedFiles", index, fail);
    if (!added.ok) return added;
    const ownedSet = new Set(owned.list);
    const expectedChanged = tighteningExpectation?.changed ?? new Set<string>();
    const expectedAdded = tighteningExpectation?.added ?? new Set<string>();
    for (const file of changed.list) {
      if (!ownedSet.has(file)) {
        return {
          ok: false,
          failure: fail(`slow shard ${String(index)} changedOwnedFiles contains unowned file ${file}`),
        };
      }
      if (!expectedChanged.has(file)) {
        return {
          ok: false,
          failure: fail(`slow shard ${String(index)} changedOwnedFiles contains unexpected changed file ${file}`),
        };
      }
    }
    for (const file of added.list) {
      if (!ownedSet.has(file)) {
        return {
          ok: false,
          failure: fail(`slow shard ${String(index)} newOwnedFiles contains unowned file ${file}`),
        };
      }
      if (!expectedAdded.has(file)) {
        return {
          ok: false,
          failure: fail(`slow shard ${String(index)} newOwnedFiles contains unexpected new file ${file}`),
        };
      }
    }
    changedOwnedFiles = changed.list;
    newOwnedFiles = added.list;
  }

  return {
    ok: true,
    shard: {
      index,
      qualityShard,
      counts,
      ownedFiles: owned.list,
      notMeasured: notMeasured.list,
      mutationScore: countsCheck.mutationScore,
      leg: partitionShard.leg,
      tools,
      executionIdentity: execId,
      runtimeIdentity,
      inputIntegrity: { status: "pass", scope: "whole-tree" },
      criticalCaseIds: critical.ids,
      ...(changedOwnedFiles !== undefined ? { changedOwnedFiles } : {}),
      ...(newOwnedFiles !== undefined ? { newOwnedFiles } : {}),
    },
  };
}

async function deriveTighteningExpectation(params: {
  root: string;
  target: GitTarget;
  identity: MergeIdentity;
  scope: readonly string[];
  patterns: readonly string[];
}): Promise<SlowTighteningExpectation> {
  const { root, target, identity, scope, patterns } = params;
  const mergeBase = await runGitAllowFailure(root, target, ["merge-base", identity.baseSha, identity.evaluatedSha]);
  const diffBase = mergeBase.ok && mergeBase.stdout.trim() ? mergeBase.stdout.trim() : identity.baseSha;
  const [baseTree, candidateTree, diffOut] = await Promise.all([
    runGit(root, target, ["ls-tree", "-r", "--name-only", "-z", identity.baseSha]),
    runGit(root, target, ["ls-tree", "-r", "--name-only", "-z", identity.evaluatedSha]),
    runGit(root, target, ["diff", "--name-only", "-z", "--no-renames", diffBase, identity.evaluatedSha]),
  ]);
  const baseSet = new Set(baseTree.split("\0").filter(Boolean));
  const candidateFiles = candidateTree.split("\0").filter(Boolean);
  const changedSet = new Set(diffOut.split("\0").filter(Boolean));
  const scopeSet = new Set(scope);
  const changedInScope = candidateFiles
    .filter((file) => scopeSet.has(file) && inMutationScope(patterns, file) && changedSet.has(file))
    .sort();
  const changed = new Set<string>();
  const added = new Set<string>();
  for (const file of changedInScope) {
    if (!baseSet.has(file)) {
      added.add(file);
      continue;
    }
    const diff = await runGit(root, target, [
      "diff",
      "--unified=0",
      "--no-renames",
      diffBase,
      identity.evaluatedSha,
      "--",
      file,
    ]);
    if (addedLineRanges(parseAddedLinesFromUnifiedDiff(diff)).length > 0) changed.add(file);
  }
  return { changed, added };
}

function buildSlowQuality(params: {
  identity: MergeIdentity;
  ownPrKind: SlowPrKind;
  own: SlowOwnExecution;
  mode: SlowMode;
  ratchet: {
    proposed?: Record<string, unknown>;
    baseRatchet?: Record<string, unknown>;
    candidateRatchet?: Record<string, unknown>;
  };
  counts: SharedShardCounts;
  score: number;
  partitionDigest: string;
  shardWeights: readonly number[];
  legOrder: readonly MutationShardLeg[];
  qualityInputsHash: string;
  shards: readonly SlowValidatedShard[];
}): { quality: Record<string, unknown>; ratchetOk: boolean; failure?: MergeFailure } {
  const { identity, ownPrKind, own, mode, ratchet, counts, score, partitionDigest } = params;
  const entries: ShardMergeEntry[] = params.shards.map((shard) => {
    const base: ShardMergeEntry = {
      shardIndex: shard.index,
      job: `g6-slow-shard (${String(shard.index)})`,
      leg: shard.leg,
      headSha: identity.headSha,
      baseSha: identity.baseSha,
      testedMergeSha: identity.testedMergeSha,
      evaluatedSha: identity.evaluatedSha,
      runId: own.runId,
      attempt: own.attempt,
      executionIdentity: shard.executionIdentity,
      runtimeIdentity: shard.runtimeIdentity,
      inputIntegrity: shard.inputIntegrity,
      tools: shard.tools,
      ownedFiles: shard.ownedFiles,
      counts: shard.counts,
      totalMutants: shard.counts.totalMutants,
      excluded: shard.counts.excluded,
      criticalCaseIds: shard.criticalCaseIds,
    };
    if (mode !== "tightening") return base;
    return {
      ...base,
      changedLineChecked: true,
      changedOwnedFiles: shard.changedOwnedFiles ?? [],
      newOwnedFiles: shard.newOwnedFiles ?? [],
      changedLineBlockingSurvivors: 0,
    };
  });
  const shardMerge: ShardMergeMetadata = {
    algorithm: MUTATION_SHARD_ALGORITHM,
    shardCount: params.shards.length,
    partitionDigest,
    shardWeights: [...params.shardWeights],
    legOrder: [...params.legOrder],
    qualityInputsHash: params.qualityInputsHash,
    headSha: identity.headSha,
    baseSha: identity.baseSha,
    testedMergeSha: identity.testedMergeSha,
    evaluatedSha: identity.evaluatedSha,
    prKind: ownPrKind,
    runId: own.runId,
    attempt: own.attempt,
    repository: own.repository,
    workflow: own.workflow,
    mode,
    counts,
    totalMutants: counts.totalMutants,
    excluded: counts.excluded,
    mutationScore: score,
    shards: entries,
  };
  const common = {
    lane: "slow",
    mode,
    criticalSurvivors: 0,
    score,
    totalMutants: counts.totalMutants,
    counts,
    shardMerge,
  };
  if (mode === "proposed") {
    const proposed = ratchet.proposed as Record<string, unknown>;
    const ratchetOk = score === proposed.mutationScore;
    const base = ratchet.baseRatchet;
    const floor = base
      ? {
          from: base.mutationScore,
          to: proposed.mutationScore,
          ...(proposed.decision !== undefined ? { decision: proposed.decision } : {}),
        }
      : undefined;
    const quality = {
      ...common,
      ratchetOk,
      baseline: { ...proposed },
      ...(floor ? { floor } : {}),
    };
    if (!ratchetOk) {
      return {
        quality,
        ratchetOk,
        failure: slowPolicyFailure(
          `forged proposed baseline metric: recorded mutationScore ${String(proposed.mutationScore)} does not match measured ${score}`,
          { identities: identity, quality },
        ),
      };
    }
    return { quality, ratchetOk };
  }
  const candidate = ratchet.candidateRatchet as Record<string, unknown>;
  const floor = candidate.mutationScore as number;
  const ratchetOk = score >= floor;
  const ratchetTightening = {
    mutationScore: score,
    totalMutants: counts.totalMutants,
    counts,
  };
  const quality = {
    ...common,
    ratchetOk,
    ratchetTightening,
  };
  if (!ratchetOk) {
    return {
      quality,
      ratchetOk,
      failure: slowPolicyFailure(`mutationScore ${score} is below tightening floor ${String(floor)}`, {
        identities: identity,
        quality,
      }),
    };
  }
  return { quality, ratchetOk };
}

async function verifySlowMerge(params: {
  root: string;
  target: GitTarget;
  identity: MergeIdentity;
  ownPrKind: SlowPrKind;
  own: SlowOwnExecution;
  policy: MergePolicy;
  scope: readonly string[];
  inspection: { bootstrap: { mutationPolicy: { scope: string[]; pullRequestScope?: string[] } } };
  partition: MutationShardPartition;
  legOrder: readonly MutationShardLeg[];
  shardWeights: readonly number[];
  qualityInputsHash: string;
  mode: SlowMode;
  ratchet: {
    proposed?: Record<string, unknown>;
    baseRatchet?: Record<string, unknown>;
    candidateRatchet?: Record<string, unknown>;
  };
  files: readonly RawShardFile[];
}): Promise<{ ok: true; aggregate: SlowAggregateResult } | { ok: false; failure: MergeFailure }> {
  const { root, target, identity, ownPrKind, own, policy, scope, partition, legOrder, shardWeights, mode } = params;
  const tighteningExpectation =
    mode === "tightening"
      ? await deriveTighteningExpectation({
          root,
          target,
          identity,
          scope,
          patterns:
            params.inspection.bootstrap.mutationPolicy.pullRequestScope ??
            params.inspection.bootstrap.mutationPolicy.scope,
        })
      : undefined;
  const validated: SlowValidatedShard[] = [];
  const union = new Set<string>();
  const scopeSet = new Set(scope);
  for (const file of params.files) {
    const expected = partition.shards[file.index];
    if (!expected) return { ok: false, failure: slowIncomplete(`missing partition shard ${String(file.index)}`) };
    const checked = validateSlowShard({
      file,
      expectedShards: params.files.length,
      identity,
      ownPrKind,
      own,
      policy,
      partitionShard: expected,
      partitionDigest: partition.partitionDigest,
      expectedWeights: shardWeights,
      qualityInputsHash: params.qualityInputsHash,
      mode,
      tighteningExpectation,
    });
    if (!checked.ok)
      return { ok: false, failure: { ...checked.failure, identities: checked.failure.identities ?? identity } };
    validated.push(checked.shard);
    for (const ownedFile of checked.shard.ownedFiles) {
      if (!scopeSet.has(ownedFile)) {
        return {
          ok: false,
          failure: slowIncomplete(
            `slow shard ${String(checked.shard.index)} ownedFiles contains out-of-scope extra file ${ownedFile}`,
            {
              identities: identity,
            },
          ),
        };
      }
      if (union.has(ownedFile)) {
        return {
          ok: false,
          failure: slowIncomplete(`slow shard ${String(checked.shard.index)} ownedFiles overlap at ${ownedFile}`, {
            identities: identity,
          }),
        };
      }
      union.add(ownedFile);
    }
  }
  const omitted = scope.filter((file) => !union.has(file));
  if (omitted.length > 0) {
    return {
      ok: false,
      failure: slowIncomplete(`ownedFiles union omits declared scope file(s): ${omitted.join(", ")}`, {
        identities: identity,
      }),
    };
  }
  for (const shard of validated) {
    const expected = partition.shards[shard.index] as MutationShardAssignment;
    if (!sameStringArray(shard.ownedFiles, expected.files)) {
      return {
        ok: false,
        failure: slowIncomplete(
          `slow shard ${String(shard.index)} ownedFiles do not match the recomputed lpt-blob-bytes/1 partition`,
          { identities: identity },
        ),
      };
    }
    const ownedSet = new Set(expected.files);
    const expectedNotMeasured = scope.filter((file) => !ownedSet.has(file));
    if (!sameStringArray(shard.notMeasured, expectedNotMeasured)) {
      return {
        ok: false,
        failure: slowIncomplete(
          `slow shard ${String(shard.index)} notMeasured does not complement ownedFiles in declared scope S`,
          { identities: identity },
        ),
      };
    }
    if (shard.qualityShard.ownedBytes !== undefined && shard.qualityShard.ownedBytes !== expected.totalBytes) {
      return {
        ok: false,
        failure: slowIncomplete(`slow shard ${String(shard.index)} ownedBytes disagrees with recomputed partition`, {
          identities: identity,
        }),
      };
    }
    if (shard.qualityShard.wave !== undefined && shard.qualityShard.wave !== expected.wave) {
      return {
        ok: false,
        failure: slowIncomplete(`slow shard ${String(shard.index)} wave disagrees with recomputed partition`, {
          identities: identity,
        }),
      };
    }
  }
  for (let position = 1; position < validated.length; position += 1) {
    const shard = validated[position] as SlowValidatedShard;
    if (runtimeFingerprint(shard) !== runtimeFingerprint(validated[0] as SlowValidatedShard)) {
      return {
        ok: false,
        failure: slowIncomplete(`slow shard ${String(shard.index)} runtimeIdentity profile disagrees with shard 0`, {
          identities: identity,
        }),
      };
    }
  }
  if (mode === "tightening" && tighteningExpectation) {
    const changedSeen = new Map<string, number>();
    const newSeen = new Map<string, number>();
    for (const shard of validated) {
      for (const file of shard.changedOwnedFiles ?? []) {
        if (changedSeen.has(file)) {
          return {
            ok: false,
            failure: slowIncomplete(`changedOwnedFiles overlap at ${file}`, { identities: identity }),
          };
        }
        changedSeen.set(file, shard.index);
      }
      for (const file of shard.newOwnedFiles ?? []) {
        if (newSeen.has(file)) {
          return {
            ok: false,
            failure: slowIncomplete(`newOwnedFiles overlap at ${file}`, { identities: identity }),
          };
        }
        newSeen.set(file, shard.index);
      }
    }
    const missingChanged = [...tighteningExpectation.changed].filter((file) => !changedSeen.has(file)).sort();
    if (missingChanged.length > 0) {
      return {
        ok: false,
        failure: slowIncomplete(`tightening changedOwnedFiles incomplete; missing ${missingChanged.join(", ")}`, {
          identities: identity,
        }),
      };
    }
    const missingNew = [...tighteningExpectation.added].filter((file) => !newSeen.has(file)).sort();
    if (missingNew.length > 0) {
      return {
        ok: false,
        failure: slowIncomplete(`tightening newOwnedFiles incomplete; missing ${missingNew.join(", ")}`, {
          identities: identity,
        }),
      };
    }
  }

  const first = validated[0] as SlowValidatedShard;
  const requiredTools = [...new Set([...Object.keys(policy.pins).filter((name) => name !== "trivy"), "stryker"])];
  for (let position = 1; position < validated.length; position += 1) {
    const shard = validated[position] as SlowValidatedShard;
    for (const toolName of requiredTools) {
      const expectedObserved = nonEmptyText(first.tools[toolName]);
      const observed = nonEmptyText(shard.tools[toolName]);
      if (observed !== expectedObserved) {
        return {
          ok: false,
          failure: slowIncomplete(
            `slow shard ${String(shard.index)} tool ${toolName} version ${String(observed)} disagrees with shard 0 ${String(expectedObserved)}; cross-shard tools consensus required`,
            { identities: identity },
          ),
        };
      }
    }
  }
  const summed = sumCounts(validated, slowIncomplete);
  if (!summed.ok) return { ok: false, failure: { ...summed.failure, identities: identity } };
  const counts: SharedShardCounts = summed.counts;
  const score = (100 * counts.Killed) / counts.totalMutants;
  const qualityBuilt = buildSlowQuality({
    identity,
    ownPrKind,
    own,
    mode,
    ratchet: params.ratchet,
    counts,
    score,
    partitionDigest: partition.partitionDigest,
    shardWeights,
    legOrder,
    qualityInputsHash: params.qualityInputsHash,
    shards: validated,
  });
  if (qualityBuilt.failure) return { ok: false, failure: qualityBuilt.failure };
  const consensusTools: Record<string, unknown> = { superman: "0.0.0", ...first.tools };
  const strykerVersion = nonEmptyText(consensusTools.stryker);
  if (!strykerVersion) {
    return { ok: false, failure: slowIncomplete("missing verified stryker tool version", { identities: identity }) };
  }
  return {
    ok: true,
    aggregate: {
      identity,
      prKind: ownPrKind,
      mode,
      counts,
      score,
      excluded: counts.excluded,
      partitionDigest: partition.partitionDigest,
      quality: qualityBuilt.quality,
      shards: validated,
      tools: consensusTools,
      strykerVersion,
    },
  };
}

function buildSlowFailureReceiptInput(params: {
  repo: string;
  failure: MergeFailure;
  identity: MergeIdentity;
  prKind?: SlowPrKind;
  startedAt: string;
  durationMs: number;
}): ReceiptInput {
  const { repo, failure, identity, prKind, startedAt, durationMs } = params;
  return buildAggregateFailureReceiptInput({
    kind: "gate.ci",
    stage: "ci",
    feedback: "scoped",
    satisfiesFullBar: false,
    repo,
    failure,
    identity,
    branch: identity.branch || undefined,
    ...(prKind ? { prKind } : {}),
    tools: { superman: "0.0.0" },
    startedAt,
    durationMs,
  });
}

function buildSlowSuccessReceiptInput(params: {
  repo: string;
  aggregate: SlowAggregateResult;
  scope: readonly string[];
  ownExecution: Record<string, unknown>;
  ownRuntime: Record<string, unknown>;
  startedAt: string;
  durationMs: number;
}): ReceiptInput {
  const { repo, aggregate, scope, ownExecution, ownRuntime, startedAt, durationMs } = params;
  const result: ReceiptResultInput = {
    gate: "G6",
    status: "pass",
    toolVersion: aggregate.strykerVersion,
    engine: STRYKER_ENGINE_NAME,
    version: aggregate.strykerVersion,
    score: aggregate.score,
    rawCounts: { ...aggregate.counts },
    notMeasured: [],
    metrics: {
      mutants: aggregate.counts.totalMutants,
      excluded: aggregate.excluded,
      shards: aggregate.shards.length,
    },
    evidence: {
      algorithm: MUTATION_SHARD_ALGORITHM,
      partitionDigest: aggregate.partitionDigest,
      scope: [...scope],
      shardCount: aggregate.shards.length,
      mode: aggregate.mode,
    },
  };
  return {
    kind: "gate.ci",
    stage: "ci",
    scope: ["G6"],
    feedback: "scoped",
    satisfiesFullBar: false,
    repo,
    baseSha: aggregate.identity.baseSha,
    headSha: aggregate.identity.headSha,
    testedMergeSha: aggregate.identity.testedMergeSha,
    evaluatedSha: aggregate.identity.evaluatedSha,
    branch: aggregate.identity.branch,
    prKind: aggregate.prKind,
    tools: aggregate.tools,
    results: [result],
    inputIntegrity: { status: "pass", scope: "whole-tree" },
    executionIdentity: ownExecution,
    runtimeIdentity: ownRuntime,
    quality: aggregate.quality,
    exitCode: 0,
    verdict: "partial-feedback",
    startedAt,
    durationMs,
  };
}

export async function runSlowMerge(options: SlowMergeOptions): Promise<SlowMergeOutcome> {
  const label = "gate slow-merge";
  const optionError = mergeCommonOptionError(label, options);
  if (optionError) return { code: 2, stdout: "", stderr: optionError };
  const requestedLegs = options.shardLegOrder ?? options.shardLeg ?? options.legOrder ?? ["linux-x64"];
  if (!Array.isArray(requestedLegs)) {
    return { code: 2, stdout: "", stderr: `${label}: --shard-leg must be a list of canonical legs\n` };
  }
  if (options.shardWeights !== undefined && !Array.isArray(options.shardWeights)) {
    return { code: 2, stdout: "", stderr: `${label}: --shard-weights must be a list of positive finite numbers\n` };
  }
  const legOrderCheck = normalizeShardLegOrder(options.expectedShards, requestedLegs);
  if (!legOrderCheck.ok) return { code: 2, stdout: "", stderr: `${label}: ${legOrderCheck.reason}\n` };
  const weightCheck = normalizeShardWeights(options.expectedShards, options.shardWeights);
  if (!weightCheck.ok) return { code: 2, stdout: "", stderr: `${label}: ${weightCheck.reason}\n` };
  const legOrder = legOrderCheck.legs;
  const shardWeights = weightCheck.weights;

  const slowRun = await prepareMergeExecution(options, label);
  if (!slowRun.ok) return { code: 2, stdout: "", stderr: slowRun.stderr };
  const { clock, env, target, root, config, receiptPath } = slowRun;
  try {
    const baseRef = nonEmptyText(options.base) ?? nonEmptyText(env.BASE_SHA) ?? `origin/${config.forge.baseBranch}`;
    const baseSha = (
      await runGit(root, target, ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`])
    ).trim();
    const headCommit = (await runGit(root, target, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    const pushRef = env.GITHUB_EVENT_NAME === "push" ? resolveGithubBranchRef(env) : "";
    const branch = env.HEAD_REF || env.GITHUB_HEAD_REF || (await currentBranch(root, target)) || pushRef;
    let identityForFailure: MergeIdentity = {
      baseSha,
      headSha: headCommit,
      testedMergeSha: headCommit,
      evaluatedSha: headCommit,
      branch,
    };
    let prKindForFailure: SlowPrKind | undefined;
    let identity = identityForFailure;
    let ownPrKind: SlowPrKind | undefined;

    const finishFailure = (failure: MergeFailure): SlowMergeOutcome => {
      const receiptIdentity = failure.identities ?? identityForFailure;
      const durationMs = Math.max(0, Math.round(clock.now().getTime() - clock.startedMs));
      const receiptInput = buildSlowFailureReceiptInput({
        repo: config.forge.repo,
        failure,
        identity: receiptIdentity,
        prKind: prKindForFailure,
        startedAt: clock.startedAt,
        durationMs,
      });
      const written = writeReceiptOutcome(receiptPath, receiptInput, label);
      if (!written.ok) return { code: 2, stdout: "", stderr: written.stderr };
      return { code: 1, stdout: "", stderr: `${failure.reason}\n`, receipt: receiptPath };
    };

    const needsCi =
      env.GITHUB_ACTIONS === "true" ||
      Boolean(env.GITHUB_EVENT_PATH) ||
      env.GITHUB_EVENT_NAME === "pull_request" ||
      env.GITHUB_EVENT_NAME === "push";
    const beforeStatus = await runGit(root, target, ["status", "--porcelain=v1", "-z"]);
    if (beforeStatus.length > 0) {
      if (needsCi) {
        const bestEffortCi = await validateCiHbm(
          root,
          baseSha,
          headCommit,
          branch,
          env,
          target,
          config.forge.baseBranch,
        );
        if (bestEffortCi.ok) identityForFailure = bestEffortCi.identity;
      }
      const bestEffortKind = classifySlowPrKind(identityForFailure.branch, config);
      if (bestEffortKind.ok) prKindForFailure = bestEffortKind.prKind;
      return finishFailure({
        kind: "policy-refusal",
        reason: "G6: slow merge whole-tree inputIntegrity failed: checkout dirty before merge",
        inputIntegrity: { status: "fail", scope: "whole-tree", reason: "whole-tree dirty before merge" },
      });
    }
    const initialPrKind = classifySlowPrKind(branch, config);
    if (initialPrKind.ok) prKindForFailure = initialPrKind.prKind;
    if (needsCi) {
      const ci = await validateCiHbm(root, baseSha, headCommit, branch, env, target, config.forge.baseBranch);
      if (!ci.ok) {
        return finishFailure({
          kind: "policy-refusal",
          reason: `G6: slow merge CI identity refused: ${ci.error}`,
          identities: identityForFailure,
        });
      }
      identity = ci.identity;
      identityForFailure = identity;
    }
    const prKindRes = classifySlowPrKind(identity.branch, config);
    if (!prKindRes.ok) {
      return finishFailure({
        kind: "policy-refusal",
        reason: `G6: slow merge: ${prKindRes.reason}`,
        identities: identity,
      });
    }
    ownPrKind = prKindRes.prKind;
    prKindForFailure = ownPrKind;

    const inspection = await inspectStrykerSlowLane({
      root,
      baseSha: identity.baseSha,
      evaluatedSha: identity.evaluatedSha,
      branch: identity.branch,
      host: options.host,
      env,
    });
    if (!inspection.ok) {
      if (inspection.kind === "tool-error") throw new MergeToolError(inspection.reason);
      return finishFailure({ kind: "policy-refusal", reason: inspection.reason, identities: identity });
    }
    const ratchet = inspection.ratchet;
    const mode: SlowMode | undefined = ratchet.proposed ? "proposed" : ratchet.tightening ? "tightening" : undefined;
    if (!mode) {
      return finishFailure({
        kind: "policy-refusal",
        reason: "G6: slow merge requires a whole-scope proposed baseline refresh/initialization or ratchet tightening",
        identities: identity,
      });
    }
    if (mode === "proposed" && !ratchet.proposed) {
      return finishFailure({
        kind: "policy-refusal",
        reason: "G6: slow merge proposed refresh is missing the proposed ratchet record",
        identities: identity,
      });
    }
    if (mode === "tightening" && !ratchet.candidateRatchet) {
      return finishFailure({
        kind: "policy-refusal",
        reason: "G6: slow merge tightening is missing the candidate ratchet floor",
        identities: identity,
      });
    }
    const qualityInputsHash = nonEmptyText(ratchet.qualityInputsHash);
    if (!qualityInputsHash || !SHA256_RE.test(qualityInputsHash)) {
      return finishFailure({
        kind: "policy-refusal",
        reason: "G6: slow merge ratchet inspection did not resolve a canonical qualityInputsHash",
        identities: identity,
      });
    }
    const policyRes = await loadPolicy(root, identity, inspection.blobSizes, target);
    if (!policyRes.ok) {
      return finishFailure({
        ...policyRes.failure,
        identities: policyRes.failure.identities ?? identity,
      });
    }
    const policy = policyRes.policy;
    const ownLeg = runtimePlatformLeg();
    const ownEnv = { ...env, SUPERMAN_JOB: "g6-slow" };
    const ownExecution: Record<string, unknown> = {
      ...buildExecutionIdentity("ci", identity.evaluatedSha, ownLeg, ownEnv),
      aggregator: false,
    };
    applyProfileIdentity(ownExecution, policy.profiles, ownEnv);
    const ownCheck = validateOwnSlowExecution(ownExecution, policy, ownLeg, env);
    if (!ownCheck.ok) {
      return finishFailure({
        ...ownCheck.failure,
        identities: ownCheck.failure.identities ?? identity,
      });
    }
    const nodeHost = await probeNodeToolHost(root, env, options.host);
    const ownRuntime = buildRuntimeIdentity({ scanRoot: root, nodeHost });
    const runtimeErr = validateOwnSlowRuntime(ownRuntime);
    if (runtimeErr) return finishFailure({ ...runtimeErr, identities: identity });
    if (!ownPrKind) throw new MergeToolError("missing classified PR kind");

    const partitionRes = partitionMutationCorpus({
      evaluatedSha: identity.evaluatedSha,
      scope: policyRes.scope,
      blobSizes: inspection.blobSizes,
      shardCount: options.expectedShards,
      temporalFiles: policy.temporalFiles,
      legOrder,
      shardWeights,
    });
    if (!partitionRes.ok) {
      return finishFailure({ kind: "policy-refusal", reason: partitionRes.reason, identities: identity });
    }
    const partition = partitionRes.partition;
    const loaded = loadShardDirectory(root, options.shards, options.expectedShards, {
      failure: slowIncomplete,
      strictSlowNames: true,
    });
    if (!loaded.ok) {
      return finishFailure({
        ...loaded.failure,
        identities: loaded.failure.identities ?? identity,
      });
    }
    const verifyRes = await verifySlowMerge({
      root,
      target,
      identity,
      ownPrKind,
      own: ownCheck.own,
      policy,
      scope: policyRes.scope,
      inspection: { bootstrap: inspection.bootstrap },
      partition,
      legOrder,
      shardWeights,
      qualityInputsHash,
      mode,
      ratchet: {
        ...(ratchet.proposed ? { proposed: ratchet.proposed } : {}),
        ...(ratchet.baseRatchet ? { baseRatchet: ratchet.baseRatchet } : {}),
        ...(ratchet.candidateRatchet ? { candidateRatchet: ratchet.candidateRatchet } : {}),
      },
      files: loaded.files,
    });
    if (!verifyRes.ok) {
      return finishFailure({
        ...verifyRes.failure,
        identities: verifyRes.failure.identities ?? identity,
      });
    }
    const durationMs = Math.max(0, Math.round(clock.now().getTime() - clock.startedMs));
    const afterStatus = await runGit(root, target, ["status", "--porcelain=v1", "-z"]);
    if (afterStatus.length > 0) {
      return finishFailure({
        kind: "policy-refusal",
        reason: "G6: slow merge whole-tree inputIntegrity failed: checkout mutated during merge",
        inputIntegrity: { status: "fail", scope: "whole-tree", reason: "whole-tree mutated during merge" },
        identities: identity,
      });
    }
    const receiptInput = buildSlowSuccessReceiptInput({
      repo: config.forge.repo,
      aggregate: verifyRes.aggregate,
      scope: policyRes.scope,
      ownExecution,
      ownRuntime,
      startedAt: clock.startedAt,
      durationMs,
    });
    const wrote = writeReceiptOutcome(receiptPath, receiptInput, label);
    if (!wrote.ok) return { code: 2, stdout: "", stderr: wrote.stderr };
    return { code: 0, stdout: "G6: pass\n", stderr: "", receipt: receiptPath };
  } catch (error) {
    if (error instanceof MergeToolError) {
      return { code: 2, stdout: "", stderr: `${label}: ${error.message}\n` };
    }
    throw error;
  }
}
