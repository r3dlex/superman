import { type Dirent, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { type ExecHost, exec } from "../exec.ts";
import { currentBranch, showBlob } from "../git.ts";
import { matchesAny } from "../glob.ts";
import { asObject, nonEmptyText } from "../json.ts";
import { type ReceiptInput, type ReceiptResultInput, writeReceipt } from "../receipt.ts";
import { loadRepoConfig } from "../repoConfig.ts";
import { readSchema, validateSchema } from "../schema.ts";
import { applyProfileIdentity, type ExecutionProfile, parseExecutionProfiles } from "./executionProfiles.ts";
import { loadTreeBlobSizes, MUTATION_SHARD_ALGORITHM, partitionMutationCorpus } from "./mutationShard.ts";
import { lookupEngineQualityProfile, type QualityProfileRecord, readQualityRecord } from "./qualityRecord.ts";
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

class MergeToolError extends Error {}

const SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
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

function criticalFailure(detail: string, extra?: Omit<MergeFailure, "kind" | "reason">): MergeFailure {
  return { kind: "critical-survivor", reason: `G6: nightly corpus critical failure: ${detail}`, ...extra };
}

function policyFailure(detail: string, extra?: Omit<MergeFailure, "kind" | "reason">): MergeFailure {
  return { kind: "policy-refusal", reason: `G6: ${detail}`, ...extra };
}

function hasControlChar(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) as number;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function isValidPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    return asObject(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function versionMajor(raw: string): string | undefined {
  const match = /^v?(\d+)(?:\.|$)/u.exec(raw);
  return match?.[1];
}

function sameStringArray(left: unknown, right: readonly string[]): boolean {
  return (
    Array.isArray(left) &&
    left.length === right.length &&
    left.every((entry, index) => typeof entry === "string" && entry === right[index])
  );
}

function normalizeLegPlatform(leg: string): string {
  return leg === "darwin-arm64" ? "macos-arm64" : leg;
}

function inMutationScope(patterns: readonly string[], file: string): boolean {
  const positive = patterns.filter((pattern) => !pattern.startsWith("!"));
  const negative = patterns.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1));
  if (positive.length === 0) return false;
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

function canonicalReceiptPath(requested: string): string {
  const stat = lstatSync(requested, { throwIfNoEntry: false });
  if (stat !== undefined && !stat.isFile()) throw new MergeToolError(RECEIPT_REFUSED);
  let anchor = requested;
  let anchorStat = stat;
  while (anchorStat === undefined) {
    const parent = dirname(anchor);
    if (parent === anchor) return requested;
    anchor = parent;
    anchorStat = lstatSync(anchor, { throwIfNoEntry: false });
  }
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
  const projectReceipt = projectRel !== undefined && PROJECT_RECEIPT_RE.test(projectRel);
  const gitReceipt = gitRel !== undefined && GIT_RECEIPT_RE.test(gitRel);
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
    const tracked = new Set(trackedRaw.split("\0").filter(Boolean));
    if (tracked.has(projectRel)) throw new MergeToolError(RECEIPT_REFUSED);
  }
  return canonical;
}

