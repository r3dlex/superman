import type { CommentsGateConfig, SupermanConfig } from "../config.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import { type CoverageInventoryPolicy, parseCoverageInventoryPolicy } from "../gates/coverage.ts";
import {
  MUTATION_SHARD_ALGORITHM,
  MUTATION_SHARD_LEG_ORDER,
  partitionMutationBlobs,
  type ShardCounts,
  type ShardMergeMetadata,
} from "../gates/mutationShard.ts";
import type { TicketKind } from "../gates/pathPolicy.ts";
import {
  assertCompleteAccounting,
  evaluateGateStatus,
  type G11DelegationDeclaration,
  type GateObservation,
  type GateStatusDeclaration,
  gatesArmedByConfig,
  isG11AbsenceOnlyNa,
  type RuleUnarmedDeclaration,
  readG11FallbackAudit,
  resolveG11Delegation,
  type StageInventoryMap,
  validateRuleUnarmed,
  validateStagePolicy,
  withArmedGates,
} from "../gates/qualityPolicy.ts";
import { baseOnlyTicketKindLabels } from "../gates/traceability.ts";
import { validateReceiptCoverage, validateReplayAndQuality } from "./coverageReplay.ts";
import type { CoverageRetirementDecision } from "./coverageRetirement.ts";
import type { PolicyLoadResult } from "./policyLoader.ts";
import {
  isCommitSha,
  isPositiveInt,
  isSha256Hex,
  type NativePlatformId,
  type PairedJobReceipt,
  type ShardTreeEvidence,
  SLOW_JOB,
  stringArray,
} from "./types.ts";

export type QualityAccountingContext = {
  bootstrap: Record<string, unknown>;
  toolAssets?: Record<string, unknown>;
  coveragePolicy: PolicyLoadResult;
  coverageRetirement?: CoverageRetirementDecision;
  commentsConfig?: CommentsGateConfig;
  wikiConfig?: SupermanConfig["gates"]["wiki"];
  prKind?: "spec" | "ticket" | "chore";
  ticketKind?: TicketKind;
  paired: readonly PairedJobReceipt[];
  legPlatforms: ReadonlyMap<string, NativePlatformId>;
  tree?: ShardTreeEvidence;
};

const GATE_STATUSES = new Set(["pass", "n/a", "unarmed", "fail", "deferred"]);
const G2_TARGET_SUB_GATES = new Set(["G2-typecheck", "G2-test", "G2-critical"]);
const POLICY_STAGES = new Set(["pre-commit", "pre-pr", "ci", "nightly"]);
const SHARD_COUNT_KEYS = [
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
] as const;
const INVALIDATING_COUNT_KEYS = ["CompileError", "RuntimeError", "Ignored", "Pending"] as const;
const OUTER_COUNT_KEYS = [
  "Killed",
  "Survived",
  "NoCoverage",
  "Timeout",
  "CompileError",
  "RuntimeError",
  "Ignored",
  "Pending",
] as const;
const SHARD_LEG_SET = new Set<string>(MUTATION_SHARD_LEG_ORDER);
const PR_KIND_SET = new Set(["spec", "ticket", "chore"]);
const SHARD_MERGE_KEYS = [
  "algorithm",
  "shardCount",
  "partitionDigest",
  "shardWeights",
  "legOrder",
  "qualityInputsHash",
  "headSha",
  "baseSha",
  "testedMergeSha",
  "evaluatedSha",
  "prKind",
  "runId",
  "attempt",
  "repository",
  "workflow",
  "mode",
  "counts",
  "totalMutants",
  "excluded",
  "mutationScore",
  "shards",
] as const;
const SHARD_ENTRY_REQUIRED_KEYS = [
  "shardIndex",
  "job",
  "leg",
  "headSha",
  "baseSha",
  "testedMergeSha",
  "evaluatedSha",
  "runId",
  "attempt",
  "executionIdentity",
  "runtimeIdentity",
  "inputIntegrity",
  "tools",
  "ownedFiles",
  "counts",
  "totalMutants",
  "excluded",
  "criticalCaseIds",
] as const;
const SHARD_ENTRY_TIGHTENING_KEYS = [
  "changedLineChecked",
  "changedOwnedFiles",
  "newOwnedFiles",
  "changedLineBlockingSurvivors",
] as const;
const SHARD_MERGE_LABEL = "quality.shardMerge";

function isNonNegativeInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function checkFields(
  obj: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  label: string,
  reasons: string[],
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!Object.hasOwn(obj, key)) reasons.push(`${label} is missing field ${key}`);
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) reasons.push(`${label} has unexpected field ${key}`);
  }
}

function validateShardCountsValue(raw: unknown, label: string, reasons: string[]): void {
  const obj = asObject(raw);
  if (!obj) {
    reasons.push(`${label} must be an object`);
    return;
  }
  checkFields(obj, SHARD_COUNT_KEYS, [], label, reasons);
  for (const key of SHARD_COUNT_KEYS) {
    if (!isNonNegativeInt(obj[key])) {
      reasons.push(`${label}.${key} must be a non-negative safe integer`);
    }
  }
}

function validateStringArrayField(raw: unknown, label: string, reasons: string[]): string[] | undefined {
  const values = stringArray(raw);
  if (!values) {
    reasons.push(`${label} must be an array of non-empty strings`);
    return undefined;
  }
  if (new Set(values).size !== values.length) {
    reasons.push(`${label} contains duplicate entries`);
    return undefined;
  }
  return values;
}

