import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AffectedReceiptBlock, SafetyLedgerSummary } from "../affected/types.ts";
import { isGateQuarantined } from "../cache/eligibility.ts";
import { hashBytes } from "../cache/key.ts";
import { isStageGateCacheActive, prepareStageGateCache, type StageGateCacheContext } from "../cache/stageContext.ts";
import type { MatchedExecutionProfileInput } from "../cache/stageInputs.ts";
import type { GateCacheRuntimeOptions } from "../cache/types.ts";
import { canonicalJson } from "../canonicalJson.ts";
import type { CommentsGateConfig, SupermanConfig, TypecheckCommands, WazaGateConfig } from "../config.ts";
import { configPairPendingMessage, pendingConfigPairTemp } from "../configPair.ts";
import { locateRegularFileInRoot } from "../core/fsSafe.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import {
  type ExecHost,
  exec,
  execBytes,
  hostRuntimeAllowAll,
  hostRuntimeIdentity,
  hostRuntimeVersions,
  NODE_DENO_GLOBAL_PROBE,
  SNAPSHOT_BLOB_MAX_BYTES,
  SNAPSHOT_BLOB_TIMEOUT_MS,
  SNAPSHOT_STDERR_MAX_BYTES,
} from "../exec.ts";
import { matchesAny } from "../glob.ts";
import { line } from "../line.ts";
import { loadLock } from "../lock.ts";
import { isWazaGateEnabled } from "../policy/waza.ts";
import {
  formatCiAnnotations,
  formatCiArtifactName,
  type InputIntegrityRecord,
  type ReceiptResult,
  type ReceiptResultInput,
} from "../receipt.ts";
import { linkSnapshotNodeModules, toolEnvironment } from "../toolEnv.ts";
import { evaluateWikiCheck } from "../wiki/check.ts";
import { runG14Apm } from "./apmGate.ts";
import { isRepoRelativePath } from "./commentBaselines.ts";
import { evaluateCommentTree, isCommentGateEnabled, resolveCommentBaselinePath } from "./commentGate.ts";
import {
  type CoverageInventoryPolicy,
  type CoverageMetricTotals,
  type CoverageReportInput,
  evaluateCoverageReport,
  parseCoverageInventoryPolicy,
  validateCoverageInventory,
} from "./coverage.ts";
import {
  type DirectGateContext,
  runG1Archgate,
  runG2TypecheckAndTests,
  runG3Knip,
  runG7Skills,
  runG10Biome,
  runG11Trivy,
  runG12Wiki,
} from "./directGates.ts";
import { parseStrictJsonObject } from "./effectiveConfig.ts";
import { applyProfileIdentity, loadExecutionProfiles } from "./executionProfiles.ts";
import { buildG2UnitsFromScopes } from "./g2Units.ts";
import { type CachedPassLookup, type G2Scopes, type GateScopePlan, planGateScopes, withScope } from "./gateScopes.ts";
import { evaluateFullCorpusDuplication } from "./jscpd.ts";
import { criticalCaseArgv } from "./mutation.ts";
import type { MutationEngineAdapter } from "./mutationEngine.ts";
import type { MutationShardControls } from "./mutationShard.ts";
import {
  assertCompleteAccounting,
  declarationHasDecisionCitation,
  evaluateGateStatus,
  type G11DelegationDeclaration,
  type GateStatusDeclaration,
  gatesArmedByConfig,
  type PolicyStage,
  type RuleUnarmedDeclaration,
  type StageInventoryMap,
  validateStagePolicy,
  withArmedGates,
} from "./qualityPolicy.ts";
import {
  lookupEngineQualityProfile,
  type QualityProfileRecord,
  readQualityRecord,
  validateProfileReadBack,
} from "./qualityRecord.ts";
import {
  executeStageG6,
  inspectQualityRatchet,
  type ParsedBootstrapMutationPolicy,
  parseBootstrapMutationPolicy,
  readOptionalJsonObject,
  sweepStrykerInPlaceResidue,
} from "./stageMutation.ts";
import { STRYKER_ENGINE_NAME } from "./strykerEngine.ts";
import { assertToolAssetAllowed, type ToolAssetsDocument, validateToolAssets } from "./toolAssets.ts";
import { readWazaStagePolicyInputs, runG15Waza, type WazaGateOptions } from "./wazaGate.ts";

type QualityStage = "pre-pr" | "ci" | "nightly";

type ParsedBootstrapPolicy = {
  tools: Record<string, string>;
  policyInputs: string[];
  hasDeclaredPolicyInputs: boolean;
  stageGates: Record<QualityStage, string[]>;
  stageMap: StageInventoryMap;
  gateDeclarations: GateStatusDeclaration[];
  ruleDeclarations: RuleUnarmedDeclaration[];
  g11Delegations: G11DelegationDeclaration[];
  duplication: { corpus: string; minTokens: number; minLines: number };
  mutation: ParsedBootstrapMutationPolicy;
  broadAudit?: { status: "deferred"; until: string; reason: string };
};

export type StageQualityOptions = MutationShardControls & {
  root: string;
  stage: QualityStage;
  baseSha: string;
  headSha?: string;
  testedMergeSha?: string;
  evaluatedSha: string;
  branch: string;
  leg?: string;
  gate?: string;
  mutationLane?: "fast" | "slow";
  mutationEngine?: string;
  mutationAdapters?: readonly MutationEngineAdapter[];
  incremental?: boolean;
  broadAudit?: boolean;
  releaseRevision?: string;
  approvers?: readonly string[];
  baseBranch?: string;
  typecheck?: TypecheckCommands;
  testArgv?: readonly string[];
  commentsConfig?: CommentsGateConfig;
  wazaConfig?: WazaGateConfig;
  affectedModel?: AffectedReceiptBlock;
  host?: ExecHost;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  timeoutMs?: number;
  snapshotBlobMaxBytes?: number;
  snapshotBlobTimeoutMs?: number;
  evaluatePolicyGate?: (gate: "G4" | "G8" | "G9") => Promise<ReceiptResultInput>;
  runG14?: (ctx: DirectGateContext) => Promise<ReceiptResultInput>;
  runG15?: (options: WazaGateOptions) => Promise<ReceiptResultInput>;
  cachedPasses?: CachedPassLookup;
  gateCache?: GateCacheRuntimeOptions;
  config?: SupermanConfig;
  safetyLedger?: SafetyLedgerSummary;
};

export type StageQualityOutcome = {
  results: ReceiptResultInput[];
  selected: string[];
  declarations: Record<string, unknown>[];
  unarmed: { rule: string; reason: string }[];
  inputIntegrity: InputIntegrityRecord;
  executionIdentity: Record<string, unknown>;
  runtimeIdentity: Record<string, unknown>;
  tools: Record<string, string>;
  coverage?: Record<string, unknown>;
  quality?: Record<string, unknown>;
  broadAudit?: Record<string, unknown>;
  annotations: string[];
  satisfiesFullBar: boolean;
  verdict: "pass" | "fail" | "deferred" | "partial-feedback";
  code: 0 | 1;
  stdout: string;
  stderr: string;
};

type GitTarget = { host?: ExecHost; env: Record<string, string | undefined> };

const DEFAULT_GATES = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11", "G12"];
const DEFAULT_POLICY_INPUTS = [
  "superman.config.json",
  "superman.ratchet.json",
  ".jscpd.json",
  "biome.json",
  "knip.json",
  "stryker.config.json",
];
const COVERAGE_FRESHNESS_WINDOW_MS = 60_000;

function resolveCurrentLeg(env: Record<string, string | undefined>): string {
  const fromEnv = nonEmptyText(env.SUPERMAN_LEG);
  if (fromEnv) return fromEnv;
  return `${process.platform}-${process.arch}`;
}

function assetPlatformKeys(leg: string): string[] {
  if (leg === "macos-arm64" || leg === "darwin-arm64") return ["darwin-arm64", "macos-arm64"];
  return [leg];
}

const readJsonStrict = (path: string) => readOptionalJsonObject(path, "");

function parseDeclarationEntry(
  gate: string,
  stage: string,
  entryRaw: unknown,
  defaultLeg: string,
): { ok: true; decl: GateStatusDeclaration } | { ok: false; reason: string } {
  const entry = asObject(entryRaw);
  if (!entry) return { ok: false, reason: `GC01: invalid declaration for ${gate}/${stage}` };
  const reason = nonEmptyText(entry.reason);
  if (!reason) return { ok: false, reason: `GC01: invalid declaration for ${gate}/${stage}` };
  if (entry.status !== "n/a" && entry.status !== "unarmed") {
    return { ok: false, reason: `GC01: invalid status ${String(entry.status)} for ${gate}/${stage}` };
  }
  const engine = nonEmptyText(entry.engine);
  if (entry.engine !== undefined && !engine) {
    return { ok: false, reason: `GC01: invalid engine for ${gate}/${stage}` };
  }
  const delegatedTo = nonEmptyText(entry.delegatedTo);
  if (entry.delegatedTo !== undefined && !delegatedTo) {
    return { ok: false, reason: `GC01: invalid delegatedTo for ${gate}/${stage}` };
  }
  const decision = nonEmptyText(entry.decision);
  if (entry.decision !== undefined && !decision) {
    return { ok: false, reason: `GC01: invalid decision for ${gate}/${stage}` };
  }
  return {
    ok: true,
    decl: {
      gate,
      stage: stage as PolicyStage,
      leg: nonEmptyText(entry.leg) ?? defaultLeg,
      status: entry.status,
      reason,
      ...(engine ? { engine } : {}),
      ...(delegatedTo ? { delegatedTo } : {}),
      ...(decision ? { decision } : {}),
    },
  };
}

function parseDeclarationsArray(
  raw: readonly unknown[],
  leg: string,
): { ok: true; list: GateStatusDeclaration[] } | { ok: false; reason: string } {
  const list: GateStatusDeclaration[] = [];
  for (const item of raw) {
    const obj = asObject(item);
    if (!obj) return { ok: false, reason: "GC01: declaration missing gate or stage" };
    const gate = nonEmptyText(obj.gate);
    const stage = nonEmptyText(obj.stage);
    if (!gate || !stage) return { ok: false, reason: "GC01: declaration missing gate or stage" };
    const parsed = parseDeclarationEntry(gate, stage, obj, leg);
    if (!parsed.ok) return parsed;
    list.push(parsed.decl);
  }
  return { ok: true, list };
}

function parseDeclarationsMap(
  raw: unknown,
  leg: string,
): { ok: true; list: GateStatusDeclaration[] } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, list: [] };
  if (Array.isArray(raw)) return parseDeclarationsArray(raw, leg);
  const map = asObject(raw);
  if (!map) return { ok: false, reason: "GC01: declarations must be an object or array" };
  const list: GateStatusDeclaration[] = [];
  for (const [gate, stagesRaw] of Object.entries(map)) {
    const stagesObj = asObject(stagesRaw);
    if (!stagesObj) return { ok: false, reason: `GC01: invalid stage map for ${gate}` };
    for (const [stage, entryRaw] of Object.entries(stagesObj)) {
      const parsed = parseDeclarationEntry(gate, stage, entryRaw, leg);
      if (!parsed.ok) return parsed;
      list.push(parsed.decl);
    }
  }
  return { ok: true, list };
}

function parseRuleDeclarations(
  raw: unknown,
  defaultLeg: string,
): { ok: true; list: RuleUnarmedDeclaration[] } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, list: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: "GC01: ruleDeclarations must be an array" };
  const list: RuleUnarmedDeclaration[] = [];
  for (const item of raw) {
    const obj = asObject(item);
    if (!obj) return { ok: false, reason: "GC01: invalid rule declaration" };
    const rule = nonEmptyText(obj.rule);
    const stage = nonEmptyText(obj.stage);
    const reason = nonEmptyText(obj.reason);
    if (!rule || !stage || !reason) return { ok: false, reason: "GC01: invalid rule declaration" };
    list.push({ rule, stage: stage as PolicyStage, leg: nonEmptyText(obj.leg) ?? defaultLeg, reason });
  }
  return { ok: true, list };
}

function parseDelegationEntry(
  stage: "ci" | "nightly",
  leg: string,
  entryRaw: unknown,
): G11DelegationDeclaration | undefined {
  const entry = asObject(entryRaw);
  if (!entry) return undefined;
  const delegatedTo = nonEmptyText(entry.delegatedTo);
  const reason = nonEmptyText(entry.reason);
  if (!delegatedTo || !reason) return undefined;
  return { stage, leg, delegatedTo, reason };
}

