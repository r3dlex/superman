import { createHash } from "node:crypto";
import {
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { dirname, join, posix, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { selectMutationFromChangeModel } from "../affected/mutationConsumer.ts";
import type { AffectedReceiptBlock } from "../affected/types.ts";
import { detectPlantedNonEligibleEntry } from "../cache/store.ts";
import { SHA256_HEX, sha256Hex } from "../core/hash.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import type { ExecHost } from "../exec.ts";
import { showBlob } from "../git.ts";
import { matchesAny } from "../glob.ts";
import type { ReceiptResult, ReceiptResultInput } from "../receipt.ts";
import { explainFailure, runTool, type ToolRun, type ToolRunOptions } from "../runTool.ts";
import {
  type BroadAuditAttempt,
  type BroadAuditFinding,
  evaluateBroadAuditApplicability,
  evaluateBroadAuditClock,
  type LastAcceptedBroadAudit,
} from "./broadAudit.ts";
import { createCargoMutantsAdapter } from "./cargoMutantsEngine.ts";
import { isRegularFileMode, lsTreeEntries, parseStrictJsonObject } from "./effectiveConfig.ts";
import { type GateScope, withScope } from "./gateScopes.ts";
import { projectPnpmLockfile } from "./lockfileProjection.ts";
import { createMuexAdapter } from "./muexEngine.ts";
import {
  type CampaignSpan,
  type CriticalCaseSpec,
  confirmTimeouts,
  createMutationBudgetTracker,
  evaluateMutationComparison,
  evaluateSlowLaneEntry,
  executeFreshCriticalCases,
  judgeNamedFaults,
  type MutationBudgetTracker,
  type MutationLaneKind,
  type MutationMeasurement,
  type PriorFailureRecord,
  type ReviewedDisposition,
  type StrykerMutantRecord,
  shouldRerunFaultControls,
  validateCriticalCampaign,
  validateReviewedDispositions,
  validateStrykerReport,
} from "./mutation.ts";
import {
  inspectUnmeasuredTransition,
  isEngineDeclaration,
  type MutationEngineAdapter,
  type MutationEngineConfigEntry,
  type MutationEngineLane,
  type MutationLanguage,
  normalizePlatformLeg,
  validateEngineDispositions,
} from "./mutationEngine.ts";
import { detectRepositoryLanguages, executeMutationEngineSeam } from "./mutationEngineRunner.ts";
import {
  buildStrykerArgs,
  isUsableStrykerTestFile,
  parseAddedLinesFromUnifiedDiff,
  validateStrykerConfig,
} from "./mutationScope.ts";
import {
  addedLineRanges,
  CHANGED_LINE_SELECTION_RULE,
  type ChangedLineRange,
  changedLineSelector,
  type MutationFileSelection,
  type MutationSelection,
  mutantWithinSelection,
} from "./mutationSelection.ts";
import {
  isValidMutationShardSpec,
  loadTreeBlobSizes,
  type MutationShardAssignment,
  type MutationShardControls,
  type MutationShardPartition,
  type MutationShardSpec,
  NIGHTLY_SHARD_STRYKER_MS,
  normalizeShardWeights,
  partitionMutationCorpus,
  type ShardCounts,
  SLOW_SHARD_JOB_CAP_MS,
  SLOW_SHARD_STRYKER_MS,
} from "./mutationShard.ts";
import type { GateStatusDeclaration } from "./qualityPolicy.ts";
import {
  computeSourceDigest,
  evaluateBroadFloor,
  lookupEngineQualityProfile,
  type QualityProfileRecord,
  readQualityRecord,
} from "./qualityRecord.ts";
import {
  readStrykerInstalledPackageVersion,
  readStrykerPackagePin,
  STRYKER_CHANGED_LINE_RULE,
  STRYKER_CORE_PACKAGE,
  STRYKER_DEFAULT_VERSION,
  STRYKER_ENGINE_NAME,
  STRYKER_WHOLE_SCOPE_RULE,
  verifyStrykerRunnerPin,
} from "./strykerEngine.ts";

export type StageMutationContext = MutationShardControls & {
  root: string;
  scanRoot: string;
  stage: "pre-pr" | "ci" | "nightly";
  leg: string;
  branch?: string;
  baseSha: string;
  headSha: string;
  testedMergeSha: string;
  evaluatedSha: string;
  mutationLane?: "fast" | "slow";
  incremental?: boolean;
  broadAudit?: boolean;
  releaseRevision?: string;
  approvers?: readonly string[];
  baseFiles: readonly string[];
  candidateFiles: readonly string[];
  changedFiles: readonly string[];
  policyInputs: readonly string[];
  hasDeclaredPolicyInputs?: boolean;
  duplicationCorpus?: string;
  tools: Record<string, string>;
  mutationPolicy: {
    scope: string[];
    pullRequestScope?: string[];
    pullRequestSelection?: "changed-hunks" | "risk-affected";
    budget?: number;
    concurrency?: number;
    critical: CriticalCaseSpec[];
  };
  broadAuditPolicy?: { status: "deferred"; until: string; reason: string };
  gateDeclarations: readonly GateStatusDeclaration[];
  baseBroadProfile?: QualityProfileRecord;
  plantedCache?: Readonly<Record<string, NonNullable<ReceiptResult["cached"]>>>;
  cacheDirs?: { localDir?: string; actionsDir?: string; namespaces?: readonly string[] };
  host?: ExecHost;
  env: Record<string, string | undefined>;
  declaredEnv?: readonly string[];
  now: () => Date;
  osProbe?: {
    loadavg?: () => readonly number[];
    cpus?: () => readonly unknown[];
    readProcFile?: (path: string) => string | undefined;
    loadavgPath?: string;
    cpuinfoPath?: string;
  };
  timeoutMs?: number;
  readGitBlob: (sha: string, path: string) => Promise<string | undefined>;
  readUnifiedDiff: (file: string) => Promise<string | undefined>;
  readTreeBlobSizes?: (
    sha: string,
  ) => Promise<{ ok: true; sizes: ReadonlyMap<string, number> } | { ok: false; reason: string }>;
  materializeBaseSnapshot?: (files: readonly string[], baseShaOverride: string) => Promise<string | undefined>;
  affectedForceFull?: AffectedReceiptBlock["forceFull"];
  mutationEnabled?: boolean;
  mutationEngines?: readonly MutationEngineConfigEntry[];
  mutationEngine?: string;
  mutationAdapters?: readonly MutationEngineAdapter[];
  detectedLanguages?: readonly MutationLanguage[];
  affectedProviders?: readonly string[];
  lockTools?: Readonly<Record<string, string>>;
  declaredStrykerOptions?: readonly string[];
  corpusLane?: boolean;
  compareLane?: boolean;
};

export type StageMutationOutcome = {
  result: ReceiptResultInput;
  quality?: Record<string, unknown>;
  broadAudit?: Record<string, unknown>;
};

type ParsedBroadAuditState = {
  activatedAt: string;
  lastAccepted?: LastAcceptedBroadAudit;
  attempts: BroadAuditAttempt[];
  findings: BroadAuditFinding[];
};

type MutationControls = {
  discoveryPassed: boolean;
  activationPassed: boolean;
  attributionPassed: boolean;
};

type CombinedMutationSummary = {
  files: string[];
  counts: MutationMeasurement["counts"];
  totalMutants: number;
  excluded: number;
  mutationScore: number;
};

const STRYKER_MAX_BYTES = 32 * 1024 * 1024;
const DRY_RUN_COUNT_MS = 1_260_000;
const FAST_CHANGED_LINE_TARGET_MS = 15_000;
const FAST_REFRESH_STRYKER_MS = 1_500_000;
const SLOW_REFRESH_STRYKER_MS = 16_200_000;
const SLOW_REFRESH_JOB_CAP_MS = 18_000_000;
const WHOLE_SCOPE_MS = 60 * 60_000;
const WHOLE_SCOPE_JOB_CAP_MS = 9_000_000;

function runtimePlatformLeg(): string {
  return `${process.platform}-${process.arch}`;
}

const CITED_DECISION = /^[\w./-]+#\d+$/u;
const SPEC_BRANCH = /^spec\/[a-z0-9][a-z0-9-]*$/u;
const LEGACY_RATCHET_KEYS = new Set(["jscpdPct", "mutationScore", "qualityInputsHash", "decision"]);
const FIXED_QUALITY_POLICY_INPUTS = [
  ".superman/ci/bootstrap.json",
  "pnpm-lock.yaml",
  ".npmrc",
  ".jscpd.json",
  "stryker.config.json",
  "vitest.config.ts",
  "tsconfig.json",
] as const;
const JS_STATIC_IMPORT_RE =
  /(?:^|[;\n])\s*(?:import\s+(?:[^;]*?\sfrom\s*)?|export\s[^;]*?\sfrom\s*)["']([^"']+)["']|\b(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/gu;
const JS_DYNAMIC_POLICY_RE =
  /\b(?:import|require)\s*\(\s*[^\s"']|\b(?:readFile(?:Sync)?|readdir(?:Sync)?|globSync)\s*\(/u;

type ParsedRatchetRecord = {
  jscpdPct: number;
  mutationScore: number;
  qualityInputsHash: string;
  decision?: string;
};

type ParsedRatchetState =
  | { status: "missing"; record?: undefined; hasJscpdPct?: undefined }
  | { status: "empty-profiles"; record?: undefined; hasJscpdPct?: undefined }
  | { status: "ok"; record: ParsedRatchetRecord; hasJscpdPct: boolean }
  | { status: "invalid"; reason: string };

export type RatchetRekeySummary = {
  fromSchema: "superman.bootstrap-quality/3";
  toSchema: "superman.bootstrap-quality/4";
  fromHash: string;
  toHash: string;
  decision: string;
};

export type RatchetInspection = {
  baseRatchet?: ParsedRatchetRecord;
  candidateRatchet?: ParsedRatchetRecord;
  candidateHasJscpdPct?: boolean;
  proposed?: ParsedRatchetRecord;
  rekey?: RatchetRekeySummary;
  tightening: boolean;
  qualityInputsHash?: string;
};

type GitBlobInfo = { content: string; mode: string };

type QualityInputsHashParams = Pick<
  StageMutationContext,
  | "root"
  | "scanRoot"
  | "evaluatedSha"
  | "baseFiles"
  | "candidateFiles"
  | "policyInputs"
  | "hasDeclaredPolicyInputs"
  | "duplicationCorpus"
  | "tools"
  | "mutationPolicy"
  | "readGitBlob"
> & {
  gitOnly?: boolean;
  readGitBlobInfo?: (sha: string, path: string) => Promise<GitBlobInfo | undefined>;
};

const SLOW_LANE_POLICY_INPUTS = [
  "superman.config.json",
  "superman.ratchet.json",
  ".jscpd.json",
  "biome.json",
  "knip.json",
  "stryker.config.json",
] as const;
const SLOW_LANE_MUTATION_SCOPE = ["src/**/*.ts", "!**/*.test.ts"] as const;

function validatePolicyInputIncludes(path: string, text: string, policies: readonly string[]): string | undefined {
  const refs: unknown[] = [];
  if (/\.jsonc?$/u.test(path)) {
    let data: Record<string, unknown>;
    try {
      const parsed = asObject(JSON.parse(text));
      if (!parsed) return "parse failure";
      data = parsed;
    } catch {
      return "parse failure";
    }
    if (data.extends !== undefined) {
      refs.push(...(Array.isArray(data.extends) ? data.extends : [data.extends]));
    }
    if (data.references !== undefined) {
      if (!Array.isArray(data.references)) return "unknown references";
      for (const ref of data.references) {
        const refPath = asObject(ref)?.path;
        if (typeof refPath !== "string" || refPath.startsWith("/")) return "unlisted reference";
        refs.push(`./${refPath}`);
      }
    }
  } else if (/\.[cm]?[jt]sx?$/u.test(path)) {
    for (const match of text.matchAll(JS_STATIC_IMPORT_RE)) {
      refs.push(match[1] ?? match[2]);
    }
    if (JS_DYNAMIC_POLICY_RE.test(text)) return "dynamic policy input";
  }
  for (const ref of refs) {
    if (
      typeof ref !== "string" ||
      ref.startsWith("/") ||
      ref.startsWith("#") ||
      (ref.includes(":") && !ref.startsWith("node:")) ||
      (ref.startsWith(".") && !policies.includes(posix.normalize(posix.join(posix.dirname(path), ref))))
    ) {
      return "unlisted local policy reference";
    }
  }
  return undefined;
}

const PERF_ONLY_POLICY_FIELDS: Readonly<
  Record<string, { keys: readonly string[]; pattern: RegExp; canonical: number }>
> = {
  ".superman/ci/bootstrap.json": {
    keys: ["quality", "mutation", "concurrency"],
    pattern: /("concurrency"\s*:\s*)(\d+)/gu,
    canonical: 4,
  },
  "stryker.config.json": {
    keys: ["timeoutFactor"],
    pattern: /("timeoutFactor"\s*:\s*)(\d+(?:\.\d+)?)/gu,
    canonical: 2,
  },
};

function nestedPolicyValue(doc: unknown, keys: readonly string[]): unknown {
  let cursor: unknown = doc;
  for (const key of keys) {
    const record = asObject(cursor);
    if (record === undefined) return undefined;
    cursor = record[key];
  }
  return cursor;
}

export function normalizedPolicyText(path: string, text: string, _baseText?: string): string {
  if (!Object.hasOwn(PERF_ONLY_POLICY_FIELDS, path)) return text;
  const field = PERF_ONLY_POLICY_FIELDS[path];
  const candidateValue = nestedPolicyValue(parseStrictJsonObject(text), field.keys);
  const matches = [...text.matchAll(field.pattern)];
  if (matches.length !== 1) return text;
  const matched = matches[0] as RegExpMatchArray;
  if (Number(matched[2]) !== candidateValue) return text;
  return text.replace(field.pattern, (_match, prefix: string) => `${prefix}${field.canonical}`);
}

const V4_EXCLUDED_TOOLS = new Set(["knip", "c8", "trivy"]);
const V4_EXCLUDED_POLICY_INPUTS = new Set(["knip.json", ".superman/ci/mutation-dispositions.json"]);
const V4_EXCLUDED_BOOTSTRAP_KEYS = new Set(["stages", "requiredChecks", "declarations", "delegations", "broadAudit"]);
const V4_EXCLUDED_MUTATION_KEYS = new Set(["concurrency"]);
const V4_EXCLUDED_STRYKER_KEYS = new Set(["timeoutFactor"]);

function omitRecordKeys<T>(obj: Record<string, T>, excluded: ReadonlySet<string>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!excluded.has(key)) out[key] = value;
  }
  return out;
}

function projectBootstrapForV4(text: string): string {
  const parsed = JSON.parse(text) as Record<string, unknown>;
  const out = omitRecordKeys(parsed, V4_EXCLUDED_BOOTSTRAP_KEYS);
  const tools = asObject(out.tools);
  if (tools) out.tools = omitRecordKeys(tools, V4_EXCLUDED_TOOLS);
  const quality = asObject(out.quality);
  if (quality) {
    const mutation = asObject(quality.mutation);
    if (mutation) out.quality = { ...quality, mutation: omitRecordKeys(mutation, V4_EXCLUDED_MUTATION_KEYS) };
  }
  return JSON.stringify(out);
}

function projectStrykerForV4(text: string): string {
  const parsed = JSON.parse(text) as Record<string, unknown>;
  return JSON.stringify(omitRecordKeys(parsed, V4_EXCLUDED_STRYKER_KEYS));
}

function normalizedPolicyTextV4(path: string, text: string): string {
  if (path === ".superman/ci/bootstrap.json") return projectBootstrapForV4(text);
  if (path === "stryker.config.json") return projectStrykerForV4(text);
  if (path === "pnpm-lock.yaml") return projectPnpmLockfile(text);
  return text;
}

async function readPolicyInputEntry(
  params: QualityInputsHashParams,
  path: string,
): Promise<{ ok: true; text: string; mode: string } | { ok: false; reason: string }> {
  let text: string | undefined;
  let mode: string;
  if (params.gitOnly) {
    const info = await params.readGitBlobInfo?.(params.evaluatedSha, path);
    if (info?.mode === "120000") {
      return { ok: false, reason: `quality policy input must be a regular file, not a symlink: ${path}` };
    }
    if (info && !isRegularFileMode(info.mode)) {
      return { ok: false, reason: `quality policy input must be a regular file: ${path} (mode ${info.mode})` };
    }
    text = info?.content;
    mode = info?.mode === "100755" ? "100755" : "100644";
  } else {
    const diskPath = join(params.scanRoot, path);
    const st = lstatSync(diskPath, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      return { ok: false, reason: `quality policy input must be a regular file, not a symlink: ${path}` };
    }
    text =
      (await params.readGitBlob(params.evaluatedSha, path)) ??
      (st?.isFile() ? readFileSync(diskPath, "utf8") : undefined);
    mode = st?.isFile() && (st.mode & 0o111) !== 0 ? "100755" : "100644";
  }
  if (text === undefined) {
    return {
      ok: false,
      reason: `quality policy input is missing from the candidate: ${path}; Gate 1 baseline refresh required`,
    };
  }
  return { ok: true, text, mode };
}

export async function computeQualityInputsHash(
  params: QualityInputsHashParams,
  recipe: 3 | 4 = 4,
): Promise<{ ok: true; hash: string } | { ok: false; reason: string }> {
  const allTracked = new Set([...params.baseFiles, ...params.candidateFiles]);
  let checkerBytes: Buffer | undefined;
  let replayBytes: Buffer | undefined;
  if (recipe === 3) {
    const readBootstrapFile = async (rel: string): Promise<Buffer | undefined> => {
      if (params.gitOnly) {
        const info = await params.readGitBlobInfo?.(params.evaluatedSha, rel);
        if (!info || !isRegularFileMode(info.mode)) return undefined;
        return Buffer.from(info.content, "utf8");
      }
      const blob = await params.readGitBlob(params.evaluatedSha, rel);
      if (blob !== undefined) return Buffer.from(blob, "utf8");
      const disk = join(params.root, rel);
      return existsSync(disk) ? readFileSync(disk) : undefined;
    };
    [checkerBytes, replayBytes] = await Promise.all([
      readBootstrapFile(".superman/deno-bootstrap/quality.ts"),
      readBootstrapFile(".superman/deno-bootstrap/replay.ts"),
    ]);
  }
  const hasBootstrapChecker = checkerBytes !== undefined && replayBytes !== undefined;
  const fixedInputs = hasBootstrapChecker
    ? [...FIXED_QUALITY_POLICY_INPUTS]
    : FIXED_QUALITY_POLICY_INPUTS.filter((p) => allTracked.has(p));
  const ignoreInputs = [...allTracked].filter((p) => {
    const base = posix.basename(p);
    return base === ".gitignore" || base === ".ignore";
  });
  const nonRatchet = params.policyInputs.filter((p) => p !== "superman.ratchet.json");
  const declaredInputs =
    params.hasDeclaredPolicyInputs === false ? nonRatchet.filter((p) => allTracked.has(p)) : nonRatchet;
  const policies = [...new Set([...fixedInputs, ...ignoreInputs, ...declaredInputs])].sort();
  const identities: [string, string][] = [];
  for (const path of policies) {
    const readRes = await readPolicyInputEntry(params, path);
    if (!readRes.ok) return readRes;
    const includeErr = validatePolicyInputIncludes(path, readRes.text, policies);
    if (includeErr) {
      return {
        ok: false,
        reason: `unmodeled quality policy input in ${path}; declare exact includes and refresh the baseline at Gate 1`,
      };
    }
    if (recipe === 4 && V4_EXCLUDED_POLICY_INPUTS.has(path)) continue;
    const projected =
      recipe === 4 ? normalizedPolicyTextV4(path, readRes.text) : normalizedPolicyText(path, readRes.text);
    const bytes = Buffer.from(projected, "utf8");
    const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    identities.push([path, `${readRes.mode} blob ${oid}\t${path}\0`]);
  }
  const scopes = {
    duplication: [params.duplicationCorpus ?? "src/**/*.ts"],
    mutation: params.mutationPolicy.scope,
    pullRequest: params.mutationPolicy.pullRequestScope ?? params.mutationPolicy.scope,
    pullRequestSelection: params.mutationPolicy.pullRequestSelection ?? "changed-files",
  };
  const execution = { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" };
  const payload =
    recipe === 4
      ? {
          schema: "superman.bootstrap-quality/4",
          tools: omitRecordKeys(params.tools, V4_EXCLUDED_TOOLS),
          policies: identities,
          scopes,
          execution,
          critical: params.mutationPolicy.critical,
        }
      : {
          schema: "superman.bootstrap-quality/3",
          tools: params.tools,
          policies: identities,
          scopes,
          execution,
          critical: params.mutationPolicy.critical,
          checker: hasBootstrapChecker ? sha256Hex(checkerBytes as Buffer) : "superman-cli",
          snapshotRunner: hasBootstrapChecker ? sha256Hex(replayBytes as Buffer) : "superman-cli",
        };
  return { ok: true, hash: createHash("sha256").update(JSON.stringify(payload)).digest("hex") };
}

function parseRatchetObject(raw: string, parsed: unknown): ParsedRatchetState {
  const obj = asObject(parsed);
  if (!obj) return { status: "invalid", reason: "root must be a JSON object" };
  if ("profiles" in obj || "version" in obj) {
    const validated = readQualityRecord(raw);
    if (!validated.ok) return { status: "invalid", reason: validated.errors.join("; ") };
    const profiles = (validated.record as { profiles: Record<string, QualityProfileRecord | undefined> }).profiles;
    if (profiles.product && profiles.product.engine !== STRYKER_ENGINE_NAME) {
      return { status: "invalid", reason: 'unscoped "product" profile must use engine "stryker"' };
    }
    const looked = lookupEngineQualityProfile(validated.record, "product", STRYKER_ENGINE_NAME);
    if (looked.status !== "present") {
      return Object.keys(profiles).length === 0 ? { status: "empty-profiles" } : { status: "missing" };
    }
    const product = looked.profile;
    return {
      status: "ok",
      hasJscpdPct: product.jscpdPct !== undefined,
      record: {
        jscpdPct: product.jscpdPct ?? 0,
        mutationScore: product.mutationScore,
        qualityInputsHash: product.qualityInputsHash,
        ...(product.decision ? { decision: product.decision } : {}),
      },
    };
  }
  const badKey = Object.keys(obj).find((k) => !LEGACY_RATCHET_KEYS.has(k));
  if (badKey) return { status: "invalid", reason: `unexpected key "${badKey}"` };
  const jscpdPct = obj.jscpdPct;
  const mutationScore = obj.mutationScore;
  const hash = nonEmptyText(obj.qualityInputsHash);
  const decision = nonEmptyText(obj.decision);
  if (typeof jscpdPct !== "number" || jscpdPct < 0 || jscpdPct > 100) {
    return { status: "invalid", reason: "jscpdPct must be a finite number in [0, 100]" };
  }
  if (typeof mutationScore !== "number" || mutationScore < 0 || mutationScore > 100) {
    return { status: "invalid", reason: "mutationScore must be a finite number in [0, 100]" };
  }
  if (!hash || !SHA256_HEX.test(hash)) {
    return { status: "invalid", reason: "qualityInputsHash must be 64-char lowercase hex" };
  }
  if (obj.decision !== undefined && (!decision || !CITED_DECISION.test(decision))) {
    return { status: "invalid", reason: 'decision must match "<record>#<number>"' };
  }
  return {
    status: "ok",
    hasJscpdPct: true,
    record: { jscpdPct, mutationScore, qualityInputsHash: hash, ...(decision ? { decision } : {}) },
  };
}

function parseRatchetBlob(raw: string | undefined): ParsedRatchetState {
  if (raw === undefined) return { status: "missing" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "invalid", reason: "malformed JSON" };
  }
  return parseRatchetObject(raw, parsed);
}

function failRatchetPolicy(
  gate: "G5" | "G6",
  reason: string,
  toolVersion?: string,
): { ok: false; result: ReceiptResultInput } {
  return {
    ok: false,
    result: {
      gate,
      status: "fail",
      kind: "policy-refusal",
      reason: `${gate}: ${reason}`,
      ...(toolVersion ? { toolVersion } : {}),
    },
  };
}

function memoizePairReader<T>(
  reader: (sha: string, path: string) => Promise<T>,
): (sha: string, path: string) => Promise<T> {
  const cache = new Map<string, T>();
  return async (sha: string, path: string): Promise<T> => {
    const key = `${sha}\0${path}`;
    if (cache.has(key)) return cache.get(key) as T;
    const val = await reader(sha, path);
    cache.set(key, val);
    return val;
  };
}

function memoizeQualityHashParams(params: QualityInputsHashParams): QualityInputsHashParams {
  const readGitBlob = memoizePairReader(params.readGitBlob);
  if (!params.readGitBlobInfo) return { ...params, readGitBlob };
  return { ...params, readGitBlob, readGitBlobInfo: memoizePairReader(params.readGitBlobInfo) };
}

export async function inspectQualityRatchet(
  gate: "G5" | "G6",
  params: QualityInputsHashParams & { baseSha: string; branch?: string; toolVersion?: string },
): Promise<{ ok: true; ratchet: RatchetInspection } | { ok: false; result: ReceiptResultInput }> {
  const [baseBlob, gitCandBlob] = await Promise.all([
    params.readGitBlob(params.baseSha, "superman.ratchet.json"),
    params.readGitBlob(params.evaluatedSha, "superman.ratchet.json"),
  ]);
  const diskRatchetPath = join(params.scanRoot, "superman.ratchet.json");
  const candBlob = params.gitOnly
    ? gitCandBlob
    : (gitCandBlob ??
      (params.candidateFiles.includes("superman.ratchet.json") && existsSync(diskRatchetPath)
        ? readFileSync(diskRatchetPath, "utf8")
        : undefined));
  const transition = await inspectUnmeasuredTransition({
    gate,
    baseSha: params.baseSha,
    evaluatedSha: params.evaluatedSha,
    branch: params.branch,
    scanRoot: params.scanRoot,
    candidateFiles: params.candidateFiles,
    gitOnly: params.gitOnly,
    candRatchetBlob: candBlob,
    readGitBlob: params.readGitBlob,
  });
  if (!transition.ok) {
    return {
      ok: false,
      result: {
        gate,
        status: "fail",
        kind: "policy-refusal",
        reason: transition.reason,
        ...(params.toolVersion ? { toolVersion: params.toolVersion } : {}),
      },
    };
  }
  const baseState = parseRatchetBlob(baseBlob);
  if (baseState.status === "invalid") {
    return failRatchetPolicy(gate, `invalid base superman.ratchet.json: ${baseState.reason}`, params.toolVersion);
  }
  const candState = parseRatchetBlob(candBlob);
  if (candState.status === "invalid") {
    return failRatchetPolicy(
      gate,
      `malformed candidate superman.ratchet.json: ${candState.reason}`,
      params.toolVersion,
    );
  }
  if (baseBlob !== undefined && candBlob === undefined) {
    return failRatchetPolicy(gate, "superman.ratchet.json cannot be deleted once recorded", params.toolVersion);
  }
  if (
    (baseState.status === "ok" && candState.status === "missing") ||
    (baseState.status !== "empty-profiles" && candState.status === "empty-profiles")
  ) {
    return failRatchetPolicy(
      gate,
      baseState.status === "ok"
        ? "candidate superman.ratchet.json removes recorded product baseline; Gate 1 baseline refresh required"
        : "candidate superman.ratchet.json must record a product baseline on initialization",
      params.toolVersion,
    );
  }
  if (candState.status !== "ok") {
    return { ok: true, ratchet: { tightening: false } };
  }
  const baseRatchet = baseState.record;
  const candidateRatchet = candState.record;
  const candidateHasJscpdPct = candState.hasJscpdPct;
  const hashParams = memoizeQualityHashParams(params);
  const hashV4Res = await computeQualityInputsHash(hashParams, 4);
  if (!hashV4Res.ok) return failRatchetPolicy(gate, hashV4Res.reason, params.toolVersion);
  const hashV4 = hashV4Res.hash;
  const specKind = SPEC_BRANCH.test(params.branch ?? "");
  const isInit = baseRatchet === undefined;
  const hashChanged = baseRatchet !== undefined && candidateRatchet.qualityInputsHash !== baseRatchet.qualityInputsHash;
  if (isInit || hashChanged) {
    if (!specKind) {
      return failRatchetPolicy(
        gate,
        "only a spec-kind PR can initialize or refresh a recorded baseline",
        params.toolVersion,
      );
    }
    if (hashChanged && !candidateRatchet.decision) {
      return failRatchetPolicy(
        gate,
        'a baseline refresh must cite the decision that approves it (superman.ratchet.json "decision": "<record>#<number>")',
        params.toolVersion,
      );
    }
    if (candidateRatchet.qualityInputsHash !== hashV4) {
      return failRatchetPolicy(
        gate,
        `proposed superman.ratchet.json qualityInputsHash ${candidateRatchet.qualityInputsHash} does not match measured ${hashV4}`,
        params.toolVersion,
      );
    }
    if (hashChanged) {
      const metricsUnchanged =
        candidateRatchet.mutationScore === baseRatchet.mutationScore &&
        baseState.hasJscpdPct === candidateHasJscpdPct &&
        candidateRatchet.jscpdPct === baseRatchet.jscpdPct;
      if (metricsUnchanged) {
        const hashV3Res = await computeQualityInputsHash(hashParams, 3);
        if ((hashV3Res as { hash?: string }).hash === baseRatchet.qualityInputsHash) {
          return {
            ok: true,
            ratchet: {
              baseRatchet,
              candidateRatchet,
              candidateHasJscpdPct,
              tightening: false,
              rekey: {
                fromSchema: "superman.bootstrap-quality/3",
                toSchema: "superman.bootstrap-quality/4",
                fromHash: baseRatchet.qualityInputsHash,
                toHash: hashV4,
                decision: candidateRatchet.decision as string,
              },
              qualityInputsHash: hashV4,
            },
          };
        }
      }
    }
    return {
      ok: true,
      ratchet: {
        baseRatchet,
        candidateRatchet,
        candidateHasJscpdPct,
        proposed: candidateRatchet,
        tightening: false,
        qualityInputsHash: hashV4,
      },
    };
  }
  const approvedBase = baseRatchet as ParsedRatchetRecord;
  let matchedHash = hashV4;
  if (approvedBase.qualityInputsHash !== hashV4) {
    const hashV3Res = await computeQualityInputsHash(hashParams, 3);
    if (!hashV3Res.ok) return failRatchetPolicy(gate, hashV3Res.reason, params.toolVersion);
    if (approvedBase.qualityInputsHash !== hashV3Res.hash) {
      return failRatchetPolicy(
        gate,
        `changed measurement inputs; qualityInputsHash mismatch (expected ${approvedBase.qualityInputsHash}, actual ${hashV4}); Gate 1 baseline refresh required`,
        params.toolVersion,
      );
    }
    matchedHash = hashV3Res.hash;
  }
  if (gate === "G6" && candidateRatchet.mutationScore < approvedBase.mutationScore) {
    return failRatchetPolicy(
      gate,
      `candidate baseline mutationScore ${candidateRatchet.mutationScore} lowers approved floor ${approvedBase.mutationScore}; Gate 1 baseline refresh required`,
      params.toolVersion,
    );
  }
  if (gate === "G5" && baseState.hasJscpdPct && !candidateHasJscpdPct) {
    return failRatchetPolicy(
      gate,
      "candidate superman.ratchet.json removes recorded jscpdPct baseline; Gate 1 baseline refresh required",
      params.toolVersion,
    );
  }
  if (gate === "G5" && candidateHasJscpdPct && candidateRatchet.jscpdPct > approvedBase.jscpdPct) {
    return failRatchetPolicy(
      gate,
      `candidate baseline jscpdPct ${candidateRatchet.jscpdPct} raises approved floor ${approvedBase.jscpdPct}; Gate 1 baseline refresh required`,
      params.toolVersion,
    );
  }
  const tightening = candidateRatchet.mutationScore > approvedBase.mutationScore;
  return {
    ok: true,
    ratchet: {
      baseRatchet,
      candidateRatchet,
      candidateHasJscpdPct,
      tightening,
      qualityInputsHash: matchedHash,
    },
  };
}

export type ParsedBootstrapMutationPolicy = {
  scope: string[];
  pullRequestScope?: string[];
  pullRequestSelection?: "changed-hunks" | "risk-affected";
  budget?: number;
  concurrency?: number;
  critical: CriticalCaseSpec[];
};

type SlowBootstrapPolicy = {
  tools: Record<string, string>;
  policyInputs: string[];
  hasDeclaredPolicyInputs: boolean;
  duplicationCorpus: string;
  mutationPolicy: ParsedBootstrapMutationPolicy;
};

export type StrykerSlowLaneInspection =
  | {
      ok: true;
      ratchet: RatchetInspection;
      scope: string[];
      blobSizes: Map<string, number>;
      bootstrap: SlowBootstrapPolicy;
    }
  | { ok: false; kind: "policy-refusal"; reason: string }
  | { ok: false; kind: "tool-error"; reason: string };

export type StrykerSlowLaneInspectionParams = {
  root: string;
  baseSha: string;
  evaluatedSha: string;
  branch: string;
  host?: ExecHost;
  env: Record<string, string | undefined>;
  allowDiskBootstrapFallback?: boolean;
};

function extractSlowStringMap(raw: unknown): Record<string, string> {
  const obj = asObject(raw);
  const out: Record<string, string> = {};
  if (!obj) return out;
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

function parseSlowCriticalCases(raw: unknown): { ok: true; cases: CriticalCaseSpec[] } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, cases: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: "policy-refusal: quality.mutation.critical must be an array" };
  const cases: CriticalCaseSpec[] = [];
  for (const item of raw) {
    const obj = asObject(item);
    const id = nonEmptyText(obj?.id);
    const modulePath = nonEmptyText(obj?.module);
    const testCase = nonEmptyText(obj?.case);
    const runner = obj?.runner;
    if (!id || !modulePath || !testCase || (runner !== "vitest" && runner !== "node-test")) {
      return { ok: false, reason: "policy-refusal: malformed quality.mutation.critical entry" };
    }
    cases.push({ id, module: modulePath, case: testCase, runner });
  }
  return { ok: true, cases };
}

export function parseBootstrapMutationPolicy(
  raw: unknown,
): { ok: true; policy: ParsedBootstrapMutationPolicy } | { ok: false; reason: string } {
  const mut = asObject(raw);
  const critRes = parseSlowCriticalCases(mut?.critical);
  if (!critRes.ok) return critRes;
  const scope = Array.isArray(mut?.scope) ? (mut.scope as string[]) : [...SLOW_LANE_MUTATION_SCOPE];
  const pullRequestScope = Array.isArray(mut?.pullRequestScope) ? (mut.pullRequestScope as string[]) : undefined;
  const selection = mut?.pullRequestSelection;
  const pullRequestSelection = selection === "changed-hunks" || selection === "risk-affected" ? selection : undefined;
  const concurrencyRaw = mut?.concurrency;
  const concurrency =
    Number.isSafeInteger(concurrencyRaw) && Number(concurrencyRaw) > 0 ? Number(concurrencyRaw) : undefined;
  return {
    ok: true,
    policy: {
      scope,
      pullRequestScope,
      pullRequestSelection,
      budget: typeof mut?.budget === "number" ? mut.budget : undefined,
      concurrency,
      critical: critRes.cases,
    },
  };
}

function matchesDeclaredScope(patterns: readonly string[], file: string): boolean {
  let positive = false;
  for (const pattern of patterns) {
    if (pattern.startsWith("!")) {
      if (matchesAny([pattern.slice(1)], file)) return false;
    } else if (matchesAny([pattern], file)) {
      positive = true;
    }
  }
  return positive;
}

function parseSlowBootstrapPolicy(
  rawText: string,
): { ok: true; policy: SlowBootstrapPolicy } | { ok: false; reason: string } {
  const raw = parseStrictJsonObject(rawText);
  if (!raw) return { ok: false, reason: "G6: malformed .superman/ci/bootstrap.json" };
  const hasDeclaredPolicyInputs = Array.isArray(raw.policyInputs);
  const policyInputs = hasDeclaredPolicyInputs
    ? (raw.policyInputs as unknown[]).filter((value): value is string => typeof value === "string")
    : [...SLOW_LANE_POLICY_INPUTS];
  const quality = asObject(raw.quality);
  const dup = asObject(quality?.duplication);
  const mutationPolicyRes = parseBootstrapMutationPolicy(quality?.mutation);
  if (!mutationPolicyRes.ok) return mutationPolicyRes;
  return {
    ok: true,
    policy: {
      tools: extractSlowStringMap(raw.tools),
      policyInputs,
      hasDeclaredPolicyInputs,
      duplicationCorpus: typeof dup?.corpus === "string" ? dup.corpus : "src/**/*.ts",
      mutationPolicy: mutationPolicyRes.policy,
    },
  };
}

export async function inspectStrykerSlowLane(
  params: StrykerSlowLaneInspectionParams,
): Promise<StrykerSlowLaneInspection> {
  const target = { host: params.host, env: params.env };
  const [baseEntries, candidateEntries] = await Promise.all([
    lsTreeEntries(params.root, params.baseSha, target),
    lsTreeEntries(params.root, params.evaluatedSha, target),
  ]);
  if (!baseEntries) {
    return { ok: false, kind: "tool-error", reason: `G6: failed to read Git tree at ${params.baseSha}` };
  }
  if (!candidateEntries) {
    return { ok: false, kind: "tool-error", reason: `G6: failed to read Git tree at ${params.evaluatedSha}` };
  }
  const baseEntryByPath = new Map(baseEntries.map((entry) => [entry.path, entry]));
  const candidateEntryByPath = new Map(candidateEntries.map((entry) => [entry.path, entry]));
  const baseFiles = baseEntries.map((entry) => entry.path);
  const candidateFiles = candidateEntries.map((entry) => entry.path);
  for (const [label, sha, entries] of [
    ["base", params.baseSha, baseEntryByPath],
    ["candidate", params.evaluatedSha, candidateEntryByPath],
  ] as const) {
    const ratchetEntry = entries.get("superman.ratchet.json");
    if (!ratchetEntry) continue;
    if (ratchetEntry.mode === "120000") {
      return {
        ok: false,
        kind: "policy-refusal",
        reason: `G6: ${label} superman.ratchet.json must be a regular file, not a symlink: ${sha}`,
      };
    }
    if (!isRegularFileMode(ratchetEntry.mode)) {
      return {
        ok: false,
        kind: "policy-refusal",
        reason: `G6: ${label} superman.ratchet.json must be a regular file: ${sha} (mode ${ratchetEntry.mode})`,
      };
    }
  }
  const bootstrapEntry = candidateEntryByPath.get(".superman/ci/bootstrap.json");
  let bootstrapText: string | undefined;
  if (bootstrapEntry) {
    if (bootstrapEntry.mode === "120000") {
      return {
        ok: false,
        kind: "policy-refusal",
        reason: "G6: .superman/ci/bootstrap.json must be a regular file, not a symlink",
      };
    }
    if (!isRegularFileMode(bootstrapEntry.mode)) {
      return {
        ok: false,
        kind: "policy-refusal",
        reason: `G6: .superman/ci/bootstrap.json must be a regular file (mode ${bootstrapEntry.mode})`,
      };
    }
    bootstrapText = await showBlob(params.root, params.evaluatedSha, ".superman/ci/bootstrap.json", target);
    if (bootstrapText === undefined) {
      return {
        ok: false,
        kind: "tool-error",
        reason: `G6: failed to read .superman/ci/bootstrap.json at ${params.evaluatedSha}`,
      };
    }
  } else if (params.allowDiskBootstrapFallback) {
    try {
      bootstrapText = readFileSync(join(params.root, ".superman/ci/bootstrap.json"), "utf8");
    } catch {}
    if (bootstrapText === undefined) {
      return {
        ok: false,
        kind: "policy-refusal",
        reason: `G6: missing .superman/ci/bootstrap.json at ${params.evaluatedSha}`,
      };
    }
  } else {
    return {
      ok: false,
      kind: "policy-refusal",
      reason: `G6: missing .superman/ci/bootstrap.json at ${params.evaluatedSha}`,
    };
  }
  const bootstrapParsed = parseSlowBootstrapPolicy(bootstrapText);
  if (!bootstrapParsed.ok) return { ok: false, kind: "policy-refusal", reason: bootstrapParsed.reason };
  const bootstrap = bootstrapParsed.policy;
  const scope = candidateEntries
    .map((entry) => entry.path)
    .filter((path) => matchesDeclaredScope(bootstrap.mutationPolicy.scope, path))
    .sort();

  for (const path of scope) {
    const entry = candidateEntryByPath.get(path) as { path: string; mode: string };
    if (entry.mode === "120000") {
      return {
        ok: false,
        kind: "policy-refusal",
        reason: `G6: declared mutation scope entry must be a regular file, not a symlink: ${path}`,
      };
    }
    if (!isRegularFileMode(entry.mode)) {
      return {
        ok: false,
        kind: "policy-refusal",
        reason: `G6: declared mutation scope entry must be a regular file: ${path} (mode ${entry.mode})`,
      };
    }
  }
  const sizeRes = await loadTreeBlobSizes(params.root, params.evaluatedSha, target);
  if (!sizeRes.ok) return { ok: false, kind: "tool-error", reason: sizeRes.reason };
  for (const path of scope) {
    const size = sizeRes.sizes.get(path);
    if (size === undefined) {
      return {
        ok: false,
        kind: "tool-error",
        reason: `G6: missing or invalid Git blob size for ${path}`,
      };
    }
  }
  const blobCache = new Map<string, string | undefined>();
  let blobReadFailure: string | undefined;
  const entriesFor = (sha: string): Map<string, { path: string; mode: string }> =>
    sha === params.baseSha ? baseEntryByPath : candidateEntryByPath;
  const readGitBlob = async (sha: string, path: string): Promise<string | undefined> => {
    const key = `${sha}:${path}`;
    if (blobCache.has(key)) return blobCache.get(key);
    const content = await showBlob(params.root, sha, path, target);
    if (content === undefined) {
      const entry = entriesFor(sha).get(path);
      if (entry) {
        blobReadFailure ??= `G6: failed to read Git blob ${sha}:${path}`;
      }
    }
    blobCache.set(key, content);
    return content;
  };
  const readGitBlobInfo = async (sha: string, path: string): Promise<GitBlobInfo | undefined> => {
    const entry = entriesFor(sha).get(path);
    if (!entry) return undefined;
    if (!isRegularFileMode(entry.mode)) return { content: "", mode: entry.mode };
    const content = await readGitBlob(sha, path);

    return { content: content ?? "", mode: entry.mode };
  };
  const ratchetRes = await inspectQualityRatchet("G6", {
    root: params.root,
    scanRoot: params.root,
    evaluatedSha: params.evaluatedSha,
    baseSha: params.baseSha,
    branch: params.branch,
    baseFiles,
    candidateFiles,
    policyInputs: bootstrap.policyInputs,
    hasDeclaredPolicyInputs: bootstrap.hasDeclaredPolicyInputs,
    duplicationCorpus: bootstrap.duplicationCorpus,
    tools: bootstrap.tools,
    mutationPolicy: bootstrap.mutationPolicy,
    readGitBlob,
    gitOnly: true,
    readGitBlobInfo,
    ...(bootstrap.tools.stryker ? { toolVersion: bootstrap.tools.stryker } : {}),
  });
  if (blobReadFailure) return { ok: false, kind: "tool-error", reason: blobReadFailure };
  if (!ratchetRes.ok) {
    return { ok: false, kind: "policy-refusal", reason: ratchetRes.result.reason ?? "G6: policy refusal" };
  }
  return {
    ok: true,
    ratchet: ratchetRes.ratchet,
    scope,
    blobSizes: sizeRes.sizes,
    bootstrap,
  };
}

function createLaneBudget(
  lane: MutationLaneKind,
  now: () => number,
  isWholeScopeRefresh: boolean,
): MutationBudgetTracker {
  if (lane === "broad") {
    return createMutationBudgetTracker(lane, now, {
      aggregateDeadlineMs: WHOLE_SCOPE_MS,
      jobCapMs: WHOLE_SCOPE_JOB_CAP_MS,
    });
  }
  if (lane === "slow" && isWholeScopeRefresh) {
    return createMutationBudgetTracker(lane, now, {
      aggregateDeadlineMs: SLOW_REFRESH_STRYKER_MS,
      jobCapMs: SLOW_REFRESH_JOB_CAP_MS,
    });
  }
  if (isWholeScopeRefresh) {
    return createMutationBudgetTracker(lane, now, {
      aggregateDeadlineMs: FAST_REFRESH_STRYKER_MS,
      jobCapMs: FAST_REFRESH_STRYKER_MS,
    });
  }
  return createMutationBudgetTracker(lane, now);
}

function createStrykerWorkerTmpEnv(temporary: string): Record<string, string> {
  const workerTmpRoot = join(temporary, "stryker-workers");
  mkdirSync(workerTmpRoot);
  const preload = join(temporary, "stryker-worker-tmp.mjs");
  writeFileSync(
    preload,
    [
      'import { mkdirSync } from "node:fs";',
      'import { join } from "node:path";',
      "const worker = process.env.STRYKER_MUTATOR_WORKER;",
      "const base = process.env.SUPERMAN_STRYKER_WORKER_TMP_ROOT;",
      "if (worker && base && process.env.SUPERMAN_STRYKER_WORKER_ISOLATED !== worker && /^[A-Za-z0-9._-]+$/u.test(worker)) {",
      '  const dir = join(base, "worker-" + worker);',
      "  mkdirSync(dir, { recursive: true });",
      "  process.env.TMPDIR = dir;",
      "  process.env.TEMP = dir;",
      "  process.env.TMP = dir;",
      "  process.env.SUPERMAN_STRYKER_WORKER_ISOLATED = worker;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  return {
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    SUPERMAN_STRYKER_WORKER_TMP_ROOT: workerTmpRoot,
  };
}

function assertInstrumentedCount(
  ctx: StageMutationContext,
  measured: Pick<MutationMeasurement, "totalMutants" | "excluded">,
  expected: number,
): ReceiptResultInput | undefined {
  const actual = measured.totalMutants + measured.excluded;
  if (actual === expected) return undefined;
  return {
    gate: "G6",
    status: "fail",
    kind: "incomplete-report",
    reason: `G6: the measurement instrumented ${actual} mutant(s), not the ${expected} the routing counted`,
    toolVersion: ctx.tools.stryker,
  };
}

export function readOptionalJsonObject(
  path: string,
  prefix = "G6: ",
): { ok: true; value?: Record<string, unknown> } | { ok: false; reason: string } {
  if (!existsSync(path)) return { ok: true, value: undefined };
  try {
    const parsed = asObject(JSON.parse(readFileSync(path, "utf8")));
    return parsed ? { ok: true, value: parsed } : { ok: false, reason: `${prefix}${path} must be a JSON object` };
  } catch {
    return { ok: false, reason: `${prefix}malformed JSON in ${path}` };
  }
}

const readJsonStrict = (path: string) => readOptionalJsonObject(path, "G6: ");

function parseLastAccepted(raw: unknown): LastAcceptedBroadAudit | undefined {
  const last = asObject(raw);
  if (!last) return undefined;
  const sha = nonEmptyText(last.sha);
  const completedAt = nonEmptyText(last.completedAt);
  const hash = nonEmptyText(last.qualityInputsHash);
  return sha && completedAt && hash ? { sha, completedAt, qualityInputsHash: hash } : undefined;
}

function readBroadAuditState(
  root: string,
): { ok: true; state?: ParsedBroadAuditState } | { ok: false; reason: string } {
  const raw = readJsonStrict(join(root, ".superman/ci/broad-audit-state.json"));
  if (!raw.ok) return raw;
  if (!raw.value) return { ok: true, state: undefined };
  const lastAccepted = parseLastAccepted(raw.value.lastAccepted);
  const activatedAt = nonEmptyText(raw.value.activatedAt) ?? lastAccepted?.completedAt;
  if (!activatedAt) return { ok: false, reason: "G6: broad-audit-state.json missing activatedAt" };
  const attempts = Array.isArray(raw.value.attempts) ? (raw.value.attempts as BroadAuditAttempt[]) : [];
  const findings = Array.isArray(raw.value.findings) ? (raw.value.findings as BroadAuditFinding[]) : [];
  return { ok: true, state: { activatedAt, lastAccepted, attempts, findings } };
}

function unverifiedG6Na(reason: string): ReceiptResultInput {
  return { gate: "G6", status: "n/a", reason };
}

type NightlyBroadOutcome =
  | { ok: true; skip?: ReceiptResultInput; compareBaseSha?: string; broadAudit: Record<string, unknown> }
  | { ok: false; result: ReceiptResultInput; broadAudit?: Record<string, unknown> };

function evaluateNightlyAuditStatus(
  ctx: StageMutationContext,
  effectiveActivatedAt: string,
  inputsHash: string,
  state?: ParsedBroadAuditState,
): NightlyBroadOutcome {
  const now = ctx.now();
  const app = evaluateBroadAuditApplicability({
    now,
    activatedAt: effectiveActivatedAt,
    currentMainSha: ctx.evaluatedSha,
    currentQualityInputsHash: inputsHash,
    lastAccepted: state?.lastAccepted,
    firstAudit: ctx.broadAudit,
    releaseRevision: ctx.releaseRevision,
  });
  const approvers = ctx.approvers?.length ? ctx.approvers : [ctx.env.SUPERMAN_APPROVER ?? "approver"];
  const clock = evaluateBroadAuditClock({
    now,
    activatedAt: effectiveActivatedAt,
    approvers,
    attempts: state?.attempts ?? [],
    findings: state?.findings ?? [],
    expectedQualityInputsHash: inputsHash,
  });
  const broadAudit = { applicability: app, clock };
  if (clock.blocked) {
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: "policy-refusal",
        reason: `G6: broad audit clock blocked: ${clock.reasons.join("; ")}`,
      },
      broadAudit,
    };
  }
  if (!app.required) return { ok: true, skip: unverifiedG6Na(app.reason), broadAudit };
  return { ok: true, compareBaseSha: app.compareBaseSha, broadAudit };
}

async function evaluateNightlyBroad(
  ctx: StageMutationContext,
  ratchet: RatchetInspection,
): Promise<NightlyBroadOutcome> {
  if (ctx.releaseRevision && ctx.releaseRevision !== ctx.evaluatedSha) {
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: "policy-refusal",
        reason: `G6: releaseRevision ${ctx.releaseRevision} does not match evaluatedSha ${ctx.evaluatedSha}`,
      },
    };
  }
  const stateRes = readBroadAuditState(ctx.scanRoot);
  if (!stateRes.ok) {
    return { ok: false, result: { gate: "G6", status: "fail", kind: "policy-refusal", reason: stateRes.reason } };
  }
  const state = stateRes.state;
  const activatedAt = state?.activatedAt;
  const missingState = !activatedAt && !ctx.broadAudit && !ctx.releaseRevision;
  if (missingState && ctx.broadAuditPolicy?.status !== "deferred") {
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: "policy-refusal",
        reason: "G6: nightly broad audit state missing activatedAt",
      },
    };
  }
  let inputsHash = ratchet.qualityInputsHash;
  if (inputsHash === undefined) {
    const hashRes = await computeQualityInputsHash(ctx, 4);
    if (!hashRes.ok) {
      return {
        ok: false,
        result: { gate: "G6", status: "fail", kind: "policy-refusal", reason: `G6: ${hashRes.reason}` },
      };
    }
    inputsHash = hashRes.hash;
  }
  if (missingState) {
    const deferred = ctx.broadAuditPolicy as { status: "deferred"; until: string; reason: string };
    return {
      ok: true,
      broadAudit: {
        status: "deferred",
        until: deferred.until,
        reason: deferred.reason,
        qualityInputsHash: inputsHash,
      },
    };
  }
  const effectiveActivatedAt = activatedAt ?? ctx.now().toISOString();
  return evaluateNightlyAuditStatus(ctx, effectiveActivatedAt, inputsHash, state);
}