function validateShardInputIntegrity(raw: unknown, label: string, reasons: string[]): void {
  const obj = asObject(raw);
  if (!obj) {
    reasons.push(`${label} must be an object`);
    return;
  }
  checkFields(obj, ["status", "scope"], ["reason"], label, reasons);
  if (obj.status !== "pass" || obj.scope !== "whole-tree") {
    reasons.push(`${label} must record status pass and scope whole-tree`);
  }
  if (obj.reason !== undefined && !nonEmptyText(obj.reason)) {
    reasons.push(`${label}.reason must be a non-empty string when present`);
  }
}

function validateShardEntry(raw: unknown, index: number, mode: string | undefined, reasons: string[]): void {
  const label = `${SHARD_MERGE_LABEL}.shards[${index}]`;
  const obj = asObject(raw);
  if (!obj) {
    reasons.push(`${label} must be an object`);
    return;
  }
  const required =
    mode === "tightening" ? [...SHARD_ENTRY_REQUIRED_KEYS, ...SHARD_ENTRY_TIGHTENING_KEYS] : SHARD_ENTRY_REQUIRED_KEYS;
  checkFields(obj, required, SHARD_ENTRY_TIGHTENING_KEYS, label, reasons);
  if (obj.shardIndex !== index) reasons.push(`${label}.shardIndex must equal ${index}`);
  if (obj.job !== `g6-slow-shard (${index})`) reasons.push(`${label}.job must be g6-slow-shard (${index})`);
  if (!SHARD_LEG_SET.has(obj.leg as string)) {
    reasons.push(`${label}.leg must be a canonical mutation shard leg`);
  }
  for (const key of ["headSha", "baseSha", "testedMergeSha", "evaluatedSha"] as const) {
    if (!isCommitSha(obj[key])) reasons.push(`${label}.${key} must be a commit SHA`);
  }
  if (!isPositiveInt(obj.runId)) reasons.push(`${label}.runId must be a positive safe integer`);
  if (!isPositiveInt(obj.attempt)) reasons.push(`${label}.attempt must be a positive safe integer`);
  for (const key of ["executionIdentity", "runtimeIdentity", "tools"] as const) {
    if (!asObject(obj[key])) reasons.push(`${label}.${key} must be an object`);
  }
  validateShardInputIntegrity(obj.inputIntegrity, `${label}.inputIntegrity`, reasons);
  validateStringArrayField(obj.ownedFiles, `${label}.ownedFiles`, reasons);
  validateShardCountsValue(obj.counts, `${label}.counts`, reasons);
  if (!isNonNegativeInt(obj.totalMutants)) reasons.push(`${label}.totalMutants must be a non-negative safe integer`);
  if (!isNonNegativeInt(obj.excluded)) reasons.push(`${label}.excluded must be a non-negative safe integer`);
  validateStringArrayField(obj.criticalCaseIds, `${label}.criticalCaseIds`, reasons);
  if (obj.changedLineChecked !== undefined && obj.changedLineChecked !== true) {
    reasons.push(`${label}.changedLineChecked must be true`);
  }
  if (obj.changedOwnedFiles !== undefined) {
    validateStringArrayField(obj.changedOwnedFiles, `${label}.changedOwnedFiles`, reasons);
  }
  if (obj.newOwnedFiles !== undefined) {
    validateStringArrayField(obj.newOwnedFiles, `${label}.newOwnedFiles`, reasons);
  }
  if (obj.changedLineBlockingSurvivors !== undefined && obj.changedLineBlockingSurvivors !== 0) {
    reasons.push(`${label}.changedLineBlockingSurvivors must be 0`);
  }
}