function parseDelegationsArray(raw: readonly unknown[]): G11DelegationDeclaration[] {
  const list: G11DelegationDeclaration[] = [];
  for (const item of raw) {
    const obj = asObject(item);
    if (!obj) continue;
    const entry = parseDelegationEntry(
      nonEmptyText(obj.stage) as "ci" | "nightly",
      nonEmptyText(obj.leg) as string,
      obj,
    );
    if (entry) list.push(entry);
  }
  return list;
}

function parseDelegationsMap(raw: unknown): G11DelegationDeclaration[] {
  if (Array.isArray(raw)) return parseDelegationsArray(raw);
  const g11 = asObject(asObject(raw)?.G11);
  if (!g11) return [];
  const list: G11DelegationDeclaration[] = [];
  for (const stage of ["ci", "nightly"] as const) {
    const legs = asObject(g11[stage]);
    if (!legs) continue;
    for (const [leg, entryRaw] of Object.entries(legs)) {
      const entry = parseDelegationEntry(stage, leg, entryRaw);
      if (entry) list.push(entry);
    }
  }
  return list;
}

function buildStageMap(rawStages: Record<string, unknown> | undefined): {
  stageGates: Record<QualityStage, string[]>;
  stageMap: StageInventoryMap;
} {
  const stageMap: StageInventoryMap = {};
  const readStage = (s: PolicyStage): string[] => {
    const entry = asObject(rawStages?.[s]);
    const g = entry?.gates;
    const gates = Array.isArray(g) && g.length ? (g as string[]) : [...DEFAULT_GATES];
    if (entry) {
      stageMap[s] = {
        feedback: entry.feedback === "partial" ? "partial" : "full",
        scope: entry.scope === "staged" ? "staged" : "full",
        gates,
      };
    }
    return gates;
  };
  readStage("pre-commit");
  return {
    stageGates: { "pre-pr": readStage("pre-pr"), ci: readStage("ci"), nightly: readStage("nightly") },
    stageMap,
  };
}

function extractStringMap(raw: unknown): Record<string, string> {
  const obj = asObject(raw);
  const out: Record<string, string> = {};
  if (!obj) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function parseBroadAuditPolicy(
  raw: unknown,
): { ok: true; policy?: { status: "deferred"; until: string; reason: string } } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true };
  const obj = asObject(raw);
  if (!obj) return { ok: false, reason: "policy-refusal: broadAudit must be an object" };
  if (obj.status !== "deferred") {
    return { ok: false, reason: `policy-refusal: unsupported broadAudit.status ${String(obj.status)}` };
  }
  const until = nonEmptyText(obj.until);
  const reason = nonEmptyText(obj.reason);
  if (!until || !reason) return { ok: false, reason: "policy-refusal: deferred broadAudit requires until and reason" };
  return { ok: true, policy: { status: "deferred", until, reason } };
}

export function loadBootstrapPolicy(
  root: string,
  leg: string,
): { ok: true; policy: ParsedBootstrapPolicy } | { ok: false; reason: string } {
  const rawRes = readJsonStrict(join(root, ".superman/ci/bootstrap.json"));
  if (!rawRes.ok) return { ok: false, reason: `policy-refusal: ${rawRes.reason}` };
  const raw = rawRes.value;
  const declRes = parseDeclarationsMap(raw?.declarations, leg);
  if (!declRes.ok) return declRes;
  const mutDelegRes = readJsonStrict(join(root, ".superman/ci/mutation-delegations.json"));
  if (!mutDelegRes.ok) return { ok: false, reason: `policy-refusal: ${mutDelegRes.reason}` };
  const mutDeclRes = parseDeclarationsMap(mutDelegRes.value?.declarations, leg);
  if (!mutDeclRes.ok) return mutDeclRes;
  const ruleRes = parseRuleDeclarations(raw?.ruleDeclarations, leg);
  if (!ruleRes.ok) return ruleRes;
  const broadAuditRes = parseBroadAuditPolicy(raw?.broadAudit);
  if (!broadAuditRes.ok) return broadAuditRes;
  const { stageGates, stageMap } = buildStageMap(asObject(raw?.stages));
  if (Object.keys(stageMap).length > 0) {
    const parity = validateStagePolicy(stageMap);
    if (!parity.ok) return { ok: false, reason: `policy-refusal: ${parity.errors.join("; ")}` };
  }
  const hasDeclaredPolicyInputs = Array.isArray(raw?.policyInputs);
  const policyInputs = hasDeclaredPolicyInputs
    ? (raw.policyInputs as unknown[]).filter((v): v is string => typeof v === "string")
    : [...DEFAULT_POLICY_INPUTS];
  const quality = asObject(raw?.quality);
  const dup = asObject(quality?.duplication);
  const mutationRes = parseBootstrapMutationPolicy(quality?.mutation);
  if (!mutationRes.ok) return mutationRes;
  return {
    ok: true,
    policy: {
      tools: extractStringMap(raw?.tools),
      policyInputs,
      hasDeclaredPolicyInputs,
      stageGates,
      stageMap,
      gateDeclarations: [...declRes.list, ...mutDeclRes.list],
      ruleDeclarations: ruleRes.list,
      g11Delegations: parseDelegationsMap(raw?.delegations),
      duplication: {
        corpus: typeof dup?.corpus === "string" ? dup.corpus : "src/**/*.ts",
        ...parseCloneFloors(raw),
      },
      mutation: mutationRes.policy,
      broadAudit: broadAuditRes.policy,
    },
  };
}

function verifyToolAssetsAdmission(
  root: string,
  stage: QualityStage,
  leg: string,
  env: Record<string, string | undefined>,
): { ok: true } | { ok: false; reason: string } {
  const docRes = readJsonStrict(join(root, ".superman/ci/tool-assets.json"));
  if (!docRes.ok) return { ok: false, reason: "GC05: malformed .superman/ci/tool-assets.json" };
  if (!docRes.value) {
    return stage === "pre-pr"
      ? { ok: true }
      : { ok: false, reason: "GC05: missing .superman/ci/tool-assets.json on required CI/nightly stage" };
  }
  const validation = validateToolAssets(docRes.value);
  if (!validation.ok) return { ok: false, reason: `GC05: ${validation.errors.join("; ")}` };
  const legKind = env.SUPERMAN_ALLOW_CANDIDATE_ASSETS === "1" ? "candidate" : "required";
  const typed = docRes.value as ToolAssetsDocument;
  const candidateKeys = assetPlatformKeys(leg);
  for (const [tool, entry] of Object.entries(typed)) {
    const matchedKey = candidateKeys.find((k) => Object.hasOwn(entry, k));
    if (matchedKey) {
      const admission = assertToolAssetAllowed(typed, tool, matchedKey, { legKind });
      if (!admission.ok) return { ok: false, reason: `GC05: ${admission.reason}` };
    }
  }
  return { ok: true };
}

async function gitOut(
  root: string,
  args: readonly string[],
  target: GitTarget,
  options: { input?: string; maxBytes?: number; timeoutMs?: number } = {},
): Promise<
  | { ok: true; stdout: string; stderr: string; status: number }
  | { ok: false; reason: string; stdout: string; stderr: string; status: number | null }
> {
  const res = await exec(
    ["git", ...args],
    {
      cwd: root,
      env: { ...target.env },
      input: options.input,
      maxBytes: options.maxBytes,
      timeoutMs: options.timeoutMs,
    },
    target.host,
  );
  if (res.error) {
    return { ok: false, reason: res.error.message, stdout: res.stdout, stderr: res.stderr, status: res.status };
  }
  if (res.status !== 0) {
    return {
      ok: false,
      reason: res.stderr.trim() || `git exit ${String(res.status)}`,
      stdout: res.stdout,
      stderr: res.stderr,
      status: res.status,
    };
  }
  return { ok: true, stdout: res.stdout, stderr: res.stderr, status: res.status };
}

async function listTreeFiles(
  root: string,
  sha: string,
  target: GitTarget,
): Promise<{ ok: true; files: string[] } | { ok: false; reason: string }> {
  const res = await gitOut(root, ["ls-tree", "-r", "--name-only", "-z", sha], target);
  return res.ok ? { ok: true, files: res.stdout.split("\0").filter(Boolean).sort() } : res;
}

async function listChangedFiles(
  root: string,
  baseSha: string,
  headSha: string,
  target: GitTarget,
): Promise<{ ok: true; files: string[] } | { ok: false; reason: string }> {
  if (baseSha === headSha) return { ok: true, files: [] };
  const res = await gitOut(root, ["diff", "--name-only", "-z", "--no-renames", baseSha, headSha], target);
  return res.ok ? { ok: true, files: res.stdout.split("\0").filter(Boolean) } : res;
}

async function captureStatusSnapshot(
  root: string,
  scope: "gate-inputs" | "whole-tree",
  policyInputs: readonly string[],
  target: GitTarget,
): Promise<{ ok: true; stdout: string } | { ok: false; reason: string }> {
  const gateInputPaths = [
    ...new Set([
      "src",
      "test",
      ".archgate",
      "superman.config.json",
      "superman.ratchet.json",
      ".superman/ci/bootstrap.json",
      ".superman/ci/tool-assets.json",
      "package.json",
      "pnpm-lock.yaml",
      ...policyInputs,
    ]),
  ];
  const args =
    scope === "whole-tree"
      ? ["status", "--porcelain=v1", "-z"]
      : ["status", "--porcelain=v1", "-z", "--", ...gateInputPaths];
  return gitOut(root, args, target);
}

type SnapshotCensusEntry = { path: string; oid: string | undefined; size: number | undefined };
type SnapshotCensusMaximum = { path: string; size: number };
type SnapshotCensus = { entries: SnapshotCensusEntry[]; maximum?: SnapshotCensusMaximum };
type SnapshotLimits = { maxBytes: number; timeoutMs: number };
type MaterializedSnapshot = { snapshot?: string; cause?: string };

function snapshotLimits(options: StageQualityOptions): SnapshotLimits {
  return {
    maxBytes: options.snapshotBlobMaxBytes ?? SNAPSHOT_BLOB_MAX_BYTES,
    timeoutMs: options.snapshotBlobTimeoutMs ?? SNAPSHOT_BLOB_TIMEOUT_MS,
  };
}

function snapshotCensus(entries: SnapshotCensusEntry[]): SnapshotCensus {
  let maximum: SnapshotCensusMaximum | undefined;
  for (const entry of entries) {
    if (entry.size === undefined) continue;
    if (!maximum || entry.size > maximum.size) maximum = { path: entry.path, size: entry.size };
  }
  return { entries, ...(maximum ? { maximum } : {}) };
}

function legacySnapshotCensus(files: readonly string[]): SnapshotCensus {
  return snapshotCensus(files.map((path) => ({ path, oid: undefined, size: undefined })));
}

async function censusSnapshotBlobs(
  root: string,
  sha: string,
  files: readonly string[],
  target: GitTarget,
  limits: SnapshotLimits,
): Promise<{ ok: true; census: SnapshotCensus } | { ok: false; reason: string }> {
  const result = await gitOut(
    root,
    ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)", "-Z"],
    target,
    {
      input: files.map((file) => `${sha}:${file}\0`).join(""),
      maxBytes: Number.MAX_SAFE_INTEGER,
      timeoutMs: limits.timeoutMs,
    },
  );
  const unimplemented =
    (result.status === 1 && !result.stdout && !result.stderr.trim()) || (result.status === 0 && !result.stdout);
  if (unimplemented) return { ok: true, census: legacySnapshotCensus(files) };
  if (!result.ok) return { ok: false, reason: result.reason };
  if (!result.stdout.endsWith("\0")) {
    return { ok: false, reason: `invalid git cat-file census entry for ${files[0] ?? sha}` };
  }
  const records = result.stdout.slice(0, -1).split("\0");
  if (records.some((record) => !record)) {
    return { ok: false, reason: `invalid git cat-file census entry for ${files[0] ?? sha}` };
  }
  if (records.length !== files.length) {
    return { ok: false, reason: `incomplete git cat-file census for ${sha}` };
  }
  const entries: SnapshotCensusEntry[] = [];
  for (const [index, path] of files.entries()) {
    const record = records[index] ?? "";
    const match = /^([0-9a-f]+) (\S+) (\d+)$/u.exec(record);
    if (!match) return { ok: false, reason: `invalid git cat-file census entry for ${path}` };
    const size = Number(match[3]);
    if (!Number.isSafeInteger(size)) {
      return { ok: false, reason: `invalid blob size in git cat-file census for ${path}` };
    }
    entries.push({ path, oid: match[1], size: match[2] === "blob" ? size : undefined });
  }
  return { ok: true, census: snapshotCensus(entries) };
}