function loadCampaignAndDispositions(
  ctx: StageMutationContext,
): { ok: true; campaign: CampaignSpan[]; dispositions: ReviewedDisposition[] } | { ok: false; reason: string } {
  const campRaw = readJsonStrict(join(ctx.scanRoot, ".superman/ci/critical-campaign.json"));
  if (!campRaw.ok) return campRaw;
  const dispRaw = readJsonStrict(join(ctx.scanRoot, ".superman/ci/mutation-dispositions.json"));
  if (!dispRaw.ok) return dispRaw;
  try {
    const campaign = validateCriticalCampaign(campRaw.value);
    const dispositions = validateReviewedDispositions(dispRaw.value, (rel) => {
      const full = join(ctx.scanRoot, rel);
      return existsSync(full) ? readFileSync(full, "utf8") : undefined;
    });
    return { ok: true, campaign, dispositions };
  } catch (error) {
    return { ok: false, reason: (error as Error).message };
  }
}

function readOriginals(snapshotDir: string, files: readonly string[]): Map<string, string> | string {
  const originals = new Map<string, string>();
  for (const file of files) {
    const full = join(snapshotDir, file);
    if (!existsSync(full)) return `G6: missing source ${file}`;
    originals.set(file, readFileSync(full, "utf8"));
  }
  return originals;
}