export function validateShardMergeMetadata(
  raw: unknown,
): { ok: true; metadata: ShardMergeMetadata } | { ok: false; reasons: string[] } {
  const reasons: string[] = [];
  const obj = asObject(raw);
  if (!obj) return { ok: false, reasons: [`${SHARD_MERGE_LABEL} must be an object`] };
  checkFields(obj, SHARD_MERGE_KEYS, [], SHARD_MERGE_LABEL, reasons);
  if (obj.algorithm !== MUTATION_SHARD_ALGORITHM) {
    reasons.push(`${SHARD_MERGE_LABEL}.algorithm must be ${MUTATION_SHARD_ALGORITHM}`);
  }
  const shardCount = obj.shardCount;
  const countOk = isPositiveInt(shardCount);
  if (!countOk) reasons.push(`${SHARD_MERGE_LABEL}.shardCount must be a positive safe integer`);
  if (!isSha256Hex(obj.partitionDigest)) reasons.push(`${SHARD_MERGE_LABEL}.partitionDigest must be sha256 hex`);
  if (!Array.isArray(obj.shardWeights)) {
    reasons.push(`${SHARD_MERGE_LABEL}.shardWeights must be an array`);
  } else {
    if (countOk && obj.shardWeights.length !== shardCount) {
      reasons.push(`${SHARD_MERGE_LABEL}.shardWeights length must equal shardCount`);
    }
    for (const weight of obj.shardWeights) {
      if (!Number.isFinite(weight) || (weight as number) <= 0) {
        reasons.push(`${SHARD_MERGE_LABEL}.shardWeights entries must be positive finite numbers`);
        break;
      }
    }
  }
  if (!Array.isArray(obj.legOrder)) {
    reasons.push(`${SHARD_MERGE_LABEL}.legOrder must be an array`);
  } else {
    if (obj.legOrder.length === 0) reasons.push(`${SHARD_MERGE_LABEL}.legOrder must not be empty`);
    if (countOk && obj.legOrder.length > shardCount) {
      reasons.push(`${SHARD_MERGE_LABEL}.legOrder length must not exceed shardCount`);
    }
    for (const leg of obj.legOrder) {
      if (!SHARD_LEG_SET.has(leg as string)) {
        reasons.push(`${SHARD_MERGE_LABEL}.legOrder contains a non-canonical leg`);
        break;
      }
    }
  }
  if (!isSha256Hex(obj.qualityInputsHash)) reasons.push(`${SHARD_MERGE_LABEL}.qualityInputsHash must be sha256 hex`);
  for (const key of ["headSha", "baseSha", "testedMergeSha", "evaluatedSha"] as const) {
    if (!isCommitSha(obj[key])) reasons.push(`${SHARD_MERGE_LABEL}.${key} must be a commit SHA`);
  }
  if (!PR_KIND_SET.has(obj.prKind as string)) {
    reasons.push(`${SHARD_MERGE_LABEL}.prKind must be spec, ticket or chore`);
  }
  if (!isPositiveInt(obj.runId)) reasons.push(`${SHARD_MERGE_LABEL}.runId must be a positive safe integer`);
  if (!isPositiveInt(obj.attempt)) reasons.push(`${SHARD_MERGE_LABEL}.attempt must be a positive safe integer`);
  if (!nonEmptyText(obj.repository)) reasons.push(`${SHARD_MERGE_LABEL}.repository must be a non-empty string`);
  if (!nonEmptyText(obj.workflow)) reasons.push(`${SHARD_MERGE_LABEL}.workflow must be a non-empty string`);
  const mode = obj.mode as string | undefined;
  if (mode !== "proposed" && mode !== "tightening") {
    reasons.push(`${SHARD_MERGE_LABEL}.mode must be proposed or tightening`);
  }
  validateShardCountsValue(obj.counts, `${SHARD_MERGE_LABEL}.counts`, reasons);
  if (!isNonNegativeInt(obj.totalMutants)) {
    reasons.push(`${SHARD_MERGE_LABEL}.totalMutants must be a non-negative safe integer`);
  }
  if (!isNonNegativeInt(obj.excluded)) {
    reasons.push(`${SHARD_MERGE_LABEL}.excluded must be a non-negative safe integer`);
  }
  if (!Number.isFinite(obj.mutationScore)) {
    reasons.push(`${SHARD_MERGE_LABEL}.mutationScore must be a finite number`);
  }
  if (!Array.isArray(obj.shards)) {
    reasons.push(`${SHARD_MERGE_LABEL}.shards must be an array`);
  } else {
    if (obj.shards.length === 0) reasons.push(`${SHARD_MERGE_LABEL}.shards must not be empty`);
    if (countOk && obj.shards.length !== shardCount) {
      reasons.push(`${SHARD_MERGE_LABEL}.shards length must equal shardCount`);
    }
    for (const [index, shard] of obj.shards.entries()) {
      validateShardEntry(shard, index, mode, reasons);
    }
  }
  if (reasons.length > 0) return { ok: false, reasons };
  return { ok: true, metadata: raw as ShardMergeMetadata };
}

function expectedCriticalIds(
  bootstrap: Record<string, unknown>,
  prefix: string,
  reasons: string[],
): { ok: true; ids: string[] } | { ok: false } {
  const quality = asObject(bootstrap.quality);
  const mutation = quality ? asObject(quality.mutation) : undefined;
  const critical = mutation?.critical;
  if (!Array.isArray(critical) || critical.length !== 8) {
    reasons.push(`${prefix} requires bootstrap.json quality.mutation.critical to declare 8 critical cases`);
    return { ok: false };
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of critical) {
    const id = nonEmptyText(asObject(item)?.id);
    if (!id || seen.has(id)) {
      reasons.push(`${prefix} requires bootstrap.json quality.mutation.critical to contain 8 unique ids`);
      return { ok: false };
    }
    seen.add(id);
    ids.push(id);
  }
  return { ok: true, ids };
}

function validateShardCountsAccounting(metadata: ShardMergeMetadata, prefix: string, reasons: string[]): ShardCounts {
  const summed: ShardCounts = {
    Killed: 0,
    Survived: 0,
    NoCoverage: 0,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 0,
    totalMutants: 0,
  };
  for (const [index, shard] of metadata.shards.entries()) {
    const label = `${prefix} shard ${index}`;
    for (const key of SHARD_COUNT_KEYS) summed[key] += shard.counts[key];
    if (shard.counts.totalMutants !== shard.totalMutants) {
      reasons.push(`${label} totalMutants disagrees with counts.totalMutants`);
    }
    if (shard.counts.excluded !== shard.excluded) {
      reasons.push(`${label} excluded disagrees with counts.excluded`);
    }
    const scored = shard.counts.Killed + shard.counts.Survived + shard.counts.NoCoverage + shard.counts.Timeout;
    if (scored !== shard.counts.totalMutants) {
      reasons.push(`${label} scored counts do not sum to totalMutants`);
    }
    for (const key of INVALIDATING_COUNT_KEYS) {
      if (shard.counts[key] !== 0) reasons.push(`${label} reports non-zero invalidating count ${key}`);
    }
  }
  for (const key of SHARD_COUNT_KEYS) {
    if (metadata.counts[key] !== summed[key]) {
      reasons.push(`${prefix} counts.${key} disagrees with the sum across shards`);
    }
  }
  if (metadata.counts.totalMutants !== metadata.totalMutants) {
    reasons.push(`${prefix} totalMutants disagrees with counts.totalMutants`);
  }
  if (metadata.counts.excluded !== metadata.excluded) {
    reasons.push(`${prefix} excluded disagrees with counts.excluded`);
  }
  if (metadata.totalMutants !== summed.totalMutants) {
    reasons.push(`${prefix} totalMutants disagrees with the sum across shards`);
  }
  if (metadata.excluded !== summed.excluded) {
    reasons.push(`${prefix} excluded disagrees with the sum across shards`);
  }
  if (summed.totalMutants <= 0) reasons.push(`${prefix} totalMutants across shards must be positive`);
  return summed;
}