async function materializeSnapshot(
  root: string,
  sha: string,
  files: readonly string[],
  target: GitTarget,
  limits: SnapshotLimits,
): Promise<MaterializedSnapshot> {
  const rawTmp = nonEmptyText(target.env.TMPDIR)?.trim();
  const baseTmp = rawTmp ? resolve(rawTmp) : tmpdir();
  let snap: string;
  try {
    snap = mkdtempSync(join(baseTmp, "superman-snap-"));
  } catch (error) {
    return { cause: error instanceof Error ? error.message : String(error) };
  }
  try {
    const census = await censusSnapshotBlobs(root, sha, files, target, limits);
    if (!census.ok) {
      rmSync(snap, { recursive: true });
      return { cause: census.reason };
    }
    const maximum = census.census.maximum;
    if (maximum && maximum.size > limits.maxBytes) {
      rmSync(snap, { recursive: true });
      return {
        cause: `snapshot blob ${maximum.path} is ${maximum.size} bytes, exceeding per-blob cap ${limits.maxBytes}`,
      };
    }
    for (const file of files) {
      const dest = join(snap, file);
      mkdirSync(dirname(dest), { recursive: true });
      appendFileSync(dest, new Uint8Array());
      const blob = await execBytes(
        ["git", "show", `${sha}:${file}`],
        {
          cwd: root,
          env: { ...target.env },
          maxBytes: limits.maxBytes,
          stderrMaxBytes: SNAPSHOT_STDERR_MAX_BYTES,
          timeoutMs: limits.timeoutMs,
          onStdoutChunk: (chunk) => {
            appendFileSync(dest, chunk);
          },
        },
        target.host,
      );
      let cause: string | undefined;
      if (blob.error) cause = blob.error.message;
      else if (blob.status !== 0) cause = blob.stderr.trim() || `git exit ${String(blob.status)}`;
      if (cause) {
        rmSync(snap, { recursive: true });
        return { cause: `${file}: ${cause}` };
      }
    }
    linkSnapshotNodeModules(root, snap);
    return { snapshot: snap };
  } catch (err) {
    rmSync(snap, { recursive: true });
    throw err;
  }
}

async function validateBaseRatchetProfile(
  profileKey: string,
  profile: QualityProfileRecord,
  readBaseBlob: (path: string) => Promise<string | undefined>,
): Promise<string | undefined> {
  const paths = new Set<string>([
    ...Object.keys(profile.files),
    ...profile.dispositions.flatMap((disp) => disp.assumptions.map((a) => a.path)),
  ]);
  const blobs = new Map<string, Buffer>();
  for (const rel of paths) {
    const content = await readBaseBlob(rel);
    if (content !== undefined) blobs.set(rel, Buffer.from(content, "utf8"));
  }
  const readBack = validateProfileReadBack({
    record: profile,
    role: "approved-base",
    expectedProfile: profile.profile,
    readFile: (rel) => blobs.get(rel),
  });
  return readBack.ok
    ? undefined
    : `policy-refusal: invalid base superman.ratchet.json ${profileKey} profile: ${readBack.errors.join("; ")}`;
}

async function readBaseRatchet(
  baseFiles: readonly string[],
  readBaseBlob: (path: string) => Promise<string | undefined>,
): Promise<{ ok: true; baselinePct?: number; broadProfile?: QualityProfileRecord } | { ok: false; reason: string }> {
  const raw = await readBaseBlob("superman.ratchet.json");
  if (raw === undefined) {
    if (baseFiles.includes("superman.ratchet.json")) {
      return { ok: false, reason: "policy-refusal: could not read base superman.ratchet.json" };
    }
    return { ok: true };
  }
  const parsed = readQualityRecord(raw);
  if (!parsed.ok) {
    return {
      ok: false,
      reason: `policy-refusal: malformed superman.ratchet.json at base: ${parsed.errors.join("; ")}`,
    };
  }
  if ("profiles" in parsed.record) {
    const profileKeys = Object.keys(parsed.record.profiles).sort();
    for (const key of profileKeys) {
      if (key !== "product" && !key.startsWith("product:") && !key.startsWith("broad:")) continue;
      const profile = parsed.record.profiles[key] as QualityProfileRecord;
      const profileErr = await validateBaseRatchetProfile(key, profile, readBaseBlob);
      if (profileErr) return { ok: false, reason: profileErr };
    }
    const product = (
      lookupEngineQualityProfile(parsed.record, "product", STRYKER_ENGINE_NAME) as { profile?: QualityProfileRecord }
    ).profile;
    const broadProfile = (
      lookupEngineQualityProfile(parsed.record, "broad", STRYKER_ENGINE_NAME) as { profile?: QualityProfileRecord }
    ).profile;
    return {
      ok: true,
      baselinePct: product?.jscpdPct,
      broadProfile,
    };
  }
  return { ok: true, baselinePct: parsed.record.jscpdPct };
}

type GateDispatchContext = {
  options: StageQualityOptions;
  policy: ParsedBootstrapPolicy;
  scanRoot: string;
  leg: string;
  hbmCtx: StageMeta["hbmCtx"];
  now: () => Date;
  env: Record<string, string | undefined>;
  gitTarget: GitTarget;
  baseFiles: string[];
  candidateFiles: string[];
  changedFiles: string[];
  baselinePct?: number;
  baseBroadProfile?: QualityProfileRecord;
  scopes?: GateScopePlan;
  stageCache: StageGateCacheContext;
  targetSubResults: ReceiptResultInput[];
  unarmed: { rule: string; reason: string }[];
  coverage?: Record<string, unknown>;
  quality?: Record<string, unknown>;
  broadAudit?: Record<string, unknown>;
  tempDirs: string[];
};

function enforceDeclaredOutcome(
  result: ReceiptResultInput,
  d: GateDispatchContext,
  requireDecisionCitation = false,
): ReceiptResultInput {
  if (result.gate === "G14" && result.status === "pass") {
    const targets = asObject(result.metrics)?.targetsEvaluated;
    const evaluatedUnits = Number.isSafeInteger(targets) ? (targets as number) : 0;
    const g14Pass = evaluateGateStatus({ gate: "G14", status: "pass", evaluatedUnits }, d.policy.gateDeclarations, {
      stage: d.options.stage,
      leg: d.leg,
    });
    return g14Pass.ok ? result : { gate: "G14", status: "fail", kind: "policy-refusal", reason: g14Pass.reason };
  }
  if (result.gate === "G15" && result.status === "pass") {
    const skills = asObject(result.metrics)?.skills;
    const evaluatedUnits = typeof skills === "number" ? skills : 0;
    const g15Pass = evaluateGateStatus({ gate: "G15", status: "pass", evaluatedUnits }, d.policy.gateDeclarations, {
      stage: d.options.stage,
      leg: d.leg,
    });
    return g15Pass.ok ? result : { gate: "G15", status: "fail", kind: "policy-refusal", reason: g15Pass.reason };
  }
  if (result.status !== "n/a" && result.status !== "unarmed" && result.status !== "deferred") return result;
  if (result.gate === "G11" && result.delegatedTo) return result;
  const verdict = evaluateGateStatus(
    { gate: result.gate, status: result.status, reason: result.reason },
    d.policy.gateDeclarations,
    { stage: d.options.stage, leg: d.leg },
  );
  if (!verdict.ok) {
    return { gate: result.gate, status: "fail", kind: "policy-refusal", reason: verdict.reason };
  }
  if (requireDecisionCitation && !declarationHasDecisionCitation(verdict.declaration as GateStatusDeclaration)) {
    return {
      gate: result.gate,
      status: "fail",
      kind: "policy-refusal",
      reason: `${result.gate}: declared unmeasured n/a for ${d.options.stage}/${d.leg} requires a decision citation (<record>#<number>)`,
    };
  }
  return { ...result, status: verdict.status, reason: verdict.reason };
}

function criticalCaseRuns(scanRoot: string, model: AffectedReceiptBlock): { id: string; argv: string[] }[] {
  return model.criticalAcceptance.cases.map((entry) => ({ id: entry.id, argv: criticalCaseArgv(scanRoot, entry) }));
}

function stageTestArgv(options: StageQualityOptions, stageCache: StageGateCacheContext): readonly string[] {
  const baseTestArgv = options.testArgv ?? ["pnpm", "exec", "vitest", "run", "--config", "vitest.config.ts"];
  const forceNoCache =
    options.stage === "nightly" ||
    stageCache.stageUncachedFullRequired ||
    options.affectedModel?.execution.uncachedFullRequired === true ||
    (options.safetyLedger !== undefined &&
      (options.safetyLedger.state !== "on" || isGateQuarantined("G2-test", options.safetyLedger.cacheQuarantines)));
  return forceNoCache && baseTestArgv.includes("vitest") && !baseTestArgv.includes("--no-cache")
    ? [...baseTestArgv, "--no-cache"]
    : baseTestArgv;
}

const DEFAULT_TYPECHECK: TypecheckCommands = [["pnpm", "exec", "tsrs", "--noEmit"]];

function configuredTypecheck(options: StageQualityOptions): TypecheckCommands {
  return options.typecheck ?? DEFAULT_TYPECHECK;
}

function buildDirectCtx(d: GateDispatchContext, fullTreeForKnip = false): DirectGateContext {
  const sources = fullTreeForKnip
    ? d.candidateFiles
    : d.candidateFiles.filter((f) => matchesAny(d.policy.mutation.scope, f));
  const testPatterns = d.options.config?.paths.tests;
  const tests = testPatterns?.length
    ? d.candidateFiles.filter((f) => matchesAny(testPatterns, f))
    : d.candidateFiles.filter((f) => f.startsWith("test/") && /\.test\.[cm]?[jt]sx?$/u.test(f));
  const testArgv = stageTestArgv(d.options, d.stageCache);
  const g2Scope = d.scopes?.G2;
  const hasCoveragePolicyFile =
    (d.stageCache.active || Boolean(g2Scope)) && existsSync(join(d.scanRoot, ".superman/ci/coverage.json"));
  const g2Plan = buildG2UnitsFromScopes({
    affected: g2Scope ? { model: d.options.affectedModel as AffectedReceiptBlock, scopes: g2Scope } : undefined,
    candidateFiles: d.candidateFiles,
    fullTypecheckArgvs: configuredTypecheck(d.options),
    fullTestArgv: testArgv,
    projects: d.options.config?.affected?.typecheck.projects,
    uncachedFullReason: d.stageCache.stageUncachedFullReason,
    hasCoveragePolicy: hasCoveragePolicyFile,
  });
  const typecheckCommands = g2Plan.typecheckArgvs;
  const criticalTestArgvs =
    g2Scope?.critical.argvs ??
    (d.stageCache.active ? d.policy.mutation.critical.map((entry) => criticalCaseArgv(d.scanRoot, entry)) : []);
  const activeCache = d.stageCache.active ? d.stageCache : undefined;
  const cacheRunG2Unit: DirectGateContext["cacheRunG2Unit"] = activeCache
    ? async (unit, executeFresh) => {
        const outcome = await activeCache.runUnit(
          {
            gate: unit.gate,
            target: unit.target,
            argv: unit.argv,
            sourceFiles: unit.files,
            testFiles: unit.gate === "G2-test" ? tests : undefined,
            runtimeAssets: unit.runtimeAssets,
            nonImportInputs: unit.nonImportInputs,
            extraTools: unit.extraTools,
            comparisonInputs: {
              corpusScope: unit.corpusScope,
              baseSha: d.options.baseSha,
            },
            bypassCacheReason: g2Plan.bypassCacheReason,
          },
          executeFresh,
        );
        return outcome.result;
      }
    : undefined;
  return {
    root: d.options.root,
    scanRoot: d.scanRoot,
    baseSha: d.options.baseSha,
    evaluatedSha: d.options.evaluatedSha,
    stage: d.options.stage,
    leg: d.leg,
    host: d.options.host,
    env: d.env,
    declaredEnv: d.options.config?.gates.env,
    now: d.now,
    tools: d.policy.tools,
    g11Delegations: d.policy.g11Delegations,
    gateDeclarations: d.policy.gateDeclarations,
    ruleDeclarations: d.policy.ruleDeclarations,
    sourceFiles: sources,
    testFiles: tests,
    typecheckCommands,
    typecheckUnits: g2Plan.typecheckUnits,
    denoCheckSources: sources,
    testArgv,
    testArgvs: g2Plan.testArgvs,
    testUnits: g2Plan.testUnits,
    criticalTestArgvs,
    cacheRunG2Unit,
    timeoutMs: d.options.timeoutMs,
  };
}