type StrykerRunOutput = Pick<ToolRun, "error" | "status" | "signal" | "stdout" | "stderr" | "leftOut">;

function strykerCommand(ctx: StageMutationContext, strykerEnv: Record<string, string>): ToolRunOptions {
  return {
    host: ctx.host,
    env: ctx.env,
    declared: ctx.declaredEnv,
    repositoryCommand: true,
    sanitized: true,
    set: strykerEnv,
    timeoutMs: ctx.timeoutMs,
  };
}

type StrykerEventRecorderConfig = {
  configPath: string;
  eventDir: string;
  tempDir: string;
};

const DEFAULT_STRYKER_REPORTERS = ["clear-text", "progress", "html"] as const;

function strykerReporters(rawReporters: unknown): string[] | undefined {
  if (rawReporters === undefined) return [...DEFAULT_STRYKER_REPORTERS];
  if (!Array.isArray(rawReporters) || rawReporters.length === 0) return undefined;
  if (!rawReporters.every((item) => typeof item === "string" && item.length > 0)) return undefined;
  return [...(rawReporters as string[])];
}

function validStrykerTimingNumber(value: unknown): value is number {
  return typeof value === "number" && value >= 0;
}

function prepareStrykerEventRecorderConfig(snapshotDir: string): StrykerEventRecorderConfig | undefined {
  const rawRes = readJsonStrict(join(snapshotDir, "stryker.config.json"));
  if (!rawRes.ok || !rawRes.value) return undefined;
  const raw = rawRes.value;
  const reporters = strykerReporters(raw.reporters);
  if (!reporters) return undefined;
  if (raw.eventReporter !== undefined && !asObject(raw.eventReporter)) return undefined;
  if (!reporters.includes("event-recorder")) reporters.push("event-recorder");
  let tempDir: string;
  try {
    tempDir = mkdtempSync(join(tmpdir(), "superman-stryker-events-"));
  } catch {
    return undefined;
  }
  const eventDir = join(tempDir, "events");
  const configPath = join(tempDir, "stryker.config.json");
  try {
    writeFileSync(
      configPath,
      `${JSON.stringify({ ...raw, reporters, eventReporter: { ...(asObject(raw.eventReporter) ?? {}), baseDir: eventDir } }, null, 2)}\n`,
    );
    return { configPath, eventDir, tempDir };
  } catch {
    rmSync(tempDir, { recursive: true });
    return undefined;
  }
}

function strykerEventDryRunMs(eventDir: string, totalRunMs: number): number {
  if (!existsSync(eventDir)) return 0;
  const events = readdirSync(eventDir).filter((name) => /^\d+-onDryRunCompleted\.json$/u.test(name));
  if (events.length !== 1) return 0;
  const eventRes = readJsonStrict(join(eventDir, events[0] as string));
  const timing = asObject(asObject((eventRes as { value?: unknown }).value)?.timing);
  const net = timing?.net;
  const overhead = timing?.overhead;
  if (!validStrykerTimingNumber(net) || !validStrykerTimingNumber(overhead)) return 0;
  const total = Math.floor(net + overhead);
  if (total >= totalRunMs || total > DRY_RUN_COUNT_MS) return 0;
  return total;
}

function isOriginalIntact(full: string, original: string): boolean {
  try {
    return lstatSync(full).isFile() && readFileSync(full, "utf8") === original;
  } catch {}
  return false;
}

function checkOriginalsRestored(snapshotDir: string, originals: Map<string, string>): string | undefined {
  for (const [file, original] of originals) {
    if (!isOriginalIntact(join(snapshotDir, file), original)) {
      return `G6: Stryker did not restore ${file}`;
    }
  }
  return undefined;
}