function validateOuterQualityCounts(
  quality: Record<string, unknown>,
  summed: ShardCounts,
  prefix: string,
  reasons: string[],
): void {
  const outerCounts = asObject(quality.counts);
  if (!outerCounts) {
    reasons.push(`${prefix} outer g6-slow quality.counts is missing`);
  } else {
    for (const key of OUTER_COUNT_KEYS) {
      if (!Object.hasOwn(outerCounts, key)) {
        reasons.push(`${prefix} outer g6-slow quality.counts.${key} is missing`);
        continue;
      }
      const value = outerCounts[key];
      if (!isNonNegativeInt(value)) {
        reasons.push(`${prefix} outer g6-slow quality.counts.${key} must be a non-negative safe integer`);
        continue;
      }
      if (value !== summed[key]) {
        reasons.push(`${prefix} outer g6-slow quality.counts.${key} disagrees with the sum across shards`);
      }
      if ((INVALIDATING_COUNT_KEYS as readonly string[]).includes(key) && value !== 0) {
        reasons.push(`${prefix} outer g6-slow quality.counts.${key} must be zero`);
      }
    }
  }
  if (!isNonNegativeInt(quality.totalMutants)) {
    reasons.push(`${prefix} outer g6-slow quality.totalMutants must be a non-negative safe integer`);
  } else {
    if (quality.totalMutants <= 0) reasons.push(`${prefix} outer g6-slow quality.totalMutants must be positive`);
    if (quality.totalMutants !== summed.totalMutants) {
      reasons.push(`${prefix} outer g6-slow quality.totalMutants disagrees with the sum across shards`);
    }
  }
}

function validateShardTreeAccounting(
  metadata: ShardMergeMetadata,
  tree: ShardTreeEvidence | undefined,
  prefix: string,
  reasons: string[],
): void {
  if (tree?.status === "invalid") {
    for (const reason of tree.reasons) reasons.push(`${prefix} ${reason}`);
    return;
  }
  if (tree?.status !== "loaded") {
    reasons.push(`${prefix} requires loaded Forge Git-tree evidence`);
    return;
  }
  const partitionRes = partitionMutationBlobs({
    blobs: tree.blobs,
    temporalFiles: tree.temporalFiles,
    evaluatedSha: metadata.evaluatedSha,
    shardCount: metadata.shardCount,
    legOrder: metadata.legOrder,
    shardWeights: metadata.shardWeights,
  });
  if (!partitionRes.ok) {
    reasons.push(`${prefix} ${partitionRes.reason}`);
    return;
  }
  const partition = partitionRes.partition;
  if (partition.partitionDigest !== metadata.partitionDigest) {
    reasons.push(`${prefix} partitionDigest disagrees with evaluatedSha Git tree partition`);
  }
  const scopeSet = new Set(partition.scope);
  const owned = new Set<string>();
  for (const [index, shard] of metadata.shards.entries()) {
    const partitionShard = partition.shards[index];
    const expectedFiles = partitionShard.files;
    if (JSON.stringify(shard.ownedFiles) !== JSON.stringify(expectedFiles)) {
      reasons.push(`${prefix} shard ${index} ownedFiles disagree with evaluatedSha Git tree partition`);
    }
    if (shard.leg !== partitionShard.leg) {
      reasons.push(`${prefix} shard ${index} leg disagrees with evaluatedSha Git tree partition`);
    }
    for (const file of shard.ownedFiles) {
      if (owned.has(file)) reasons.push(`${prefix} shard ${index} ownedFiles overlap on ${file}`);
      owned.add(file);
      if (!scopeSet.has(file)) reasons.push(`${prefix} shard ${index} ownedFiles contain out-of-scope ${file}`);
    }
  }
  for (const file of partition.scope) {
    if (!owned.has(file)) reasons.push(`${prefix} shards omit scope file ${file}`);
  }
}