function findLatestUnifiedCoverageReceipt(root: string): string | undefined {
  const ciDir = join(root, ".superman-ci");
  if (!existsSync(ciDir)) return undefined;
  const candidates: { path: string; mtimeMs: number }[] = [];
  for (const entry of readdirSync(ciDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("coverage-deno-")) continue;
    const receiptPath = join(ciDir, entry.name, "coverage-receipt.json");
    const stat = lstatSync(receiptPath, { throwIfNoEntry: false });
    if (stat?.isFile()) candidates.push({ path: receiptPath, mtimeMs: stat.mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));
  return candidates[0]?.path;
}

function resolveSafeCoverageReportPath(
  root: string,
  requested: string | undefined,
): { ok: true; path: string } | { ok: false; kind: "policy-refusal" | "incomplete-report"; reason: string } {
  const canonicalRoot = realpathSync(root);
  const allowedPrefix = `${join(canonicalRoot, ".superman-ci")}${sep}`;
  const defaultSummary = join(root, ".superman-ci", "coverage-summary.json");
  const candidate =
    requested !== undefined
      ? resolve(root, requested)
      : lstatSync(defaultSummary, { throwIfNoEntry: false })
        ? defaultSummary
        : (findLatestUnifiedCoverageReceipt(root) ?? defaultSummary);
  const stat = lstatSync(candidate, { throwIfNoEntry: false });
  if (!stat) {
    return { ok: false, kind: "incomplete-report", reason: "G2: missing coverage summary report" };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: "G2: coverage summary report must be a regular file (not symlink)",
    };
  }
  const canonicalFile = realpathSync(candidate);
  if (!canonicalFile.startsWith(allowedPrefix)) {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: "G2: coverage summary report must stay inside .superman-ci",
    };
  }
  return { ok: true, path: canonicalFile };
}

function validateCoverageSummaryShape(
  report: Record<string, unknown>,
  startedMs: number,
): ReceiptResultInput | undefined {
  if (report.generatedAt !== undefined) {
    const genMs = typeof report.generatedAt === "string" ? Date.parse(report.generatedAt) : Number.NaN;
    if (!Number.isFinite(genMs) || genMs < startedMs - COVERAGE_FRESHNESS_WINDOW_MS) {
      return {
        gate: "G2",
        status: "fail",
        kind: "stale-report",
        reason: `G2: stale or invalid coverage summary generatedAt (${String(report.generatedAt)})`,
      };
    }
  }
  if (!Array.isArray(report.inventories)) {
    return {
      gate: "G2",
      status: "fail",
      kind: "incomplete-report",
      reason: "G2: coverage summary missing inventories array",
    };
  }
  const validEntries = report.inventories.every((item) => {
    const obj = asObject(item);
    return (
      obj !== undefined &&
      nonEmptyText(obj.name) !== undefined &&
      Array.isArray(obj.expectedFiles) &&
      Array.isArray(obj.reportedFiles) &&
      asObject(obj.totals) !== undefined
    );
  });
  if (!validEntries) {
    return {
      gate: "G2",
      status: "fail",
      kind: "incomplete-report",
      reason: "G2: coverage summary contains malformed inventory entry",
    };
  }
  return undefined;
}

function normalizeCoverageFileKey(canonicalRoot: string, key: string): string {
  const raw = isAbsolute(key) ? relative(canonicalRoot, key) : key;
  return raw.replaceAll("\\", "/");
}

function buildUnifiedCoverageInventories(
  receiptDir: string,
  canonicalRoot: string,
  reportInventories: Record<string, unknown>,
  expectedInventories: Record<string, string[]>,
): { ok: true; entries: CoverageReportInput["inventories"] } | { ok: false; error: ReceiptResultInput } {
  const entries: CoverageReportInput["inventories"][number][] = [];
  const realReceiptDir = realpathSync(receiptDir);
  for (const [name, expectedFiles] of Object.entries(expectedInventories)) {
    const invObj = asObject(reportInventories[name]);
    const totals = asObject(invObj?.total);
    if (!totals) {
      return {
        ok: false,
        error: {
          gate: "G2",
          status: "fail",
          kind: "incomplete-report",
          reason: `G2: coverage receipt missing ${name} totals`,
        },
      };
    }
    const invDir = join(receiptDir, name);
    const invDirStat = lstatSync(invDir, { throwIfNoEntry: false });
    if (!invDirStat?.isDirectory()) {
      return {
        ok: false,
        error: {
          gate: "G2",
          status: "fail",
          kind: "incomplete-report",
          reason: `G2: coverage inventory directory ${name} is missing or not a regular directory`,
        },
      };
    }
    const finalPath = join(invDir, "coverage-final.json");
    const finalStat = lstatSync(finalPath, { throwIfNoEntry: false });
    if (!finalStat?.isFile() || !realpathSync(finalPath).startsWith(`${realReceiptDir}${sep}`)) {
      return {
        ok: false,
        error: {
          gate: "G2",
          status: "fail",
          kind: "incomplete-report",
          reason: `G2: missing or unsafe ${name}/coverage-final.json`,
        },
      };
    }
    const finalRes = readJsonStrict(finalPath);
    if (!finalRes.ok) {
      return {
        ok: false,
        error: {
          gate: "G2",
          status: "fail",
          kind: "incomplete-report",
          reason: `G2: malformed ${name}/coverage-final.json`,
        },
      };
    }
    const reportedFiles = Object.keys(finalRes.value as Record<string, unknown>)
      .map((key) => normalizeCoverageFileKey(canonicalRoot, key))
      .sort();
    entries.push({ name, expectedFiles, reportedFiles, totals: totals as CoverageMetricTotals });
  }
  return { ok: true, entries };
}

function checkUnifiedCoverageReceipt(
  d: GateDispatchContext,
  covPolicy: CoverageInventoryPolicy,
  inventories: Record<string, string[]>,
  receipt: { path: string; report: Record<string, unknown> },
): ReceiptResultInput | undefined {
  const { path, report } = receipt;
  if (report.evaluatedSha !== d.options.evaluatedSha) {
    return {
      gate: "G2",
      status: "fail",
      kind: "stale-report",
      reason: `G2: coverage receipt evaluatedSha ${String(report.evaluatedSha)} != ${d.options.evaluatedSha}`,
    };
  }
  if (report.verdict !== "pass") {
    return {
      gate: "G2",
      status: "fail",
      kind: "policy-refusal",
      reason: `G2: unified coverage receipt verdict is ${String(report.verdict)}, not pass`,
    };
  }
  const cachedFiles = report.cachedFiles;
  if (!Number.isSafeInteger(cachedFiles) || (cachedFiles as number) < 0) {
    return {
      gate: "G2",
      status: "fail",
      kind: "incomplete-report",
      reason: "G2: coverage receipt missing cachedFiles",
    };
  }
  const safeCachedFiles = cachedFiles as number;
  if (report.execution !== "full" && report.execution !== "incremental") {
    return {
      gate: "G2",
      status: "fail",
      kind: "incomplete-report",
      reason: `G2: coverage receipt has invalid execution ${String(report.execution)}`,
    };
  }
  if (safeCachedFiles > 0 || report.execution !== "full") {
    if (d.options.stage === "nightly") {
      return {
        gate: "G2",
        status: "fail",
        kind: "policy-refusal",
        reason: "G2: nightly coverage must be uncached full execution",
      };
    }
    const ledger = d.options.safetyLedger;
    const covQuarantined = isGateQuarantined("G2-coverage", ledger?.cacheQuarantines ?? []);
    const ledgerUnhealthy = ledger !== undefined && ledger.state !== "on";
    const configuredStage = Boolean(d.options.config || ledger);
    if (covQuarantined || ledgerUnhealthy || d.stageCache.active || (safeCachedFiles > 0 && configuredStage)) {
      const reason = d.stageCache.stageUncachedFullReason
        ? `G2: coverage must be uncached full execution (${d.stageCache.stageUncachedFullReason})`
        : covQuarantined
          ? "G2: G2-coverage is quarantined; coverage must be uncached full execution"
          : ledgerUnhealthy
            ? `G2: safety ledger state ${ledger.state} requires uncached full coverage`
            : "G2: incremental or cached coverage reuse is forbidden without verified unchanged-coverage provenance";
      return { gate: "G2", status: "fail", kind: "policy-refusal", reason };
    }
  }
  const reportInventories = asObject(report.inventories);
  if (!reportInventories) {
    return {
      gate: "G2",
      status: "fail",
      kind: "incomplete-report",
      reason: "G2: coverage receipt missing inventories",
    };
  }
  const receiptDir = dirname(path);
  const built = buildUnifiedCoverageInventories(
    receiptDir,
    realpathSync(d.options.root),
    reportInventories,
    inventories,
  );
  if (!built.ok) return built.error;
  const evaluated = evaluateCoverageReport({
    policy: covPolicy,
    mode: report.execution,
    outputDir: receiptDir,
    reusedFiles: safeCachedFiles,
    inventories: built.entries,
  });
  if (!evaluated.ok) {
    return { gate: "G2", status: "fail", kind: "policy-refusal", reason: `G2: ${evaluated.errors.join("; ")}` };
  }
  d.coverage = {
    schema: "superman.coverage/1",
    evaluatedSha: report.evaluatedSha,
    execution: report.execution,
    cachedFiles: safeCachedFiles,
    reusedFiles: safeCachedFiles,
    actualMode: evaluated.actualMode,
    inventories: built.entries,
    ...(report.total ? { total: report.total } : {}),
  };
  return undefined;
}

function checkCoverageSummary(
  d: GateDispatchContext,
  covPolicy: CoverageInventoryPolicy,
  inventories: Record<string, string[]>,
  startedMs: number,
): ReceiptResultInput | undefined {
  const safePath = resolveSafeCoverageReportPath(d.options.root, d.env.SUPERMAN_COVERAGE_REPORT);
  if (!safePath.ok) {
    return { gate: "G2", status: "fail", kind: safePath.kind, reason: safePath.reason };
  }
  const repRes = readJsonStrict(safePath.path);
  if (!repRes.ok) {
    return { gate: "G2", status: "fail", kind: "incomplete-report", reason: "G2: malformed coverage summary JSON" };
  }
  const report = repRes.value as Record<string, unknown>;
  if (report.schema === "superman.coverage/1") {
    return checkUnifiedCoverageReceipt(d, covPolicy, inventories, { path: safePath.path, report });
  }
  const shapeErr = validateCoverageSummaryShape(report, startedMs);
  if (shapeErr) return shapeErr;
  const evaluated = evaluateCoverageReport({
    policy: covPolicy,
    mode: d.options.stage === "nightly" ? "nightly" : "full",
    outputDir: typeof report.outputDir === "string" ? report.outputDir : dirname(safePath.path),
    reusedFiles: report.reusedFiles === undefined ? 0 : Number(report.reusedFiles),
    inventories: report.inventories as CoverageReportInput["inventories"],
  });
  if (!evaluated.ok) {
    return { gate: "G2", status: "fail", kind: "policy-refusal", reason: `G2: ${evaluated.errors.join("; ")}` };
  }
  d.coverage = { actualMode: evaluated.actualMode, inventories };
  return undefined;
}