const STRYKER_TAIL_MAX_LINES = 10;
const STRYKER_TAIL_MAX_CHARS = 1000;
const STRYKER_TAIL_STDOUT_RESERVE_LINES = 6;
const STRYKER_TAIL_STDOUT_RESERVE_CHARS = 600;
const STRYKER_DRY_RUN_REASON_MAX_LINES = 4;
const STRYKER_REASON_MAX_CHARS = 400;
const STRYKER_DRY_RUN_ERROR_MARKER = "ERROR DryRunExecutor";
const STRYKER_TAIL_SCAN_CHARS = 65_536;
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_TERMINAL_ESCAPE_RE = new RegExp(
  `${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}\\[[0-9:;<=>?]*[ -/]*[@-~]`,
  "gu",
);
const CONTROL_CHAR_RE = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(9)}${String.fromCharCode(11)}-${String.fromCharCode(12)}${String.fromCharCode(14)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`,
  "gu",
);

function sanitizeTailLines(raw: string): string[] {
  const windowed = capTailChars(raw, STRYKER_TAIL_SCAN_CHARS);
  return windowed
    .replace(ANSI_TERMINAL_ESCAPE_RE, "")
    .replace(CONTROL_CHAR_RE, "")
    .replaceAll("\r", "\n")
    .split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function capTailChars(text: string, maxChars: number): string {
  const capped = text.slice(-maxChars);
  const first = capped.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? capped.slice(1) : capped;
}

function capHeadChars(text: string, maxChars: number): string {
  const capped = text.slice(0, maxChars);
  const last = capped.charCodeAt(capped.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? capped.slice(0, -1) : capped;
}

function selectStdoutLines(lines: readonly string[], dryRunIdx: number, maxLines: number): readonly string[] {
  return dryRunIdx >= 0 ? lines.slice(dryRunIdx, dryRunIdx + maxLines) : lines.slice(-maxLines);
}

function sanitizeStrykerTail(outLines: readonly string[], errLines: readonly string[], dryRunIdx: number): string {
  const hasDryRun = dryRunIdx >= 0;
  const capOut = (text: string, maxChars: number): string =>
    hasDryRun ? capHeadChars(text, maxChars) : capTailChars(text, maxChars);
  if (errLines.length === 0) {
    return capOut(selectStdoutLines(outLines, dryRunIdx, STRYKER_TAIL_MAX_LINES).join("\n"), STRYKER_TAIL_MAX_CHARS);
  }
  if (outLines.length === 0) {
    return capTailChars(errLines.slice(-STRYKER_TAIL_MAX_LINES).join("\n"), STRYKER_TAIL_MAX_CHARS);
  }
  const availableOut = hasDryRun ? outLines.length - dryRunIdx : outLines.length;
  const errMaxLines = Math.max(
    STRYKER_TAIL_MAX_LINES - availableOut,
    STRYKER_TAIL_MAX_LINES - STRYKER_TAIL_STDOUT_RESERVE_LINES,
  );
  const errKept = errLines.slice(-errMaxLines);
  const outKept = selectStdoutLines(outLines, dryRunIdx, STRYKER_TAIL_MAX_LINES - errKept.length);
  const outRaw = outKept.join("\n");
  const errRaw = errKept.join("\n");
  const joinBudget = STRYKER_TAIL_MAX_CHARS - 1;
  const errMaxChars = Math.max(joinBudget - outRaw.length, joinBudget - STRYKER_TAIL_STDOUT_RESERVE_CHARS);
  const errPart = capTailChars(errRaw, errMaxChars);
  const outPart = capOut(outRaw, joinBudget - errPart.length);
  return `${outPart}\n${errPart}`;
}

const TIMEOUT_RESULTS = new WeakSet<ReceiptResultInput>();

function markTimeoutResult(result: ReceiptResultInput): ReceiptResultInput {
  TIMEOUT_RESULTS.add(result);
  return result;
}

function isTimeoutOutcome(result: ReceiptResultInput, budgetStatus?: { ok?: boolean }): boolean {
  return TIMEOUT_RESULTS.has(result) || budgetStatus?.ok === false;
}

function defaultReadProcFile(path: string): string | undefined {
  let text: string | undefined;
  try {
    text = readFileSync(path, "utf8");
  } catch {}
  return text;
}

function parseLoadValue(value: number): number | undefined {
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readOneMinuteLoad(
  probe: NonNullable<StageMutationContext["osProbe"]>,
  readProc: (path: string) => string | undefined,
): number | undefined {
  try {
    const loads = (probe.loadavg ?? loadavg)();
    const parsed = parseLoadValue(loads[0]);
    if (parsed !== undefined) return parsed;
  } catch {}
  const raw = readProc(probe.loadavgPath ?? "/proc/loadavg");
  const token = raw?.match(/\S+/u)?.[0];
  return parseLoadValue(Number(token));
}

function readCpuCount(
  probe: NonNullable<StageMutationContext["osProbe"]>,
  readProc: (path: string) => string | undefined,
): number | undefined {
  try {
    const cpuList = (probe.cpus ?? cpus)();
    if (cpuList.length > 0) return cpuList.length;
  } catch {}
  const raw = readProc(probe.cpuinfoPath ?? "/proc/cpuinfo");
  const count = raw?.match(/^processor\s*:/gmu)?.length ?? 0;
  return count > 0 ? count : undefined;
}

function sampleNormalizedLoad(probe: StageMutationContext["osProbe"] = {}): number | undefined {
  const readProc = probe.readProcFile ?? defaultReadProcFile;
  const oneMinuteLoad = readOneMinuteLoad(probe, readProc);
  const cpuCount = readCpuCount(probe, readProc);
  if (oneMinuteLoad === undefined || cpuCount === undefined) return undefined;
  const ratio = oneMinuteLoad / cpuCount;
  return ratio === 0 ? 0 : ratio;
}

function buildStrykerFailureResult(
  ctx: StageMutationContext,
  label: "run" | "dry run",
  run: StrykerRunOutput,
): ReceiptResultInput {
  const outLines = sanitizeTailLines(run.stdout);
  const errLines = sanitizeTailLines(run.stderr);
  const dryRunIdx = outLines.findLastIndex((entry) => entry.includes(STRYKER_DRY_RUN_ERROR_MARKER));
  const dryRunSummary =
    dryRunIdx >= 0
      ? capHeadChars(
          outLines.slice(dryRunIdx, dryRunIdx + STRYKER_DRY_RUN_REASON_MAX_LINES).join(" | "),
          STRYKER_REASON_MAX_CHARS,
        )
      : "";
  const errHeadline = capHeadChars(errLines[0] ?? "", STRYKER_REASON_MAX_CHARS);
  const exitDetail = `exit ${run.status === null ? `signal ${String(run.signal)}` : String(run.status)}`;
  const msg = run.error ? `${run.error.message} (${run.error.code})` : errHeadline || exitDetail;
  const detail = dryRunSummary ? `${msg}; ${dryRunSummary}` : msg;
  const tail = sanitizeStrykerTail(outLines, errLines, dryRunIdx);
  const failure: ReceiptResultInput = {
    gate: "G6",
    status: "fail",
    kind: "failed-command",
    reason: `G6: Stryker ${label} failed: ${detail}`,
    toolVersion: ctx.tools.stryker,
    ...(tail ? { evidence: { strykerTail: tail } } : {}),
  };
  const explained = explainFailure(failure, run);
  return run.error?.code === "ETIMEDOUT" ? markTimeoutResult(explained) : explained;
}

function restoreFileContent(target: string, original: Buffer): string | undefined {
  try {
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (stat?.isFile()) {
      if (readFileSync(target).equals(original)) return undefined;
    }
    if (stat && !stat.isFile()) rmSync(target, { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, original);
    return undefined;
  } catch (error) {
    return `G6: cannot restore ${target}: ${(error as Error).message}`;
  }
}

function isStrykerSetupFile(entry: string): boolean {
  return entry.startsWith("stryker-setup-") && entry.endsWith(".js");
}

function readStrykerSetupFiles(snapshotDir: string): { ok: true; entries: string[] } | { ok: false; failure: string } {
  try {
    return { ok: true, entries: readdirSync(snapshotDir).filter(isStrykerSetupFile) };
  } catch (error) {
    return { ok: false, failure: `G6: cannot list Stryker setup files ${snapshotDir}: ${(error as Error).message}` };
  }
}

function capturePreexistingSetupFiles(snapshotDir: string): { files: Set<string>; failure?: string } {
  const listed = readStrykerSetupFiles(snapshotDir);
  return listed.ok ? { files: new Set(listed.entries) } : { files: new Set(), failure: listed.failure };
}

function removeStrykerSetupFiles(snapshotDir: string, preexisting: ReadonlySet<string>): string[] {
  const failures: string[] = [];
  const listed = readStrykerSetupFiles(snapshotDir);
  if (!listed.ok) return [listed.failure];
  for (const entry of listed.entries) {
    if (preexisting.has(entry)) continue;
    const full = join(snapshotDir, entry);
    try {
      if (!lstatSync(full).isDirectory()) rmSync(full);
    } catch (error) {
      failures.push(`G6: cannot remove Stryker setup file ${full}: ${(error as Error).message}`);
    }
  }
  return failures;
}

const STRYKER_TMP_DIR = ".stryker-tmp";
const STRYKER_BACKUP_PREFIX = "backup-";

function inspectStrykerTempEntry(tempDir: string): { ok: true; stat?: Stats } | { ok: false; failure: string } {
  try {
    return { ok: true, stat: lstatSync(tempDir, { throwIfNoEntry: false }) };
  } catch (error) {
    return { ok: false, failure: `G6: cannot inspect Stryker temp entry ${tempDir}: ${(error as Error).message}` };
  }
}

function restoreOriginalsAndCleanTemp(
  snapshotDir: string,
  originals: Map<string, string>,
  preexistingSetupFiles: ReadonlySet<string>,
  setupListingFailure?: string,
): string | undefined {
  const tempDir = join(snapshotDir, STRYKER_TMP_DIR);
  const inspected = inspectStrykerTempEntry(tempDir);
  const failures: string[] = [];
  if (!inspected.ok) failures.push(inspected.failure);
  if (inspected.ok && inspected.stat?.isDirectory()) {
    failures.push(...restoreStrykerBackupDirectory(snapshotDir, tempDir));
  }
  for (const [file, original] of originals) {
    const failure = restoreFileContent(join(snapshotDir, file), Buffer.from(original, "utf8"));
    if (failure) failures.push(failure);
  }
  if (setupListingFailure) failures.push(setupListingFailure);
  else failures.push(...removeStrykerSetupFiles(snapshotDir, preexistingSetupFiles));
  if (failures.length === 0 && inspected.ok && inspected.stat) {
    try {
      rmSync(tempDir, { recursive: true });
    } catch (error) {
      failures.push(`G6: cannot remove Stryker temp entry ${tempDir}: ${(error as Error).message}`);
    }
  }
  return failures[0];
}

function entryMtimeMs(path: string): { ok: true; mtimeMs: number } | { ok: false; message: string } {
  try {
    return { ok: true, mtimeMs: lstatSync(path).mtimeMs };
  } catch (error) {
    return { ok: false, message: (error as Error).message };
  }
}

function restoreBackedUpFile(target: string, backup: string): string | undefined {
  try {
    return restoreFileContent(target, readFileSync(backup));
  } catch (error) {
    return `G6: cannot read Stryker backup ${backup}: ${(error as Error).message}`;
  }
}

function restoreBackupTree(snapshotDir: string, backupRoot: string, current: string, failures: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(current, { withFileTypes: true });
  } catch (error) {
    failures.push(`G6: cannot read Stryker backup directory ${current}: ${(error as Error).message}`);
    return;
  }
  for (const entry of entries) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      restoreBackupTree(snapshotDir, backupRoot, full, failures);
      continue;
    }
    if (!entry.isFile()) continue;
    const failure = restoreBackedUpFile(join(snapshotDir, relative(backupRoot, full)), full);
    if (failure) failures.push(failure);
  }
}

function restoreStrykerBackupDirectory(snapshotDir: string, tempDir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(tempDir, { withFileTypes: true });
  } catch (error) {
    return [`G6: cannot read Stryker temp directory ${tempDir}: ${(error as Error).message}`];
  }
  const backups: { path: string; mtimeMs: number }[] = [];
  const failures: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(STRYKER_BACKUP_PREFIX)) continue;
    const path = join(tempDir, entry.name);
    const mtime = entryMtimeMs(path);
    if (!mtime.ok) {
      failures.push(`G6: cannot read Stryker backup metadata ${path}: ${mtime.message}`);
      continue;
    }
    backups.push({ path, mtimeMs: mtime.mtimeMs });
  }
  backups.sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const backup of backups) {
    restoreBackupTree(snapshotDir, backup.path, backup.path, failures);
  }
  return failures;
}

export function sweepStrykerInPlaceResidue(snapshotDir: string): string[] {
  const tempDir = join(snapshotDir, STRYKER_TMP_DIR);
  const inspected = inspectStrykerTempEntry(tempDir);
  if (!inspected.ok) return [inspected.failure];
  if (!inspected.stat) return [];
  const failures = inspected.stat.isDirectory() ? restoreStrykerBackupDirectory(snapshotDir, tempDir) : [];
  const listed = readStrykerSetupFiles(snapshotDir);
  if (!listed.ok) failures.push(listed.failure);
  else
    for (const entry of listed.entries) {
      const full = join(snapshotDir, entry);
      try {
        if (lstatSync(full).isFile()) rmSync(full);
      } catch (error) {
        failures.push(`G6: cannot remove Stryker setup file ${full}: ${(error as Error).message}`);
      }
    }
  if (failures.length === 0) {
    try {
      rmSync(tempDir, { recursive: true });
    } catch (error) {
      failures.push(`G6: cannot remove Stryker temp entry ${tempDir}: ${(error as Error).message}`);
    }
  }
  return failures;
}

function cleanupFailureResult(ctx: StageMutationContext, reason: string): ReceiptResultInput {
  return { gate: "G6", status: "fail", kind: "incomplete-report", reason, toolVersion: ctx.tools.stryker };
}

function requireRemainingBudget(
  ctx: StageMutationContext,
  budget: MutationBudgetTracker,
): { ok: true; remainingMs: number } | { ok: false; result: ReceiptResultInput } {
  const remainingMs = budget.remainingMs();
  if (remainingMs <= 0) {
    return {
      ok: false,
      result: markTimeoutResult({
        gate: "G6",
        status: "fail",
        kind: "incomplete-report",
        reason: `G6: ${budget.lane} lane exceeded aggregate mutation deadline before spawn (${budget.elapsedMs()} ms)`,
        toolVersion: ctx.tools.stryker,
      }),
    };
  }
  return { ok: true, remainingMs };
}

function readAndValidateStrykerReport(
  ctx: StageMutationContext,
  params: {
    snapshotDir: string;
    files: string[];
    selectors: string[];
    originals: Map<string, string>;
    excludedMutations: string[];
    campaign: CampaignSpan[];
    dispositions: ReviewedDisposition[];
    controls: MutationControls;
    reportControls?: { activationPassed: boolean };
    allowOmittedZeroMutantFiles?: boolean;
    selection?: Record<string, readonly ChangedLineRange[]>;
  },
):
  | { ok: true; measurement: MutationMeasurement; controls: MutationControls }
  | { ok: false; result: ReceiptResultInput } {
  const restoreErr = checkOriginalsRestored(params.snapshotDir, params.originals);
  if (restoreErr) {
    return { ok: false, result: { gate: "G6", status: "fail", kind: "incomplete-report", reason: restoreErr } };
  }
  const reportRes = readJsonStrict(join(params.snapshotDir, ".superman-ci", "mutation.json"));
  if (!reportRes.ok || !reportRes.value) {
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: "incomplete-report",
        reason: "G6: missing or malformed Stryker report",
      },
    };
  }
  let controls = params.controls;

  const validated = validateStrykerReport({
    report: reportRes.value,
    projectRoot: realpathSync(params.snapshotDir),
    expectedFiles: params.files,
    originals: params.originals,
    expectedSelectors: params.selectors,
    pins: { stryker: ctx.tools.stryker ?? "10.1.1", typescript: ctx.tools.typescript ?? "5.9.3" },
    excludedMutations: params.excludedMutations,
    campaign: params.campaign,
    dispositions: params.dispositions,
    controls,
    allowOmittedZeroMutantFiles: params.allowOmittedZeroMutantFiles,
    ...(params.selection ? { selection: params.selection } : {}),
  });
  if (!validated.ok) {
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: validated.kind,
        reason: validated.reason,
        toolVersion: ctx.tools.stryker,
      },
    };
  }
  if (params.reportControls) {
    const discoveryPassed = validated.measurement.totalMutants + validated.measurement.excluded > 0;
    const { activationPassed } = params.reportControls;
    controls = { discoveryPassed, activationPassed, attributionPassed: discoveryPassed && activationPassed };
  }
  return {
    ok: true,
    measurement: validated.measurement,
    controls,
  };
}

async function runSingleStrykerMeasurement(
  ctx: StageMutationContext,
  params: {
    snapshotDir: string;
    files: string[];
    selectors: string[];
    excludedMutations: string[];
    campaign: CampaignSpan[];
    dispositions: ReviewedDisposition[];
    controls: MutationControls;
    reportControls?: { activationPassed: boolean };
    budget: MutationBudgetTracker;
    phase?: "baseRun" | "candidateRun";
    concurrency?: number;
    allowOmittedZeroMutantFiles?: boolean;
    timeoutCapMs?: number;
    testFiles?: readonly string[];
    disableBail?: boolean;
    strykerEnv: Record<string, string>;
    selection?: Record<string, readonly ChangedLineRange[]>;
    incremental?: boolean;
  },
): Promise<
  { ok: true; measurement: MutationMeasurement; controls: MutationControls } | { ok: false; result: ReceiptResultInput }
> {
  const originals = readOriginals(params.snapshotDir, params.files);
  if (typeof originals === "string") {
    return { ok: false, result: { gate: "G6", status: "fail", kind: "incomplete-report", reason: originals } };
  }
  const budgetRem = requireRemainingBudget(ctx, params.budget);
  if (!budgetRem.ok) return budgetRem;
  const decoupledNormalDryRun = params.phase === "candidateRun" && params.budget.lane === "normal";
  const eventConfig = decoupledNormalDryRun ? prepareStrykerEventRecorderConfig(params.snapshotDir) : undefined;
  const runTimeoutMs =
    params.timeoutCapMs === undefined ? budgetRem.remainingMs : Math.min(params.timeoutCapMs, budgetRem.remainingMs);
  const spawnTimeoutMs = runTimeoutMs + (decoupledNormalDryRun ? DRY_RUN_COUNT_MS : 0);
  try {
    const cleanBegan = ctx.now().getTime();
    rmSync(join(params.snapshotDir, ".superman-ci", "mutation.json"), { force: true });
    params.budget.recordPhase("cleanup", ctx.now().getTime() - cleanBegan);
    const args = buildStrykerArgs({
      selectors: params.selectors,
      ...(eventConfig ? { configFile: eventConfig.configPath } : {}),
      concurrency: params.concurrency ?? ctx.mutationPolicy.concurrency ?? 3,
      allowRangeSelectors: true,
      ...(params.testFiles?.length ? { testFiles: params.testFiles } : {}),
      disableBail: params.disableBail,
      ...(params.incremental ? { incremental: true } : {}),
      ...(ctx.declaredStrykerOptions?.length ? { declaredOptions: ctx.declaredStrykerOptions } : {}),
    });
    const preexisting = capturePreexistingSetupFiles(params.snapshotDir);
    const began = ctx.now().getTime();
    let outcome:
      | { ok: true; measurement: MutationMeasurement; controls: MutationControls }
      | { ok: false; result: ReceiptResultInput };
    try {
      const run = await runTool(
        params.snapshotDir,
        ["pnpm", "exec", ...args],
        strykerCommand(ctx, params.strykerEnv),
        spawnTimeoutMs,
        STRYKER_MAX_BYTES,
      );
      if (params.phase) {
        const totalRunMs = ctx.now().getTime() - began;
        const internalDryRunMs = eventConfig ? strykerEventDryRunMs(eventConfig.eventDir, totalRunMs) : 0;
        params.budget.recordPhase("dryRun", internalDryRunMs, { decoupled: true });
        params.budget.recordPhase(params.phase, totalRunMs - internalDryRunMs);
      }
      outcome =
        run.error || run.status !== 0
          ? { ok: false, result: buildStrykerFailureResult(ctx, "run", run) }
          : readAndValidateStrykerReport(ctx, { ...params, originals });
    } catch (error) {
      const cleanupFailure = restoreOriginalsAndCleanTemp(
        params.snapshotDir,
        originals,
        preexisting.files,
        preexisting.failure,
      );
      if (cleanupFailure) return { ok: false, result: cleanupFailureResult(ctx, cleanupFailure) };
      throw error;
    }
    const cleanupFailure = restoreOriginalsAndCleanTemp(
      params.snapshotDir,
      originals,
      preexisting.files,
      preexisting.failure,
    );
    if (cleanupFailure) return { ok: false, result: cleanupFailureResult(ctx, cleanupFailure) };
    return outcome;
  } finally {
    if (eventConfig) rmSync(eventConfig.tempDir, { recursive: true });
  }
}

type TimeoutConfirmParams = {
  snapshotDir: string;
  excludedMutations: string[];
  campaign: CampaignSpan[];
  dispositions: ReviewedDisposition[];
  controls: MutationControls;
  healthyControls: boolean;
  budget: MutationBudgetTracker;
  strykerEnv: Record<string, string>;
};

function readPrimaryMutationReport(ctx: StageMutationContext, reportPath: string, nextRun: string): Buffer {
  try {
    return readFileSync(reportPath);
  } catch (error) {
    const failure: ReceiptResultInput = {
      gate: "G6",
      status: "fail",
      kind: "incomplete-report",
      reason: `G6: failed to read primary Stryker report before ${nextRun}: ${(error as Error).message}`,
      toolVersion: ctx.tools.stryker,
    };
    throw Object.assign(new Error(failure.reason), { replayFailure: failure });
  }
}

type PrimaryReportTestFiles = Map<string, string>;

function parsePrimaryReportTestFiles(savedReport: Buffer): PrimaryReportTestFiles | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(savedReport.toString("utf8"));
  } catch {}
  const report = asObject(parsed);
  const testFiles = report ? asObject(report.testFiles) : undefined;
  if (!testFiles) return undefined;
  const fileById = new Map<string, string>();
  for (const [file, rawEntry] of Object.entries(testFiles)) {
    const tests = asObject(rawEntry)?.tests;
    if (!Array.isArray(tests)) continue;
    for (const rawTest of tests) {
      const test = asObject(rawTest);
      const id = test ? nonEmptyText(test.id) : undefined;
      if (id && !fileById.has(id)) fileById.set(id, file);
    }
  }
  return fileById;
}

function coveringReplayTestFiles(
  mutant: StrykerMutantRecord,
  fileById: PrimaryReportTestFiles | undefined,
): string[] | undefined {
  if (!fileById || !mutant.coveredBy?.length) return undefined;
  const files = new Set<string>();
  for (const id of mutant.coveredBy) {
    const file = fileById.get(id);
    if (!isUsableStrykerTestFile(file)) return undefined;
    files.add(file);
  }
  return [...files];
}

function restorePrimaryMutationReport(
  ctx: StageMutationContext,
  reportPath: string,
  savedReport: Buffer,
): ReceiptResultInput | undefined {
  try {
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, savedReport);
    return undefined;
  } catch (error) {
    return {
      gate: "G6",
      status: "fail",
      kind: "incomplete-report",
      reason: `G6: failed to restore primary Stryker report: ${(error as Error).message}`,
      toolVersion: ctx.tools.stryker,
    };
  }
}

async function runTimeoutReplay(
  ctx: StageMutationContext,
  params: TimeoutConfirmParams,
  target: { range: string; timeoutMs: number; testFiles?: readonly string[]; disableBail?: boolean },
): Promise<MutationMeasurement> {
  const file = target.range.slice(0, target.range.indexOf(":"));
  const replayed = await runSingleStrykerMeasurement(ctx, {
    snapshotDir: params.snapshotDir,
    files: [file],
    selectors: [target.range],
    excludedMutations: params.excludedMutations,
    campaign: params.campaign,
    dispositions: params.dispositions,
    controls: params.controls,
    budget: params.budget,
    concurrency: 1,
    timeoutCapMs: target.timeoutMs,
    ...(target.testFiles?.length ? { testFiles: target.testFiles } : {}),
    disableBail: target.disableBail,
    strykerEnv: params.strykerEnv,
  });
  if (!replayed.ok) {
    throw Object.assign(new Error(replayed.result.reason), { replayFailure: replayed.result });
  }
  return replayed.measurement;
}

async function confirmMeasurementTimeouts(
  ctx: StageMutationContext,
  measurement: MutationMeasurement,
  params: TimeoutConfirmParams,
): Promise<ReceiptResultInput | undefined> {
  const reportPath = join(params.snapshotDir, ".superman-ci", "mutation.json");
  let savedReport: Buffer | undefined;
  let testFileById: PrimaryReportTestFiles | undefined;
  let outcome: ReceiptResultInput | undefined;
  let run = "timeout replay";
  try {
    const res = await confirmTimeouts({
      mutants: measurement.mutants,
      budget: params.budget,
      healthyControls: params.healthyControls,
      now: () => ctx.now().getTime(),
      replayMutant: (range, timeoutMs, mutant) => {
        if (savedReport === undefined) {
          savedReport = readPrimaryMutationReport(ctx, reportPath, run);
          testFileById = parsePrimaryReportTestFiles(savedReport);
        }
        const testFiles = coveringReplayTestFiles(mutant, testFileById);
        return runTimeoutReplay(ctx, params, { range, timeoutMs, ...(testFiles ? { testFiles } : {}) });
      },
    });
    const verdict = res.ok
      ? await judgeNamedFaults({
          mutants: measurement.mutants,
          campaign: params.campaign,
          budget: params.budget,
          now: () => ctx.now().getTime(),
          replayFault: (range, timeoutMs, criticalCase) => {
            run = "the run of a named fault's own critical test";
            savedReport ??= readPrimaryMutationReport(ctx, reportPath, run);
            return runTimeoutReplay(ctx, params, { range, timeoutMs, testFiles: [criticalCase], disableBail: true });
          },
        })
      : res;
    if (verdict.ok) {
      for (const { mutant, namedFault } of verdict.judged) mutant.namedFault = namedFault;
    } else {
      const { kind, reason } = verdict;
      outcome = { gate: "G6", status: "fail", kind, reason, toolVersion: ctx.tools.stryker };
    }
  } catch (error) {
    const replayFailure = (error as { replayFailure?: ReceiptResultInput }).replayFailure;
    outcome = replayFailure ?? {
      gate: "G6",
      status: "fail",
      kind: "failed-command",
      reason: `G6: ${run} failed: ${error instanceof Error ? error.message : String(error)}`,
      toolVersion: ctx.tools.stryker,
    };
  } finally {
    if (savedReport !== undefined) {
      const restoreFailure = restorePrimaryMutationReport(ctx, reportPath, savedReport);
      if (!outcome) outcome = restoreFailure;
    }
  }
  return outcome;
}

async function runDryRunCount(
  ctx: StageMutationContext,
  selectors: string[],
  strykerEnv: Record<string, string>,
  budget?: MutationBudgetTracker,
): Promise<DryRunCountResult> {
  let fallbackTimeoutMs = DRY_RUN_COUNT_MS;
  if (budget) {
    const budgetRem = requireRemainingBudget(ctx, budget);
    if (!budgetRem.ok) return budgetRem;
    fallbackTimeoutMs = Math.min(DRY_RUN_COUNT_MS, budgetRem.remainingMs);
  }
  const dryFiles = [...new Set(selectors.map((s) => s.split(":")[0]))];
  const originals = readOriginals(ctx.scanRoot, dryFiles);
  if (typeof originals === "string") {
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: "incomplete-report",
        reason: originals,
        toolVersion: ctx.tools.stryker,
      },
    };
  }
  const preexisting = capturePreexistingSetupFiles(ctx.scanRoot);
  const began = ctx.now().getTime();
  const dryArgs = buildStrykerArgs({
    selectors,
    dryRunOnly: true,
    allowRangeSelectors: true,
    concurrency: ctx.mutationPolicy.concurrency,
    ...(ctx.declaredStrykerOptions?.length ? { declaredOptions: ctx.declaredStrykerOptions } : {}),
  });
  let durationMs = 0;
  let outcome: DryRunCountResult;
  try {
    const dryRun = await runTool(
      ctx.scanRoot,
      ["pnpm", "exec", ...dryArgs],
      strykerCommand(ctx, strykerEnv),
      fallbackTimeoutMs,
      STRYKER_MAX_BYTES,
    );
    durationMs = ctx.now().getTime() - began;
    if (budget) budget.recordPhase("dryRun", durationMs);
    outcome = validateDryRunOutput(ctx, dryRun, originals, durationMs);
  } catch (error) {
    const cleanupFailure = restoreOriginalsAndCleanTemp(
      ctx.scanRoot,
      originals,
      preexisting.files,
      preexisting.failure,
    );
    if (cleanupFailure) return { ok: false, durationMs, result: cleanupFailureResult(ctx, cleanupFailure) };
    throw error;
  }
  const cleanupFailure = restoreOriginalsAndCleanTemp(ctx.scanRoot, originals, preexisting.files, preexisting.failure);
  if (cleanupFailure) {
    return { ok: false, durationMs, result: cleanupFailureResult(ctx, cleanupFailure) };
  }
  return outcome;
}

type DryRunCountResult =
  | { ok: true; mutantCount: number; durationMs: number }
  | { ok: false; result: ReceiptResultInput; durationMs?: number };

function validateDryRunOutput(
  ctx: StageMutationContext,
  dryRun: StrykerRunOutput,
  originals: Map<string, string>,
  durationMs: number,
): DryRunCountResult {
  if (dryRun.error || dryRun.status !== 0) {
    return { ok: false, durationMs, result: buildStrykerFailureResult(ctx, "dry run", dryRun) };
  }
  const restoreErr = checkOriginalsRestored(ctx.scanRoot, originals);
  if (restoreErr) {
    return {
      ok: false,
      durationMs,
      result: {
        gate: "G6",
        status: "fail",
        kind: "incomplete-report",
        reason: restoreErr,
        toolVersion: ctx.tools.stryker,
      },
    };
  }
  const counted = /Instrumented (\d+) source file\(s\) with (\d+) mutant\(s\)/u.exec(dryRun.stdout);
  if (!counted) {
    return {
      ok: false,
      durationMs,
      result: {
        gate: "G6",
        status: "fail",
        kind: "incomplete-report",
        reason: "G6: Stryker dry run omitted instrumented mutant count",
        toolVersion: ctx.tools.stryker,
      },
    };
  }
  return { ok: true, mutantCount: Number(counted[2]), durationMs };
}

async function countUnselectedMutants(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  wholeFiles: string[],
  selectedMutants: number,
): Promise<{ ok: true; count: number } | { ok: false; result: ReceiptResultInput }> {
  if (wholeFiles.length === 0) return { ok: true, count: 0 };
  const whole = await runDryRunCount(ctx, wholeFiles, prep.strykerEnv, prep.budget);
  if (!whole.ok) return { ok: false, result: whole.result };
  if (!prep.budget) prep.prePhases.dryRun += whole.durationMs;
  const count = whole.mutantCount - selectedMutants;
  if (count < 0) {
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: "incomplete-report",
        reason: `G6: the changed-line selection instrumented ${selectedMutants} mutant(s), more than the ${whole.mutantCount} the whole file(s) hold`,
        toolVersion: ctx.tools.stryker,
      },
    };
  }
  return { ok: true, count };
}

function evaluateFaultControls(
  ctx: StageMutationContext,
  params: {
    faultControlsTriggered: boolean;
    campaign: readonly CampaignSpan[];
    dryRunMutants: number;
    budget: MutationBudgetTracker;
  },
): { ok: true; controls: MutationControls; healthyControls: boolean } | { ok: false; result: ReceiptResultInput } {
  const began = ctx.now().getTime();
  const candidateSet = new Set(ctx.candidateFiles);
  const missingCampaign = params.campaign
    .map((span) => span.file)
    .filter((file) => !candidateSet.has(file) || !existsSync(join(ctx.scanRoot, file)));
  const discoveryPassed = params.dryRunMutants > 0;
  const activationPassed = missingCampaign.length === 0;
  params.budget.recordPhase("controls", ctx.now().getTime() - began);
  if (params.faultControlsTriggered && params.campaign.length > 0) {
    if (!discoveryPassed) {
      return {
        ok: false,
        result: {
          gate: "G6",
          status: "fail",
          kind: "incomplete-report",
          reason: "G6: bounded fault controls failed: dry run instrumented 0 mutants",
          toolVersion: ctx.tools.stryker,
        },
      };
    }
    if (!activationPassed) {
      const missing = [...new Set(missingCampaign)].sort().join(", ");
      return {
        ok: false,
        result: {
          gate: "G6",
          status: "fail",
          kind: "incomplete-report",
          reason: `G6: bounded fault controls failed: missing campaign file(s): ${missing}`,
          toolVersion: ctx.tools.stryker,
        },
      };
    }
  }
  const healthyControls = discoveryPassed && activationPassed;
  return {
    ok: true,
    controls: { discoveryPassed, activationPassed, attributionPassed: healthyControls },
    healthyControls,
  };
}

function checkBudgetRouting(
  ctx: StageMutationContext,
  lane: MutationLaneKind,
  mutantCount: number,
): ReceiptResultInput | undefined {
  const fastBudget = ctx.mutationPolicy.budget;
  if (lane !== "normal" || fastBudget === undefined || mutantCount <= fastBudget) return undefined;
  if (ctx.stage === "ci") {
    return {
      gate: "G6",
      status: "deferred",
      kind: "slow-lane-required",
      reason: `slow lane: g6-slow carries the verdict (${mutantCount} > ${fastBudget})`,
      toolVersion: ctx.tools.stryker,
    };
  }
  return {
    gate: "G6",
    status: "fail",
    kind: "slow-lane-required",
    reason: `G6: slow lane required (${mutantCount} mutants exceed budget ${fastBudget})`,
    toolVersion: ctx.tools.stryker,
  };
}

function parsePriorFailures(rawPrior: string | undefined): PriorFailureRecord[] | undefined {
  if (!rawPrior) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPrior);
  } catch {}
  return Array.isArray(parsed) ? (parsed as PriorFailureRecord[]) : undefined;
}

function validateSlowLaneIfNeeded(
  ctx: StageMutationContext,
  lane: MutationLaneKind,
  mutantCount: number,
): ReceiptResultInput | undefined {
  if (lane !== "slow") return undefined;
  const priorFailures = parsePriorFailures(ctx.env.SUPERMAN_PRIOR_FAILURES);
  if (!priorFailures) {
    return { gate: "G6", status: "fail", kind: "policy-refusal", reason: "G6: malformed SUPERMAN_PRIOR_FAILURES" };
  }
  const detail = nonEmptyText(ctx.env.SUPERMAN_SLOW_REASON);
  const fastBudget = ctx.mutationPolicy.budget;
  if (!detail && mutantCount <= (fastBudget ?? Number.NEGATIVE_INFINITY)) {
    return unverifiedG6Na(`slow lane not required (${mutantCount} <= ${fastBudget})`);
  }
  const justification =
    mutantCount > (fastBudget ?? Number.POSITIVE_INFINITY)
      ? ({ kind: "mutant-budget-exceeded", mutants: mutantCount, budget: fastBudget as number } as const)
      : detail
        ? ({ kind: "normal-budget-exhausted", detail } as const)
        : undefined;
  const originatingHbm = {
    headSha: nonEmptyText(ctx.env.SUPERMAN_ORIGINATING_HEAD_SHA) ?? ctx.headSha,
    baseSha: nonEmptyText(ctx.env.SUPERMAN_ORIGINATING_BASE_SHA) ?? ctx.baseSha,
    mergeSha: nonEmptyText(ctx.env.SUPERMAN_ORIGINATING_MERGE_SHA) ?? ctx.testedMergeSha,
  };
  const currentHbm = { headSha: ctx.headSha, baseSha: ctx.baseSha, mergeSha: ctx.testedMergeSha };
  const entry = evaluateSlowLaneEntry({ originatingHbm, currentHbm, justification, priorFailures });
  return entry.ok ? undefined : { gate: "G6", status: "fail", kind: entry.kind, reason: entry.reason };
}

function buildScopeContext(ctx: StageMutationContext, lane: MutationLaneKind, ratchetTightening: boolean) {
  return selectMutationFromChangeModel(
    {
      forceFull: ctx.affectedForceFull ?? null,
      changedFiles: ctx.changedFiles.map((path) => ({ path, status: "M" as const })),
    },
    {
      lane,
      baseFiles: ctx.baseFiles,
      candidateFiles: ctx.candidateFiles,
      productScope: ctx.mutationPolicy.scope,
      criticalModules: ctx.mutationPolicy.critical,
      ...(ratchetTightening ? { broadenedBy: "ratchet-tightening" } : {}),
    },
  );
}

type ScopeMeasurementParams = {
  existingFiles: string[];
  existingSelectors: string[];
  newFiles: string[];
  excludedMutations: string[];
  campaign: CampaignSpan[];
  dispositions: ReviewedDisposition[];
  controls: MutationControls;
  healthyControls: boolean;
  budget: MutationBudgetTracker;
  lane: MutationLaneKind;
  compareBaseSha: string;
  strykerEnv: Record<string, string>;
  allowOmittedZeroMutantFiles?: boolean;
  selection?: Record<string, readonly ChangedLineRange[]>;
};

async function measureAndConfirm(
  ctx: StageMutationContext,
  params: ScopeMeasurementParams,
  files: string[],
  selectors: string[],
  incremental?: boolean,
): Promise<
  | { ok: true; measurement: MutationMeasurement }
  | { ok: false; result: ReceiptResultInput; measurement?: MutationMeasurement }
> {
  const res = await runSingleStrykerMeasurement(ctx, {
    snapshotDir: ctx.scanRoot,
    files,
    selectors,
    excludedMutations: params.excludedMutations,
    campaign: params.campaign,
    dispositions: params.dispositions,
    controls: params.controls,
    budget: params.budget,
    phase: "candidateRun",
    allowOmittedZeroMutantFiles: params.allowOmittedZeroMutantFiles,
    strykerEnv: params.strykerEnv,
    ...(params.selection ? { selection: params.selection } : {}),
    ...(incremental ? { incremental: true } : {}),
  });
  if (!res.ok) return res;
  const timeoutErr = await confirmMeasurementTimeouts(ctx, res.measurement, {
    snapshotDir: ctx.scanRoot,
    excludedMutations: params.excludedMutations,
    campaign: params.campaign,
    dispositions: params.dispositions,
    controls: params.controls,
    healthyControls: params.healthyControls,
    budget: params.budget,
    strykerEnv: params.strykerEnv,
  });
  if (timeoutErr) return { ok: false, result: timeoutErr, measurement: res.measurement };
  return res;
}

async function measureBaseExistingFiles(
  ctx: StageMutationContext,
  params: ScopeMeasurementParams,
): Promise<{ ok: true; measurement?: MutationMeasurement } | { ok: false; result: ReceiptResultInput }> {
  if (params.compareBaseSha === ctx.evaluatedSha || !ctx.materializeBaseSnapshot) {
    return { ok: true, measurement: undefined };
  }
  const baseSnap = await ctx.materializeBaseSnapshot(params.existingFiles, params.compareBaseSha);
  if (!baseSnap) {
    return {
      ok: false,
      result: {
        gate: "G6",
        status: "fail",
        kind: "incomplete-report",
        reason: "G6: failed to materialize base snapshot for mutation comparison",
        toolVersion: ctx.tools.stryker,
      },
    };
  }
  const baseRes = await runSingleStrykerMeasurement(ctx, {
    snapshotDir: baseSnap,
    files: params.existingFiles,
    selectors: params.existingFiles,
    excludedMutations: params.excludedMutations,
    campaign: [],
    dispositions: [],
    controls: params.controls,
    budget: params.budget,
    phase: "baseRun",
    allowOmittedZeroMutantFiles: params.allowOmittedZeroMutantFiles,
    strykerEnv: params.strykerEnv,
  });
  if (!baseRes.ok) return baseRes;
  const timeoutErr = await confirmMeasurementTimeouts(ctx, baseRes.measurement, {
    snapshotDir: baseSnap,
    excludedMutations: params.excludedMutations,
    campaign: [],
    dispositions: [],
    controls: params.controls,
    healthyControls: params.healthyControls,
    budget: params.budget,
    strykerEnv: params.strykerEnv,
  });
  if (timeoutErr) return { ok: false, result: timeoutErr };
  return { ok: true, measurement: baseRes.measurement };
}

async function measureExistingFiles(
  ctx: StageMutationContext,
  params: ScopeMeasurementParams,
): Promise<{ ok: true; measurement?: MutationMeasurement } | { ok: false; result: ReceiptResultInput }> {
  if (params.existingFiles.length === 0) return { ok: true, measurement: undefined };
  const candRes = await measureAndConfirm(ctx, params, params.existingFiles, params.existingSelectors);
  if (!candRes.ok) return candRes;
  const baseRes = await measureBaseExistingFiles(ctx, params);
  if (!baseRes.ok) return baseRes;
  const cmp = evaluateMutationComparison({ base: baseRes.measurement, candidate: candRes.measurement });
  if (cmp.status === "fail") return { ok: false, result: { ...cmp, toolVersion: ctx.tools.stryker } };
  return { ok: true, measurement: candRes.measurement };
}

async function measureNewFiles(
  ctx: StageMutationContext,
  params: ScopeMeasurementParams,
): Promise<{ ok: true; measurement?: MutationMeasurement } | { ok: false; result: ReceiptResultInput }> {
  if (params.newFiles.length === 0) return { ok: true, measurement: undefined };
  const newRes = await measureAndConfirm(ctx, params, params.newFiles, params.newFiles);
  if (!newRes.ok) return newRes;
  const newCmp = evaluateMutationComparison({ candidate: newRes.measurement, requireAllKilled: true });
  if (newCmp.status === "fail") return { ok: false, result: { ...newCmp, toolVersion: ctx.tools.stryker } };
  return { ok: true, measurement: newRes.measurement };
}

function combineMeasurements(
  existing: MutationMeasurement | undefined,
  added: MutationMeasurement | undefined,
): CombinedMutationSummary {
  if (!existing) return added as MutationMeasurement;
  if (!added) return existing;
  const counts = { ...existing.counts };
  for (const key of Object.keys(counts) as (keyof MutationMeasurement["counts"])[]) {
    counts[key] += added.counts[key];
  }
  const totalMutants = existing.totalMutants + added.totalMutants;
  const excluded = existing.excluded + added.excluded;
  return {
    files: [...existing.files, ...added.files],
    counts,
    totalMutants,
    excluded,
    mutationScore: totalMutants > 0 ? (100 * counts.Killed) / totalMutants : 100,
  };
}

async function checkBroadFloor(
  ctx: StageMutationContext,
  lane: MutationLaneKind,
  primary: CombinedMutationSummary,
  compareBaseSha: string,
): Promise<ReceiptResultInput | undefined> {
  if (lane !== "broad" || !ctx.baseBroadProfile) return undefined;
  const basePaths = new Set<string>([
    ...Object.keys(ctx.baseBroadProfile.files),
    ...ctx.baseBroadProfile.dispositions.flatMap((disp) => disp.assumptions.map((a) => a.path)),
  ]);
  const baseBlobs = new Map<string, Buffer>();
  for (const rel of basePaths) {
    const content = await ctx.readGitBlob(compareBaseSha, rel);
    if (content !== undefined) baseBlobs.set(rel, Buffer.from(content, "utf8"));
  }
  const candFiles: Record<string, string> = {};
  for (const rel of primary.files) {
    candFiles[rel] = sha256Hex(readFileSync(join(ctx.scanRoot, rel)));
  }
  const check = evaluateBroadFloor({
    acceptedBroad: ctx.baseBroadProfile,
    baseReadFile: (p) => baseBlobs.get(p),
    candidate: {
      ...ctx.baseBroadProfile,
      evaluatedSha: ctx.evaluatedSha,
      files: candFiles,
      sourceDigest: computeSourceDigest(candFiles),
      dispositions: [],
      mutationScore: primary.mutationScore,
      counts: { ...primary.counts, totalMutants: primary.totalMutants },
    },
    candidateReadFile: (p) => readFileSync(join(ctx.scanRoot, p)),
  });
  return check.ok ? undefined : { gate: "G6", status: "fail", kind: "policy-refusal", reason: check.errors.join("; ") };
}

async function executeAndCompareScope(
  ctx: StageMutationContext,
  params: ScopeMeasurementParams,
): Promise<
  { ok: true; score: number; totalMutants: number; excluded: number } | { ok: false; result: ReceiptResultInput }
> {
  const existingRes = await measureExistingFiles(ctx, params);
  if (!existingRes.ok) return existingRes;
  const newRes = await measureNewFiles(ctx, params);
  if (!newRes.ok) return newRes;
  const combined = combineMeasurements(existingRes.measurement, newRes.measurement);
  const repBegan = ctx.now().getTime();
  const broadErr = await checkBroadFloor(ctx, params.lane, combined, params.compareBaseSha);
  params.budget.recordPhase("reporting", ctx.now().getTime() - repBegan);
  if (broadErr) return { ok: false, result: broadErr };
  return { ok: true, score: combined.mutationScore, totalMutants: combined.totalMutants, excluded: combined.excluded };
}

function loadStrykerPolicyInputs(
  ctx: StageMutationContext,
):
  | { ok: true; excludedMutations: string[]; campaign: CampaignSpan[]; dispositions: ReviewedDisposition[] }
  | { ok: false; result: ReceiptResultInput } {
  const cfgRaw = readJsonStrict(join(ctx.scanRoot, "stryker.config.json"));
  if (!cfgRaw.ok) {
    return { ok: false, result: { gate: "G6", status: "fail", kind: "policy-refusal", reason: cfgRaw.reason } };
  }
  const cfgCheck = validateStrykerConfig(cfgRaw.value);
  if (!cfgCheck.ok) {
    return { ok: false, result: { gate: "G6", status: "fail", kind: "policy-refusal", reason: cfgCheck.reason } };
  }
  const campDisp = loadCampaignAndDispositions(ctx);
  if (!campDisp.ok) {
    return { ok: false, result: { gate: "G6", status: "fail", kind: "policy-refusal", reason: campDisp.reason } };
  }
  return {
    ok: true,
    excludedMutations: cfgCheck.excludedMutations,
    campaign: campDisp.campaign,
    dispositions: campDisp.dispositions,
  };
}

function buildG6SuccessOutcome(
  ctx: StageMutationContext,
  data: {
    lane: MutationLaneKind;
    existingFiles: string[];
    existingSelectors: string[];
    newFiles: string[];
    broadened: boolean;
    broadenedReasons: string[];
    score: number;
    totalMutants: number;
    dryRunMutants: number;
    faultControlsTriggered: boolean;
    controls: MutationControls;
    wallMs: number;
    phases: Record<string, number>;
    normalizedLoad?: number;
    performanceDebt?: Record<string, unknown>;
    mutationBudget?: Record<string, unknown>;
    extraQuality?: Record<string, unknown>;
    broadAudit?: Record<string, unknown>;
    selection?: MutationSelection;
  },
): StageMutationOutcome {
  const plantedCacheRejected =
    Boolean(ctx.plantedCache && Object.hasOwn(ctx.plantedCache, "G6")) ||
    Boolean(ctx.cacheDirs && detectPlantedNonEligibleEntry({ gate: "G6", ...ctx.cacheDirs }));
  return {
    result: {
      gate: "G6",
      status: "pass",
      toolVersion: ctx.tools.stryker,
      score: data.score,
      metrics: { mutants: data.totalMutants, dryRunMutants: data.dryRunMutants },
    },
    quality: {
      lane: data.lane,
      plantedCacheRejected,
      freshExecutionRequired: true,
      cacheReuseAllowed: false,
      existingFiles: data.existingFiles,
      existingSelectors: data.existingSelectors,
      newFiles: data.newFiles,
      broadened: data.broadened,
      broadenedReasons: data.broadenedReasons,
      score: data.score,
      totalMutants: data.totalMutants,
      faultControlsTriggered: data.faultControlsTriggered,
      controls: data.controls,
      wallMs: data.wallMs,
      phases: data.phases,
      ...(data.normalizedLoad !== undefined ? { normalizedLoad: data.normalizedLoad } : {}),
      timedOut: false,
      ...(data.selection ? { selection: data.selection } : {}),
      ...(data.performanceDebt ? { performanceDebt: data.performanceDebt } : {}),
      ...(data.mutationBudget ? { mutationBudget: data.mutationBudget } : {}),
      ...(data.extraQuality ?? {}),
    },
    broadAudit: data.broadAudit,
  };
}

type CriticalCaseOutcome = { id: string; case: string; runner: string; status: "pass" };

type ShardBaseInfo = {
  algorithm: MutationShardPartition["algorithm"];
  shardIndex: number;
  shardCount: number;
  leg: MutationShardAssignment["leg"];
  wave: number;
  partitionDigest: string;
  ownedFiles: string[];
  notMeasured: string[];
  ownedBytes: number;
  criticalCases: CriticalCaseOutcome[];
  deadlineMs: number;
  jobCapMs: number;
  dryRunSkipped: true;
  shardWeights?: number[];
  qualityInputsHash?: string;
  criticalCaseIds?: string[];
  changedLineChecked?: true;
  changedOwnedFiles?: string[];
  newOwnedFiles?: string[];
  changedLineBlockingSurvivors?: number;
};

type MeasuredLanePrep = {
  lane: MutationLaneKind;
  budget?: MutationBudgetTracker;
  prePhases: { controls: number; startup: number; dryRun: number };
  isWholeScopeRefresh: boolean;
  startupBegan: number;
  startupRecorded: boolean;
  excludedMutations: string[];
  campaign: CampaignSpan[];
  dispositions: ReviewedDisposition[];
  criticalOutcomes: CriticalCaseOutcome[];
  faultControlsTriggered: boolean;
  compareBaseSha: string;
  nightlySingleCorpus: boolean;
  strykerEnv: Record<string, string>;
  ratchet: RatchetInspection;
  normalizedLoad?: number;
  broadAudit?: Record<string, unknown>;
  governing?: GateScope;
};

type FailureOutcomePrep = Pick<MeasuredLanePrep, "lane" | "budget" | "prePhases" | "normalizedLoad" | "broadAudit">;

type SelectionRecordPrep = Pick<MeasuredLanePrep, "governing" | "startupRecorded" | "prePhases" | "startupBegan">;

type ShardPlanPrep = FailureOutcomePrep &
  SelectionRecordPrep &
  Pick<MeasuredLanePrep, "dispositions" | "criticalOutcomes" | "ratchet">;

type LaneScope = Pick<GateScope, "mode" | "reason">;

const BASELINE_REFRESH: LaneScope = {
  mode: "full",
  reason: "the corpus lane: a baseline refresh measures the whole declared mutation scope",
};
const NIGHTLY_CORPUS: LaneScope = {
  mode: "full",
  reason: "the corpus lane: the nightly run measures the whole declared mutation scope",
};
const NIGHTLY_CORPUS_SHARD: LaneScope = {
  mode: "full",
  reason: "the corpus lane: deterministic nightly corpus shard (lpt-blob-bytes/1)",
};
const SLOW_CORPUS_SHARD: LaneScope = {
  mode: "full",
  reason: "the corpus lane: deterministic PR g6-slow whole-scope shard (lpt-blob-bytes/1)",
};
const RATCHET_TIGHTENING: LaneScope = {
  mode: "full",
  reason: "ratchet tightening measures the whole declared mutation scope",
};
const CHANGED_LINES: LaneScope = {
  mode: "affected",
  reason: "the reviewed pull-request lane measures the candidate's changed lines and new files",
};
const CHANGED_LINES_TIGHTENING: LaneScope = {
  mode: "full",
  reason: `${CHANGED_LINES.reason}, and ratchet tightening the whole declared mutation scope`,
};
const BROAD_AUDIT: LaneScope = {
  mode: "full",
  reason: "the broad audit measures the whole approved operational mutation inventory G6 declares",
};
const RISK_AFFECTED: LaneScope = {
  mode: "affected",
  reason: "the risk-affected selection: whole enclosing files of changed and mapped sources",
};

function riskLaneScope(
  lane: MutationLaneKind,
  selection: { broadened: boolean; broadenedReasons: string[] },
): LaneScope {
  if (lane === "broad") return BROAD_AUDIT;
  return selection.broadened
    ? {
        mode: "full",
        reason: `the risk-affected selection broadened to the whole declared mutation scope: ${selection.broadenedReasons.join(", ")}`,
      }
    : RISK_AFFECTED;
}

type SelectedScopeInfo = {
  existingFiles: string[];
  existingSelectors: string[];
  newFiles: string[];
  allSelectors: string[];
  broadened: boolean;
  broadenedReasons: string[];
  selection?: MutationSelection;
};

function ensureBudget(ctx: StageMutationContext, prep: MeasuredLanePrep): MutationBudgetTracker {
  prep.budget ??= createLaneBudget(prep.lane, () => ctx.now().getTime(), prep.isWholeScopeRefresh);
  return prep.budget;
}

function recordSelection(
  ctx: StageMutationContext,
  prep: SelectionRecordPrep,
  scope: SelectedScopeInfo,
  lane: LaneScope,
): void {
  prep.governing = { ...lane, cache: "never", files: [...scope.existingFiles, ...scope.newFiles] };
  if (prep.startupRecorded) return;
  prep.startupRecorded = true;
  prep.prePhases.startup += ctx.now().getTime() - prep.startupBegan;
}

function buildMeasurementParams(
  prep: MeasuredLanePrep,
  budget: MutationBudgetTracker,
  scope: SelectedScopeInfo,
  controls: { controls: MutationControls; healthyControls: boolean },
  allowOmittedZeroMutantFiles: boolean,
  selection?: Record<string, readonly ChangedLineRange[]>,
): ScopeMeasurementParams {
  return {
    existingFiles: scope.existingFiles,
    existingSelectors: scope.existingSelectors,
    newFiles: scope.newFiles,
    excludedMutations: prep.excludedMutations,
    campaign: prep.campaign,
    dispositions: prep.dispositions,
    controls: controls.controls,
    healthyControls: controls.healthyControls,
    budget,
    lane: prep.lane,
    compareBaseSha: prep.compareBaseSha,
    strykerEnv: prep.strykerEnv,
    allowOmittedZeroMutantFiles,
    ...(selection ? { selection } : {}),
  };
}

function mergedPhases(prep: FailureOutcomePrep, budgetPhases?: Record<string, number>): Record<string, number> {
  if (!budgetPhases) return { ...prep.prePhases };
  return {
    ...budgetPhases,
    controls: budgetPhases.controls + prep.prePhases.controls,
    startup: budgetPhases.startup + prep.prePhases.startup,
    dryRun: budgetPhases.dryRun + prep.prePhases.dryRun,
  };
}

function buildFailureOutcome(
  prep: FailureOutcomePrep,
  result: ReceiptResultInput,
  extra?: {
    dryRunMutants?: number;
    extraQuality?: Record<string, unknown>;
    budgetStatus?: { ok?: boolean; elapsedMs: number; phases: Record<string, number> };
  },
): StageMutationOutcome {
  const snap = extra?.budgetStatus ?? prep.budget?.checkStatus();
  const phases = mergedPhases(prep, snap?.phases);
  const wallMs = snap?.elapsedMs ?? prep.prePhases.controls + prep.prePhases.startup + prep.prePhases.dryRun;
  const failureTail = nonEmptyText(asObject(result.evidence)?.strykerTail);
  return {
    result,
    quality: {
      lane: prep.lane,
      wallMs,
      phases,
      dryRunMs: phases.dryRun,
      ...(prep.normalizedLoad !== undefined ? { normalizedLoad: prep.normalizedLoad } : {}),
      timedOut: isTimeoutOutcome(result, snap),
      ...(extra?.dryRunMutants !== undefined ? { dryRunMutants: extra.dryRunMutants } : {}),
      ...(failureTail ? { failureTail } : {}),
      ...extra?.extraQuality,
    },
    broadAudit: prep.broadAudit,
  };
}

function finalizeBudgetOutcome(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  budget: MutationBudgetTracker,
  data: {
    scope: SelectedScopeInfo;
    score: number;
    totalMutants: number;
    dryRunMutants: number;
    controls: MutationControls;
    extraQuality?: Record<string, unknown>;
  },
): StageMutationOutcome {
  const budgetStatus = budget.checkStatus();
  if (!budgetStatus.ok) {
    return buildFailureOutcome(
      prep,
      { gate: "G6", status: "fail", kind: budgetStatus.kind, reason: budgetStatus.reason },
      { dryRunMutants: data.dryRunMutants, budgetStatus },
    );
  }
  const phases = mergedPhases(prep, budgetStatus.phases);
  return buildG6SuccessOutcome(ctx, {
    lane: prep.lane,
    existingFiles: data.scope.existingFiles,
    existingSelectors: data.scope.existingSelectors,
    newFiles: data.scope.newFiles,
    broadened: data.scope.broadened,
    broadenedReasons: data.scope.broadenedReasons,
    score: data.score,
    totalMutants: data.totalMutants,
    dryRunMutants: data.dryRunMutants,
    faultControlsTriggered: prep.faultControlsTriggered,
    controls: data.controls,
    wallMs: budgetStatus.elapsedMs,
    phases,
    normalizedLoad: prep.normalizedLoad,
    extraQuality: {
      ...(prep.ratchet.qualityInputsHash ? { qualityInputsHash: prep.ratchet.qualityInputsHash } : {}),
      ...(prep.ratchet.rekey ? { ratchetRekey: prep.ratchet.rekey } : {}),
      ...data.extraQuality,
    },
    performanceDebt: budgetStatus.performanceDebt,
    ...(budgetStatus.targetMs !== undefined
      ? {
          mutationBudget: {
            targetMs: budgetStatus.targetMs,
            deadlineMs: budgetStatus.aggregateDeadlineMs,
            elapsedMs: budgetStatus.elapsedMs,
          },
        }
      : {}),
    broadAudit: prep.broadAudit,
    selection: data.scope.selection,
  });
}

type RoutedLaneResult =
  | {
      ok: true;
      budget: MutationBudgetTracker;
      dryRunMutants: number;
      controls: MutationControls;
      healthyControls: boolean;
    }
  | { ok: false; outcome: StageMutationOutcome };

function runDryRunAndRouteCount(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  scope: SelectedScopeInfo,
  totalMutantCount: number,
  discoveryMutants = totalMutantCount,
): RoutedLaneResult {
  const snap = prep.budget?.checkStatus();
  const dryRunMs = mergedPhases(prep, snap?.phases).dryRun;
  const slowOutcome = validateSlowLaneIfNeeded(ctx, prep.lane, totalMutantCount);
  if (slowOutcome) {
    return {
      ok: false,
      outcome: {
        result: slowOutcome,
        ...(slowOutcome.status === "n/a"
          ? {
              quality: {
                lane: prep.lane,
                slowLane: {
                  required: false,
                  mutants: totalMutantCount,
                  budget: ctx.mutationPolicy.budget,
                  dryRunMs,
                },
                ...(scope.selection ? { selection: scope.selection } : {}),
              },
            }
          : {}),
        broadAudit: prep.broadAudit,
      },
    };
  }
  const routing = checkBudgetRouting(ctx, prep.lane, totalMutantCount);
  if (routing) {
    return {
      ok: false,
      outcome: {
        result: routing,
        quality: {
          lane: prep.lane,
          mutantCount: totalMutantCount,
          slowLane: {
            required: true,
            mutants: totalMutantCount,
            budget: ctx.mutationPolicy.budget,
            dryRunMs,
          },
          existingFiles: scope.existingFiles,
          existingSelectors: scope.existingSelectors,
          newFiles: scope.newFiles,
          ...(scope.selection ? { selection: scope.selection } : {}),
          wallMs: snap?.elapsedMs ?? prep.prePhases.controls + prep.prePhases.startup + prep.prePhases.dryRun,
          phases: snap?.phases ?? { ...prep.prePhases },
          ...(prep.normalizedLoad !== undefined ? { normalizedLoad: prep.normalizedLoad } : {}),
          timedOut: false,
        },
        broadAudit: prep.broadAudit,
      },
    };
  }
  const budget = ensureBudget(ctx, prep);
  const ctrlRes = evaluateFaultControls(ctx, {
    faultControlsTriggered: prep.faultControlsTriggered,
    campaign: prep.campaign,
    dryRunMutants: discoveryMutants,
    budget,
  });
  if (!ctrlRes.ok) {
    return { ok: false, outcome: buildFailureOutcome(prep, ctrlRes.result, { dryRunMutants: totalMutantCount }) };
  }
  return {
    ok: true,
    budget,
    dryRunMutants: totalMutantCount,
    controls: ctrlRes.controls,
    healthyControls: ctrlRes.healthyControls,
  };
}

async function runLaneDryRun(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  selectors: string[],
): Promise<{ ok: true; mutantCount: number } | { ok: false; outcome: StageMutationOutcome }> {
  const dryRes = await runDryRunCount(ctx, selectors, prep.strykerEnv, prep.budget);
  if (!prep.budget && dryRes.durationMs !== undefined) prep.prePhases.dryRun += dryRes.durationMs;
  if (!dryRes.ok) return { ok: false, outcome: buildFailureOutcome(prep, dryRes.result) };
  return { ok: true, mutantCount: dryRes.mutantCount };
}

async function runDryRunAndRoute(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  scope: SelectedScopeInfo,
): Promise<RoutedLaneResult> {
  const dryRes = await runLaneDryRun(ctx, prep, scope.allSelectors);
  if (!dryRes.ok) return dryRes;
  return runDryRunAndRouteCount(ctx, prep, scope, dryRes.mutantCount);
}

function selectBlockingMutants(measurement: MutationMeasurement): StrykerMutantRecord[] {
  return measurement.mutants.filter((mutant) =>
    mutant.namedFault ? !mutant.namedFault.intendedKill : mutant.status !== "Killed" && !isResolvedDisposition(mutant),
  );
}

function isResolvedDisposition(mutant: StrykerMutantRecord): boolean {
  return mutant.disposition !== undefined && !mutant.disposition.reopened;
}

function summarizeMutant(m: StrykerMutantRecord): Record<string, unknown> {
  return {
    id: m.id,
    file: m.file,
    mutatorName: m.mutatorName,
    status: m.status,
    line: m.location.start.line,
    ...(m.critical ? { critical: m.critical } : {}),
  };
}

function findWholeScopeCriticalFailures(measurement: MutationMeasurement): StrykerMutantRecord[] {
  return measurement.mutants.filter((m) =>
    m.namedFault !== undefined
      ? !m.namedFault.intendedKill
      : m.critical !== undefined && m.status !== "Killed" && !isResolvedDisposition(m),
  );
}

type ChangedLineScope = {
  scope: SelectedScopeInfo;
  selections: MutationFileSelection[];
  rangesByFile: Map<string, readonly ChangedLineRange[]>;
};

async function selectChangedLineScope(
  ctx: StageMutationContext,
): Promise<{ ok: true; value: ChangedLineScope } | { ok: false; result: ReceiptResultInput }> {
  const globs = ctx.mutationPolicy.pullRequestScope ?? ctx.mutationPolicy.scope;
  const baseSet = new Set(ctx.baseFiles);
  const changedInScope = ctx.candidateFiles
    .filter((f) => matchesDeclaredScope(globs, f) && ctx.changedFiles.includes(f))
    .sort();
  const selections: MutationFileSelection[] = [];
  const rangesByFile = new Map<string, readonly ChangedLineRange[]>();
  for (const file of changedInScope) {
    if (!baseSet.has(file)) {
      selections.push({ path: file, mode: "whole-file", ranges: [], selectors: [file] });
      continue;
    }
    const diff = await ctx.readUnifiedDiff(file);
    if (diff === undefined) {
      return {
        ok: false,
        result: {
          gate: "G6",
          status: "fail",
          kind: "incomplete-report",
          reason: `G6: cannot read the unified diff of changed file ${file}`,
          toolVersion: ctx.tools.stryker,
        },
      };
    }
    const ranges = addedLineRanges(parseAddedLinesFromUnifiedDiff(diff));
    if (ranges.length === 0) continue;
    rangesByFile.set(file, ranges);
    selections.push({
      path: file,
      mode: "changed-lines",
      ranges,
      selectors: ranges.map((range) => changedLineSelector(file, range)),
    });
  }
  const existing = selections.filter((file) => file.mode === "changed-lines");
  const added = selections.filter((file) => file.mode === "whole-file");
  return {
    ok: true,
    value: {
      scope: {
        existingFiles: existing.map((file) => file.path),
        existingSelectors: existing.flatMap((file) => file.selectors),
        newFiles: added.map((file) => file.path),
        allSelectors: selections.flatMap((file) => file.selectors),
        broadened: false,
        broadenedReasons: [],
      },
      selections,
      rangesByFile,
    },
  };
}

function selectionRanges(
  rangesByFile: ReadonlyMap<string, readonly ChangedLineRange[]>,
): Record<string, readonly ChangedLineRange[]> {
  return Object.fromEntries(rangesByFile);
}

function wholeScopeSelection(ctx: StageMutationContext): SelectedScopeInfo {
  const files = ctx.candidateFiles.filter((f) => matchesDeclaredScope(ctx.mutationPolicy.scope, f)).sort();
  return {
    existingFiles: files,
    existingSelectors: files,
    newFiles: [],
    allSelectors: files,
    broadened: true,
    broadenedReasons: ["whole-scope ratchet verification"],
  };
}

async function routeAndMeasureSelected(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  scope: SelectedScopeInfo,
  failureQuality?: (measurement: MutationMeasurement) => Record<string, unknown> | undefined,
): Promise<
  | {
      ok: true;
      routed: {
        budget: MutationBudgetTracker;
        dryRunMutants: number;
        controls: MutationControls;
        healthyControls: boolean;
      };
      params: ScopeMeasurementParams;
      measurement: MutationMeasurement;
    }
  | { ok: false; outcome: StageMutationOutcome }
> {
  const routed = await runDryRunAndRoute(ctx, prep, scope);
  if (!routed.ok) return routed;
  const params = buildMeasurementParams(prep, routed.budget, scope, routed, true);
  const measured = await measureAndConfirm(ctx, params, scope.allSelectors, scope.allSelectors);
  if (!measured.ok) {
    const extraQuality =
      measured.measurement === undefined || failureQuality === undefined
        ? undefined
        : failureQuality(measured.measurement);
    return {
      ok: false,
      outcome: buildFailureOutcome(prep, measured.result, { dryRunMutants: routed.dryRunMutants, extraQuality }),
    };
  }
  const countErr = assertInstrumentedCount(ctx, measured.measurement, routed.dryRunMutants);
  if (countErr) {
    return { ok: false, outcome: buildFailureOutcome(prep, countErr, { dryRunMutants: routed.dryRunMutants }) };
  }
  return { ok: true, routed, params, measurement: measured.measurement };
}

function checkWholeScopeCriticalFailures(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  measurement: MutationMeasurement,
  dryRunMutants: number,
): StageMutationOutcome | undefined {
  const criticalFailures = findWholeScopeCriticalFailures(measurement);
  if (criticalFailures.length === 0) return undefined;
  return buildFailureOutcome(
    prep,
    {
      gate: "G6",
      status: "fail",
      kind: "critical-survivor",
      reason: `G6: ${criticalFailures.length} unresolved critical or named-fault mutant(s) during whole-scope verification`,
      toolVersion: ctx.tools.stryker,
      survivors: criticalFailures.slice(0, 20).map(summarizeMutant),
    },
    { dryRunMutants },
  );
}

function emptyWholeScopeOutcome(ctx: StageMutationContext, prep: FailureOutcomePrep): StageMutationOutcome {
  return buildFailureOutcome(prep, {
    gate: "G6",
    status: "fail",
    kind: "policy-refusal",
    reason: "G6: empty source scope cannot verify baseline refresh or ratchet tightening",
    toolVersion: ctx.tools.stryker,
  });
}

function belowRatchetFloorOutcome(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  info: { score: number; floor: number; dryRunMutants: number },
): StageMutationOutcome {
  const label = prep.ratchet.tightening ? "proposed" : "approved";
  return buildFailureOutcome(
    prep,
    {
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      reason: `G6: whole-repo mutation ratchet ${info.score} is below ${label} ${info.floor}`,
      toolVersion: ctx.tools.stryker,
    },
    { dryRunMutants: info.dryRunMutants },
  );
}

function ratchetTighteningQuality(measurement: MutationMeasurement): Record<string, unknown> {
  return {
    ratchetTightening: {
      mutationScore: measurement.mutationScore,
      totalMutants: measurement.totalMutants,
      counts: measurement.counts,
    },
  };
}

async function measureWholeScopeAndCheckCriticals(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  scope: SelectedScopeInfo,
): Promise<
  | {
      ok: true;
      routed: {
        budget: MutationBudgetTracker;
        dryRunMutants: number;
        controls: MutationControls;
        healthyControls: boolean;
      };
      measurement: MutationMeasurement;
    }
  | { ok: false; outcome: StageMutationOutcome }
> {
  const run = await routeAndMeasureSelected(ctx, prep, scope);
  if (!run.ok) return run;
  const critOutcome = checkWholeScopeCriticalFailures(ctx, prep, run.measurement, run.routed.dryRunMutants);
  if (critOutcome) return { ok: false, outcome: critOutcome };
  return { ok: true, routed: run.routed, measurement: run.measurement };
}

export type RatchetRefreshSummary = {
  recorded: number;
  approved: number | null;
  measured: number;
  gap: number;
  Killed: number;
  totalMutants: number;
};

export type RatchetRefreshJudgment =
  | { ok: true; quality: { ratchetRefresh: RatchetRefreshSummary } }
  | { ok: false; reason: string; quality: { ratchetRefresh: RatchetRefreshSummary } };

function buildRatchetRefreshSummary(input: {
  measured: number;
  recorded: number;
  approved?: number;
  killed: number;
  totalMutants: number;
}): { gapMillionths: number; summary: RatchetRefreshSummary } {
  const { measured, recorded, approved, killed, totalMutants } = input;
  const rawGapMillionths = Math.round((measured - recorded) * 1e6);
  const gapMillionths = rawGapMillionths === 0 ? 0 : rawGapMillionths;
  return {
    gapMillionths,
    summary: {
      recorded,
      approved: approved ?? null,
      measured,
      gap: gapMillionths / 1e6,
      Killed: killed,
      totalMutants,
    },
  };
}

export function evaluateBaselineRefresh(input: {
  measured: number;
  recorded: number;
  approved?: number;
  decision?: string;
  killed: number;
  totalMutants: number;
}): RatchetRefreshJudgment {
  const { measured, recorded, approved, decision } = input;
  const { gapMillionths, summary } = buildRatchetRefreshSummary(input);
  const withinLimit = gapMillionths <= 100_000;
  const quality = { ratchetRefresh: summary };
  if (measured < recorded) {
    return {
      ok: false,
      reason: `forged baseline metric; measured mutationScore ${measured} is below recorded ${recorded}`,
      quality,
    };
  }
  if (approved === undefined) {
    if (!withinLimit) {
      return { ok: false, reason: `first baseline gap ${summary.gap} exceeds 0.10 points`, quality };
    }
    return { ok: true, quality };
  }
  if (recorded >= approved) return { ok: true, quality };
  if (measured >= approved) {
    return {
      ok: false,
      reason: `forged baseline metric; recorded mutationScore ${recorded} is below approved ${approved} while measured ${measured} is not below approved`,
      quality,
    };
  }
  if (!withinLimit) {
    return { ok: false, reason: `lowering gap ${summary.gap} exceeds 0.10 points`, quality };
  }
  if (!nonEmptyText(decision)) {
    return { ok: false, reason: "a baseline lowering requires a cited decision", quality };
  }
  return { ok: true, quality };
}

async function runWholeScopeRatchetVerification(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  mode:
    | { kind: "proposed"; proposed: ParsedRatchetRecord; base?: ParsedRatchetRecord }
    | { kind: "tightening"; floor: number },
): Promise<StageMutationOutcome> {
  const scope = wholeScopeSelection(ctx);
  recordSelection(ctx, prep, scope, mode.kind === "proposed" ? BASELINE_REFRESH : RATCHET_TIGHTENING);
  if (scope.allSelectors.length === 0) return emptyWholeScopeOutcome(ctx, prep);
  if (mode.kind === "proposed") {
    const refreshInput = (measurement: MutationMeasurement) => ({
      measured: measurement.mutationScore,
      recorded: mode.proposed.mutationScore,
      approved: mode.base?.mutationScore,
      killed: measurement.counts.Killed,
      totalMutants: measurement.totalMutants,
    });
    const run = await routeAndMeasureSelected(ctx, prep, scope, (measurement) => ({
      ratchetRefresh: buildRatchetRefreshSummary(refreshInput(measurement)).summary,
    }));
    if (!run.ok) return run.outcome;
    const critOutcome = checkWholeScopeCriticalFailures(ctx, prep, run.measurement, run.routed.dryRunMutants);
    if (critOutcome) return critOutcome;
    const { routed, measurement } = run;
    const score = measurement.mutationScore;
    const judgment = evaluateBaselineRefresh({
      ...refreshInput(measurement),
      decision: mode.proposed.decision,
    });
    const floor = mode.base
      ? { from: mode.base.mutationScore, to: mode.proposed.mutationScore, decision: mode.proposed.decision }
      : undefined;
    const extraQuality = {
      baseline: mode.proposed,
      ...(floor ? { floor } : {}),
      ...judgment.quality,
    };
    if (!judgment.ok) {
      return buildFailureOutcome(
        prep,
        {
          gate: "G6",
          status: "fail",
          kind: "policy-refusal",
          reason: `G6: ${judgment.reason}`,
          toolVersion: ctx.tools.stryker,
        },
        { dryRunMutants: routed.dryRunMutants, extraQuality },
      );
    }
    return finalizeBudgetOutcome(ctx, prep, routed.budget, {
      scope,
      score,
      totalMutants: measurement.totalMutants,
      dryRunMutants: routed.dryRunMutants,
      controls: routed.controls,
      extraQuality,
    });
  }
  const measured = await measureWholeScopeAndCheckCriticals(ctx, prep, scope);
  if (!measured.ok) return measured.outcome;
  const { routed, measurement } = measured;
  const score = measurement.mutationScore;
  if (score < mode.floor) {
    return belowRatchetFloorOutcome(ctx, prep, { score, floor: mode.floor, dryRunMutants: routed.dryRunMutants });
  }
  return finalizeBudgetOutcome(ctx, prep, routed.budget, {
    scope,
    score,
    totalMutants: measurement.totalMutants,
    dryRunMutants: routed.dryRunMutants,
    controls: routed.controls,
    extraQuality: ratchetTighteningQuality(measurement),
  });
}

async function runNightlyCorpusLane(ctx: StageMutationContext, prep: MeasuredLanePrep): Promise<StageMutationOutcome> {
  const scope = wholeScopeSelection(ctx);
  recordSelection(ctx, prep, scope, NIGHTLY_CORPUS);
  if (scope.allSelectors.length === 0) {
    return prep.ratchet.candidateRatchet
      ? emptyWholeScopeOutcome(ctx, prep)
      : {
          result: unverifiedG6Na("no product mutation scope; critical cases executed fresh"),
          broadAudit: prep.broadAudit,
        };
  }
  const measured = await measureWholeScopeAndCheckCriticals(ctx, prep, scope);
  if (!measured.ok) return measured.outcome;
  const { routed, measurement } = measured;
  const repBegan = ctx.now().getTime();
  const broadErr = await checkBroadFloor(ctx, prep.lane, measurement, ctx.baseSha);
  routed.budget.recordPhase("reporting", ctx.now().getTime() - repBegan);
  if (broadErr) return buildFailureOutcome(prep, broadErr, { dryRunMutants: routed.dryRunMutants });
  const approved = prep.ratchet.candidateRatchet;
  if (approved && measurement.mutationScore < approved.mutationScore) {
    return belowRatchetFloorOutcome(ctx, prep, {
      score: measurement.mutationScore,
      floor: approved.mutationScore,
      dryRunMutants: routed.dryRunMutants,
    });
  }
  return finalizeBudgetOutcome(ctx, prep, routed.budget, {
    scope,
    score: measurement.mutationScore,
    totalMutants: measurement.totalMutants,
    dryRunMutants: routed.dryRunMutants,
    controls: routed.controls,
    extraQuality: prep.ratchet.tightening ? ratchetTighteningQuality(measurement) : undefined,
  });
}

function rekeyPassOutcome(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  rekey: RatchetRekeySummary,
): StageMutationOutcome {
  return {
    result: {
      gate: "G6",
      status: "pass",
      toolVersion: ctx.tools.stryker,
      reason: `re-key from ${rekey.fromSchema} (${rekey.fromHash}) to ${rekey.toSchema} (${rekey.toHash})`,
    },
    quality: {
      lane: prep.lane,
      qualityInputsHash: rekey.toHash,
      ratchetRekey: rekey,
    },
    broadAudit: prep.broadAudit,
  };
}

async function runChangedLineLane(ctx: StageMutationContext, prep: MeasuredLanePrep): Promise<StageMutationOutcome> {
  const selected = await selectChangedLineScope(ctx);
  if (!selected.ok) return { result: selected.result, broadAudit: prep.broadAudit };
  const { scope, selections, rangesByFile } = selected.value;
  recordSelection(ctx, prep, scope, CHANGED_LINES);
  if (scope.allSelectors.length === 0) {
    if (prep.ratchet.tightening && prep.ratchet.candidateRatchet) {
      return runWholeScopeRatchetVerification(ctx, prep, {
        kind: "tightening",
        floor: prep.ratchet.candidateRatchet.mutationScore,
      });
    }
    if (prep.ratchet.rekey) return rekeyPassOutcome(ctx, prep, prep.ratchet.rekey);
    return { result: unverifiedG6Na("no changed product mutation scope"), broadAudit: prep.broadAudit };
  }
  const full = prep.ratchet.tightening ? wholeScopeSelection(ctx) : undefined;
  if (full) recordSelection(ctx, prep, full, CHANGED_LINES_TIGHTENING);
  const scopeDry = await runLaneDryRun(ctx, prep, scope.allSelectors);
  if (!scopeDry.ok) return scopeDry.outcome;
  scope.selection = {
    rule: CHANGED_LINE_SELECTION_RULE,
    files: selections,
    selectedMutants: scopeDry.mutantCount,
  };
  const wholeCount = await countUnselectedMutants(
    ctx,
    prep,
    rangesByFile.size > 0 ? selections.map((file) => file.path) : [],
    scopeDry.mutantCount,
  );
  if (!wholeCount.ok) return buildFailureOutcome(prep, wholeCount.result);
  let fullDryCount = 0;
  if (full) {
    if (full.allSelectors.length === 0) return emptyWholeScopeOutcome(ctx, prep);
    const fullDry = await runLaneDryRun(ctx, prep, full.allSelectors);
    if (!fullDry.ok) return fullDry.outcome;
    fullDryCount = fullDry.mutantCount;
  }
  if (!prep.isWholeScopeRefresh) {
    prep.budget ??= createMutationBudgetTracker(prep.lane, () => ctx.now().getTime(), {
      targetMs: FAST_CHANGED_LINE_TARGET_MS,
    });
  }
  const routed = runDryRunAndRouteCount(
    ctx,
    prep,
    scope,
    scopeDry.mutantCount + fullDryCount,
    scopeDry.mutantCount + wholeCount.count + fullDryCount,
  );
  if (!routed.ok) return routed.outcome;
  scope.selection = { ...scope.selection, unselectedMutants: wholeCount.count };
  const params = buildMeasurementParams(prep, routed.budget, scope, routed, true, selectionRanges(rangesByFile));
  const files = [...scope.existingFiles, ...scope.newFiles];
  const measured = await measureAndConfirm(ctx, params, files, scope.allSelectors, ctx.incremental === true);
  if (!measured.ok) return buildFailureOutcome(prep, measured.result, { dryRunMutants: routed.dryRunMutants });
  const countErr = assertInstrumentedCount(ctx, measured.measurement, scopeDry.mutantCount);
  if (countErr) return buildFailureOutcome(prep, countErr, { dryRunMutants: routed.dryRunMutants });
  const measurement = measured.measurement;
  const blocking = selectBlockingMutants(measurement);
  if (blocking.length > 0) {
    const hasCritical = blocking.some((m) => m.critical !== undefined);
    return buildFailureOutcome(
      prep,
      {
        gate: "G6",
        status: "fail",
        kind: hasCritical ? "critical-survivor" : "mutation-survivor",
        reason: `G6: ${blocking.length} unresolved changed-line/new-file mutation survivor(s)`,
        toolVersion: ctx.tools.stryker,
        survivors: blocking.slice(0, 20).map(summarizeMutant),
      },
      {
        dryRunMutants: routed.dryRunMutants,
        extraQuality: { score: measurement.mutationScore, selection: scope.selection },
      },
    );
  }
  let extraQuality: Record<string, unknown> | undefined;
  if (full && prep.ratchet.candidateRatchet) {
    const fullParams = buildMeasurementParams(prep, routed.budget, full, routed, true);
    const fullMeasured = await measureAndConfirm(ctx, fullParams, full.allSelectors, full.allSelectors);
    if (!fullMeasured.ok)
      return buildFailureOutcome(prep, fullMeasured.result, { dryRunMutants: routed.dryRunMutants });
    const fullCountErr = assertInstrumentedCount(ctx, fullMeasured.measurement, fullDryCount);
    if (fullCountErr) return buildFailureOutcome(prep, fullCountErr, { dryRunMutants: routed.dryRunMutants });
    const critOutcome = checkWholeScopeCriticalFailures(ctx, prep, fullMeasured.measurement, routed.dryRunMutants);
    if (critOutcome) return critOutcome;
    const floor = prep.ratchet.candidateRatchet.mutationScore;
    if (fullMeasured.measurement.mutationScore < floor) {
      return belowRatchetFloorOutcome(ctx, prep, {
        score: fullMeasured.measurement.mutationScore,
        floor,
        dryRunMutants: routed.dryRunMutants,
      });
    }
    extraQuality = ratchetTighteningQuality(fullMeasured.measurement);
  }
  return finalizeBudgetOutcome(ctx, prep, routed.budget, {
    scope,
    score: measurement.mutationScore,
    totalMutants: measurement.totalMutants,
    dryRunMutants: routed.dryRunMutants,
    controls: routed.controls,
    extraQuality,
  });
}

function emptyShardCounts(): ShardCounts {
  return {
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
}

function shardCountsFromMeasurement(measurement: MutationMeasurement): ShardCounts {
  return {
    ...measurement.counts,
    excluded: measurement.excluded,
    totalMutants: measurement.totalMutants,
  };
}

function buildShardBaseInfo(
  partition: MutationShardPartition,
  selected: { shard: MutationShardAssignment; ownedFiles: string[]; notMeasured: string[] },
  criticalOutcomes: CriticalCaseOutcome[],
  slowExtras?: { shardWeights: number[]; qualityInputsHash: string },
): ShardBaseInfo {
  const slow = slowExtras !== undefined;
  return {
    algorithm: partition.algorithm,
    shardIndex: selected.shard.id,
    shardCount: partition.shards.length,
    leg: selected.shard.leg,
    wave: selected.shard.wave,
    partitionDigest: partition.partitionDigest,
    ownedFiles: selected.ownedFiles,
    notMeasured: selected.notMeasured,
    ownedBytes: selected.shard.totalBytes,
    criticalCases: criticalOutcomes,
    deadlineMs: slow ? SLOW_SHARD_STRYKER_MS : NIGHTLY_SHARD_STRYKER_MS,
    jobCapMs: slow ? SLOW_SHARD_JOB_CAP_MS : WHOLE_SCOPE_MS,
    dryRunSkipped: true,
    ...(slowExtras
      ? {
          shardWeights: slowExtras.shardWeights,
          qualityInputsHash: slowExtras.qualityInputsHash,
          criticalCaseIds: criticalOutcomes.map((outcome) => outcome.id),
        }
      : {}),
  };
}

function failShardOutcome(
  prep: FailureOutcomePrep,
  shardInfo: ShardBaseInfo,
  result: ReceiptResultInput,
  measured?: { counts: ShardCounts; mutationScore: number },
): StageMutationOutcome {
  const shardPayload = measured ? { ...shardInfo, ...measured } : shardInfo;
  const taggedResult: ReceiptResultInput = { ...result, notMeasured: shardInfo.notMeasured };
  if (TIMEOUT_RESULTS.has(result)) TIMEOUT_RESULTS.add(taggedResult);
  return buildFailureOutcome(prep, taggedResult, { extraQuality: { shard: shardPayload } });
}

function finalizeShardOutcome(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  budget: MutationBudgetTracker,
  data: {
    scope: SelectedScopeInfo;
    shardInfo: ShardBaseInfo;
    counts: ShardCounts;
    score: number;
    controls: MutationControls;
  },
): StageMutationOutcome {
  const shardPayload = { ...data.shardInfo, counts: data.counts, mutationScore: data.score };
  const budgetStatus = budget.checkStatus();
  if (!budgetStatus.ok) {
    return buildFailureOutcome(
      prep,
      {
        gate: "G6",
        status: "fail",
        kind: budgetStatus.kind,
        reason: budgetStatus.reason,
        toolVersion: ctx.tools.stryker,
        notMeasured: data.shardInfo.notMeasured,
      },
      { budgetStatus, extraQuality: { shard: shardPayload } },
    );
  }
  const outcome = finalizeBudgetOutcome(ctx, prep, budget, {
    scope: data.scope,
    score: data.score,
    totalMutants: data.counts.totalMutants,
    dryRunMutants: 0,
    controls: data.controls,
    extraQuality: { shard: shardPayload },
  });
  return {
    ...outcome,
    result: {
      ...outcome.result,
      notMeasured: data.shardInfo.notMeasured,
      rawCounts: data.counts,
    },
  };
}

function checkShardActivation(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  budget: MutationBudgetTracker,
  shardInfo: ShardBaseInfo,
): { ok: true; activationPassed: boolean } | { ok: false; outcome: StageMutationOutcome } {
  const began = ctx.now().getTime();
  const candidateSet = new Set(ctx.candidateFiles);
  const missingCampaign = prep.campaign
    .map((span) => span.file)
    .filter((file) => !candidateSet.has(file) || !existsSync(join(ctx.scanRoot, file)));
  const activationPassed = missingCampaign.length === 0;
  budget.recordPhase("controls", ctx.now().getTime() - began);
  if (prep.faultControlsTriggered && missingCampaign.length > 0) {
    const missing = [...new Set(missingCampaign)].sort().join(", ");
    return {
      ok: false,
      outcome: failShardOutcome(prep, shardInfo, {
        gate: "G6",
        status: "fail",
        kind: "incomplete-report",
        reason: `G6: bounded fault controls failed: missing campaign file(s): ${missing}`,
        toolVersion: ctx.tools.stryker,
      }),
    };
  }
  return { ok: true, activationPassed };
}

async function resolveShardPlan(
  ctx: StageMutationContext,
  prep: ShardPlanPrep,
  shardSpec: MutationShardSpec,
): Promise<
  { ok: true; shardInfo: ShardBaseInfo; scope: SelectedScopeInfo } | { ok: false; outcome: StageMutationOutcome }
> {
  const slow = ctx.stage === "ci";
  const declaredScope = wholeScopeSelection(ctx).allSelectors;
  if (declaredScope.length === 0) return { ok: false, outcome: emptyWholeScopeOutcome(ctx, prep) };
  const sizeRes = ctx.readTreeBlobSizes
    ? await ctx.readTreeBlobSizes(ctx.evaluatedSha)
    : await loadTreeBlobSizes(ctx.root, ctx.evaluatedSha, { host: ctx.host, env: ctx.env });
  if (!sizeRes.ok) {
    return {
      ok: false,
      outcome: buildFailureOutcome(prep, {
        gate: "G6",
        status: "fail",
        kind: "incomplete-report",
        reason: sizeRes.reason,
        toolVersion: ctx.tools.stryker,
      }),
    };
  }
  const temporalFiles = prep.dispositions.filter((d) => d.kind === "temporal").map((d) => d.file);
  const legOrder = slow ? (ctx.shardLegOrder ?? ctx.shardLeg ?? ctx.legOrder ?? ["linux-x64"]) : undefined;
  const shardWeights = slow ? ctx.shardWeights : undefined;
  const partRes = partitionMutationCorpus({
    evaluatedSha: ctx.evaluatedSha,
    scope: declaredScope,
    blobSizes: sizeRes.sizes,
    shardCount: shardSpec.shardCount,
    temporalFiles,
    legOrder,
    shardWeights,
  });
  if (!partRes.ok) {
    return {
      ok: false,
      outcome: buildFailureOutcome(prep, {
        gate: "G6",
        status: "fail",
        kind: "policy-refusal",
        reason: partRes.reason,
        toolVersion: ctx.tools.stryker,
      }),
    };
  }
  const shard = partRes.partition.shards[shardSpec.shardIndex];
  const ownedFiles = [...shard.files];
  const ownedSet = new Set(ownedFiles);
  const notMeasured = partRes.partition.scope.filter((file) => !ownedSet.has(file));
  const scope: SelectedScopeInfo = {
    existingFiles: ownedFiles,
    existingSelectors: ownedFiles,
    newFiles: [],
    allSelectors: ownedFiles,
    broadened: false,
    broadenedReasons: [],
  };
  recordSelection(ctx, prep, scope, slow ? SLOW_CORPUS_SHARD : NIGHTLY_CORPUS_SHARD);
  let extras: { shardWeights: number[]; qualityInputsHash: string } | undefined;

  if (slow) {
    const normalized = normalizeShardWeights(shardSpec.shardCount, shardWeights);
    extras = {
      shardWeights: normalized.ok ? normalized.weights : [],
      qualityInputsHash: prep.ratchet.qualityInputsHash ?? "",
    };
  }

  return {
    ok: true,
    shardInfo: buildShardBaseInfo(partRes.partition, { shard, ownedFiles, notMeasured }, prep.criticalOutcomes, extras),
    scope,
  };
}

function shardProvisionalControls(activationPassed: boolean): MutationControls {
  return {
    discoveryPassed: activationPassed,
    activationPassed,
    attributionPassed: activationPassed,
  };
}

function shardZeroMutantsOutcome(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  shardInfo: ShardBaseInfo,
  measurement: MutationMeasurement,
  label: "nightly" | "slow",
): StageMutationOutcome {
  return failShardOutcome(
    prep,
    shardInfo,
    {
      gate: "G6",
      status: "fail",
      kind: "incomplete-report",
      reason: `G6: ${label} shard measured report discovered 0 mutants for owned files`,
      toolVersion: ctx.tools.stryker,
    },
    { counts: shardCountsFromMeasurement(measurement), mutationScore: measurement.mutationScore },
  );
}

async function confirmShardTimeouts(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  shardInfo: ShardBaseInfo,
  measurement: MutationMeasurement,
  budget: MutationBudgetTracker,
  controls: MutationControls,
  healthyControls: boolean,
): Promise<StageMutationOutcome | undefined> {
  const timeoutErr = await confirmMeasurementTimeouts(ctx, measurement, {
    snapshotDir: ctx.scanRoot,
    excludedMutations: prep.excludedMutations,
    campaign: prep.campaign,
    dispositions: prep.dispositions,
    controls,
    healthyControls,
    budget,
    strykerEnv: prep.strykerEnv,
  });
  if (!timeoutErr) return undefined;
  return failShardOutcome(prep, shardInfo, timeoutErr, {
    counts: shardCountsFromMeasurement(measurement),
    mutationScore: measurement.mutationScore,
  });
}

function shardCriticalSurvivorOutcome(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  shardInfo: ShardBaseInfo,
  measurement: MutationMeasurement,
  label: "nightly" | "slow",
): StageMutationOutcome | undefined {
  const criticalFailures = findWholeScopeCriticalFailures(measurement);
  if (criticalFailures.length === 0) return undefined;
  return failShardOutcome(
    prep,
    shardInfo,
    {
      gate: "G6",
      status: "fail",
      kind: "critical-survivor",
      reason: `G6: ${criticalFailures.length} unresolved critical or named-fault mutant(s) during ${label} shard verification`,
      toolVersion: ctx.tools.stryker,
      survivors: criticalFailures.slice(0, 20).map(summarizeMutant),
    },
    { counts: shardCountsFromMeasurement(measurement), mutationScore: measurement.mutationScore },
  );
}

async function measureShardOwnedFiles(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  shardInfo: ShardBaseInfo,
  budget: MutationBudgetTracker,
  activationPassed: boolean,
): Promise<
  { ok: true; measurement: MutationMeasurement; controls: MutationControls } | { ok: false; result: ReceiptResultInput }
> {
  const measured = await runSingleStrykerMeasurement(ctx, {
    snapshotDir: ctx.scanRoot,
    files: shardInfo.ownedFiles,
    selectors: shardInfo.ownedFiles,
    excludedMutations: prep.excludedMutations,
    campaign: prep.campaign,
    dispositions: prep.dispositions,
    controls: shardProvisionalControls(activationPassed),
    reportControls: { activationPassed },
    budget,
    phase: "candidateRun",
    allowOmittedZeroMutantFiles: true,
    strykerEnv: prep.strykerEnv,
  });
  return measured;
}

async function evaluateMeasuredShard(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  state: {
    scope: SelectedScopeInfo;
    shardInfo: ShardBaseInfo;
    budget: MutationBudgetTracker;
    activationPassed: boolean;
    measurement: MutationMeasurement;
  },
): Promise<StageMutationOutcome> {
  const { scope, shardInfo, budget, activationPassed, measurement } = state;
  if (measurement.totalMutants + measurement.excluded === 0) {
    return shardZeroMutantsOutcome(ctx, prep, shardInfo, measurement, "nightly");
  }
  const counts = shardCountsFromMeasurement(measurement);
  const controls: MutationControls = {
    discoveryPassed: true,
    activationPassed,
    attributionPassed: activationPassed,
  };
  const timeoutOutcome = await confirmShardTimeouts(
    ctx,
    prep,
    shardInfo,
    measurement,
    budget,
    controls,
    activationPassed,
  );
  if (timeoutOutcome) return timeoutOutcome;
  const criticalOutcome = shardCriticalSurvivorOutcome(ctx, prep, shardInfo, measurement, "nightly");
  if (criticalOutcome) return criticalOutcome;
  return finalizeShardOutcome(ctx, prep, budget, {
    scope,
    shardInfo,
    counts,
    score: measurement.mutationScore,
    controls,
  });
}

type PreparedShardRun =
  | {
      ok: true;
      shardInfo: ShardBaseInfo;
      scope: SelectedScopeInfo;
      budget: MutationBudgetTracker;
      activationPassed: boolean;
    }
  | { ok: false; outcome: StageMutationOutcome };

async function prepareShardRun(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  shardSpec: MutationShardSpec,
): Promise<PreparedShardRun> {
  const plan = await resolveShardPlan(ctx, prep, shardSpec);
  if (!plan.ok) return plan;
  const budget = ensureBudget(ctx, prep);
  const activation = checkShardActivation(ctx, prep, budget, plan.shardInfo);
  if (!activation.ok) return activation;
  return {
    ok: true,
    shardInfo: plan.shardInfo,
    scope: plan.scope,
    budget,
    activationPassed: activation.activationPassed,
  };
}

type ReadyShardRun = Extract<PreparedShardRun, { ok: true }>;

async function runNightlyCorpusShardLane(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  prepared: ReadyShardRun,
): Promise<StageMutationOutcome> {
  const { shardInfo, scope, budget, activationPassed } = prepared;
  if (shardInfo.ownedFiles.length === 0) {
    const controls: MutationControls = {
      discoveryPassed: true,
      activationPassed,
      attributionPassed: activationPassed,
    };
    return finalizeShardOutcome(ctx, prep, budget, {
      scope,
      shardInfo,
      counts: emptyShardCounts(),
      score: 100,
      controls,
    });
  }
  const measured = await measureShardOwnedFiles(ctx, prep, shardInfo, budget, activationPassed);
  if (!measured.ok) return failShardOutcome(prep, shardInfo, measured.result);
  return evaluateMeasuredShard(ctx, prep, {
    scope,
    shardInfo,
    budget,
    activationPassed,
    measurement: measured.measurement,
  });
}

type TighteningShardContext = {
  rangesByFile: Map<string, readonly ChangedLineRange[]>;
  newOwnedFiles: string[];
  changedOwnedFiles: string[];
};

async function prepareSlowShardTightening(
  ctx: StageMutationContext,
  shardInfo: ShardBaseInfo,
): Promise<{ ok: true; context?: TighteningShardContext } | { ok: false; result: ReceiptResultInput }> {
  const selected = await selectChangedLineScope(ctx);
  if (!selected.ok) return selected;
  const owned = new Set(shardInfo.ownedFiles);
  const changedOwnedFiles = selected.value.scope.existingFiles.filter((file) => owned.has(file));
  const newOwnedFiles = selected.value.scope.newFiles.filter((file) => owned.has(file));
  const rangesByFile = new Map<string, readonly ChangedLineRange[]>();
  for (const [file, ranges] of selected.value.rangesByFile) {
    rangesByFile.set(file, ranges);
  }
  shardInfo.changedLineChecked = true;
  shardInfo.changedOwnedFiles = changedOwnedFiles;
  shardInfo.newOwnedFiles = newOwnedFiles;
  shardInfo.changedLineBlockingSurvivors = 0;
  return { ok: true, context: { rangesByFile, newOwnedFiles, changedOwnedFiles } };
}

function changedLineBlockingMutants(
  measurement: MutationMeasurement,
  context: TighteningShardContext,
): StrykerMutantRecord[] {
  const newSet = new Set(context.newOwnedFiles);
  return measurement.mutants.filter((mutant) => {
    const ranges = context.rangesByFile.get(mutant.file);
    const selected =
      newSet.has(mutant.file) || (ranges !== undefined && mutantWithinSelection(mutant.location, ranges));
    if (!selected) return false;
    return mutant.namedFault
      ? !mutant.namedFault.intendedKill
      : mutant.status !== "Killed" && !isResolvedDisposition(mutant);
  });
}

async function runSlowPrShardLane(
  ctx: StageMutationContext,
  prep: MeasuredLanePrep,
  prepared: ReadyShardRun,
): Promise<StageMutationOutcome> {
  const { shardInfo, scope, budget, activationPassed } = prepared;
  const runtimeLeg = runtimePlatformLeg();
  if (shardInfo.leg !== runtimeLeg) {
    return failShardOutcome(prep, shardInfo, {
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      reason: `G6: shard ${shardInfo.shardIndex}/${shardInfo.shardCount} assigned leg ${shardInfo.leg} does not match runtime ${runtimeLeg}`,
      toolVersion: ctx.tools.stryker,
    });
  }
  if (shardInfo.ownedFiles.length === 0) {
    return failShardOutcome(prep, shardInfo, {
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      reason: "G6: slow shard ownedFiles cannot be empty",
      toolVersion: ctx.tools.stryker,
    });
  }
  let tightening: TighteningShardContext | undefined;
  if (prep.ratchet.tightening) {
    shardInfo.changedLineChecked = true;
    shardInfo.changedOwnedFiles = [];
    shardInfo.newOwnedFiles = [];
    shardInfo.changedLineBlockingSurvivors = 0;
    const prepared = await prepareSlowShardTightening(ctx, shardInfo);
    if (!prepared.ok) return failShardOutcome(prep, shardInfo, prepared.result);
    tightening = prepared.context;
  }
  const measured = await measureShardOwnedFiles(ctx, prep, shardInfo, budget, activationPassed);
  if (!measured.ok) return failShardOutcome(prep, shardInfo, measured.result);
  const measurement = measured.measurement;
  const counts = shardCountsFromMeasurement(measurement);
  const controls = measured.controls;
  if (!controls.discoveryPassed) {
    return shardZeroMutantsOutcome(ctx, prep, shardInfo, measurement, "slow");
  }

  const healthyControls = controls.attributionPassed;
  const timeoutOutcome = await confirmShardTimeouts(
    ctx,
    prep,
    shardInfo,
    measurement,
    budget,
    controls,
    healthyControls,
  );
  if (timeoutOutcome) return timeoutOutcome;
  let blocking: StrykerMutantRecord[] = [];
  if (tightening) {
    blocking = changedLineBlockingMutants(measurement, tightening);
    shardInfo.changedLineBlockingSurvivors = blocking.length;
  }
  const criticalOutcome = shardCriticalSurvivorOutcome(ctx, prep, shardInfo, measurement, "slow");
  if (criticalOutcome) return criticalOutcome;
  if (blocking.length > 0) {
    return failShardOutcome(
      prep,
      shardInfo,
      {
        gate: "G6",
        status: "fail",
        kind: "mutation-survivor",
        reason: `G6: ${blocking.length} unresolved changed-line/new-file mutation survivor(s) in slow shard`,
        toolVersion: ctx.tools.stryker,
        survivors: blocking.slice(0, 20).map(summarizeMutant),
      },
      { counts, mutationScore: measurement.mutationScore },
    );
  }
  return finalizeShardOutcome(ctx, prep, budget, {
    scope,
    shardInfo,
    counts,
    score: measurement.mutationScore,
    controls,
  });
}

async function runMeasuredLane(ctx: StageMutationContext, prep: MeasuredLanePrep): Promise<StageMutationOutcome> {
  if (ctx.mutationShard) {
    const prepared = await prepareShardRun(ctx, prep, ctx.mutationShard);
    if (!prepared.ok) return prepared.outcome;
    return ctx.stage === "ci"
      ? runSlowPrShardLane(ctx, prep, prepared)
      : runNightlyCorpusShardLane(ctx, prep, prepared);
  }
  if (prep.ratchet.proposed) {
    return runWholeScopeRatchetVerification(ctx, prep, {
      kind: "proposed",
      proposed: prep.ratchet.proposed,
      base: prep.ratchet.baseRatchet,
    });
  }
  if (prep.nightlySingleCorpus) {
    return runNightlyCorpusLane(ctx, prep);
  }
  if (prep.ratchet.rekey) {
    const prScope = ctx.mutationPolicy.pullRequestScope ?? ctx.mutationPolicy.scope;
    const hasChangedProduct = ctx.changedFiles.some((file) => matchesDeclaredScope(prScope, file));
    if (!hasChangedProduct) return rekeyPassOutcome(ctx, prep, prep.ratchet.rekey);
  }
  if (prep.lane !== "broad" && ctx.mutationPolicy.pullRequestSelection === "changed-hunks") {
    return runChangedLineLane(ctx, prep);
  }
  const scopePlan = buildScopeContext(ctx, prep.lane, prep.ratchet.tightening);
  const allSelectors = [...scopePlan.selectors, ...scopePlan.newFiles];
  const scope: SelectedScopeInfo = {
    existingFiles: scopePlan.existingFiles,
    existingSelectors: scopePlan.selectors,
    newFiles: scopePlan.newFiles,
    allSelectors,
    broadened: scopePlan.broadened,
    broadenedReasons: scopePlan.broadenedReasons,
  };
  recordSelection(ctx, prep, scope, riskLaneScope(prep.lane, scopePlan));
  if (allSelectors.length === 0) {
    if (prep.ratchet.tightening) return emptyWholeScopeOutcome(ctx, prep);
    if (prep.ratchet.rekey) return rekeyPassOutcome(ctx, prep, prep.ratchet.rekey);
    return {
      result: unverifiedG6Na("no risk-affected product mutation scope; critical cases executed fresh"),
      broadAudit: prep.broadAudit,
    };
  }
  const routed = await runDryRunAndRoute(ctx, prep, scope);
  if (!routed.ok) return routed.outcome;
  const params = buildMeasurementParams(
    prep,
    routed.budget,
    scope,
    routed,
    prep.lane === "broad" || prep.ratchet.tightening,
  );
  const measured = await executeAndCompareScope(ctx, params);
  if (!measured.ok) return buildFailureOutcome(prep, measured.result, { dryRunMutants: routed.dryRunMutants });
  const countErr = assertInstrumentedCount(ctx, measured, routed.dryRunMutants);
  if (countErr) return buildFailureOutcome(prep, countErr, { dryRunMutants: routed.dryRunMutants });
  let extraQuality: Record<string, unknown> | undefined;
  if (prep.ratchet.tightening) {
    const floor = (prep.ratchet.candidateRatchet as ParsedRatchetRecord).mutationScore;
    if (measured.score < floor) {
      return belowRatchetFloorOutcome(ctx, prep, { score: measured.score, floor, dryRunMutants: routed.dryRunMutants });
    }
    extraQuality = { ratchetTightening: { mutationScore: measured.score, totalMutants: measured.totalMutants } };
  }
  return finalizeBudgetOutcome(ctx, prep, routed.budget, {
    scope,
    score: measured.score,
    totalMutants: measured.totalMutants,
    dryRunMutants: routed.dryRunMutants,
    controls: routed.controls,
    extraQuality,
  });
}

function stampStrykerIdentity(
  ctx: StageMutationContext,
  result: ReceiptResultInput,
  selectionRule: string,
): ReceiptResultInput {
  const version =
    ctx.tools.stryker ??
    readStrykerInstalledPackageVersion(ctx.scanRoot, STRYKER_CORE_PACKAGE) ??
    readStrykerPackagePin(ctx.scanRoot) ??
    STRYKER_DEFAULT_VERSION;
  return {
    ...result,
    engine: STRYKER_ENGINE_NAME,
    version,
    leg: normalizePlatformLeg(ctx.leg),
    selectionRule,
  };
}

function strykerSelectionRule(ctx: StageMutationContext, lane: MutationLaneKind, wholeScopeRefresh = false): string {
  return lane !== "broad" && !wholeScopeRefresh && ctx.mutationPolicy.pullRequestSelection === "changed-hunks"
    ? STRYKER_CHANGED_LINE_RULE
    : STRYKER_WHOLE_SCOPE_RULE;
}

function checkLegacyStrykerPackagePins(
  scanRoot: string,
): { ok: true } | { ok: false; kind: "missing-tool" | "policy-refusal"; reason: string } {
  const corePin = readStrykerPackagePin(scanRoot);
  if (corePin !== undefined) {
    const installedCore = readStrykerInstalledPackageVersion(scanRoot, STRYKER_CORE_PACKAGE);
    if (installedCore !== undefined && installedCore !== corePin) {
      return {
        ok: false,
        kind: "policy-refusal",
        reason: `G6: stryker installed version ${installedCore} does not match pin ${corePin}`,
      };
    }
  }
  const runnerCheck = verifyStrykerRunnerPin(scanRoot);
  if (!runnerCheck.ok) {
    return { ok: false, kind: runnerCheck.kind, reason: `G6: ${runnerCheck.reason}` };
  }
  return { ok: true };
}

async function executeStrykerStageG6(
  ctx: StageMutationContext,
  normalizedLoad = sampleNormalizedLoad(ctx.osProbe),
): Promise<StageMutationOutcome> {
  const lane: MutationLaneKind =
    ctx.stage === "nightly" || ctx.broadAudit ? "broad" : ctx.mutationLane === "slow" ? "slow" : "normal";
  const initialSelectionRule = strykerSelectionRule(ctx, lane);
  const pinCheck = checkLegacyStrykerPackagePins(ctx.scanRoot);
  if (!pinCheck.ok) {
    return {
      result: stampStrykerIdentity(
        ctx,
        { gate: "G6", status: "fail", kind: pinCheck.kind, reason: pinCheck.reason },
        initialSelectionRule,
      ),
    };
  }
  const ratchetRes = await inspectQualityRatchet("G6", { ...ctx, toolVersion: ctx.tools.stryker });
  if (!ratchetRes.ok) return { result: stampStrykerIdentity(ctx, ratchetRes.result, initialSelectionRule) };
  const isWholeScopeRefresh = Boolean(ratchetRes.ratchet.proposed || ratchetRes.ratchet.tightening);
  const isSlowShardRun = ctx.stage === "ci" && ctx.mutationShard !== undefined;
  if (isSlowShardRun && !isWholeScopeRefresh) {
    return {
      result: stampStrykerIdentity(
        ctx,
        {
          gate: "G6",
          status: "fail",
          kind: "policy-refusal",
          reason:
            "G6: --mutation-shard on gate ci requires a whole-scope proposed baseline refresh/initialization or tightening",
        },
        initialSelectionRule,
      ),
    };
  }
  const selectionRule = strykerSelectionRule(ctx, lane, isWholeScopeRefresh);
  const shardSpec = ctx.mutationShard;
  const shardRun =
    shardSpec === undefined
      ? undefined
      : {
          spec: shardSpec,
          budget: isSlowShardRun
            ? createMutationBudgetTracker("slow", () => ctx.now().getTime(), {
                aggregateDeadlineMs: SLOW_SHARD_STRYKER_MS,
                jobCapMs: SLOW_SHARD_JOB_CAP_MS,
              })
            : createMutationBudgetTracker("broad", () => ctx.now().getTime(), {
                aggregateDeadlineMs: NIGHTLY_SHARD_STRYKER_MS,
                jobCapMs: WHOLE_SCOPE_MS,
              }),
        };
  const critBegan = ctx.now().getTime();
  const criticalRes = await executeFreshCriticalCases({
    root: ctx.scanRoot,
    cases: ctx.mutationPolicy.critical,
    host: ctx.host,
    env: ctx.env,
    declaredEnv: ctx.declaredEnv,
  });
  const critMs = ctx.now().getTime() - critBegan;
  if (!criticalRes.ok) {
    const failureResult: ReceiptResultInput = {
      gate: "G6",
      status: "fail",
      kind: criticalRes.kind,
      reason: criticalRes.reason,
    };
    if (shardRun) {
      const loadedOnFailure = loadStrykerPolicyInputs(ctx);
      if (loadedOnFailure.ok) {
        shardRun.budget.recordPhase("controls", critMs);
        const prep: ShardPlanPrep = {
          lane,
          budget: shardRun.budget,
          prePhases: { controls: 0, startup: 0, dryRun: 0 },
          startupBegan: ctx.now().getTime(),
          startupRecorded: false,
          dispositions: loadedOnFailure.dispositions,
          criticalOutcomes: [],
          ratchet: ratchetRes.ratchet,
          normalizedLoad,
        };
        const plan = await resolveShardPlan(ctx, prep, shardRun.spec);
        const outcome = plan.ok
          ? failShardOutcome(prep, plan.shardInfo, failureResult, {
              counts: emptyShardCounts(),
              mutationScore: 0,
            })
          : plan.outcome;
        const stamped = stampStrykerIdentity(ctx, outcome.result, selectionRule);
        return { ...outcome, result: prep.governing ? withScope(stamped, prep.governing) : stamped };
      }
    }
    return {
      result: stampStrykerIdentity(ctx, failureResult, selectionRule),
    };
  }
  if (shardRun) shardRun.budget.recordPhase("controls", critMs);
  const shardBudget = shardRun === undefined ? undefined : shardRun.budget;
  const budget =
    shardBudget ??
    (lane === "normal" ? undefined : createLaneBudget(lane, () => ctx.now().getTime(), isWholeScopeRefresh));
  const prePhases = { controls: shardBudget ? 0 : critMs, startup: 0, dryRun: 0 };
  const startupBegan = ctx.now().getTime();
  const faultControlsTriggered = shouldRerunFaultControls([...ctx.changedFiles], ctx.mutationPolicy.critical);
  let broadAudit: Record<string, unknown> | undefined;
  let compareBaseSha = ctx.baseSha;
  let nightlySingleCorpus = false;
  if (ctx.stage === "nightly" && shardSpec === undefined) {
    const nightlyRes = await evaluateNightlyBroad(ctx, ratchetRes.ratchet);
    if (!nightlyRes.ok) {
      return {
        result: stampStrykerIdentity(ctx, nightlyRes.result, selectionRule),
        broadAudit: nightlyRes.broadAudit,
      };
    }
    broadAudit = nightlyRes.broadAudit;
    if (nightlyRes.skip) {
      return { result: stampStrykerIdentity(ctx, nightlyRes.skip, selectionRule), broadAudit };
    }
    if (nightlyRes.compareBaseSha) {
      compareBaseSha = nightlyRes.compareBaseSha;
    } else {
      compareBaseSha = ctx.evaluatedSha;
      nightlySingleCorpus = true;
    }
  }
  const loaded = loadStrykerPolicyInputs(ctx);
  if (!loaded.ok) {
    return { result: stampStrykerIdentity(ctx, loaded.result, selectionRule), broadAudit };
  }
  const workerTmpDir = mkdtempSync(join(tmpdir(), "superman-stryker-"));
  try {
    const strykerEnv = { ...createStrykerWorkerTmpEnv(workerTmpDir), SUPERMAN_REPO_ROOT: ctx.root };
    const prep: MeasuredLanePrep = {
      ...loaded,
      lane,
      budget,
      prePhases,
      isWholeScopeRefresh,
      startupBegan,
      startupRecorded: false,
      criticalOutcomes: criticalRes.outcomes,
      faultControlsTriggered,
      compareBaseSha,
      nightlySingleCorpus,
      strykerEnv,
      ratchet: ratchetRes.ratchet,
      normalizedLoad,
      broadAudit,
    };
    const outcome = await runMeasuredLane(ctx, prep);
    const stamped = stampStrykerIdentity(ctx, outcome.result, selectionRule);
    return {
      ...outcome,
      result: prep.governing ? withScope(stamped, prep.governing) : stamped,
    };
  } finally {
    rmSync(workerTmpDir, { recursive: true });
  }
}

function resolveSeamLane(ctx: StageMutationContext): MutationEngineLane {
  if (ctx.broadAudit) return "broad";
  if (ctx.corpusLane || ctx.stage === "nightly") return "corpus";
  if (ctx.compareLane) return "compare";
  return ctx.mutationLane === "slow" ? "slow" : "normal";
}

function validateShardRequest(ctx: StageMutationContext): ReceiptResultInput | undefined {
  const hasShardParameters =
    ctx.shardLegOrder !== undefined ||
    ctx.shardLeg !== undefined ||
    ctx.legOrder !== undefined ||
    ctx.shardWeights !== undefined;
  if (ctx.mutationShard === undefined) {
    return hasShardParameters
      ? {
          gate: "G6",
          status: "fail",
          kind: "policy-refusal",
          reason: "G6: --shard-leg and --shard-weights require --mutation-shard",
        }
      : undefined;
  }
  if (ctx.stage === "nightly") {
    if (hasShardParameters) {
      return {
        gate: "G6",
        status: "fail",
        kind: "policy-refusal",
        reason: "G6: --shard-leg and --shard-weights are not permitted on gate nightly",
      };
    }
  } else if (ctx.stage === "ci") {
    if (ctx.mutationLane !== "slow") {
      return {
        gate: "G6",
        status: "fail",
        kind: "policy-refusal",
        reason: "G6: --mutation-shard on gate ci requires --mutation-lane slow",
      };
    }
  } else {
    return {
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      reason: "G6: --mutation-shard is only permitted on the nightly stage or gate ci --gate G6 --mutation-lane slow",
    };
  }
  if (!isValidMutationShardSpec(ctx.mutationShard)) {
    return {
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      reason: "G6: invalid --mutation-shard specification",
    };
  }
  if (ctx.broadAudit || ctx.releaseRevision !== undefined) {
    return {
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      reason: "G6: --mutation-shard cannot be combined with broad-audit or release-revision",
    };
  }
  return undefined;
}

function validateSlowShardEngine(ctx: StageMutationContext): ReceiptResultInput | undefined {
  const explicit = nonEmptyText(ctx.mutationEngine);
  if (explicit && explicit !== STRYKER_ENGINE_NAME) {
    return {
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      reason: `G6: --mutation-shard requires the Stryker mutation engine, not ${explicit}`,
    };
  }
  const fromEnv = nonEmptyText(ctx.env.SUPERMAN_MUTATION_ENGINE);
  if (fromEnv && fromEnv !== STRYKER_ENGINE_NAME) {
    return {
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      reason: `G6: --mutation-shard requires the Stryker mutation engine, not ${fromEnv}`,
    };
  }
  if (ctx.mutationEngines === undefined) return undefined;
  const active = ctx.mutationEngines.filter(isEngineDeclaration);
  const strykerDeclarations = active.filter((entry) => entry.tool === STRYKER_ENGINE_NAME);
  if (explicit) {
    return strykerDeclarations.length === 0
      ? {
          gate: "G6",
          status: "fail",
          kind: "policy-refusal",
          reason: "G6: --mutation-shard requires a Stryker declaration in gates.mutation.engines",
        }
      : undefined;
  }
  if (strykerDeclarations.length > 0) return undefined;
  const selected = active.length === 1 ? active[0] : undefined;
  return {
    gate: "G6",
    status: "fail",
    kind: "policy-refusal",
    reason: selected
      ? `G6: --mutation-shard requires the Stryker mutation engine, not configured ${selected.tool}`
      : "G6: --mutation-shard requires an effective Stryker mutation engine",
  };
}

export async function executeStageG6(ctx: StageMutationContext): Promise<StageMutationOutcome> {
  const normalizedLoad = sampleNormalizedLoad(ctx.osProbe);
  const residueFailures = sweepStrykerInPlaceResidue(ctx.scanRoot);
  if (residueFailures.length > 0) {
    return { result: cleanupFailureResult(ctx, residueFailures[0]) };
  }
  if (ctx.incremental && (ctx.stage === "ci" || ctx.stage === "nightly")) {
    return {
      result: {
        gate: "G6",
        status: "fail",
        kind: "policy-refusal",
        reason:
          "G6: --incremental is a local iteration passthrough; the ci and nightly stages refuse reused incremental evidence",
      },
    };
  }
  const shardValidationErr = validateShardRequest(ctx);
  if (shardValidationErr) return { result: shardValidationErr };
  const slowShard = ctx.mutationShard !== undefined && ctx.stage === "ci";
  if (slowShard) {
    const engineErr = validateSlowShardEngine(ctx);
    if (engineErr) return { result: engineErr };
  }
  if (ctx.mutationEnabled === false && ctx.mutationEngines === undefined) {
    return {
      result: {
        gate: "G6",
        status: "fail",
        kind: "policy-refusal",
        reason:
          "G6: gates.mutation.enabled is false without declared N/A engine entries; declared unmeasured requires at least one N/A engine entry",
      },
    };
  }
  if (ctx.mutationEngines !== undefined && !slowShard) {
    const dispRaw = readJsonStrict(join(ctx.scanRoot, ".superman/ci/mutation-dispositions.json"));
    if (!dispRaw.ok) {
      return { result: { gate: "G6", status: "fail", kind: "policy-refusal", reason: dispRaw.reason } };
    }
    try {
      validateReviewedDispositions(dispRaw.value, () => undefined);
    } catch (error) {
      return { result: { gate: "G6", status: "fail", kind: "policy-refusal", reason: (error as Error).message } };
    }
    const engineDispositions = validateEngineDispositions(dispRaw.value) as {
      ok: true;
      dispositions: ReturnType<typeof validateEngineDispositions> extends infer R
        ? R extends { ok: true; dispositions: infer D }
          ? D
          : never
        : never;
    };
    return executeMutationEngineSeam({
      root: ctx.root,
      scanRoot: ctx.scanRoot,
      stage: ctx.stage,
      leg: ctx.leg,
      branch: ctx.branch,
      baseSha: ctx.baseSha,
      evaluatedSha: ctx.evaluatedSha,
      lane: resolveSeamLane(ctx),
      mutationEnabled: ctx.mutationEnabled,
      mutationEngines: ctx.mutationEngines,
      mutationEngine: ctx.mutationEngine,
      adapters: ctx.mutationAdapters ?? [createCargoMutantsAdapter(), createMuexAdapter()],
      detectedLanguages: ctx.detectedLanguages,
      affectedProviders: ctx.affectedProviders,
      baseFiles: ctx.baseFiles,
      candidateFiles: ctx.candidateFiles,
      changedFiles: ctx.changedFiles,
      lockTools: ctx.lockTools ?? {},
      policyTools: ctx.tools,
      gateDeclarations: ctx.gateDeclarations,
      dispositions: engineDispositions.dispositions,
      criticalModules: ctx.mutationPolicy.critical,
      readGitBlob: ctx.readGitBlob,
      materializeBaseSnapshot: ctx.materializeBaseSnapshot,
      host: ctx.host,
      env: ctx.env,
      declaredEnv: ctx.declaredEnv,
      now: ctx.now,
      runStrykerEngine: (entry, options) =>
        executeStrykerStageG6(
          {
            ...ctx,
            mutationEngines: undefined,
            mutationPolicy: { ...ctx.mutationPolicy, scope: entry.scope, pullRequestScope: entry.scope },
            declaredStrykerOptions: options.declaredOptions,
            tools: { ...ctx.tools, stryker: options.version },
          },
          normalizedLoad,
        ),
    });
  }
  const detected = await detectRepositoryLanguages(ctx);
  const undeclared = detected.filter((lang) => lang !== "ts");
  if (undeclared.length > 0) {
    return {
      result: {
        gate: "G6",
        status: "fail",
        kind: "policy-refusal",
        reason: `G6: detected language(s) with no declared mutation engine or n/a: ${undeclared.join(", ")}`,
      },
    };
  }
  return executeStrykerStageG6(ctx, normalizedLoad);
}