function validateShardMergeAccounting(
  metadata: ShardMergeMetadata,
  quality: Record<string, unknown>,
  bootstrap: Record<string, unknown>,
  tree: ShardTreeEvidence | undefined,
  jobName: string,
  reasons: string[],
): void {
  const prefix = `execution identity: job ${jobName}: quality.shardMerge`;
  const summed = validateShardCountsAccounting(metadata, prefix, reasons);
  validateOuterQualityCounts(quality, summed, prefix, reasons);
  if (summed.totalMutants > 0) {
    const conservative = (100 * summed.Killed) / summed.totalMutants;
    if (metadata.mutationScore !== conservative) {
      reasons.push(`${prefix} mutationScore disagrees with the conservative shard sum`);
    }
    const outerScore = quality.score;
    if (!Number.isFinite(outerScore)) {
      reasons.push(`${prefix} outer g6-slow quality.score must be a finite number`);
    } else {
      if (outerScore !== conservative) {
        reasons.push(`${prefix} outer g6-slow quality.score disagrees with the conservative shard sum`);
      }
      if (metadata.mutationScore !== outerScore) {
        reasons.push(`${prefix} mutationScore disagrees with outer g6-slow quality.score`);
      }
    }
    if (quality.score !== undefined && quality.mutationScore !== undefined && quality.score !== quality.mutationScore) {
      reasons.push(`${prefix} outer g6-slow quality.score disagrees with quality.mutationScore`);
    }
  }
  if (quality.mode !== undefined && quality.mode !== metadata.mode) {
    reasons.push(`${prefix} mode disagrees with outer g6-slow quality.mode`);
  }
  const critical = expectedCriticalIds(bootstrap, prefix, reasons);
  if (critical.ok) {
    for (const [index, shard] of metadata.shards.entries()) {
      const recorded = new Set(shard.criticalCaseIds);
      const declaredOk =
        shard.criticalCaseIds.length === critical.ids.length && critical.ids.every((id) => recorded.has(id));
      if (!declaredOk) {
        reasons.push(`${prefix} shard ${index} criticalCaseIds do not account for all declared critical cases`);
      }
    }
  }
  validateShardTreeAccounting(metadata, tree, prefix, reasons);
}

function isPolicyStage(value: unknown): value is GateStatusDeclaration["stage"] {
  return POLICY_STAGES.has(value as string);
}

function normalizePlatformLeg(leg: string): string {
  return leg === "darwin-arm64" ? "macos-arm64" : leg;
}

function parseScopedFields(
  raw: unknown,
): { obj: Record<string, unknown>; stage: GateStatusDeclaration["stage"]; leg: string; reason: string } | undefined {
  const obj = asObject(raw);
  if (!obj) return undefined;
  const leg = nonEmptyText(obj.leg);
  const reason = nonEmptyText(obj.reason);
  if (!isPolicyStage(obj.stage) || !leg || !reason) return undefined;
  return { obj, stage: obj.stage, leg: normalizePlatformLeg(leg), reason };
}

function parseGateDeclarations(raw: unknown, errors: string[]): GateStatusDeclaration[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push("execution identity: bootstrap.json declarations must be an array");
    return [];
  }
  const out: GateStatusDeclaration[] = [];
  for (const item of raw) {
    const base = parseScopedFields(item);
    const gate = base && nonEmptyText(base.obj.gate);
    const status = base?.obj.status;
    if (!gate || (status !== "n/a" && status !== "unarmed")) {
      errors.push("execution identity: bootstrap.json contains an invalid gate declaration");
      continue;
    }
    out.push({ gate, stage: base.stage, leg: base.leg, status, reason: base.reason });
  }
  return out;
}

function parseRuleDeclarations(raw: unknown, errors: string[]): RuleUnarmedDeclaration[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push("execution identity: bootstrap.json ruleDeclarations must be an array");
    return [];
  }
  const out: RuleUnarmedDeclaration[] = [];
  for (const item of raw) {
    const base = parseScopedFields(item);
    const rule = base && nonEmptyText(base.obj.rule);
    if (!rule) {
      errors.push("execution identity: bootstrap.json contains an invalid rule declaration");
      continue;
    }
    out.push({ rule, stage: base.stage, leg: base.leg, reason: base.reason });
  }
  return out;
}

function parseG11Delegations(raw: unknown, errors: string[]): G11DelegationDeclaration[] {
  if (raw === undefined) return [];
  const root = asObject(raw);
  if (!root) {
    errors.push("execution identity: bootstrap.json delegations must be an object");
    return [];
  }
  if (root.G11 === undefined) return [];
  const g11 = asObject(root.G11);
  if (!g11) {
    errors.push("execution identity: bootstrap.json delegations must be an object");
    return [];
  }
  const out: G11DelegationDeclaration[] = [];
  for (const stage of ["ci", "nightly"] as const) {
    if (g11[stage] === undefined) continue;
    const stageMap = asObject(g11[stage]);
    if (!stageMap) {
      errors.push(`execution identity: bootstrap.json delegations.G11.${stage} must be an object`);
      continue;
    }
    for (const [leg, entry] of Object.entries(stageMap)) {
      const obj = asObject(entry);
      const delegatedTo = obj && nonEmptyText(obj.delegatedTo);
      const reason = obj && nonEmptyText(obj.reason);
      if (!delegatedTo || !reason) {
        errors.push(`execution identity: invalid G11 delegation for ${stage}/${leg}`);
        continue;
      }
      out.push({
        stage,
        leg: normalizePlatformLeg(leg),
        delegatedTo: normalizePlatformLeg(delegatedTo),
        reason,
      });
    }
  }
  return out;
}

function extractResults(receipt: Record<string, unknown>): Record<string, unknown>[] {
  if (!Array.isArray(receipt.results)) return [];
  return receipt.results.map(asObject).filter((entry): entry is Record<string, unknown> => entry !== undefined);
}