async function runStageG2(d: GateDispatchContext, _scopes: G2Scopes | undefined): Promise<ReceiptResultInput> {
  const startedMs = d.now().getTime();
  const baseRes = await runG2TypecheckAndTests({ ...buildDirectCtx(d), scanRoot: d.options.root });
  const subResults = (asObject(baseRes.evidence)?.targetResults as ReceiptResultInput[] | undefined) ?? [];
  d.targetSubResults.push(...subResults);
  if (baseRes.status !== "pass") return enforceDeclaredOutcome(baseRes, d);
  const covPolicyRes = readJsonStrict(join(d.scanRoot, ".superman/ci/coverage.json"));
  if (!covPolicyRes.ok) {
    return { gate: "G2", status: "fail", kind: "policy-refusal", reason: `G2: ${covPolicyRes.reason}` };
  }
  if (!covPolicyRes.value) return baseRes;
  const parsedPolicy = parseCoverageInventoryPolicy(covPolicyRes.value);
  if (!parsedPolicy.ok) {
    return { gate: "G2", status: "fail", kind: "policy-refusal", reason: `G2: ${parsedPolicy.errors.join("; ")}` };
  }
  const invCheck = validateCoverageInventory({
    policy: parsedPolicy.policy,
    trackedFiles: d.candidateFiles,
    readFile: (rel) => (existsSync(join(d.scanRoot, rel)) ? readFileSync(join(d.scanRoot, rel), "utf8") : undefined),
  });
  if (!invCheck.ok) {
    return { gate: "G2", status: "fail", kind: "incomplete-report", reason: `G2: ${invCheck.errors.join("; ")}` };
  }
  const summaryErr = checkCoverageSummary(d, parsedPolicy.policy, invCheck.inventories, startedMs);
  return summaryErr ?? baseRes;
}

function makeReadGitBlob(d: GateDispatchContext): (sha: string, path: string) => Promise<string | undefined> {
  return async (sha, path) => {
    const res = await gitOut(d.options.root, ["show", `${sha}:${path}`], d.gitTarget);
    return res.ok ? res.stdout : undefined;
  };
}

type CloneFloors = { minTokens: number; minLines: number };

function parseCloneFloors(policy: Record<string, unknown> | undefined): CloneFloors {
  const duplication = asObject(asObject(policy?.quality)?.duplication);
  return {
    minTokens: typeof duplication?.minTokens === "number" ? duplication.minTokens : 50,
    minLines: typeof duplication?.minLines === "number" ? duplication.minLines : 5,
  };
}

async function refuseChangedCloneFloors(d: GateDispatchContext): Promise<ReceiptResultInput | undefined> {
  const policyPath = ".superman/ci/bootstrap.json";
  if (!d.baseFiles.includes(policyPath)) return undefined;
  const refuse = (reason: string): ReceiptResultInput => ({
    gate: "G5",
    status: "fail",
    kind: "policy-refusal",
    reason: `G5: ${reason}`,
  });
  const approvedPolicy = parseStrictJsonObject(await makeReadGitBlob(d)(d.options.baseSha, policyPath));
  if (!approvedPolicy) return refuse(`cannot read the approved clone floors from the base ${policyPath}`);
  const approved = parseCloneFloors(approvedPolicy);
  const declared = d.policy.duplication;
  if (declared.minTokens !== approved.minTokens || declared.minLines !== approved.minLines) {
    return refuse(
      `the declared clone floors changed from ${approved.minTokens} tokens, ${approved.minLines} lines to ${declared.minTokens} tokens, ${declared.minLines} lines`,
    );
  }
  return undefined;
}

async function runStageG5(d: GateDispatchContext): Promise<ReceiptResultInput> {
  const changedFloors = await refuseChangedCloneFloors(d);
  if (changedFloors) return changedFloors;
  const corpusFiles = d.candidateFiles.filter((f) => matchesAny([d.policy.duplication.corpus], f));
  if (corpusFiles.length === 0) {
    return enforceDeclaredOutcome(
      { gate: "G5", status: "n/a", reason: "no source files in declared duplication corpus" },
      d,
    );
  }
  const ratchetRes = await inspectQualityRatchet("G5", {
    root: d.options.root,
    scanRoot: d.scanRoot,
    baseSha: d.options.baseSha,
    evaluatedSha: d.options.evaluatedSha,
    branch: d.options.branch,
    baseFiles: d.baseFiles,
    candidateFiles: d.candidateFiles,
    policyInputs: d.policy.policyInputs,
    hasDeclaredPolicyInputs: d.policy.hasDeclaredPolicyInputs,
    duplicationCorpus: d.policy.duplication.corpus,
    tools: d.policy.tools,
    mutationPolicy: d.policy.mutation,
    readGitBlob: makeReadGitBlob(d),
    toolVersion: d.policy.tools.jscpd,
  });
  if (!ratchetRes.ok) return ratchetRes.result;
  const { ratchet } = ratchetRes;
  const candPct = ratchet.candidateHasJscpdPct
    ? (ratchet.candidateRatchet as NonNullable<typeof ratchet.candidateRatchet>).jscpdPct
    : undefined;
  const proposedPct = ratchet.proposed
    ? ratchet.proposed.jscpdPct
    : d.changedFiles.includes("superman.ratchet.json") || candPct !== d.baselinePct
      ? candPct
      : undefined;
  const effectiveBaselinePct = ratchet.proposed ? undefined : d.baselinePct;
  if (effectiveBaselinePct === undefined && proposedPct === undefined) {
    return enforceDeclaredOutcome(
      {
        gate: "G5",
        status: "n/a",
        reason: "no approved duplication baseline (neither baselinePct nor proposedPct is defined)",
      },
      d,
      d.options.config?.gates.mutation?.enabled === false,
    );
  }
  const g5Scope = d.scopes?.G5;
  const executeFresh = async (): Promise<ReceiptResultInput> => {
    const outcome = await evaluateFullCorpusDuplication({
      snapshot: d.scanRoot,
      corpusFiles,
      expectedVersion: d.policy.tools.jscpd ?? "5.4.3",
      minTokens: d.policy.duplication.minTokens,
      minLines: d.policy.duplication.minLines,
      baselinePct: effectiveBaselinePct,
      proposedPct,
      host: d.options.host,
      env: d.env,
      now: d.now,
      timeoutMs: d.options.timeoutMs,
    });
    if (!outcome.ok) {
      return {
        gate: "G5",
        status: "fail",
        kind: outcome.kind,
        reason: outcome.reason,
        toolVersion: outcome.toolVersion,
      };
    }
    return {
      gate: "G5",
      status: "pass",
      toolVersion: outcome.toolVersion,
      metrics: { jscpdPct: outcome.percentage, clones: outcome.clones.length, sources: outcome.sources },
    };
  };
  if (d.stageCache.active) {
    const baselineDigest = hashBytes(canonicalJson({ baselinePct: effectiveBaselinePct, proposedPct }));
    const cached = await d.stageCache.runUnit(
      {
        gate: "G5",
        target: "repo:jscpd",
        argv: [
          "pnpm",
          "exec",
          "jscpd",
          "--config",
          ".jscpd.json",
          "--min-tokens",
          String(d.policy.duplication.minTokens),
          "--min-lines",
          String(d.policy.duplication.minLines),
        ],
        sourceFiles: corpusFiles,
        comparisonInputs: {
          corpusScope: "full-corpus",
          baseSha: d.options.baseSha,
          baselineDigest,
        },
        bypassCacheReason:
          d.stageCache.stageUncachedFullReason ??
          (g5Scope?.cache === "never" ? "G5 scope disallows cache reuse" : undefined),
      },
      executeFresh,
    );
    return g5Scope ? withScope(cached.result, g5Scope) : cached.result;
  }
  const fresh = await executeFresh();
  return g5Scope ? withScope(fresh, g5Scope) : fresh;
}

async function runStageG6Wrapper(d: GateDispatchContext): Promise<ReceiptResultInput> {
  const pending = pendingConfigPairTemp(d.scanRoot);
  if (pending) {
    return {
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      reason: `G6: ${configPairPendingMessage(pending)}`,
    };
  }
  const lockRes = existsSync(join(d.scanRoot, "superman.lock.json")) ? loadLock(d.scanRoot) : undefined;
  const outcome = await executeStageG6({
    root: d.options.root,
    scanRoot: d.scanRoot,
    stage: d.options.stage,
    leg: d.leg,
    branch: d.options.branch,
    baseSha: d.options.baseSha,
    headSha: d.hbmCtx.headSha,
    testedMergeSha: d.hbmCtx.testedMergeSha,
    evaluatedSha: d.options.evaluatedSha,
    mutationLane: d.options.mutationLane,
    mutationEngine: d.options.mutationEngine ?? nonEmptyText(d.env.SUPERMAN_MUTATION_ENGINE),
    mutationShard: d.options.mutationShard,
    shardLegOrder: d.options.shardLegOrder ?? d.options.shardLeg ?? d.options.legOrder,
    shardWeights: d.options.shardWeights,
    mutationEnabled: d.options.config?.gates.mutation?.enabled,
    mutationEngines: d.options.config?.gates.mutation?.engines,
    mutationAdapters: d.options.mutationAdapters,
    affectedProviders: d.options.affectedModel?.providers.map((entry) => entry.id),
    lockTools: lockRes?.lock?.tools,
    incremental: d.options.incremental,
    broadAudit: d.options.broadAudit,
    releaseRevision: d.options.releaseRevision,
    approvers: d.options.approvers,
    baseFiles: d.baseFiles,
    candidateFiles: d.candidateFiles,
    changedFiles: d.changedFiles,
    policyInputs: d.policy.policyInputs,
    hasDeclaredPolicyInputs: d.policy.hasDeclaredPolicyInputs,
    duplicationCorpus: d.policy.duplication.corpus,
    tools: d.policy.tools,
    mutationPolicy: d.policy.mutation,
    broadAuditPolicy: d.policy.broadAudit,
    gateDeclarations: d.policy.gateDeclarations,
    baseBroadProfile: d.baseBroadProfile,
    cacheDirs: d.stageCache.active
      ? {
          localDir: d.stageCache.localDir,
          actionsDir: d.stageCache.actionsDir,
          namespaces: d.stageCache.readNamespaces,
        }
      : undefined,
    host: d.options.host,
    env: d.env,
    declaredEnv: d.options.config?.gates.env,
    now: d.now,
    timeoutMs: d.options.timeoutMs,
    readGitBlob: makeReadGitBlob(d),
    affectedForceFull: d.options.affectedModel?.forceFull,
    readUnifiedDiff: async (file) => {
      const mb = await gitOut(d.options.root, ["merge-base", d.options.baseSha, d.options.evaluatedSha], d.gitTarget);
      const trimmedMb = mb.ok ? mb.stdout.trim() : "";
      const diffBase = trimmedMb || d.options.baseSha;
      const res = await gitOut(
        d.options.root,
        ["diff", "--unified=0", "--no-renames", diffBase, d.options.evaluatedSha, "--", file],
        d.gitTarget,
      );
      return res.ok ? res.stdout : undefined;
    },
    materializeBaseSnapshot: async (_files, targetSha) => {
      let snapshotFiles = d.baseFiles;
      if (targetSha !== d.options.baseSha) {
        const tree = await listTreeFiles(d.options.root, targetSha, d.gitTarget);
        if (!tree.ok) return undefined;
        snapshotFiles = tree.files;
      }
      const materialized = await materializeSnapshot(
        d.options.root,
        targetSha,
        snapshotFiles,
        d.gitTarget,
        snapshotLimits(d.options),
      );
      if (materialized.snapshot) d.tempDirs.push(materialized.snapshot);
      return materialized.snapshot;
    },
  });
  d.quality = outcome.quality;
  d.broadAudit = outcome.broadAudit;
  return enforceDeclaredOutcome(outcome.result, d, d.options.config?.gates.mutation?.enabled === false);
}

async function dispatchPolicyGate(gate: "G4" | "G8" | "G9", d: GateDispatchContext): Promise<ReceiptResultInput> {
  if (d.options.stage === "nightly") {
    return enforceDeclaredOutcome({ gate, status: "n/a", reason: "post-merge run on main" }, d);
  }
  if (!d.options.evaluatePolicyGate) {
    return { gate, status: "fail", kind: "skipped-required-work", reason: `${gate}: policy gate evaluator not wired` };
  }
  return enforceDeclaredOutcome(await d.options.evaluatePolicyGate(gate), d);
}

async function runStageG1(d: GateDispatchContext): Promise<ReceiptResultInput> {
  const res = await runG1Archgate(buildDirectCtx(d));
  const unarmed = (res.evidence as { unarmed?: { rule: string; reason: string }[] } | undefined)?.unarmed;
  if (unarmed) d.unarmed.push(...unarmed);
  return enforceDeclaredOutcome(res, d);
}