function loadShardDirectory(
  root: string,
  shardsInput: string,
  expectedShards: number,
): { ok: true; files: RawShardFile[] } | { ok: false; failure: MergeFailure } {
  const dir = resolve(root, shardsInput);
  let dirStat: ReturnType<typeof lstatSync>;
  try {
    dirStat = lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: false, failure: incomplete(`shard directory missing: ${shardsInput}`) };
    }
    throw new MergeToolError(`cannot inspect shards directory ${shardsInput}: ${(error as Error).message}`);
  }
  if (dirStat.isSymbolicLink()) throw new MergeToolError(`shards path is a symlink: ${shardsInput}`);
  if (!dirStat.isDirectory()) throw new MergeToolError(`shards path is not a directory: ${shardsInput}`);
  let entries: Dirent<string>[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    throw new MergeToolError(`cannot read shards directory ${shardsInput}: ${(error as Error).message}`);
  }
  const sortedEntries = [...entries].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  const receiptSchema = readSchema("receipt");
  const byIndex = new Map<number, RawShardFile>();
  for (const entry of sortedEntries) {
    if (entry.isSymbolicLink()) {
      return { ok: false, failure: incomplete(`symlink ${entry.name} is refused`) };
    }
    if (entry.isDirectory()) {
      return { ok: false, failure: incomplete(`unexpected subdirectory ${entry.name} in flat shard directory`) };
    }
    if (!entry.isFile()) {
      return { ok: false, failure: incomplete(`unexpected non-regular entry ${entry.name} in shard directory`) };
    }
    const full = join(dir, entry.name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      return { ok: false, failure: incomplete(`symlink ${entry.name} is refused`) };
    }
    if (!stat.isFile()) {
      return { ok: false, failure: incomplete(`unexpected non-regular entry ${entry.name} in shard directory`) };
    }
    if (stat.size > MAX_SHARD_RECEIPT_BYTES) {
      return {
        ok: false,
        failure: incomplete(
          `oversized shard receipt ${entry.name} (${String(stat.size)} > ${String(MAX_SHARD_RECEIPT_BYTES)} bytes)`,
        ),
      };
    }
    let raw: string;
    try {
      raw = readFileSync(full, "utf8");
    } catch (error) {
      throw new MergeToolError(`cannot read shard receipt ${entry.name}: ${(error as Error).message}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, failure: incomplete(`malformed JSON or non-JSON shard file ${entry.name}`) };
    }
    const receipt = asObject(parsed);
    if (!receipt) {
      return { ok: false, failure: incomplete(`invalid shard receipt ${entry.name}: root must be a JSON object`) };
    }
    const errors = validateSchema(receipt, receiptSchema);
    if (errors.length) {
      return {
        ok: false,
        failure: incomplete(
          `invalid shard receipt ${entry.name}: ${errors.map((error) => `${error.pointer} ${error.message}`).join("; ")}`,
        ),
      };
    }
    const shard = asObject(asObject(receipt.quality)?.shard);
    if (!shard) {
      return { ok: false, failure: incomplete(`shard file ${entry.name} missing shard report quality.shard`) };
    }
    const rawIndex = shard.shardIndex;
    if (typeof rawIndex !== "number" || !Number.isSafeInteger(rawIndex) || rawIndex < 0) {
      return { ok: false, failure: incomplete(`invalid shard index in ${entry.name}`) };
    }
    if (rawIndex >= expectedShards) {
      return {
        ok: false,
        failure: incomplete(
          `extra shard file ${entry.name} with shard index ${String(rawIndex)} (expected 0..${String(expectedShards - 1)})`,
        ),
      };
    }
    const duplicateOf = byIndex.get(rawIndex);
    if (duplicateOf) {
      return {
        ok: false,
        failure: incomplete(`duplicate shard index ${String(rawIndex)} in ${entry.name} and ${duplicateOf.name}`),
      };
    }
    byIndex.set(rawIndex, { name: entry.name, index: rawIndex, receipt });
  }
  const missing: number[] = [];
  for (let index = 0; index < expectedShards; index += 1) {
    if (!byIndex.has(index)) missing.push(index);
  }
  if (missing.length > 0) {
    return {
      ok: false,
      failure: incomplete(
        `missing shard${missing.length === 1 ? "" : "s"} ${missing.join(", ")} of ${String(expectedShards)}`,
      ),
    };
  }
  return { ok: true, files: [...byIndex.values()].sort((left, right) => left.index - right.index) };
}

function extractIdentities(
  files: readonly RawShardFile[],
): { ok: true; identity: MergeIdentity; runId: number } | { ok: false; failure: MergeFailure } {
  const parsed: Array<{ file: RawShardFile; identity: MergeIdentity; runId: number }> = [];
  for (const file of files) {
    const receipt = file.receipt;
    const index = file.index;
    const identity: Partial<MergeIdentity> = {};
    for (const key of ["baseSha", "headSha", "testedMergeSha", "evaluatedSha"] as const) {
      const raw = receipt[key];
      if (raw === undefined) {
        return { ok: false, failure: incomplete(`shard ${String(index)} missing ${key}`) };
      }
      const value = nonEmptyText(raw);
      if (!value || !SHA_RE.test(value)) {
        return { ok: false, failure: incomplete(`shard ${String(index)} invalid ${key}`) };
      }
      identity[key] = value;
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
    const branchRaw = receipt.branch;
    const branch = branchRaw === undefined ? "" : (nonEmptyText(branchRaw) ?? "");
    parsed.push({
      file,
      identity: { ...(identity as MergeIdentity), branch },
      runId: execId.runId,
    });
  }
  const first = parsed[0];
  if (!first) return { ok: false, failure: incomplete("no shard receipts were loaded") };
  for (const item of parsed.slice(1)) {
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
  if (tool.status === "candidate" || asset.status === "candidate") return undefined;
  const approval = nonEmptyText(asset.approval) ?? nonEmptyText(tool.approval);
  return approval === undefined ? undefined : asset;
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
  if (hashes.some((value) => value === undefined || !SHA256_RE.test(value))) return undefined;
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
      nodeMajor: versionMajor(nodePin) as string,
      digests,
      platforms,
    },
  };
}

function parseDenoLockPin(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const doc = parseJsonObject(raw);
  return nonEmptyText(asObject(doc?.tools)?.deno);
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
    const lockText = await readEvaluatedText(root, identity.evaluatedSha, LOCK_PATH, treeSizes, target);
    if (lockText === undefined) return failPolicy(`${LOCK_PATH} is missing`);
    const lockDoc = parseJsonObject(lockText);
    if (!lockDoc) return failPolicy(`malformed ${LOCK_PATH}`);
    const lockDeno = parseDenoLockPin(lockText);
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
    const dispText = await readEvaluatedText(root, identity.evaluatedSha, DISPOSITIONS_PATH, treeSizes, target);
    if (dispText === undefined) return failPolicy(`${DISPOSITIONS_PATH} is missing`);
    const doc = parseJsonObject(dispText);
    if (!doc) return failPolicy(`malformed ${DISPOSITIONS_PATH}`);
    if (doc.dispositions !== undefined && !Array.isArray(doc.dispositions)) {
      return failPolicy(`${DISPOSITIONS_PATH}: dispositions must be an array`);
    }
    const list = (doc.dispositions as unknown[] | undefined) ?? [];
    temporalFiles = list
      .map((entry) => asObject(entry))
      .filter((entry): entry is Record<string, unknown> => entry !== undefined)
      .filter((entry) => entry.kind === "temporal")
      .map((entry) => nonEmptyText(entry.file))
      .filter((file): file is string => file !== undefined);
  }

  const scope = [...treeSizes.keys()].filter((file) => inMutationScope(scopePatterns, file)).sort();
  if (scope.length === 0) return failPolicy("declared product mutation scope is empty");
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
): { ok: true; counts: ShardCounts } | { ok: false; failure: MergeFailure } {
  const raw = asObject(shard.counts);
  if (!raw) return { ok: false, failure: incomplete(`shard ${String(index)} missing shard report counts`) };
  const counts = {} as ShardCounts;
  for (const key of COUNT_KEYS) {
    const value = raw[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      return {
        ok: false,
        failure: incomplete(`shard ${String(index)} count ${key} must be a non-negative integer`),
      };
    }
    counts[key] = value;
  }
  for (const key of INVALIDATING_KEYS) {
    if (counts[key] > 0) {
      return {
        ok: false,
        failure: incomplete(`shard ${String(index)} invalidating outcome ${key}=${String(counts[key])}`),
      };
    }
  }
  const activeTotal = counts.Killed + counts.Survived + counts.NoCoverage + counts.Timeout;
  if (!Number.isSafeInteger(activeTotal) || activeTotal !== counts.totalMutants) {
    return { ok: false, failure: incomplete(`shard ${String(index)} counts do not sum to totalMutants`) };
  }
  return { ok: true, counts };
}

function validateStringList(
  raw: unknown,
  label: string,
  index: number,
): { ok: true; list: string[] } | { ok: false; failure: MergeFailure } {
  if (!Array.isArray(raw) || !raw.every((entry): entry is string => typeof entry === "string" && entry.length > 0)) {
    return { ok: false, failure: incomplete(`shard ${String(index)} ${label} must be a string array`) };
  }
  for (let i = 1; i < raw.length; i += 1) {
    if ((raw[i - 1] as string) >= (raw[i] as string)) {
      return { ok: false, failure: incomplete(`shard ${String(index)} ${label} must be sorted and unique`) };
    }
  }
  return { ok: true, list: [...raw] };
}

function validateShardBasic(
  file: RawShardFile,
  expectedShards: number,
  policy: MergePolicy,
): { ok: true; shard: ValidatedShard } | { ok: false; failure: MergeFailure } {
  const receipt = file.receipt;
  const index = file.index;
  if (receipt.schema !== "superman.receipt/1") {
    return { ok: false, failure: incomplete(`shard ${String(index)} has invalid schema`) };
  }
  if (receipt.kind !== "gate.nightly" || receipt.stage !== "nightly") {
    return {
      ok: false,
      failure: incomplete(`shard ${String(index)} must be a gate.nightly nightly shard receipt`),
    };
  }
  if (receipt.satisfiesFullBar !== false) {
    return { ok: false, failure: incomplete(`shard ${String(index)} must record satisfiesFullBar false`) };
  }
  if (receipt.verdict !== "pass") {
    const results = Array.isArray(receipt.results) ? receipt.results : [];
    const firstFail = results
      .map((entry) => asObject(entry))
      .find((entry) => entry?.status === "fail" || entry?.status === "deferred");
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
  if (!Array.isArray(receipt.results)) {
    return { ok: false, failure: incomplete(`shard ${String(index)} missing results array`) };
  }
  const results: Record<string, unknown>[] = [];
  for (const rawEntry of receipt.results) {
    const entry = asObject(rawEntry);
    if (!entry) return { ok: false, failure: incomplete(`shard ${String(index)} has invalid result entry`) };
    if (entry.status === "fail" || entry.status === "deferred") {
      const detail = nonEmptyText(entry.reason) ?? String(entry.status);
      return {
        ok: false,
        failure:
          entry.kind === "critical-survivor"
            ? criticalFailure(`shard ${String(index)} failed: ${detail}`)
            : incomplete(`shard ${String(index)} failed: ${detail}`),
      };
    }
    results.push(entry);
  }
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
  const integrity = asObject(rawIntegrity);
  if (!integrity) {
    return { ok: false, failure: incomplete(`shard ${String(index)} inputIntegrity must be an object`) };
  }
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
  for (const [toolName, pinned] of Object.entries(policy.pins)) {
    if (toolName === "trivy" && !results.some((entry) => entry.gate === "G11" && entry.status === "pass")) continue;
    const observed = nonEmptyText(tools[toolName]);
    if (!observed) {
      return { ok: false, failure: incomplete(`shard ${String(index)} missing pinned tool ${toolName}`) };
    }
    if (toolName === "node") {
      if (versionMajor(observed) !== versionMajor(policy.pins.node as string)) {
        return {
          ok: false,
          failure: incomplete(
            `shard ${String(index)} tool node version ${observed} disagrees with pinned major ${String(policy.pins.node)}`,
          ),
        };
      }
    } else if (observed !== pinned) {
      return {
        ok: false,
        failure: incomplete(
          `shard ${String(index)} tool ${toolName} version ${observed} disagrees with pinned ${pinned}`,
        ),
      };
    }
  }
  if (nonEmptyText(tools.stryker) === undefined) {
    return { ok: false, failure: incomplete(`shard ${String(index)} missing stryker tool identity`) };
  }

  const executionIdentity = asObject(receipt.executionIdentity);
  if (!executionIdentity) return { ok: false, failure: incomplete(`shard ${String(index)} missing executionIdentity`) };
  const runtimeIdentity = asObject(receipt.runtimeIdentity);
  if (!runtimeIdentity) return { ok: false, failure: incomplete(`shard ${String(index)} missing runtimeIdentity`) };

  const qualityShard = asObject(asObject(receipt.quality)?.shard);
  if (!qualityShard) {
    return { ok: false, failure: incomplete(`shard ${String(index)} missing shard report quality.shard`) };
  }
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
  const parsedCounts = parseCounts(qualityShard, index);
  if (!parsedCounts.ok) return parsedCounts;
  const counts = parsedCounts.counts;
  const owned = validateStringList(qualityShard.ownedFiles, "quality.shard.ownedFiles", index);
  if (!owned.ok) return owned;
  const notMeasured = validateStringList(qualityShard.notMeasured, "quality.shard.notMeasured", index);
  if (!notMeasured.ok) return notMeasured;
  if (owned.list.length > 0 && counts.totalMutants + counts.excluded === 0) {
    return {
      ok: false,
      failure: incomplete(`shard ${String(index)} truncated shard report: non-empty ownedFiles with zero mutants`),
    };
  }
  if (owned.list.length === 0 && counts.totalMutants !== 0) {
    return {
      ok: false,
      failure: incomplete(`shard ${String(index)} invalid shard counts: empty ownedFiles with mutants`),
    };
  }
  const expectedScore = counts.totalMutants > 0 ? (100 * counts.Killed) / counts.totalMutants : 100;
  if (
    typeof qualityShard.mutationScore !== "number" ||
    !Number.isFinite(qualityShard.mutationScore) ||
    Math.abs(qualityShard.mutationScore - expectedScore) > 1e-9
  ) {
    return {
      ok: false,
      failure: incomplete(`shard ${String(index)} shard mutationScore disagrees with shard counts`),
    };
  }
  if (qualityShard.deadlineMs !== undefined) {
    if (
      typeof qualityShard.deadlineMs !== "number" ||
      !Number.isSafeInteger(qualityShard.deadlineMs) ||
      qualityShard.deadlineMs <= 0 ||
      qualityShard.deadlineMs >= SHARD_JOB_CAP_MS
    ) {
      return {
        ok: false,
        failure: incomplete(`shard ${String(index)} deadlineMs must be strictly below ${String(SHARD_JOB_CAP_MS)}`),
      };
    }
  }
  if (qualityShard.jobCapMs !== undefined && qualityShard.jobCapMs !== SHARD_JOB_CAP_MS) {
    return {
      ok: false,
      failure: incomplete(`shard ${String(index)} jobCapMs must equal ${String(SHARD_JOB_CAP_MS)}`),
    };
  }
  if (qualityShard.dryRunSkipped !== undefined && qualityShard.dryRunSkipped !== true) {
    return { ok: false, failure: incomplete(`shard ${String(index)} must skip the redundant dry run`) };
  }
  if (qualityShard.ownedBytes !== undefined) {
    if (
      typeof qualityShard.ownedBytes !== "number" ||
      !Number.isSafeInteger(qualityShard.ownedBytes) ||
      qualityShard.ownedBytes < 0
    ) {
      return { ok: false, failure: incomplete(`shard ${String(index)} invalid ownedBytes`) };
    }
  }
  if (g6Result.rawCounts !== undefined) {
    const rawCounts = asObject(g6Result.rawCounts);
    if (!rawCounts || COUNT_KEYS.some((key) => rawCounts[key] !== counts[key])) {
      return {
        ok: false,
        failure: incomplete(`shard ${String(index)} G6 rawCounts disagree with quality.shard counts`),
      };
    }
  }
  if (g6Result.score !== undefined) {
    if (typeof g6Result.score !== "number" || Math.abs(g6Result.score - expectedScore) > 1e-9) {
      return { ok: false, failure: incomplete(`shard ${String(index)} G6 score disagrees with shard mutationScore`) };
    }
  }
  if (g6Result.notMeasured !== undefined && !sameStringArray(g6Result.notMeasured, notMeasured.list)) {
    return {
      ok: false,
      failure: incomplete(`shard ${String(index)} G6 notMeasured disagrees with quality.shard.notMeasured`),
    };
  }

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
  } catch {
    return undefined;
  }
}

function validateRuntimeEvidence(
  shard: ValidatedShard,
  policy: MergePolicy,
  expectedLeg: string,
  evaluatedSha: string,
): { ok: true } | { ok: false; failure: MergeFailure } {
  const index = shard.index;
  const deny = (detail: string) => ({
    ok: false as const,
    failure: incomplete(`shard ${String(index)} runtimeIdentity ${detail}`),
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
  const executableSha256 = nonEmptyText(runtime.executableSha256);
  if (!executableSha256 || !SHA256_RE.test(executableSha256)) {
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
  shard: ValidatedShard,
  policy: MergePolicy,
  expectedLeg: string,
): { ok: true } | { ok: false; failure: MergeFailure } {
  const index = shard.index;
  const execId = shard.executionIdentity;
  if (execId.stage !== "gate.nightly") {
    return { ok: false, failure: incomplete(`shard ${String(index)} executionIdentity.stage must be gate.nightly`) };
  }
  if (!isValidPositiveInt(execId.attempt)) {
    return { ok: false, failure: incomplete(`shard ${String(index)} missing or invalid executionIdentity.attempt`) };
  }
  for (const key of ["leg", "platform", "os", "arch", "artifactName", "workflow", "job", "runnerName"] as const) {
    if (nonEmptyText(execId[key]) === undefined) {
      return { ok: false, failure: incomplete(`shard ${String(index)} missing executionIdentity.${key}`) };
    }
  }
  if (execId.runnerEnvironment !== undefined && execId.runnerEnvironment !== "self-hosted") {
    return {
      ok: false,
      failure: incomplete(`shard ${String(index)} executionIdentity.runnerEnvironment must be self-hosted`),
    };
  }
  const access = asObject(execId.access);
  if (
    access?.tokenPermission !== "read-only" ||
    access?.persistedCredentials !== false ||
    access?.privilegedSecrets !== false
  ) {
    return {
      ok: false,
      failure: incomplete(`shard ${String(index)} executionIdentity.access violates the read-only boundary`),
    };
  }
  const profileId = nonEmptyText(execId.profileId);
  const profileHash = nonEmptyText(execId.profileHash);
  if (!profileId) {
    return { ok: false, failure: incomplete(`shard ${String(index)} missing executionIdentity.profileId`) };
  }
  if (!profileHash || !SHA256_RE.test(profileHash)) {
    return {
      ok: false,
      failure: incomplete(`shard ${String(index)} missing or invalid executionIdentity.profileHash`),
    };
  }
  const profile = policy.profiles.find((entry) => entry.id === profileId);
  if (!profile) {
    return { ok: false, failure: incomplete(`shard ${String(index)} unknown execution profile ${profileId}`) };
  }
  if (profile.profileHash !== profileHash) {
    return {
      ok: false,
      failure: incomplete(
        `shard ${String(index)} executionIdentity.profileHash disagrees with approved profile ${profileId}`,
      ),
    };
  }
  if (profile.available === false) {
    return { ok: false, failure: incomplete(`shard ${String(index)} execution profile ${profileId} is unavailable`) };
  }
  if (!profile.jobs.includes(String(execId.job))) {
    return {
      ok: false,
      failure: incomplete(
        `shard ${String(index)} execution profile ${profileId} does not serve job ${String(execId.job)}`,
      ),
    };
  }
  if (execId.platform !== profile.platform || execId.os !== profile.os || execId.arch !== profile.arch) {
    return {
      ok: false,
      failure: incomplete(
        `shard ${String(index)} executionIdentity platform/os/arch disagrees with profile ${profileId}`,
      ),
    };
  }
  if (normalizeLegPlatform(String(execId.leg)) !== normalizeLegPlatform(expectedLeg)) {
    return {
      ok: false,
      failure: incomplete(
        `shard ${String(index)} executionIdentity.leg ${String(execId.leg)} disagrees with shard leg ${expectedLeg}`,
      ),
    };
  }
  if (normalizeLegPlatform(String(execId.leg)) !== profile.platform) {
    return {
      ok: false,
      failure: incomplete(`shard ${String(index)} executionIdentity.leg disagrees with profile ${profileId} platform`),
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
      failure: incomplete(`shard ${String(index)} executionIdentity routing fields disagree with profile ${profileId}`),
    };
  }
  const runnerName = String(execId.runnerName);
  const approvedRunner = profile.approvedRunners.find((runner) => runner.name === runnerName);
  if (!approvedRunner || execId.runnerId !== approvedRunner.id) {
    return {
      ok: false,
      failure: incomplete(`shard ${String(index)} executionIdentity runner is not approved by profile ${profileId}`),
    };
  }
  if (profile.environmentKind === "existing-native") {
    const observed = asObject(execId.nativeInventory);
    const expected = profile.nativeInventory;
    if (
      !observed ||
      !expected ||
      observed.recordedAt !== expected.recordedAt ||
      observed.host !== expected.host ||
      observed.runnerVersion !== expected.runnerVersion
    ) {
      return {
        ok: false,
        failure: incomplete(`shard ${String(index)} nativeInventory disagrees with profile ${profileId}`),
      };
    }
    if (execId.imageDigest !== undefined) {
      return {
        ok: false,
        failure: incomplete(`shard ${String(index)} existing-native profile cannot claim imageDigest`),
      };
    }
  } else if (execId.imageDigest !== profile.imageDigest || execId.imageProvenance !== profile.imageProvenance) {
    return {
      ok: false,
      failure: incomplete(`shard ${String(index)} image identity disagrees with profile ${profileId}`),
    };
  }
  return { ok: true };
}

function validateShardCritical(
  shard: ValidatedShard,
  policy: MergePolicy,
  identity: MergeIdentity,
): { ok: true } | { ok: false; failure: MergeFailure } {
  const index = shard.index;
  const raw = shard.qualityShard.criticalCases;
  if (raw === undefined && policy.critical.length === 0) return { ok: true };
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      failure: criticalFailure(`shard ${String(index)} missing critical acceptance case results`, {
        identities: identity,
      }),
    };
  }
  const observed = new Map<string, { case: string; runner: string; status: string }>();
  for (const entry of raw) {
    const obj = asObject(entry);
    const id = nonEmptyText(obj?.id);
    const testCase = nonEmptyText(obj?.case);
    const runner = nonEmptyText(obj?.runner);
    const status = nonEmptyText(obj?.status);
    if (!obj || !id || !testCase || !runner || !status) {
      return {
        ok: false,
        failure: criticalFailure(`shard ${String(index)} has an invalid critical acceptance case record`, {
          identities: identity,
        }),
      };
    }
    if (observed.has(id)) {
      return {
        ok: false,
        failure: criticalFailure(`shard ${String(index)} has duplicate critical acceptance case ${id}`, {
          identities: identity,
        }),
      };
    }
    observed.set(id, { case: testCase, runner, status });
  }
  const expectedIds = new Set(policy.critical.map((item) => item.id));
  for (const item of policy.critical) {
    const found = observed.get(item.id);
    if (!found) {
      return {
        ok: false,
        failure: criticalFailure(`shard ${String(index)} missing critical acceptance case ${item.id}`, {
          identities: identity,
        }),
      };
    }
    if (found.status !== "pass") {
      return {
        ok: false,
        failure: criticalFailure(
          `shard ${String(index)} critical acceptance case ${item.id} is unresolved (${found.status})`,
          { identities: identity },
        ),
      };
    }
    if (found.case !== item.case || found.runner !== item.runner) {
      return {
        ok: false,
        failure: criticalFailure(`shard ${String(index)} critical acceptance case ${item.id} is mismatched`, {
          identities: identity,
        }),
      };
    }
  }
  for (const id of observed.keys()) {
    if (!expectedIds.has(id)) {
      return {
        ok: false,
        failure: criticalFailure(`shard ${String(index)} has undeclared critical acceptance case ${id}`, {
          identities: identity,
        }),
      };
    }
  }
  return { ok: true };
}

function sumCounts(
  shards: readonly ValidatedShard[],
): { ok: true; counts: ShardCounts } | { ok: false; failure: MergeFailure } {
  const total = {} as ShardCounts;
  for (const key of COUNT_KEYS) total[key] = 0;
  for (const shard of shards) {
    for (const key of COUNT_KEYS) {
      const next = total[key] + shard.counts[key];
      if (!Number.isSafeInteger(next)) {
        return { ok: false, failure: incomplete("aggregate shard counts overflow safe integer range") };
      }
      total[key] = next;
    }
  }
  if (total.totalMutants <= 0) {
    return { ok: false, failure: incomplete("aggregate totalMutants must be positive") };
  }
  const activeTotal = total.Killed + total.Survived + total.NoCoverage + total.Timeout;
  if (!Number.isSafeInteger(activeTotal) || activeTotal !== total.totalMutants) {
    return { ok: false, failure: incomplete("aggregate counts do not sum to totalMutants") };
  }
  for (const key of INVALIDATING_KEYS) {
    if (total[key] > 0) {
      return { ok: false, failure: incomplete(`aggregate invalidating outcome ${key}=${String(total[key])}`) };
    }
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

function runtimeFingerprint(shard: ValidatedShard): string {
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
    if (shard.qualityShard.shardIndex !== expected.id) {
      return {
        ok: false,
        failure: incomplete(`shard ${String(index)} index disagrees with recomputed partition`, {
          identities: identity,
        }),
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
  for (const shard of validated.slice(1)) {
    if (runtimeFingerprint(shard) !== firstFingerprint) {
      return {
        ok: false,
        failure: incomplete(`shard ${String(shard.index)} runtimeIdentity profile disagrees with shard 0`, {
          identities: identity,
        }),
      };
    }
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

function buildFailureReceiptInput(params: {
  repo: string;
  failure: MergeFailure;
  identity: MergeIdentity;
  env: Record<string, string | undefined>;
  startedAt: string;
  durationMs: number;
}): ReceiptInput {
  const { repo, failure, identity, env, startedAt, durationMs } = params;
  const result: ReceiptResultInput = {
    gate: "G6",
    status: "fail",
    kind: failure.kind,
    reason: failure.reason,
  };
  return {
    kind: "gate.nightly",
    stage: "nightly",
    scope: ["G6"],
    satisfiesFullBar: false,
    repo,
    baseSha: identity.baseSha,
    headSha: identity.headSha,
    testedMergeSha: identity.testedMergeSha,
    evaluatedSha: identity.evaluatedSha,
    branch: identity.branch || nonEmptyText(env.HEAD_REF) || undefined,
    tools: { superman: "0.0.0" },
    results: [result],
    ...(failure.quality ? { quality: failure.quality } : {}),
    ...(failure.inputIntegrity ? { inputIntegrity: failure.inputIntegrity } : {}),
    feedback: "full",
    exitCode: 1,
    verdict: "fail",
    startedAt,
    durationMs,
  };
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
  if (
    !Number.isSafeInteger(options.expectedShards) ||
    options.expectedShards < 1 ||
    options.expectedShards > MAX_EXPECTED_SHARDS
  ) {
    return {
      code: 2,
      stdout: "",
      stderr: `${label}: --expected-shards must be an integer between 1 and ${String(MAX_EXPECTED_SHARDS)}\n`,
    };
  }
  if (!options.shards || !options.receipt || hasControlChar(options.shards) || hasControlChar(options.receipt)) {
    return { code: 2, stdout: "", stderr: `${label}: unsafe path argument\n` };
  }
  const clock = beginClock(options.now);
  const env = options.env ?? process.env;
  const target: GitTarget = { host: options.host, env };
  const repo = await loadRepoConfig(options.cwd, target, label);
  if (!repo.ok) return { code: 2, stdout: "", stderr: repo.stderr };
  const { root, config } = repo;
  try {
    const receiptPath = await resolveReceiptPath(root, options.receipt, target);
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
    try {
      writeReceipt(receiptPath, receiptInput);
    } catch (error) {
      return { code: 2, stdout: "", stderr: `${label}: cannot write receipt: ${(error as Error).message}\n` };
    }
    return { code, stdout, stderr, receipt: receiptPath };
  } catch (error) {
    if (error instanceof MergeToolError) {
      return { code: 2, stdout: "", stderr: `${label}: ${error.message}\n` };
    }
    throw error;
  }
}