function buildDynamicDeclarations(
  prKind: "spec" | "ticket" | "chore" | undefined,
  ticketKind: TicketKind | undefined,
  leg: string,
): GateStatusDeclaration[] {
  const dynamic: GateStatusDeclaration[] = [];
  if (prKind === "spec" || prKind === "chore") {
    dynamic.push(
      { gate: "G8", stage: "ci", leg, status: "n/a", reason: "non-ticket PR" },
      { gate: "G9", stage: "ci", leg, status: "n/a", reason: "non-ticket PR" },
    );
  } else {
    const labels = baseOnlyTicketKindLabels(ticketKind);
    if (labels) {
      const reason = labels.declarationReason;
      dynamic.push(
        { gate: "G6", stage: "ci", leg, status: "n/a", reason },
        { gate: "G9", stage: "ci", leg, status: "n/a", reason },
      );
    }
  }
  return dynamic;
}

function validateRuleUnarmedList(
  receipt: Record<string, unknown>,
  ruleDecls: readonly RuleUnarmedDeclaration[],
  leg: string,
  jobName: string,
  reasons: string[],
): void {
  if (receipt.unarmed === undefined) return;
  if (!Array.isArray(receipt.unarmed)) {
    reasons.push(`execution identity: job ${jobName} receipt unarmed field must be an array`);
    return;
  }
  const rules: string[] = [];
  for (const item of receipt.unarmed) {
    const obj = asObject(item);
    const rule = obj ? nonEmptyText(obj.rule) : undefined;
    if (!rule) {
      reasons.push(`execution identity: job ${jobName} receipt contains invalid unarmed rule entry`);
      continue;
    }
    rules.push(rule);
  }
  const check = validateRuleUnarmed(rules, ruleDecls, { stage: "ci", leg });
  for (const err of check.errors) reasons.push(`execution identity: job ${jobName}: ${err}`);
}

type AccountingContext = {
  expectedGates: readonly string[];
  armedGates: readonly string[];
  declarations: readonly GateStatusDeclaration[];
  ruleDeclarations: readonly RuleUnarmedDeclaration[];
  g11Delegations: readonly G11DelegationDeclaration[];
  slowJobName: string;
  coveragePolicy?: CoverageInventoryPolicy;
  coverageRetirement: CoverageRetirementDecision;
  requireCoverage: boolean;
  prKind?: "spec" | "ticket" | "chore";
  ticketKind?: TicketKind;
  bootstrap: Record<string, unknown>;
  toolAssets?: Record<string, unknown>;
  tree?: ShardTreeEvidence;
};

type LegAccountingTrack = {
  g11CoveredPlatforms: Set<string>;
  g11DelegationsNeeded: { job: string; target: string }[];
  deferredG6Jobs: { job: string; headSha: unknown; baseSha: unknown; testedMergeSha: unknown }[];
  g6SlowReceipts: Record<string, unknown>[];
};

function resolveAccountingToolPin(ctx: AccountingContext, tool: "trivy" | "deno"): string | undefined {
  return nonEmptyText(asObject(ctx.bootstrap.tools)?.[tool]) ?? nonEmptyText(asObject(ctx.toolAssets?.[tool])?.version);
}

function validateGateEntry(
  entry: Record<string, unknown>,
  jobName: string,
  leg: string,
  ctx: AccountingContext,
  track: LegAccountingTrack,
  reasons: string[],
): void {
  const gate = nonEmptyText(entry.gate);
  const status = entry.status;
  if (!gate || !GATE_STATUSES.has(status as string)) {
    reasons.push(`execution identity: job ${jobName} has invalid gate result entry`);
    return;
  }
  if (status === "deferred" && gate !== "G6") {
    reasons.push(`execution identity: job ${jobName} reported deferred for ${gate}; only G6 may defer`);
    return;
  }
  if (gate === "G11" && status === "n/a") {
    const resolution = resolveG11Delegation(ctx.g11Delegations, { stage: "ci", leg });
    if (!resolution.ok) {
      reasons.push(`execution identity: job ${jobName}: ${resolution.reason}`);
      return;
    }
    if (resolution.mode === "run-local") {
      if (!isG11AbsenceOnlyNa(entry)) {
        reasons.push(`execution identity: job ${jobName} cannot mark G11 n/a on ${leg}`);
        return;
      }
      const allDecls = [...ctx.declarations, ...buildDynamicDeclarations(ctx.prKind, ctx.ticketKind, leg)];
      const verdict = evaluateGateStatus({ gate: "G11", status: "n/a", reason: entry.reason as string }, allDecls, {
        stage: "ci",
        leg,
      });
      if (!verdict.ok) {
        reasons.push(`execution identity: job ${jobName}: ${verdict.reason}`);
        return;
      }
      if (verdict.reason !== entry.reason) {
        reasons.push(`execution identity: job ${jobName} G11 absence-only n/a reason disagrees with its declaration`);
        return;
      }
      const pinnedTrivy = resolveAccountingToolPin(ctx, "trivy");
      if (pinnedTrivy && entry.toolVersion !== pinnedTrivy) {
        reasons.push(
          `execution identity: job ${jobName} G11 toolVersion ${String(entry.toolVersion)} disagrees with pinned trivy ${pinnedTrivy}`,
        );
        return;
      }
      track.g11CoveredPlatforms.add(leg);
      return;
    }
    if (entry.delegatedTo !== resolution.delegatedTo) {
      reasons.push(
        `execution identity: job ${jobName} G11 delegation target ${String(entry.delegatedTo)} does not match ${resolution.delegatedTo}`,
      );
      return;
    }
    track.g11DelegationsNeeded.push({ job: jobName, target: resolution.delegatedTo });
    return;
  }
  if (gate === "G11" && status === "pass") {
    const entryTrivy = nonEmptyText(entry.toolVersion);
    const pinnedTrivy = resolveAccountingToolPin(ctx, "trivy");
    if (entryTrivy && pinnedTrivy && entryTrivy !== pinnedTrivy) {
      reasons.push(
        `execution identity: job ${jobName} G11 toolVersion ${entryTrivy} disagrees with pinned trivy ${pinnedTrivy}`,
      );
      return;
    }
    const fallback = readG11FallbackAudit(entry);
    if (fallback) {
      if (!fallback.ok) {
        reasons.push(`execution identity: job ${jobName}: ${fallback.reason}`);
        return;
      }
      const pinnedDeno = resolveAccountingToolPin(ctx, "deno");
      if (pinnedDeno && fallback.evidence.version !== pinnedDeno) {
        reasons.push(
          `execution identity: job ${jobName} G11 fallback audit deno ${fallback.evidence.version} disagrees with pinned ${pinnedDeno}`,
        );
        return;
      }
    }
    track.g11CoveredPlatforms.add(leg);
  }
  if (status === "unarmed" && ctx.armedGates.includes(gate)) {
    reasons.push(
      `execution identity: job ${jobName}: ${gate}: superman.config.json arms this gate, so an unarmed result is refused`,
    );
    return;
  }
  const observation: GateObservation = {
    gate,
    status: status as GateObservation["status"],
    reason: entry.reason as string | undefined,
    evaluatedUnits: entry.evaluatedUnits as number | undefined,
  };
  const allDecls = [...ctx.declarations, ...buildDynamicDeclarations(ctx.prKind, ctx.ticketKind, leg)];
  const verdict = evaluateGateStatus(observation, allDecls, { stage: "ci", leg });
  if (!verdict.ok) {
    reasons.push(`execution identity: job ${jobName}: ${verdict.reason ?? `${gate} failed`}`);
  }
}