async function runStageG3(d: GateDispatchContext): Promise<ReceiptResultInput> {
  if (d.options.config?.gates.knip?.enabled === false) {
    return enforceDeclaredOutcome({ gate: "G3", status: "n/a", reason: "gates.knip.enabled is false" }, d);
  }
  const direct = buildDirectCtx(d, true);
  const executeFresh = () => runG3Knip(direct);
  if (d.stageCache.active) {
    const cached = await d.stageCache.runUnit(
      {
        gate: "G3",
        target: "repo:knip",
        argv: ["pnpm", "exec", "knip", "--no-progress", "--reporter", "json"],
        sourceFiles: d.candidateFiles,
        comparisonInputs: { corpusScope: "full-corpus", baseSha: d.options.baseSha },
        bypassCacheReason:
          d.stageCache.stageUncachedFullReason ??
          (d.scopes?.G3.cache === "never" ? "G3 scope disallows cache reuse" : undefined),
      },
      executeFresh,
    );
    return enforceDeclaredOutcome(cached.result, d);
  }
  return enforceDeclaredOutcome(await executeFresh(), d);
}

async function runStageG10(d: GateDispatchContext): Promise<ReceiptResultInput> {
  const direct = buildDirectCtx(d);
  const executeFresh = () => runG10Biome(direct);
  if (d.stageCache.active) {
    const cached = await d.stageCache.runUnit(
      {
        gate: "G10",
        target: "repo:biome",
        argv: ["pnpm", "exec", "biome", "ci", "--reporter=json"],
        sourceFiles: d.candidateFiles,
        comparisonInputs: { corpusScope: "full-corpus", baseSha: d.options.baseSha },
        bypassCacheReason:
          d.stageCache.stageUncachedFullReason ??
          (d.scopes?.G10.cache === "never" ? "G10 scope disallows cache reuse" : undefined),
      },
      executeFresh,
    );
    return enforceDeclaredOutcome(cached.result, d);
  }
  return enforceDeclaredOutcome(await executeFresh(), d);
}

async function runStageG14(d: GateDispatchContext): Promise<ReceiptResultInput> {
  return enforceDeclaredOutcome(await (d.options.runG14 ?? runG14Apm)(buildDirectCtx(d)), d);
}

async function runStageG15(d: GateDispatchContext): Promise<ReceiptResultInput> {
  return enforceDeclaredOutcome(
    await (d.options.runG15 ?? runG15Waza)({
      root: d.options.root,
      scanRoot: d.scanRoot,
      leg: d.leg,
      policyTools: d.policy.tools,
      wazaConfig: d.options.wazaConfig,
      host: d.options.host,
      env: d.env,
      timeoutMs: d.options.timeoutMs,
    }),
    d,
  );
}

type PlannedHandler<S> = (
  d: GateDispatchContext,
  scope: S | undefined,
) => Promise<ReceiptResultInput> | ReceiptResultInput;

const PLANNED_HANDLERS: { [G in keyof GateScopePlan]: PlannedHandler<GateScopePlan[G]> } = {
  G1: runStageG1,
  G2: runStageG2,
  G3: runStageG3,
  G4: (d) => dispatchPolicyGate("G4", d),
  G5: runStageG5,
  G7: async (d) => enforceDeclaredOutcome(await runG7Skills(buildDirectCtx(d)), d),
  G8: (d) => dispatchPolicyGate("G8", d),
  G9: (d) => dispatchPolicyGate("G9", d),
  G10: runStageG10,
  G11: async (d) => enforceDeclaredOutcome(await runG11Trivy(buildDirectCtx(d)), d),
  G12: async (d, scope) => {
    if (d.options.config?.gates.wiki?.enabled === true) {
      const evaluated = await evaluateWikiCheck({
        root: d.options.root,
        scanRoot: d.scanRoot,
        config: d.options.config,
        stage: d.options.stage,
        staged: false,
        full: scope?.mode !== "affected",
        baseSha: d.options.baseSha,
        headSha: d.hbmCtx.headSha,
        testedMergeSha: d.hbmCtx.testedMergeSha,
        evaluatedSha: d.options.evaluatedSha,
        branch: d.options.branch,
        affectedModel: d.options.affectedModel,
        host: d.options.host,
        env: d.env,
        now: d.now,
      });
      if (scope) {
        return withScope(evaluated.result, {
          ...scope,
          mode: evaluated.wiki.actualMode,
          cache: "never",
          ...(evaluated.wiki.fallbackReason ? { reason: evaluated.wiki.fallbackReason } : {}),
        });
      }
      return evaluated.result;
    }
    return enforceDeclaredOutcome(runG12Wiki(buildDirectCtx(d)), d);
  },
  G13: (d) =>
    evaluateCommentTree({
      commentsConfig: d.options.commentsConfig,
      root: d.options.root,
      scanRoot: d.scanRoot,
      sha: d.options.evaluatedSha,
      gitTarget: d.gitTarget,
      host: d.options.host,
      env: d.options.env,
      declaredEnv: d.options.config?.gates.env,
      timeoutMs: d.options.timeoutMs,
    }),
  G14: runStageG14,
  G15: runStageG15,
};

function isPlannedGate(gate: string): gate is keyof GateScopePlan {
  return Object.hasOwn(PLANNED_HANDLERS, gate);
}

function cachedPassResult(
  gate: keyof GateScopePlan,
  scope: GateScopePlan[keyof GateScopePlan] | undefined,
  cachedPasses: CachedPassLookup | undefined,
): ReceiptResultInput | undefined {
  const cached = scope?.cache === "eligible" ? cachedPasses?.lookup(gate, scope) : undefined;
  return cached && { gate, status: "pass", cached };
}

async function runPlannedGate<G extends keyof GateScopePlan>(
  gate: G,
  d: GateDispatchContext,
): Promise<ReceiptResultInput> {
  const scope = d.scopes?.[gate];
  const result =
    (d.stageCache.active ? undefined : cachedPassResult(gate, scope, d.options.cachedPasses)) ??
    (await PLANNED_HANDLERS[gate](d, scope));
  return scope && !asObject(result.evidence)?.scope ? withScope(result, scope) : result;
}

async function dispatchSingleGate(gate: string, d: GateDispatchContext): Promise<ReceiptResultInput> {
  if (gate === "G6") return runStageG6Wrapper(d);
  if (!isPlannedGate(gate)) {
    return { gate, status: "fail", kind: "policy-refusal", reason: `unsupported gate ${gate}` };
  }
  return runPlannedGate(gate, d);
}

export function buildExecutionIdentity(
  stage: QualityStage,
  evaluatedSha: string,
  leg: string,
  env: Record<string, string | undefined>,
  workerIdOverride?: string,
): Record<string, unknown> {
  const rawRunId = env.GITHUB_RUN_ID ?? "local";
  const parsedRunId = /^[1-9]\d*$/u.test(rawRunId) ? Number(rawRunId) : undefined;
  const numericRunId = Number.isSafeInteger(parsedRunId) ? parsedRunId : undefined;
  const runId = numericRunId ?? 1;
  const rawAttempt = Number(env.GITHUB_RUN_ATTEMPT ?? "1");
  const attempt = Number.isSafeInteger(rawAttempt) && rawAttempt > 0 ? rawAttempt : 1;
  const artifactName = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(evaluatedSha)
    ? formatCiArtifactName({ runId, attempt, evaluatedSha, leg })
    : `superman-receipt-${runId}-${attempt}-${evaluatedSha}-${leg}`;
  const trimmedNonEmpty = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
  };
  const optional: Record<string, unknown> = {};
  const ciEnvFields = [
    ["repository", env.GITHUB_REPOSITORY],
    ["workflow", trimmedNonEmpty(env.SUPERMAN_WORKFLOW) ?? env.GITHUB_WORKFLOW],
    ["job", trimmedNonEmpty(env.SUPERMAN_JOB) ?? env.GITHUB_JOB],
    ["runnerName", env.RUNNER_NAME],
    ["runnerEnvironment", env.RUNNER_ENVIRONMENT],
    ["runnerOs", env.RUNNER_OS],
    ["runnerArch", env.RUNNER_ARCH],
    ["eventName", env.GITHUB_EVENT_NAME],
    ["ref", env.GITHUB_REF],
  ] as const;
  for (const [key, raw] of ciEnvFields) {
    const val = nonEmptyText(raw);
    if (val) optional[key] = val;
  }
  const osPlatform = process.platform === "darwin" ? "macos" : process.platform;
  const isCi = Number.isSafeInteger(numericRunId);
  if (isCi) {
    optional.access = { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false };
  }
  const workerId = workerIdOverride ?? nonEmptyText(env.SUPERMAN_WORKER_ID);
  return {
    stage: `gate.${stage}`,
    runId: numericRunId ?? rawRunId,
    attempt,
    ...(workerId ? { workerId } : {}),
    leg,
    platform: `${osPlatform}-${process.arch}`,
    os: osPlatform,
    arch: process.arch,
    artifactName,
    ...optional,
  };
}

function applyExecutionProfileIdentity(
  stage: QualityStage,
  evaluatedSha: string,
  leg: string,
  env: Record<string, string | undefined>,
  root: string,
  workerIdOverride?: string,
): Record<string, unknown> {
  const identity = buildExecutionIdentity(stage, evaluatedSha, leg, env, workerIdOverride);
  applyProfileIdentity(identity, loadExecutionProfiles(root), env);
  return identity;
}

export type ProbedNodeHost = { version: string; nodeDenoGlobal: string };
export type RuntimeIdentityOptions = { scanRoot?: string; nodeHost?: ProbedNodeHost };

const RUNTIME_PROBE_TIMEOUT_MS = 15_000;
const GATE_TOOL_NAME: Readonly<Record<string, string>> = {
  G1: "archgate",
  G2: "tsrs",
  G3: "knip",
  G5: "jscpd",
  G6: "stryker",
  G10: "biome",
  G11: "trivy",
  G14: "apm",
  G15: "waza",
};
const INSTALLED_TOOL_PACKAGE: Readonly<Record<string, string>> = {
  archgate: "archgate",
  tsrs: "tsrs",
  typescript: "typescript",
  biome: "@biomejs/biome",
  vitest: "vitest",
  coverageV8: "@vitest/coverage-v8",
  c8: "c8",
  knip: "knip",
  jscpd: "jscpd",
  stryker: "@stryker-mutator/core",
};

function hashIfRegularFile(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : undefined;
}

function safeRegularFileInRoot(scanRoot: string, relPath: string): string | undefined {
  return locateRegularFileInRoot(realpathSync(scanRoot), relPath).path;
}