function validateG2SubResult(
  gate: string,
  entry: Record<string, unknown>,
  jobName: string,
  seenG2Targets: Set<string>,
  reasons: string[],
): void {
  const target = nonEmptyText(entry.target);
  if (!target) {
    reasons.push(`execution identity: job ${jobName}: ${gate} sub-result missing target`);
    return;
  }
  const pairKey = `${gate}\0${target}`;
  if (seenG2Targets.has(pairKey)) {
    reasons.push(`execution identity: job ${jobName}: duplicate ${gate} target sub-result: ${target}`);
  } else {
    seenG2Targets.add(pairKey);
  }
  if (gate === "G2-critical" && entry.cached !== undefined) {
    reasons.push(`execution identity: job ${jobName}: G2-critical sub-result cannot reuse a cached pass`);
  }
}

function validateLegAccounting(
  item: PairedJobReceipt,
  leg: NativePlatformId,
  ctx: AccountingContext,
  track: LegAccountingTrack,
  reasons: string[],
): void {
  const { job, receipt } = item;
  const results = extractResults(receipt);
  const quality = asObject(receipt.quality);
  if (quality && Object.hasOwn(quality, "shard") && quality.shard !== undefined) {
    reasons.push(`execution identity: job ${job.name} receipt carrying partial quality.shard evidence is refused`);
  }
  const shardMergePresent =
    quality !== undefined && Object.hasOwn(quality, "shardMerge") && quality.shardMerge !== undefined;
  if (job.name === ctx.slowJobName) {
    const g6 = results.find((entry) => entry.gate === "G6");
    if (shardMergePresent && quality) {
      if (g6?.status !== "pass") {
        reasons.push(
          `execution identity: job ${job.name} quality.shardMerge requires G6 pass, not G6 ${String(g6?.status ?? "missing")}`,
        );
      }
      if (quality.ratchetOk !== true) {
        reasons.push(
          `execution identity: job ${job.name} quality.ratchetOk must be true when quality.shardMerge is present`,
        );
      }
      if (quality.criticalSurvivors !== 0) {
        reasons.push(
          `execution identity: job ${job.name} quality.criticalSurvivors must be 0 when quality.shardMerge is present`,
        );
      }
      const parsed = validateShardMergeMetadata(quality.shardMerge);
      if (!parsed.ok) {
        for (const reason of parsed.reasons) reasons.push(`execution identity: job ${job.name}: ${reason}`);
      } else {
        validateShardMergeAccounting(parsed.metadata, quality, ctx.bootstrap, ctx.tree, job.name, reasons);
      }
    }
    if (g6?.status === "pass") {
      track.g6SlowReceipts.push(receipt);
    } else if (g6?.status !== "n/a" || !nonEmptyText(g6.reason)) {
      reasons.push(`execution identity: slow-lane job ${job.name} must report G6 pass or reasoned n/a`);
    }
    validateReplayAndQuality({ receipt, jobName: job.name }, reasons);
    return;
  }
  if (shardMergePresent) {
    reasons.push(`execution identity: job ${job.name} receipt must not carry quality.shardMerge`);
  }
  const g6Deferred =
    receipt.verdict === "deferred" && results.some((entry) => entry.gate === "G6" && entry.status === "deferred");
  if (receipt.feedback !== "full" || (receipt.satisfiesFullBar !== true && !g6Deferred)) {
    reasons.push(`execution identity: job ${job.name} must report full CI feedback satisfying the full bar`);
  }
  const recordedGates: string[] = [];
  for (const entry of results) {
    const gate = nonEmptyText(entry.gate);
    if (gate) recordedGates.push(gate);
  }
  const expectedSet = new Set(ctx.expectedGates);
  for (const optionalGate of ["G12", "G13"] as const) {
    if (!expectedSet.has(optionalGate) && recordedGates.filter((gate) => gate === optionalGate).length > 1) {
      reasons.push(`execution identity: job ${job.name}: duplicate gate result recorded: ${optionalGate}`);
    }
  }
  const accountingGates = recordedGates.filter(
    (gate) => expectedSet.has(gate) || (gate !== "G12" && gate !== "G13" && !G2_TARGET_SUB_GATES.has(gate)),
  );
  const completeness = assertCompleteAccounting(ctx.expectedGates, accountingGates);
  for (const err of completeness.errors) reasons.push(`execution identity: job ${job.name}: ${err}`);
  const seenG2Targets = new Set<string>();
  for (const entry of results) {
    validateGateEntry(entry, job.name, leg, ctx, track, reasons);
    const gate = nonEmptyText(entry.gate);
    if (gate && G2_TARGET_SUB_GATES.has(gate)) {
      validateG2SubResult(gate, entry, job.name, seenG2Targets, reasons);
    }
    if (entry.gate === "G6" && entry.status === "deferred") {
      track.deferredG6Jobs.push({
        job: job.name,
        headSha: receipt.headSha,
        baseSha: receipt.baseSha,
        testedMergeSha: receipt.testedMergeSha,
      });
    }
  }
  validateRuleUnarmedList(receipt, ctx.ruleDeclarations, leg, job.name, reasons);
  validateReceiptCoverage(receipt, job.name, ctx.coveragePolicy, ctx.requireCoverage, reasons, ctx.coverageRetirement);
  const g9Pass = results.some((entry) => entry.gate === "G9" && entry.status === "pass");
  validateReplayAndQuality(
    { receipt, jobName: job.name, requiredReplay: g9Pass ? ctx.ticketKind : undefined },
    reasons,
  );
}