function readJsonFileInRoot(scanRoot: string, relPath: string): Record<string, unknown> | undefined {
  const file = safeRegularFileInRoot(scanRoot, relPath);
  if (!file) return undefined;
  const raw = readFileSync(file, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {}
  return asObject(parsed);
}

function readRuntimeDiskEvidence(scanRoot: string | undefined): {
  digests?: Record<string, string>;
  launchFlags?: string[];
} {
  if (!scanRoot || !statSync(scanRoot, { throwIfNoEntry: false })?.isDirectory()) return {};
  const assets = readJsonFileInRoot(scanRoot, ".superman/ci/tool-assets.json");
  const rawDigests = asObject(assets?.deno)?.digests;
  const digests: Record<string, string> = {};
  let configRelPath = ".superman/deno-bootstrap/runtime-config.json";
  if (Array.isArray(rawDigests)) {
    for (const item of rawDigests) {
      const obj = asObject(item);
      if (!obj) continue;
      const name = nonEmptyText(obj.name);
      const path = nonEmptyText(obj.path);
      if (!name || !path) continue;
      if (name === "runtime-config") configRelPath = path;
      const safePath = safeRegularFileInRoot(scanRoot, path);
      if (safePath) digests[name] = createHash("sha256").update(readFileSync(safePath)).digest("hex");
    }
  }
  const configDoc = readJsonFileInRoot(scanRoot, configRelPath);
  const rawFlags = configDoc?.launchFlags;
  const launchFlags =
    Array.isArray(rawFlags) && rawFlags.length > 0 && rawFlags.every((f) => nonEmptyText(f) !== undefined)
      ? (rawFlags as string[])
      : undefined;
  return {
    ...(Object.keys(digests).length > 0 ? { digests } : {}),
    launchFlags,
  };
}

export async function probeNodeToolHost(
  cwd: string,
  env: Record<string, string | undefined>,
  host: ExecHost | undefined,
): Promise<ProbedNodeHost | undefined> {
  if (!host || !hostRuntimeVersions().deno) return undefined;
  const nodeBin = nonEmptyText(env.SUPERMAN_NODE_BIN) ?? "node";
  const probe = { cwd, env: toolEnvironment(cwd, env), timeoutMs: RUNTIME_PROBE_TIMEOUT_MS };
  const ver = await exec([nodeBin, "--version"], probe, host);
  if (ver.error || ver.status !== 0) return undefined;
  const version = nonEmptyText(ver.stdout.trim().split("\n")[0]);
  if (!version) return undefined;
  const id = await exec([nodeBin, "-p", NODE_DENO_GLOBAL_PROBE], probe, host);
  if (id.error || id.status !== 0) return undefined;
  const nodeDenoGlobal = nonEmptyText(id.stdout.trim());
  return nodeDenoGlobal ? { version, nodeDenoGlobal } : undefined;
}

async function probePnpmVersion(
  cwd: string,
  env: Record<string, string | undefined>,
  host: ExecHost | undefined,
  policyTools: Record<string, string>,
): Promise<string | undefined> {
  if (!policyTools.pnpm) return undefined;
  const probe = { cwd, env: toolEnvironment(cwd, env), timeoutMs: RUNTIME_PROBE_TIMEOUT_MS };
  const ver = await exec(["pnpm", "--version"], probe, host);
  if (ver.error || ver.status !== 0) return undefined;
  return nonEmptyText(ver.stdout.trim().split("\n")[0]);
}

function readInstalledPackageVersion(scanRoot: string, pkgName: string): string | undefined {
  const pkgPath = join(scanRoot, "node_modules", pkgName, "package.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch {}
  return nonEmptyText(asObject(parsed)?.version);
}

export function buildRuntimeIdentity(options?: RuntimeIdentityOptions): Record<string, unknown> {
  const versions = hostRuntimeVersions();
  if (!versions.deno) return { host: "node", version: process.versions.node };
  const details = hostRuntimeIdentity();
  const executableSha256 = details.execPath ? hashIfRegularFile(details.execPath) : undefined;
  const channel = /^\d+\.\d+\.\d+$/u.test(versions.deno) ? "stable" : "prerelease";
  const allowAll = hostRuntimeAllowAll();
  const disk = readRuntimeDiskEvidence(options?.scanRoot);
  return {
    host: "deno",
    version: versions.deno,
    denoVersion: versions.deno,
    channel,
    nodeCompat: process.versions.node,
    ...(versions.v8 ? { v8: versions.v8 } : {}),
    ...(versions.typescript ? { typescript: versions.typescript } : {}),
    ...(details.standalone !== undefined
      ? { standalone: details.standalone, form: details.standalone ? "compiled" : "source" }
      : {}),
    ...(details.mainModule ? { mainModule: details.mainModule } : {}),
    ...(details.execPath ? { execPath: details.execPath } : {}),
    ...(executableSha256 ? { executableSha256 } : {}),
    ...(allowAll === true ? { allowAll: true } : {}),
    ...(disk.digests ? { digests: disk.digests } : {}),
    ...(disk.launchFlags ? { launchFlags: disk.launchFlags } : {}),
    ...(options?.nodeHost ? { nodeHost: options.nodeHost } : {}),
  };
}

function checkNightlyPreconditions(
  options: StageQualityOptions,
  env: Record<string, string | undefined>,
): string | undefined {
  if (options.stage !== "nightly") return undefined;
  const expectedBranch = options.baseBranch ?? "main";
  if (options.branch !== expectedBranch) {
    return `gate nightly: must run on ${expectedBranch}, not ${options.branch || "detached HEAD"}`;
  }
  if (env.GITHUB_ACTIONS === "true") {
    if (env.GITHUB_EVENT_NAME !== "schedule" && env.GITHUB_EVENT_NAME !== "workflow_dispatch") {
      return `gate nightly: CI event must be schedule or workflow_dispatch, not ${String(env.GITHUB_EVENT_NAME)}`;
    }
    if (env.GITHUB_SHA !== options.evaluatedSha) {
      return `gate nightly: CI GITHUB_SHA=${String(env.GITHUB_SHA)} does not match evaluatedSha ${options.evaluatedSha}`;
    }
  }
  return undefined;
}

function collectReceiptDeclarations(
  results: readonly ReceiptResultInput[],
  stage: QualityStage,
  leg: string,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const r of results) {
    if (r.status === "n/a" || r.status === "unarmed") {
      out.push({
        gate: r.gate,
        stage,
        leg,
        status: r.status,
        reason: r.reason,
        ...(r.delegatedTo ? { delegatedTo: r.delegatedTo } : {}),
      });
    }
  }
  return out;
}

function toReceiptResults(results: readonly ReceiptResultInput[]): ReceiptResult[] {
  return results.map((r) => ({ gate: r.gate, status: r.status ?? "fail", reason: r.reason, target: r.target }));
}

function computeVerdict(
  results: readonly ReceiptResultInput[],
  inputIntegrity: InputIntegrityRecord,
  meta: Pick<StageMeta, "stage" | "scoped">,
): { verdict: "pass" | "fail" | "deferred" | "partial-feedback"; code: 0 | 1 } {
  if (results.some((r) => r.status === "fail" || r.status === undefined) || inputIntegrity.status === "fail") {
    return { verdict: "fail", code: 1 };
  }
  if (results.some((r) => r.status === "deferred")) return { verdict: "deferred", code: 0 };
  if (meta.stage === "ci" && meta.scoped) {
    return { verdict: "partial-feedback", code: 0 };
  }
  if (!results.some((r) => r.status === "pass")) return { verdict: "fail", code: 1 };
  return { verdict: "pass", code: 0 };
}

function collectToolVersions(
  results: readonly ReceiptResultInput[],
  context: {
    scanRoot: string;
    policyTools: Record<string, string>;
    nodeHost?: ProbedNodeHost;
    pnpmVersion?: string;
  },
): Record<string, string> {
  const tools: Record<string, string> = {};
  for (const r of results) {
    const toolKey = GATE_TOOL_NAME[r.gate];
    if (r.toolVersion && toolKey) tools[toolKey] = r.toolVersion;
    if (r.engine && r.version) tools[r.engine] = r.version;
    for (const sub of r.engines ?? []) {
      const eng = nonEmptyText(sub.engine);
      const ver = nonEmptyText(sub.version);
      if (eng && ver) tools[eng] = ver;
    }
  }
  if (context.nodeHost?.nodeDenoGlobal === "undefined") tools.node = context.nodeHost.version;
  if (context.pnpmVersion) tools.pnpm = context.pnpmVersion;
  for (const toolName of Object.keys(context.policyTools)) {
    if (tools[toolName] !== undefined) continue;
    const pkg = INSTALLED_TOOL_PACKAGE[toolName];
    if (!pkg) continue;
    const version = readInstalledPackageVersion(context.scanRoot, pkg);
    if (version) tools[toolName] = version;
  }
  return tools;
}

type StageMeta = {
  stage: QualityStage;
  leg: string;
  scoped: boolean;
  sharded: boolean;
  executionIdentity: Record<string, unknown>;
  runtimeIdentity: Record<string, unknown>;
  hbmCtx: { baseSha: string; headSha: string; testedMergeSha: string; leg: string };
};

type EvaluatedIntegrity =
  | { status: "pass"; scope: "gate-inputs" | "whole-tree" }
  | { status: "fail"; scope: "gate-inputs" | "whole-tree"; reason: string };

function failStageOutcome(
  r: { gate: string; status: "fail"; kind: "policy-refusal" | "incomplete-report"; reason: string },
  selected: string[],
  inputIntegrity: InputIntegrityRecord,
  meta: StageMeta,
): StageQualityOutcome {
  return {
    results: [r],
    selected,
    declarations: [],
    unarmed: [],
    inputIntegrity,
    executionIdentity: meta.executionIdentity,
    runtimeIdentity: meta.runtimeIdentity,
    tools: {},
    annotations: formatCiAnnotations([r], meta.hbmCtx),
    satisfiesFullBar: false,
    verdict: "fail",
    code: 1,
    stdout: "",
    stderr: line(r.reason),
  };
}

function evaluateIntegrityRecord(
  scope: "gate-inputs" | "whole-tree",
  before: { ok: true; stdout: string } | { ok: false; reason: string },
  after: { ok: true; stdout: string } | { ok: false; reason: string },
): EvaluatedIntegrity {
  if (!before.ok) return { status: "fail", scope, reason: `cannot inspect ${scope} before gate run: ${before.reason}` };
  if (!after.ok) return { status: "fail", scope, reason: `cannot inspect ${scope} after gate run: ${after.reason}` };
  if (before.stdout.length > 0) return { status: "fail", scope, reason: `${scope} dirty before gate run` };
  if (before.stdout !== after.stdout) return { status: "fail", scope, reason: `${scope} mutated during gate run` };
  return { status: "pass", scope };
}

function finalizeStageOutcome(
  params: {
    selected: string[];
    results: ReceiptResultInput[];
    inputIntegrity: EvaluatedIntegrity;
    nodeHost?: ProbedNodeHost;
    pnpmVersion?: string;
  },
  d: GateDispatchContext,
  meta: StageMeta,
): StageQualityOutcome {
  const { selected, results, inputIntegrity, nodeHost, pnpmVersion } = params;
  const accounting = assertCompleteAccounting(
    selected,
    results.map((r) => r.gate),
  );
  if (!accounting.ok) {
    results.push({ gate: meta.stage, status: "fail", kind: "incomplete-report", reason: accounting.errors.join("; ") });
  }
  const { verdict, code } = computeVerdict(results, inputIntegrity, meta);
  const stdoutLines = results
    .filter((r) => r.status !== "fail")
    .map((r) => `${r.gate}: ${r.status}${r.cached ? ` (cached pass, ${r.cached.tier})` : ""}`);
  const stderrLines = results.filter((r) => r.status === "fail").map((r) => r.reason ?? `${r.gate}: fail`);
  if (inputIntegrity.status === "fail") stderrLines.push(inputIntegrity.reason);
  return {
    results: [...results, ...d.targetSubResults],
    selected,
    declarations: collectReceiptDeclarations(results, meta.stage, meta.leg),
    unarmed: d.unarmed,
    inputIntegrity,
    executionIdentity: meta.executionIdentity,
    runtimeIdentity: meta.runtimeIdentity,
    tools: collectToolVersions(results, {
      scanRoot: d.scanRoot,
      policyTools: d.policy.tools,
      nodeHost,
      pnpmVersion,
    }),
    coverage: d.coverage,
    quality: d.quality,
    broadAudit: d.broadAudit,
    annotations: formatCiAnnotations(toReceiptResults(results), meta.hbmCtx),
    satisfiesFullBar: !meta.scoped && !meta.sharded && verdict === "pass",
    verdict,
    code,
    stdout: stdoutLines.length ? `${stdoutLines.join("\n")}\n` : "",
    stderr: stderrLines.length ? `${stderrLines.join("\n")}\n` : "",
  };
}

async function runSelectedGates(selected: readonly string[], d: GateDispatchContext): Promise<ReceiptResultInput[]> {
  const results = new Map<string, ReceiptResultInput>();
  for (const pre of ["G4", "G8"] as const) {
    if (selected.includes(pre)) results.set(pre, await dispatchSingleGate(pre, d));
  }
  for (const gate of selected) {
    if (!results.has(gate)) results.set(gate, await dispatchSingleGate(gate, d));
  }
  return selected.map((g) => results.get(g) as ReceiptResultInput);
}

async function loadGitTreesAndDiff(
  options: StageQualityOptions,
  gitTarget: GitTarget,
): Promise<
  { ok: true; baseFiles: string[]; candidateFiles: string[]; changedFiles: string[] } | { ok: false; reason: string }
> {
  const reusableModel =
    options.affectedModel?.mode === "affected" &&
    options.affectedModel.base === options.baseSha &&
    options.affectedModel.head === options.evaluatedSha &&
    (options.affectedModel.evaluatedSha ?? options.affectedModel.head) === options.evaluatedSha
      ? options.affectedModel
      : undefined;
  const [baseTree, candTree, diffRes] = await Promise.all([
    listTreeFiles(options.root, options.baseSha, gitTarget),
    listTreeFiles(options.root, options.evaluatedSha, gitTarget),
    reusableModel
      ? Promise.resolve({
          ok: true as const,
          files: reusableModel.changedFiles.flatMap((entry) =>
            entry.oldPath ? [entry.oldPath, entry.path] : [entry.path],
          ),
        })
      : listChangedFiles(options.root, options.baseSha, options.evaluatedSha, gitTarget),
  ]);
  if (!baseTree.ok) return baseTree;
  if (!candTree.ok) return candTree;
  if (!diffRes.ok) return diffRes;
  return { ok: true, baseFiles: baseTree.files, candidateFiles: candTree.files, changedFiles: diffRes.files };
}

function preflightSnapshotPolicy(
  scanRoot: string,
  options: StageQualityOptions,
  env: Record<string, string | undefined>,
  meta: StageMeta,
): { ok: true; policy: ParsedBootstrapPolicy } | { ok: false; outcome: StageQualityOutcome } {
  const integrityScope: "gate-inputs" | "whole-tree" = options.stage === "pre-pr" ? "gate-inputs" : "whole-tree";
  const stageGate = options.gate ?? options.stage;
  const toolAssetsCheck = verifyToolAssetsAdmission(scanRoot, options.stage, meta.leg, env);
  if (!toolAssetsCheck.ok) {
    const assetGate = options.gate ?? "G1";
    return {
      ok: false,
      outcome: failStageOutcome(
        { gate: assetGate, status: "fail", kind: "policy-refusal", reason: toolAssetsCheck.reason },
        [assetGate],
        { status: "pass", scope: integrityScope },
        meta,
      ),
    };
  }
  const loadedPolicy = loadBootstrapPolicy(scanRoot, meta.leg);
  if (!loadedPolicy.ok) {
    return {
      ok: false,
      outcome: failStageOutcome(
        { gate: stageGate, status: "fail", kind: "policy-refusal", reason: loadedPolicy.reason },
        [stageGate],
        { status: "pass", scope: integrityScope },
        meta,
      ),
    };
  }
  return { ok: true, policy: loadedPolicy.policy };
}

function buildStageMeta(options: StageQualityOptions, env: Record<string, string | undefined>, leg: string): StageMeta {
  return {
    stage: options.stage,
    leg,
    scoped: Boolean(options.gate),
    sharded: Boolean(options.mutationShard),
    executionIdentity: applyExecutionProfileIdentity(
      options.stage,
      options.evaluatedSha,
      leg,
      env,
      options.root,
      options.gateCache?.attempt?.workerId,
    ),
    runtimeIdentity: buildRuntimeIdentity(),
    hbmCtx: {
      baseSha: options.baseSha,
      headSha: options.headSha ?? options.evaluatedSha,
      testedMergeSha: options.testedMergeSha ?? options.evaluatedSha,
      leg,
    },
  };
}

function selectStageGates(options: StageQualityOptions, stageGates: readonly string[]): string[] {
  if (options.gate) return [options.gate];
  const armed = gatesArmedByConfig({
    wiki: options.config?.gates.wiki,
    comments: options.commentsConfig,
  });
  if (isWazaGateEnabled(options.wazaConfig) && (options.stage === "pre-pr" || options.stage === "ci")) {
    armed.push("G15");
  }
  return withArmedGates(stageGates, armed);
}

function stagePolicyInputs(
  scanRoot: string,
  options: StageQualityOptions,
  policyInputs: readonly string[],
  selectedGates: readonly string[],
): string[] {
  const baselinePath = resolveCommentBaselinePath(options.commentsConfig);
  const watchBaseline = isCommentGateEnabled(options.commentsConfig) && isRepoRelativePath(baselinePath);
  const inputs = watchBaseline ? [...policyInputs, baselinePath] : [...policyInputs];
  if (selectedGates.includes("G15")) {
    inputs.push(...readWazaStagePolicyInputs(scanRoot, options.wazaConfig));
  }
  return inputs;
}

function extractMatchedExecutionProfile(
  executionIdentity: Record<string, unknown>,
): MatchedExecutionProfileInput | undefined {
  const profileId = nonEmptyText(executionIdentity.profileId);
  if (!profileId) return undefined;
  return {
    profileId,
    profileHash: nonEmptyText(executionIdentity.profileHash),
    environmentKind: nonEmptyText(executionIdentity.environmentKind),
    imageDigest: nonEmptyText(executionIdentity.imageDigest),
    imageProvenance: nonEmptyText(executionIdentity.imageProvenance),
    nativeInventory: executionIdentity.nativeInventory,
  };
}

async function executePreparedStage(params: {
  options: StageQualityOptions;
  scanRoot: string;
  env: Record<string, string | undefined>;
  now: () => Date;
  meta: StageMeta;
  gitTarget: GitTarget;
  trees: { baseFiles: string[]; candidateFiles: string[]; changedFiles: string[] };
  tempDirs: string[];
}): Promise<StageQualityOutcome> {
  const { options, scanRoot, env, now, meta, gitTarget, trees, tempDirs } = params;
  const integrityScope: "gate-inputs" | "whole-tree" = options.stage === "pre-pr" ? "gate-inputs" : "whole-tree";
  const nodeHost = await probeNodeToolHost(scanRoot, env, options.host);
  const preparedMeta: StageMeta = { ...meta, runtimeIdentity: buildRuntimeIdentity({ scanRoot, nodeHost }) };
  const preflight = preflightSnapshotPolicy(scanRoot, options, env, preparedMeta);
  if (!preflight.ok) return preflight.outcome;
  const selected = selectStageGates(options, preflight.policy.stageGates[options.stage]);
  const policyInputs = stagePolicyInputs(scanRoot, options, preflight.policy.policyInputs, selected);
  const residueFailures = sweepStrykerInPlaceResidue(options.root);
  if (residueFailures.length > 0) {
    const gate = options.gate ?? options.stage;
    return failStageOutcome(
      { gate, status: "fail", kind: "incomplete-report", reason: residueFailures[0] },
      [gate],
      { status: "fail", scope: integrityScope, reason: residueFailures[0] },
      preparedMeta,
    );
  }
  const readBaseBlob = async (path: string) => {
    const res = await gitOut(options.root, ["show", `${options.baseSha}:${path}`], gitTarget);
    return res.ok ? res.stdout : undefined;
  };
  const [beforeStatus, baseRatchet, pnpmVersion] = await Promise.all([
    captureStatusSnapshot(options.root, integrityScope, policyInputs, gitTarget),
    readBaseRatchet(trees.baseFiles, readBaseBlob),
    probePnpmVersion(scanRoot, env, options.host, preflight.policy.tools),
  ]);
  if (!baseRatchet.ok) {
    const gate = options.gate ?? options.stage;
    return failStageOutcome(
      { gate, status: "fail", kind: "policy-refusal", reason: baseRatchet.reason },
      [gate],
      { status: "fail", scope: integrityScope, reason: baseRatchet.reason },
      preparedMeta,
    );
  }
  const cacheTreeStatus =
    options.stage === "pre-pr" &&
    isStageGateCacheActive({ stage: options.stage, config: options.config, gateCache: options.gateCache, env })
      ? await captureStatusSnapshot(options.root, "whole-tree", policyInputs, gitTarget)
      : beforeStatus;
  const dirtyWorkingTreeReason =
    !cacheTreeStatus.ok || cacheTreeStatus.stdout.length > 0
      ? "working tree is dirty; gate cache read/write disabled"
      : undefined;
  const stageCache = await prepareStageGateCache({
    root: options.root,
    scanRoot,
    stage: options.stage,
    baseSha: options.baseSha,
    evaluatedSha: options.evaluatedSha,
    branch: options.branch,
    baseBranch: options.baseBranch ?? options.config?.forge.baseBranch ?? "main",
    candidateFiles: trees.candidateFiles,
    policyTools: preflight.policy.tools,
    policyInputs: preflight.policy.policyInputs,
    config: options.config,
    affectedModel: options.affectedModel,
    safetyLedger: options.safetyLedger,
    gateCache: options.gateCache,
    matchedExecutionProfile: extractMatchedExecutionProfile(preparedMeta.executionIdentity),
    host: options.host,
    env,
    now,
    gitTarget,
    dirtyWorkingTreeReason,
    realNodeHostVerified: nodeHost ? nodeHost.nodeDenoGlobal === "undefined" : undefined,
  });
  if (stageCache.policyRefusal) {
    const gate = options.gate ?? options.stage;
    return failStageOutcome(
      { gate, status: "fail", kind: "policy-refusal", reason: stageCache.policyRefusal },
      [gate],
      evaluateIntegrityRecord(integrityScope, beforeStatus, beforeStatus),
      preparedMeta,
    );
  }
  const d: GateDispatchContext = {
    options,
    policy: preflight.policy,
    scanRoot,
    leg: preparedMeta.leg,
    hbmCtx: preparedMeta.hbmCtx,
    now,
    env,
    gitTarget,
    baseFiles: trees.baseFiles,
    candidateFiles: trees.candidateFiles,
    changedFiles: trees.changedFiles,
    baselinePct: baseRatchet.baselinePct,
    baseBroadProfile: baseRatchet.broadProfile,
    ...(options.affectedModel
      ? {
          scopes: planGateScopes(options.affectedModel, {
            fullTestArgv: stageTestArgv(options, stageCache),
            fullTypecheckArgvs: configuredTypecheck(options),
            criticalCases: criticalCaseRuns(scanRoot, options.affectedModel),
            duplicationCorpus: preflight.policy.duplication.corpus,
          }),
        }
      : {}),
    stageCache,
    targetSubResults: [],
    unarmed: [],
    tempDirs,
  };
  const results = await runSelectedGates(selected, d);
  const afterStatus = await captureStatusSnapshot(options.root, integrityScope, policyInputs, gitTarget);
  const inputIntegrity = evaluateIntegrityRecord(integrityScope, beforeStatus, afterStatus);
  if (d.stageCache.active && inputIntegrity.status === "pass") {
    const postTreeStatus =
      options.stage === "pre-pr"
        ? await captureStatusSnapshot(options.root, "whole-tree", policyInputs, gitTarget)
        : afterStatus;
    if (postTreeStatus.ok && postTreeStatus.stdout.length === 0) {
      d.stageCache.commitPendingWrites();
    }
  }
  return finalizeStageOutcome({ selected, results, inputIntegrity, nodeHost, pnpmVersion }, d, preparedMeta);
}

export async function evaluateFullStageQuality(options: StageQualityOptions): Promise<StageQualityOutcome> {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const leg =
    options.stage === "ci" && options.mutationShard
      ? `${process.platform}-${process.arch}`
      : (options.leg ?? resolveCurrentLeg(env));
  const integrityScope: "gate-inputs" | "whole-tree" = options.stage === "pre-pr" ? "gate-inputs" : "whole-tree";
  const meta = buildStageMeta(options, env, leg);
  const stageGate = options.gate ?? options.stage;
  const nightlyErr = checkNightlyPreconditions(options, env);
  if (nightlyErr) {
    return failStageOutcome(
      { gate: stageGate, status: "fail", kind: "policy-refusal", reason: nightlyErr },
      [stageGate],
      { status: "fail", scope: integrityScope, reason: nightlyErr },
      meta,
    );
  }
  const gitTarget: GitTarget = { host: options.host, env };
  const trees = await loadGitTreesAndDiff(options, gitTarget);
  if (!trees.ok) {
    return failStageOutcome(
      { gate: stageGate, status: "fail", kind: "policy-refusal", reason: trees.reason },
      [stageGate],
      { status: "fail", scope: integrityScope, reason: trees.reason },
      meta,
    );
  }
  const tempDirs: string[] = [];
  let ownedSnap: string | undefined;
  if (options.stage === "pre-pr") {
    const materialized = await materializeSnapshot(
      options.root,
      options.evaluatedSha,
      trees.candidateFiles,
      gitTarget,
      snapshotLimits(options),
    );
    if (!materialized.snapshot) {
      const reason =
        "pre-pr: failed to materialize evaluated commit snapshot" +
        (materialized.cause ? `: ${materialized.cause}` : "");
      return failStageOutcome(
        { gate: stageGate, status: "fail", kind: "incomplete-report", reason },
        [stageGate],
        { status: "fail", scope: integrityScope, reason },
        meta,
      );
    }
    ownedSnap = materialized.snapshot;
    tempDirs.push(ownedSnap);
  }
  try {
    return await executePreparedStage({
      options,
      scanRoot: ownedSnap ?? options.root,
      env,
      now,
      meta,
      gitTarget,
      trees,
      tempDirs,
    });
  } finally {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  }
}