export function evaluateQualityAccounting(input: QualityAccountingContext): string[] {
  const reasons: string[] = [];
  const stagesObj = asObject(input.bootstrap.stages);
  const stageCheck = validateStagePolicy((stagesObj ?? {}) as StageInventoryMap);
  for (const err of stageCheck.errors) reasons.push(`execution identity: bootstrap.json: ${err}`);
  const ciStage = stagesObj ? asObject(stagesObj.ci) : undefined;
  const rawExpectedGates = ciStage ? (stringArray(ciStage.gates) ?? []) : [];
  const armedGates = gatesArmedByConfig({ wiki: input.wikiConfig, comments: input.commentsConfig });
  const expectedGates = withArmedGates(rawExpectedGates, armedGates);

  let coveragePolicy: CoverageInventoryPolicy | undefined;
  let requireCoverage = false;
  if (input.coveragePolicy.status === "invalid") {
    reasons.push(`execution identity: ${input.coveragePolicy.reason}`);
  } else if (input.coveragePolicy.status === "ok") {
    const parsedCov = parseCoverageInventoryPolicy(input.coveragePolicy.data);
    if (!parsedCov.ok) {
      for (const err of parsedCov.errors) reasons.push(`execution identity: ${err}`);
    } else {
      coveragePolicy = parsedCov.policy;
      requireCoverage = true;
    }
  }

  const ctx: AccountingContext = {
    expectedGates,
    armedGates,
    declarations: parseGateDeclarations(input.bootstrap.declarations, reasons),
    ruleDeclarations: parseRuleDeclarations(input.bootstrap.ruleDeclarations, reasons),
    g11Delegations: parseG11Delegations(input.bootstrap.delegations, reasons),
    slowJobName: nonEmptyText(input.bootstrap.g6SlowJob) ?? SLOW_JOB,
    coveragePolicy,
    coverageRetirement: input.coverageRetirement ?? { inventories: [] },
    requireCoverage,
    prKind: input.prKind,
    ticketKind: input.ticketKind,
    bootstrap: input.bootstrap,
    toolAssets: input.toolAssets,
    tree: input.tree,
  };
  const track: LegAccountingTrack = {
    g11CoveredPlatforms: new Set(),
    g11DelegationsNeeded: [],
    deferredG6Jobs: [],
    g6SlowReceipts: [],
  };

  for (const item of input.paired) {
    const leg = input.legPlatforms.get(item.job.name);
    if (!leg) continue;
    validateLegAccounting(item, leg, ctx, track, reasons);
  }

  for (const needed of track.g11DelegationsNeeded) {
    if (!track.g11CoveredPlatforms.has(needed.target)) {
      reasons.push(
        `execution identity: job ${needed.job} delegated G11 to ${needed.target}, but no required ${needed.target} leg passed G11`,
      );
    }
  }

  for (const deferred of track.deferredG6Jobs) {
    const resolved = track.g6SlowReceipts.some(
      (slow) =>
        slow.headSha === deferred.headSha &&
        slow.baseSha === deferred.baseSha &&
        slow.testedMergeSha === deferred.testedMergeSha,
    );
    if (!resolved) {
      reasons.push(
        `execution identity: job ${deferred.job} deferred G6, but no matching ${ctx.slowJobName} receipt passed G6`,
      );
    }
  }

  return reasons;
}
export { loadShardTreeEvidence } from "./forgeTree.ts";
