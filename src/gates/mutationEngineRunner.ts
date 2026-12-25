import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { createElixirProvider } from "../affected/elixir.ts";
import { createHaskellProvider } from "../affected/haskell.ts";
import { createPythonProvider } from "../affected/python.ts";
import { createRustProvider } from "../affected/rust.ts";
import { createTsProvider } from "../affected/ts.ts";
import type { RepoContext } from "../affected/types.ts";
import { canonicalJson } from "../canonicalJson.ts";
import type { SupermanConfig } from "../config.ts";
import { nonEmptyText } from "../core/json.ts";
import type { ExecHost } from "../exec.ts";
import { branchMatches } from "../glob.ts";
import type { ReceiptResultInput } from "../receipt.ts";
import {
  checkLegHardSecondsBudget,
  type EngineMutantRecord,
  type EnginePreRunCountResult,
  type EngineReviewedDisposition,
  type EngineRunSpec,
  type EngineSelectionPlan,
  type EvaluatedEngineOutcomes,
  evaluateEngineOutcomes,
  isEngineDeclaration,
  MUTATION_LANGUAGES,
  type MutationEngineAdapter,
  type MutationEngineConfigEntry,
  type MutationEngineDeclaration,
  type MutationEngineFailureKind,
  type MutationEngineLane,
  type MutationEngineSubResult,
  type MutationLanguage,
  type MutationNormalLane,
  normalizePlatformLeg,
  planEngineSelection,
  readDiskBytes,
  resolveEngineLegDelegation,
  resolveStageEngineLeg,
  validateEngineMutantEntry,
  validateEngineOptions,
  validateMutationEnginesConfig,
} from "./mutationEngine.ts";

export { readDiskBytes };

import { evaluateGateStatus, type GateStatusDeclaration } from "./qualityPolicy.ts";
import {
  type LegacyQualityRecord,
  lookupEngineQualityProfile,
  type ProfileLookupResult,
  type QualityProfileRecord,
  readQualityRecord,
  type VersionedQualityRecord,
  validateProfileReadBack,
} from "./qualityRecord.ts";
import {
  readStrykerInstalledVersion,
  readStrykerPin,
  STRYKER_ENGINE_DESCRIPTOR,
  STRYKER_ENGINE_NAME,
  verifyStrykerRunnerPin,
} from "./strykerEngine.ts";

const SLOW_LANE_CAP_MS = 3_000_000;
const CORPUS_OR_BROAD_CAP_MS = 3_600_000;
const REPORT_MTIME_SKEW_TOLERANCE_SEC = 1;

type StrykerDelegateOutcome = {
  result: ReceiptResultInput;
  quality?: Record<string, unknown>;
  broadAudit?: Record<string, unknown>;
};

export type MutationEngineSeamContext = {
  root: string;
  scanRoot: string;
  stage: "pre-pr" | "ci" | "nightly";
  leg: string;
  branch?: string;
  baseSha: string;
  evaluatedSha: string;
  lane: MutationEngineLane;
  mutationEngines: readonly MutationEngineConfigEntry[];
  mutationEngine?: string;
  adapters: readonly MutationEngineAdapter[];
  detectedLanguages?: readonly MutationLanguage[];
  affectedProviders?: readonly string[];
  baseFiles: readonly string[];
  candidateFiles: readonly string[];
  changedFiles: readonly string[];
  lockTools: Readonly<Record<string, string>>;
  policyTools: Readonly<Record<string, string>>;
  gateDeclarations: readonly GateStatusDeclaration[];
  dispositions: readonly EngineReviewedDisposition[];
  criticalModules?: readonly { id: string; module: string }[];
  readGitBlob: (sha: string, path: string) => Promise<string | undefined>;
  materializeBaseSnapshot?: (files: readonly string[], baseShaOverride: string) => Promise<string | undefined>;
  host?: ExecHost;
  env: Record<string, string | undefined>;
  declaredEnv?: readonly string[];
  now: () => Date;
  runStrykerEngine?: (
    entry: MutationEngineDeclaration,
    options: { declaredOptions: string[]; version: string },
  ) => Promise<StrykerDelegateOutcome>;
};

export type MutationEngineSeamOutcome = {
  result: ReceiptResultInput;
  quality?: Record<string, unknown>;
  broadAudit?: Record<string, unknown>;
};

function minimalRepoContext(ctx: MutationEngineSeamContext): RepoContext {
  const config = {
    paths: { tests: ["test/**"], testSupport: ["test/**"] },
    gates: { typecheck: ["true"], lint: ["true"], test: ["true"] },
  } as unknown as SupermanConfig;
  return {
    root: ctx.scanRoot,
    config,
    baseFiles: ctx.baseFiles,
    candidateFiles: ctx.candidateFiles,
    readBlob: ctx.readGitBlob,
    host: ctx.host,
    env: ctx.env,
  };
}

export async function detectRepositoryLanguages(
  ctx: Pick<
    MutationEngineSeamContext,
    | "scanRoot"
    | "baseFiles"
    | "candidateFiles"
    | "readGitBlob"
    | "host"
    | "env"
    | "detectedLanguages"
    | "affectedProviders"
  >,
): Promise<MutationLanguage[]> {
  const detected = new Set<MutationLanguage>();
  for (const lang of ctx.detectedLanguages ?? []) detected.add(lang);
  for (const providerId of ctx.affectedProviders ?? []) {
    if ((MUTATION_LANGUAGES as readonly string[]).includes(providerId)) detected.add(providerId as MutationLanguage);
  }
  const repo = minimalRepoContext(ctx as MutationEngineSeamContext);
  const providers = [
    createTsProvider(),
    createElixirProvider(),
    createRustProvider(),
    createPythonProvider(),
    createHaskellProvider(),
  ];
  for (const provider of providers) {
    if (await provider.detect(repo)) detected.add(provider.id as MutationLanguage);
  }
  return [...detected].sort();
}

function findNaDeclaration(
  declarations: readonly GateStatusDeclaration[],
  stage: "pre-pr" | "ci" | "nightly",
  currentLeg: string,
  engine: string | undefined,
): GateStatusDeclaration | undefined {
  return declarations.find(
    (entry) =>
      entry.gate === "G6" &&
      entry.engine === engine &&
      entry.stage === stage &&
      normalizePlatformLeg(entry.leg) === currentLeg &&
      entry.status === "n/a",
  );
}

function checkEmptySelectionDeclaration(
  engine: string,
  stage: "pre-pr" | "ci" | "nightly",
  leg: string,
  declarations: readonly GateStatusDeclaration[],
  fallbackReason: string,
): { ok: true; reason: string } | { ok: false; reason: string } {
  const currentLeg = normalizePlatformLeg(leg);
  const decl =
    findNaDeclaration(declarations, stage, currentLeg, engine) ??
    findNaDeclaration(declarations, stage, currentLeg, undefined);
  if (decl) {
    const reason = nonEmptyText(decl.reason);
    return reason
      ? { ok: true, reason }
      : { ok: false, reason: `G6: declaration for ${engine} n/a requires a non-empty reason` };
  }
  return {
    ok: false,
    reason: `G6: undeclared n/a for ${engine} (${fallbackReason}) on ${stage}/${currentLeg}`,
  };
}

function verifyFreshOwnedReportFile(
  ownedRootReal: string,
  outputPath: string,
  sentinelMtimeMs: number,
): { ok: true } | { ok: false; kind: "incomplete-report" | "stale-report"; reason: string } {
  const stat = lstatSync(outputPath, { throwIfNoEntry: false });
  if (!stat) {
    return { ok: false, kind: "incomplete-report", reason: `G6: missing mutation report at ${outputPath}` };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      kind: "stale-report",
      reason: `G6: mutation report must be a regular file inside owned output dir`,
    };
  }
  const realFile = realpathSync(outputPath);
  if (!realFile.startsWith(`${ownedRootReal}${sep}`)) {
    return { ok: false, kind: "stale-report", reason: "G6: mutation report escapes run-owned output directory" };
  }
  if (Math.floor(stat.mtimeMs / 1000) < Math.floor(sentinelMtimeMs / 1000) - REPORT_MTIME_SKEW_TOLERANCE_SEC) {
    return { ok: false, kind: "stale-report", reason: `G6: stale mutation report at ${outputPath}` };
  }
  return { ok: true };
}

type RatchetRecords = {
  base?: VersionedQualityRecord | LegacyQualityRecord;
  candidate?: VersionedQualityRecord | LegacyQualityRecord;
};

function unwrapProfile(result: ProfileLookupResult): QualityProfileRecord | undefined {
  return (result as { profile?: QualityProfileRecord }).profile;
}

async function loadVersionedRatchets(
  ctx: MutationEngineSeamContext,
): Promise<{ ok: true; records: RatchetRecords } | { ok: false; reason: string }> {
  const [baseBlob, gitCandBlob] = await Promise.all([
    ctx.readGitBlob(ctx.baseSha, "superman.ratchet.json"),
    ctx.readGitBlob(ctx.evaluatedSha, "superman.ratchet.json"),
  ]);
  const candBlob =
    gitCandBlob ??
    (ctx.candidateFiles.includes("superman.ratchet.json")
      ? readDiskBytes(ctx.scanRoot, "superman.ratchet.json")?.toString("utf8")
      : undefined);
  let base: VersionedQualityRecord | LegacyQualityRecord | undefined;
  let candidate: VersionedQualityRecord | LegacyQualityRecord | undefined;
  if (baseBlob !== undefined) {
    const parsed = readQualityRecord(baseBlob);
    if (!parsed.ok) return { ok: false, reason: `G6: invalid base superman.ratchet.json: ${parsed.errors.join("; ")}` };
    base = parsed.record;
  }
  if (candBlob !== undefined) {
    const parsed = readQualityRecord(candBlob);
    if (!parsed.ok) {
      return { ok: false, reason: `G6: invalid candidate superman.ratchet.json: ${parsed.errors.join("; ")}` };
    }
    candidate = parsed.record;
  }
  return { ok: true, records: { base, candidate } };
}

type EngineRatchetPlan = {
  profileKind: "product" | "broad";
  enforceMeasured: boolean;
  forceWholeScope: boolean;
  isTightening?: boolean;
  isRefresh?: boolean;
  baseProfile?: QualityProfileRecord;
  candProfile?: QualityProfileRecord;
};

async function validateRatchetProfileBlobs(params: {
  ctx: MutationEngineSeamContext;
  profile: QualityProfileRecord;
  role: "approved-base" | "proposed";
  expectedProfile: "product" | "broad";
  expectedEngine: string;
  label: string;
}): Promise<string | undefined> {
  const { ctx, profile, role, expectedProfile, expectedEngine, label } = params;
  const paths = new Set<string>([
    ...Object.keys(profile.files),
    ...profile.dispositions.flatMap((disp) => disp.assumptions.map((assumption) => assumption.path)),
  ]);
  const blobs = new Map<string, Buffer | undefined>();
  for (const rel of paths) {
    const sha = role === "approved-base" ? ctx.baseSha : ctx.evaluatedSha;
    const fromGit = await ctx.readGitBlob(sha, rel);
    blobs.set(
      rel,
      fromGit !== undefined
        ? Buffer.from(fromGit, "utf8")
        : role === "proposed" && ctx.candidateFiles.includes(rel)
          ? readDiskBytes(ctx.scanRoot, rel)
          : undefined,
    );
  }
  const readBack = validateProfileReadBack({
    record: profile,
    role,
    expectedProfile,
    expectedEngine,
    readFile: (rel) => blobs.get(rel),
  });
  return readBack.ok
    ? undefined
    : `G6: invalid ${role === "approved-base" ? "base" : "candidate"} profile "${label}": ${readBack.errors.join("; ")}`;
}

function validateNonSpecProfileTightening(
  label: string,
  approved: QualityProfileRecord,
  proposed: QualityProfileRecord,
  isTightened: boolean,
): string | undefined {
  if (approved.scope !== proposed.scope || approved.lane !== proposed.lane || approved.decision !== proposed.decision) {
    return `G6: profile "${label}" cannot change immutable fields without a spec-kind branch`;
  }
  if (canonicalJson(approved.dispositions) !== canonicalJson(proposed.dispositions)) {
    return `G6: profile "${label}" cannot change dispositions without a spec-kind branch`;
  }
  if (Object.keys(approved.files).some((rel) => !Object.hasOwn(proposed.files, rel))) {
    return `G6: profile "${label}" cannot drop bound files without a spec-kind branch`;
  }
  if (!isTightened) {
    return `G6: profile "${label}" non-tightening edit requires a spec-kind branch`;
  }
  return undefined;
}

async function inspectEngineRatchetPreRun(params: {
  ctx: MutationEngineSeamContext;
  engine: string;
  ratchets: RatchetRecords;
}): Promise<{ ok: true; plan: EngineRatchetPlan } | { ok: false; reason: string }> {
  const { ctx, engine, ratchets } = params;
  const profileKind: "product" | "broad" = ctx.lane === "broad" ? "broad" : "product";
  const label = `${profileKind}:${engine}`;
  const baseProfile = unwrapProfile(lookupEngineQualityProfile(ratchets.base, profileKind, engine));
  const candProfile = unwrapProfile(lookupEngineQualityProfile(ratchets.candidate, profileKind, engine));
  if (!baseProfile && !candProfile) {
    return {
      ok: true,
      plan: {
        profileKind,
        enforceMeasured: false,
        forceWholeScope: false,
      },
    };
  }
  if (baseProfile) {
    const baseErr = await validateRatchetProfileBlobs({
      ctx,
      profile: baseProfile,
      role: "approved-base",
      expectedProfile: profileKind,
      expectedEngine: engine,
      label,
    });
    if (baseErr) return { ok: false, reason: baseErr };
  }
  const profileChanged = !baseProfile || canonicalJson(baseProfile) !== canonicalJson(candProfile);
  if (candProfile && profileChanged) {
    const candErr = await validateRatchetProfileBlobs({
      ctx,
      profile: candProfile,
      role: "proposed",
      expectedProfile: profileKind,
      expectedEngine: engine,
      label,
    });
    if (candErr) return { ok: false, reason: candErr };
  }
  if (baseProfile && !candProfile) {
    return { ok: false, reason: `G6: profile "${label}" cannot be deleted once recorded` };
  }
  const specKind = branchMatches("spec/{slug}", ctx.branch ?? "");
  const candidateDoc = ratchets.candidate as VersionedQualityRecord;
  if (!baseProfile && candProfile) {
    if (!specKind) return { ok: false, reason: `G6: profile "${label}" initialization requires a spec-kind branch` };
    if (!candProfile.decision && !candidateDoc.decision) {
      return { ok: false, reason: `G6: profile "${label}" initialization requires a decision citation` };
    }
    return {
      ok: true,
      plan: { profileKind, enforceMeasured: true, forceWholeScope: true, candProfile },
    };
  }
  const approved = baseProfile as QualityProfileRecord;
  const proposed = candProfile as QualityProfileRecord;
  const isCorpusOrBroad = ctx.lane === "corpus" || ctx.lane === "broad";
  if (!profileChanged) {
    return {
      ok: true,
      plan: {
        profileKind,
        enforceMeasured: isCorpusOrBroad,
        forceWholeScope: false,
        isRefresh: false,
        baseProfile: approved,
        candProfile: proposed,
      },
    };
  }
  const isRefresh = proposed.qualityInputsHash !== approved.qualityInputsHash;
  if (isRefresh) {
    if (!specKind) {
      return { ok: false, reason: `G6: profile "${label}" baseline refresh requires a spec-kind branch` };
    }
    if (!proposed.decision && !candidateDoc.decision) {
      return { ok: false, reason: `G6: profile "${label}" baseline refresh requires a decision citation` };
    }
    return {
      ok: true,
      plan: {
        profileKind,
        enforceMeasured: true,
        forceWholeScope: true,
        isRefresh: true,
        baseProfile: approved,
        candProfile: proposed,
      },
    };
  }
  const loweredCounts =
    proposed.counts.Killed * approved.counts.totalMutants < approved.counts.Killed * proposed.counts.totalMutants;
  if (loweredCounts) {
    return {
      ok: false,
      reason: `G6: profile "${label}" cannot lower baseline from ${approved.mutationScore}% to ${proposed.mutationScore}% without a spec-kind refresh on changed inputs`,
    };
  }
  const isTightened =
    proposed.counts.Killed * approved.counts.totalMutants > approved.counts.Killed * proposed.counts.totalMutants;
  if (specKind) {
    if (!proposed.decision && !candidateDoc.decision) {
      return { ok: false, reason: `G6: profile "${label}" update requires a decision citation` };
    }
  } else {
    const nonSpecErr = validateNonSpecProfileTightening(label, approved, proposed, isTightened);
    if (nonSpecErr) return { ok: false, reason: nonSpecErr };
  }
  return {
    ok: true,
    plan: {
      profileKind,
      enforceMeasured: true,
      forceWholeScope: true,
      isTightening: !specKind,
      isRefresh: false,
      baseProfile: approved,
      candProfile: proposed,
    },
  };
}

function checkEngineRatchetProfile(params: {
  engine: string;
  killed: number;
  denominator: number;
  score: number;
  plan: EngineRatchetPlan;
}): string | undefined {
  const { engine, killed, denominator, score, plan } = params;
  if (!plan.enforceMeasured) return undefined;
  const label = `${plan.profileKind}:${engine}`;
  const { baseProfile, candProfile, isRefresh } = plan;
  const proposed = candProfile as QualityProfileRecord;
  if (!baseProfile || isRefresh) {
    if (Math.round(Math.abs(proposed.mutationScore - score) * 100) > 1) {
      return `G6: profile "${label}" recorded mutationScore ${proposed.mutationScore} does not match measured ${score.toFixed(2)}`;
    }
    return undefined;
  }
  if (killed * baseProfile.counts.totalMutants < baseProfile.counts.Killed * denominator) {
    return `G6: profile "${label}" regressed: measured ${killed}/${denominator} (${score.toFixed(2)}%) below floor ${baseProfile.counts.Killed}/${baseProfile.counts.totalMutants} (${baseProfile.mutationScore}%)`;
  }
  if (killed * proposed.counts.totalMutants < proposed.counts.Killed * denominator) {
    return `G6: profile "${label}" measured ${killed}/${denominator} (${score.toFixed(2)}%) below tightened candidate ${proposed.counts.Killed}/${proposed.counts.totalMutants} (${proposed.mutationScore}%)`;
  }
  return undefined;
}

function defaultEngineRuns(selection: EngineSelectionPlan, lane: MutationEngineLane): EngineRunSpec[] {
  if (lane === "corpus" || lane === "broad") {
    return selection.wholeFiles.length > 0
      ? [{ id: "whole-scope", mode: "whole-scope", files: selection.wholeFiles }]
      : [];
  }
  const runs: EngineRunSpec[] = [];
  if (lane === "compare") {
    if (selection.wholeFiles.length > 0) {
      runs.push(
        { id: "base-whole-files", mode: "whole-files", revision: "base", files: selection.wholeFiles },
        { id: "candidate-whole-files", mode: "whole-files", revision: "candidate", files: selection.wholeFiles },
      );
    }
  } else if (selection.changedLineFiles.length > 0) {
    runs.push({ id: "changed-lines", mode: "changed-lines", files: selection.changedLineFiles });
  }
  if (selection.measuredNewFiles.length > 0) {
    runs.push({ id: "new-files", mode: "new-files", files: selection.measuredNewFiles });
  }
  return runs;
}

function laneTimeoutMs(lane: MutationEngineLane, normalLane: MutationNormalLane | undefined): number {
  if (lane === "normal") return (normalLane as MutationNormalLane).hardSeconds * 1000;
  if (lane === "slow") return SLOW_LANE_CAP_MS;
  return CORPUS_OR_BROAD_CAP_MS;
}

function remainingLaneMs(ctx: MutationEngineSeamContext, laneStartedMs: number, timeoutMs: number): number {
  return timeoutMs - Math.max(0, ctx.now().getTime() - laneStartedMs);
}

function deadlineFailureReason(
  tool: string,
  lane: MutationEngineLane,
  normalLane: MutationNormalLane | undefined,
): string {
  return lane === "normal"
    ? `G6: ${tool} reached normalLane hardSeconds deadline (${(normalLane as MutationNormalLane).hardSeconds}s)`
    : `G6: ${tool} reached ${lane} lane deadline`;
}

function deadlineExceededFailure(
  entry: MutationEngineDeclaration,
  lane: MutationEngineLane,
): { ok: false; kind: "deadline-exceeded"; reason: string } {
  return {
    ok: false,
    kind: "deadline-exceeded",
    reason: deadlineFailureReason(entry.tool, lane, entry.normalLane),
  };
}

function validateOnlyEquivalentsRun(params: {
  ctx: MutationEngineSeamContext;
  adapter: MutationEngineAdapter;
  run: EngineRunSpec;
  countRes: Extract<EnginePreRunCountResult, { ok: true; mode: "only-equivalents" }>;
  countDirReal: string;
  baseSnap?: string;
  sentinelMtimeMs: number;
}): { ok: true; mutants: EngineMutantRecord[] } | { ok: false; kind: MutationEngineFailureKind; reason: string } {
  const { ctx, adapter, run, countRes, countDirReal, baseSnap, sentinelMtimeMs } = params;
  if (!Number.isSafeInteger(countRes.expectedCount) || countRes.expectedCount < 1) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: `G6: ${adapter.name} only-equivalents count must report expectedCount >= 1`,
    };
  }
  if (countRes.equivalentCount !== countRes.expectedCount) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: `G6: ${adapter.name} only-equivalents equivalentCount ${countRes.equivalentCount} does not match expectedCount ${countRes.expectedCount}`,
    };
  }
  const fileCheck = verifyFreshOwnedReportFile(countDirReal, countRes.outputPath, sentinelMtimeMs);
  if (!fileCheck.ok) return fileCheck;
  const runCwd = runRootDir(ctx, run, baseSnap);
  const parsed = adapter.parseReport({
    outputPath: countRes.outputPath,
    cwd: runCwd,
    run,
    mode: "only-equivalents",
  });
  if (!parsed.ok) return parsed;
  const expectedSha = run.revision === "base" ? ctx.baseSha : ctx.evaluatedSha;
  if (parsed.stale || (parsed.evaluatedSha !== undefined && parsed.evaluatedSha !== expectedSha)) {
    return { ok: false, kind: "stale-report", reason: `G6: stale only-equivalents report for ${adapter.name}` };
  }
  if (parsed.partial) {
    return { ok: false, kind: "incomplete-report", reason: `G6: partial only-equivalents report for ${adapter.name}` };
  }
  if (parsed.mutants.length !== countRes.expectedCount) {
    return {
      ok: false,
      kind: "incomplete-report",
      reason: `G6: ${adapter.name} only-equivalents report holds ${parsed.mutants.length} entries, expected ${countRes.expectedCount}`,
    };
  }
  const readBytes = (rel: string) => readDiskBytes(runCwd, rel);
  for (const mutant of parsed.mutants) {
    const cls = Object.hasOwn(adapter.outcomeTable, mutant.rawOutcome)
      ? adapter.outcomeTable[mutant.rawOutcome]
      : undefined;
    if (cls !== "equivalent") {
      return {
        ok: false,
        kind: "incomplete-report",
        reason: `G6: ${adapter.name} only-equivalents report contained non-equivalent outcome "${mutant.rawOutcome}"`,
      };
    }
    const entryCheck = validateEngineMutantEntry(mutant, readBytes);
    if (!entryCheck.ok) {
      return {
        ok: false,
        kind: "incomplete-report",
        reason: `G6: ${adapter.name} only-equivalents report contained ${entryCheck.reason}`,
      };
    }
  }
  return { ok: true, mutants: parsed.mutants };
}

type EngineSubMeta = {
  version?: string;
  leg: string;
  selectionRule: string;
  notMeasured?: string[];
  omissions?: string[];
};

function phaseMeta(version: string, leg: string, selection: EngineSelectionPlan, omissions: string[]): EngineSubMeta {
  return {
    version,
    leg,
    selectionRule: selection.selectionRule,
    notMeasured: selection.notMeasured,
    omissions,
  };
}

function buildEngineFailureSubResult(
  entry: MutationEngineDeclaration,
  meta: EngineSubMeta,
  kind: MutationEngineFailureKind,
  reason: string,
  extra?: Partial<MutationEngineSubResult>,
): MutationEngineSubResult {
  return {
    language: entry.language,
    engine: entry.tool,
    ...(meta.version !== undefined ? { version: meta.version } : {}),
    leg: meta.leg,
    status: "fail",
    kind,
    reason,
    selectionRule: meta.selectionRule,
    ...(meta.notMeasured?.length ? { notMeasured: meta.notMeasured } : {}),
    ...(meta.omissions?.length ? { omissions: meta.omissions } : {}),
    ...extra,
  };
}

function ratchetEmptySelectionFailure(
  entry: MutationEngineDeclaration,
  meta: EngineSubMeta,
  ratchetPlan: EngineRatchetPlan,
  rawCounts?: Record<string, number>,
): MutationEngineSubResult {
  return buildEngineFailureSubResult(
    entry,
    meta,
    "policy-refusal",
    `G6: ${entry.tool} empty selection cannot verify ratchet profile "${ratchetPlan.profileKind}:${entry.tool}"`,
    rawCounts ? { rawCounts } : undefined,
  );
}

function buildEmptySelectionSubResult(params: {
  ctx: MutationEngineSeamContext;
  entry: MutationEngineDeclaration;
  version: string;
  leg: string;
  selection: EngineSelectionPlan;
  omissions: string[];
  rawCounts?: Record<string, number>;
  fallbackReason: string;
  allowSlowLaneNa?: boolean;
}): MutationEngineSubResult {
  const { ctx, entry, version, leg, selection, omissions, rawCounts, fallbackReason, allowSlowLaneNa } = params;
  const baseMeta = {
    language: entry.language,
    engine: entry.tool,
    version,
    leg,
    selectionRule: selection.selectionRule,
    ...(selection.notMeasured.length > 0 ? { notMeasured: selection.notMeasured } : {}),
    ...(omissions.length > 0 ? { omissions } : {}),
    ...(rawCounts ? { rawCounts } : {}),
  };
  if (allowSlowLaneNa) {
    return {
      ...baseMeta,
      status: "n/a",
      reason: `g6-slow (${entry.tool}): ${fallbackReason}`,
    };
  }
  const decl = checkEmptySelectionDeclaration(entry.tool, ctx.stage, leg, ctx.gateDeclarations, fallbackReason);
  if (!decl.ok) {
    return { ...baseMeta, status: "fail", kind: "policy-refusal", reason: decl.reason };
  }
  return { ...baseMeta, status: "n/a", reason: decl.reason };
}

type PlannedMeasuredRun = {
  run: EngineRunSpec;
  expectedCount: number;
};

type CollectedOnlyEquivalentRun = {
  run: EngineRunSpec;
  countRes: Extract<EnginePreRunCountResult, { ok: true; mode: "only-equivalents" }>;
  countDirReal: string;
};

function adapterReportPath(adapter: MutationEngineAdapter, dir: string): string {
  return join(dir, adapter.reportRelativePath ?? "report.json");
}

function runRootDir(ctx: MutationEngineSeamContext, run: EngineRunSpec, baseSnap?: string): string {
  return run.revision === "base" ? (baseSnap as string) : ctx.scanRoot;
}

async function prepareAndBuildArgv(params: {
  ctx: MutationEngineSeamContext;
  adapter: MutationEngineAdapter;
  mode: "count" | "measure";
  run: EngineRunSpec;
  runCwd: string;
  runDir: string;
  outputPath: string;
  selection: EngineSelectionPlan;
  lane: MutationEngineLane;
  declaredOptions: readonly string[];
  timeoutMs: number;
}): Promise<
  { ok: true; cwd: string; argv: string[] } | { ok: false; kind: MutationEngineFailureKind; reason: string }
> {
  const { ctx, adapter, mode, run, runCwd, runDir, outputPath, selection, lane, declaredOptions, timeoutMs } = params;
  let execCwd = runCwd;
  if (adapter.prepareRun) {
    const prep = await adapter.prepareRun({
      mode,
      run,
      root: ctx.root,
      cwd: runCwd,
      runDir,
      outputPath,
      selection,
      lane,
      baseSha: ctx.baseSha,
      evaluatedSha: ctx.evaluatedSha,
      env: ctx.env,
      host: ctx.host,
      timeoutMs,
    });
    if (!prep.ok) return prep;
    execCwd = prep.cwd;
  }
  const requiredFlags = adapter.buildRequiredFlags({
    mode,
    run,
    outputPath,
    outputDir: runDir,
    cwd: execCwd,
    selection,
    lane,
    baseSha: ctx.baseSha,
  });
  return { ok: true, cwd: execCwd, argv: [...declaredOptions, ...requiredFlags] };
}

async function collectPreRunCounts(params: {
  ctx: MutationEngineSeamContext;
  entry: MutationEngineDeclaration;
  adapter: MutationEngineAdapter;
  lane: MutationEngineLane;
  deadlineLane: MutationEngineLane;
  selection: EngineSelectionPlan;
  runs: readonly EngineRunSpec[];
  phaseIndex: number;
  declaredOptions: readonly string[];
  ownedRoot: string;
  baseSnap?: string;
  laneStartedMs: number;
  timeoutMs: number;
}): Promise<
  | {
      ok: true;
      measuredRuns: PlannedMeasuredRun[];
      onlyEquivalentRuns: CollectedOnlyEquivalentRun[];
      totalBudgetCount: number;
      emptyReason?: string;
    }
  | { ok: false; kind: MutationEngineFailureKind; reason: string }
> {
  const {
    ctx,
    entry,
    adapter,
    lane,
    deadlineLane,
    selection,
    runs,
    phaseIndex,
    declaredOptions,
    ownedRoot,
    baseSnap,
    laneStartedMs,
    timeoutMs,
  } = params;
  const measuredRuns: PlannedMeasuredRun[] = [];
  const onlyEquivalentRuns: CollectedOnlyEquivalentRun[] = [];
  let totalBudgetCount = 0;
  let emptyReason: string | undefined;
  for (const run of runs) {
    const remainingMs = remainingLaneMs(ctx, laneStartedMs, timeoutMs);
    if (remainingMs <= 0) return deadlineExceededFailure(entry, deadlineLane);
    const countDir = join(ownedRoot, `${phaseIndex}-${run.id}-count`);
    mkdirSync(countDir);
    const countDirReal = realpathSync(countDir);
    const countOutputPath = adapterReportPath(adapter, countDir);
    const runCwd = runRootDir(ctx, run, baseSnap);
    const prepared = await prepareAndBuildArgv({
      ctx,
      adapter,
      mode: "count",
      run,
      runCwd,
      runDir: countDir,
      outputPath: countOutputPath,
      selection,
      lane,
      declaredOptions,
      timeoutMs: remainingMs,
    });
    if (!prepared.ok) return prepared;
    const countRes = await adapter.runPreRunCount({
      cwd: prepared.cwd,
      env: ctx.env,
      declaredEnv: ctx.declaredEnv,
      host: ctx.host,
      run,
      argv: prepared.argv,
      outputPath: countOutputPath,
      timeoutMs: remainingMs,
    });
    if (!countRes.ok) return countRes;
    if (countRes.mode === "empty") {
      emptyReason = countRes.reason;
      continue;
    }
    if (countRes.mode === "only-equivalents") {
      onlyEquivalentRuns.push({ run, countRes, countDirReal });
      continue;
    }
    if (
      !Number.isSafeInteger(countRes.expectedCount) ||
      countRes.expectedCount < 1 ||
      !Number.isSafeInteger(countRes.testableCount) ||
      countRes.testableCount < 1 ||
      !Number.isSafeInteger(countRes.budgetCount) ||
      countRes.budgetCount < 1
    ) {
      return {
        ok: false,
        kind: "incomplete-report",
        reason: `G6: ${adapter.name} measured pre-run count must report expectedCount >= 1, testableCount >= 1, and budgetCount >= 1`,
      };
    }
    totalBudgetCount += countRes.budgetCount;
    measuredRuns.push({ run, expectedCount: countRes.expectedCount });
  }
  if (remainingLaneMs(ctx, laneStartedMs, timeoutMs) <= 0) return deadlineExceededFailure(entry, deadlineLane);
  return { ok: true, measuredRuns, onlyEquivalentRuns, totalBudgetCount, emptyReason };
}

type MeasuredRunOutput = {
  run: EngineRunSpec;
  mutants: EngineMutantRecord[];
};

async function executeMeasuredRuns(params: {
  ctx: MutationEngineSeamContext;
  entry: MutationEngineDeclaration;
  adapter: MutationEngineAdapter;
  lane: MutationEngineLane;
  deadlineLane: MutationEngineLane;
  selection: EngineSelectionPlan;
  measuredRuns: readonly PlannedMeasuredRun[];
  phaseIndex: number;
  declaredOptions: readonly string[];
  ownedRoot: string;
  baseSnap?: string;
  sentinelMtimeMs: number;
  laneStartedMs: number;
  timeoutMs: number;
}): Promise<
  | { ok: true; mutants: EngineMutantRecord[]; perRun: MeasuredRunOutput[] }
  | { ok: false; kind: MutationEngineFailureKind; reason: string }
> {
  const {
    ctx,
    entry,
    adapter,
    lane,
    deadlineLane,
    selection,
    measuredRuns,
    phaseIndex,
    declaredOptions,
    ownedRoot,
    baseSnap,
    sentinelMtimeMs,
    laneStartedMs,
    timeoutMs,
  } = params;
  const mutants: EngineMutantRecord[] = [];
  const perRun: MeasuredRunOutput[] = [];
  for (const planned of measuredRuns) {
    const remainingMs = remainingLaneMs(ctx, laneStartedMs, timeoutMs);
    if (remainingMs <= 0) return deadlineExceededFailure(entry, deadlineLane);
    const measureDir = join(ownedRoot, `${phaseIndex}-${planned.run.id}-measure`);
    mkdirSync(measureDir);
    const measureDirReal = realpathSync(measureDir);
    const measureOutputPath = adapterReportPath(adapter, measureDir);
    const runCwd = runRootDir(ctx, planned.run, baseSnap);
    const prepared = await prepareAndBuildArgv({
      ctx,
      adapter,
      mode: "measure",
      run: planned.run,
      runCwd,
      runDir: measureDir,
      outputPath: measureOutputPath,
      selection,
      lane,
      declaredOptions,
      timeoutMs: remainingMs,
    });
    if (!prepared.ok) return prepared;
    const runRes = await adapter.runMeasured({
      cwd: prepared.cwd,
      env: ctx.env,
      declaredEnv: ctx.declaredEnv,
      host: ctx.host,
      run: planned.run,
      argv: prepared.argv,
      outputPath: measureOutputPath,
      timeoutMs: remainingMs,
    });
    if (!runRes.ok) return runRes;
    if (remainingLaneMs(ctx, laneStartedMs, timeoutMs) <= 0) return deadlineExceededFailure(entry, deadlineLane);
    const fileCheck = verifyFreshOwnedReportFile(measureDirReal, measureOutputPath, sentinelMtimeMs);
    if (!fileCheck.ok) return fileCheck;
    const parsed = adapter.parseReport({
      outputPath: measureOutputPath,
      cwd: runCwd,
      run: planned.run,
      mode: "measured",
    });
    if (!parsed.ok) return parsed;
    const expectedSha = planned.run.revision === "base" ? ctx.baseSha : ctx.evaluatedSha;
    if (parsed.stale || (parsed.evaluatedSha !== undefined && parsed.evaluatedSha !== expectedSha)) {
      return { ok: false, kind: "stale-report", reason: `G6: stale mutation report for ${adapter.name}` };
    }
    if (!parsed.controlPassed) {
      return { ok: false, kind: "incomplete-report", reason: `G6: unmutated control failed for ${adapter.name}` };
    }
    if (parsed.partial) {
      return { ok: false, kind: "incomplete-report", reason: `G6: partial mutation report for ${adapter.name}` };
    }
    if (parsed.mutants.length !== planned.expectedCount) {
      return {
        ok: false,
        kind: "incomplete-report",
        reason: `G6: ${adapter.name} report holds ${parsed.mutants.length} results, expected pre-run count ${planned.expectedCount}`,
      };
    }
    mutants.push(...parsed.mutants);
    perRun.push({ run: planned.run, mutants: parsed.mutants });
  }
  return { ok: true, mutants, perRun };
}

function evaluatePhaseOutcomes(params: {
  ctx: MutationEngineSeamContext;
  entry: MutationEngineDeclaration;
  adapter: MutationEngineAdapter;
  lane: MutationEngineLane;
  version: string;
  mutants: readonly EngineMutantRecord[];
  scanRoot?: string;
}): EvaluatedEngineOutcomes {
  const { ctx, entry, adapter, lane, version, mutants } = params;
  const root = params.scanRoot ?? ctx.scanRoot;
  const criticalModules = ctx.criticalModules;
  const taggedMutants = criticalModules?.length
    ? mutants.map((mutant) => {
        const matched = criticalModules.find((item) => item.module === mutant.file);
        return matched ? { ...mutant, critical: matched.id } : mutant;
      })
    : mutants;
  return evaluateEngineOutcomes({
    engine: entry.tool,
    version,
    lane,
    outcomeTable: adapter.outcomeTable,
    mutants: taggedMutants,
    dispositions: ctx.dispositions,
    readFileBytes: (rel) => readDiskBytes(root, rel),
  });
}

function evaluateComparePhase(params: {
  ctx: MutationEngineSeamContext;
  entry: MutationEngineDeclaration;
  adapter: MutationEngineAdapter;
  version: string;
  currentLeg: string;
  selection: EngineSelectionPlan;
  omissions: string[];
  perRun: readonly MeasuredRunOutput[];
  baseSnap?: string;
  ratchetPlan: EngineRatchetPlan;
}): MutationEngineSubResult {
  const { ctx, entry, adapter, version, currentLeg, selection, omissions, perRun, baseSnap, ratchetPlan } = params;
  const meta = phaseMeta(version, currentLeg, selection, omissions);
  const baseMutants = perRun.filter((r) => r.run.revision === "base").flatMap((r) => r.mutants);
  const candWholeMutants = perRun
    .filter((r) => r.run.mode === "whole-files" && r.run.revision !== "base")
    .flatMap((r) => r.mutants);
  const newFileMutants = perRun.filter((r) => r.run.mode === "new-files").flatMap((r) => r.mutants);
  const baseEval = evaluatePhaseOutcomes({
    ctx: { ...ctx, criticalModules: undefined },
    entry,
    adapter,
    lane: "compare",
    version,
    mutants: baseMutants,
    scanRoot: baseSnap,
  });
  if (!baseEval.ok) return buildEngineFailureSubResult(entry, meta, baseEval.kind, baseEval.reason);
  if (baseEval.blocking.length > 0) {
    return blockingMutantsSubResult(entry, meta, baseEval, "base blocking mutant(s)");
  }
  const candEval = evaluatePhaseOutcomes({
    ctx,
    entry,
    adapter,
    lane: "compare",
    version,
    mutants: candWholeMutants,
  });
  if (!candEval.ok) return buildEngineFailureSubResult(entry, meta, candEval.kind, candEval.reason);
  if (candEval.blocking.length > 0) {
    return blockingMutantsSubResult(entry, meta, candEval, "blocking mutant(s)");
  }
  if (!baseEval.emptySelection) {
    if (candEval.emptySelection) {
      return buildEngineFailureSubResult(
        entry,
        meta,
        "policy-refusal",
        `G6: ${entry.tool} candidate produced zero denominator mutants against non-empty base`,
      );
    }
    if (candEval.counts.killed * baseEval.denominator < baseEval.counts.killed * candEval.denominator) {
      return buildEngineFailureSubResult(
        entry,
        meta,
        "policy-refusal",
        `G6: ${entry.tool} regressed against base (${(candEval.score as number).toFixed(2)}% < ${(baseEval.score as number).toFixed(2)}%)`,
        {
          score: candEval.score,
          denominator: candEval.denominator,
          killed: candEval.counts.killed,
          rawCounts: candEval.rawCounts,
        },
      );
    }
  }
  const newEval = evaluatePhaseOutcomes({
    ctx,
    entry,
    adapter,
    lane: "normal",
    version,
    mutants: newFileMutants,
  });
  if (!newEval.ok) return buildEngineFailureSubResult(entry, meta, newEval.kind, newEval.reason);
  if (newEval.blocking.length > 0) {
    return blockingMutantsSubResult(entry, meta, newEval, "new-file blocking mutant(s)");
  }
  return evaluateCollectedMutants({
    ctx,
    entry,
    adapter,
    lane: "compare",
    version,
    currentLeg,
    selection,
    omissions,
    mutants: [...candWholeMutants, ...newFileMutants],
    ratchetPlan,
  });
}

function blockingMutantsSubResult(
  entry: MutationEngineDeclaration,
  meta: EngineSubMeta,
  evaluated: {
    score?: number;
    denominator: number;
    counts: { killed: number };
    rawCounts: Record<string, number>;
    blocking: { critical?: string }[];
  },
  label: string,
): MutationEngineSubResult {
  const hasCritical = evaluated.blocking.some((item) => item.critical !== undefined);
  return buildEngineFailureSubResult(
    entry,
    meta,
    hasCritical ? "critical-survivor" : "mutation-survivor",
    `G6: ${entry.tool} has ${evaluated.blocking.length} unresolved ${label}`,
    {
      score: evaluated.score,
      denominator: evaluated.denominator,
      killed: evaluated.counts.killed,
      rawCounts: evaluated.rawCounts,
      survivors: evaluated.blocking.slice(0, 20),
    },
  );
}

function evaluateCollectedMutants(params: {
  ctx: MutationEngineSeamContext;
  entry: MutationEngineDeclaration;
  adapter: MutationEngineAdapter;
  lane: MutationEngineLane;
  version: string;
  currentLeg: string;
  selection: EngineSelectionPlan;
  omissions: string[];
  mutants: readonly EngineMutantRecord[];
  ratchetPlan: EngineRatchetPlan;
}): MutationEngineSubResult {
  const { ctx, entry, adapter, lane, version, currentLeg, selection, omissions, mutants, ratchetPlan } = params;
  const meta = phaseMeta(version, currentLeg, selection, omissions);
  const evaluated = evaluatePhaseOutcomes({ ctx, entry, adapter, lane, version, mutants });
  if (!evaluated.ok) {
    return buildEngineFailureSubResult(entry, meta, evaluated.kind, evaluated.reason);
  }
  if (evaluated.emptySelection) {
    if (ratchetPlan.enforceMeasured) {
      return ratchetEmptySelectionFailure(entry, meta, ratchetPlan, evaluated.rawCounts);
    }
    return buildEmptySelectionSubResult({
      ctx,
      entry,
      version,
      leg: currentLeg,
      selection,
      omissions,
      rawCounts: evaluated.rawCounts,
      fallbackReason: "selection produced zero denominator mutants",
    });
  }
  if (evaluated.blocking.length > 0) {
    return blockingMutantsSubResult(entry, meta, evaluated, "blocking mutant(s)");
  }
  const ratchetErr = checkEngineRatchetProfile({
    engine: entry.tool,
    killed: evaluated.counts.killed,
    denominator: evaluated.denominator,
    score: evaluated.score as number,
    plan: ratchetPlan,
  });
  if (ratchetErr) {
    return buildEngineFailureSubResult(entry, meta, "policy-refusal", ratchetErr, {
      score: evaluated.score,
      denominator: evaluated.denominator,
      killed: evaluated.counts.killed,
      rawCounts: evaluated.rawCounts,
    });
  }
  return {
    language: entry.language,
    engine: entry.tool,
    version,
    leg: currentLeg,
    status: "pass",
    selectionRule: selection.selectionRule,
    score: evaluated.score,
    denominator: evaluated.denominator,
    killed: evaluated.counts.killed,
    rawCounts: evaluated.rawCounts,
    ...(selection.notMeasured.length > 0 ? { notMeasured: selection.notMeasured } : {}),
    ...(omissions.length > 0 ? { omissions } : {}),
  };
}

function validateCollectedOnlyEquivalentRuns(params: {
  ctx: MutationEngineSeamContext;
  entry: MutationEngineDeclaration;
  adapter: MutationEngineAdapter;
  lane: MutationEngineLane;
  version: string;
  meta: EngineSubMeta;
  onlyEquivalentRuns: readonly CollectedOnlyEquivalentRun[];
  baseSnap?: string;
  sentinelMtimeMs: number;
}):
  | { ok: true; mutants: EngineMutantRecord[]; perRun: MeasuredRunOutput[] }
  | { ok: false; sub: MutationEngineSubResult } {
  const { ctx, entry, adapter, lane, version, meta, onlyEquivalentRuns, baseSnap, sentinelMtimeMs } = params;
  const mutants: EngineMutantRecord[] = [];
  const perRun: MeasuredRunOutput[] = [];
  for (const item of onlyEquivalentRuns) {
    const checked = validateOnlyEquivalentsRun({
      ctx,
      adapter,
      run: item.run,
      countRes: item.countRes,
      countDirReal: item.countDirReal,
      baseSnap,
      sentinelMtimeMs,
    });
    if (!checked.ok) {
      return { ok: false, sub: buildEngineFailureSubResult(entry, meta, checked.kind, checked.reason) };
    }
    mutants.push(...checked.mutants);
    perRun.push({ run: item.run, mutants: checked.mutants });
  }
  const siblingCheck = evaluatePhaseOutcomes({
    ctx,
    entry,
    adapter,
    lane,
    version,
    mutants: perRun.filter((item) => item.run.revision !== "base").flatMap((item) => item.mutants),
  }) as Extract<EvaluatedEngineOutcomes, { ok: true }>;
  if (siblingCheck.blocking.length > 0) {
    return { ok: false, sub: blockingMutantsSubResult(entry, meta, siblingCheck, "only-equivalent mutant(s)") };
  }
  return { ok: true, mutants, perRun };
}

type EnginePhasePlan = {
  lane: MutationEngineLane;
  selection: EngineSelectionPlan;
  runs: EngineRunSpec[];
};

type PhasePreRun = {
  phase: EnginePhasePlan;
  meta: EngineSubMeta;
  measuredRuns: PlannedMeasuredRun[];
  onlyEquivalentRuns: CollectedOnlyEquivalentRun[];
  emptyReason?: string;
};

function planEnginePhase(params: {
  ctx: MutationEngineSeamContext;
  entry: MutationEngineDeclaration;
  adapter: MutationEngineAdapter;
  lane: MutationEngineLane;
}): EnginePhasePlan {
  const { ctx, entry, adapter, lane } = params;
  const selection = planEngineSelection({
    selectionRule: adapter.selectionRule,
    scope: entry.scope,
    baseFiles: ctx.baseFiles,
    candidateFiles: ctx.candidateFiles,
    changedFiles: ctx.changedFiles,
    lane,
    measureNewSource: adapter.measureNewSource !== false,
  });
  const runs = adapter.planRuns
    ? adapter.planRuns(selection, lane, {
        scanRoot: ctx.scanRoot,
        candidateFiles: ctx.candidateFiles,
        baseFiles: ctx.baseFiles,
      })
    : defaultEngineRuns(selection, lane);
  return { lane, selection, runs };
}

function findPlanError(
  runs: readonly EngineRunSpec[],
): { kind: MutationEngineFailureKind; reason: string } | undefined {
  for (const run of runs) {
    if (run.planError) return run.planError;
  }
  return undefined;
}

async function runAdapterEngine(params: {
  ctx: MutationEngineSeamContext;
  entry: MutationEngineDeclaration;
  adapter: MutationEngineAdapter;
  version: string;
  declaredOptions: string[];
  omissions: string[];
  currentLeg: string;
  ratchets: RatchetRecords;
}): Promise<MutationEngineSubResult> {
  const { ctx, entry, adapter, version, declaredOptions, omissions, currentLeg, ratchets } = params;
  const ratchetPre = await inspectEngineRatchetPreRun({ ctx, engine: entry.tool, ratchets });
  if (!ratchetPre.ok) {
    return buildEngineFailureSubResult(
      entry,
      { version, leg: currentLeg, selectionRule: adapter.selectionRule, omissions },
      "policy-refusal",
      ratchetPre.reason,
    );
  }
  const ratchetPlan = ratchetPre.plan;
  const effectiveLane: MutationEngineLane = ratchetPlan.forceWholeScope && ctx.lane !== "broad" ? "corpus" : ctx.lane;
  const deadlineLane: MutationEngineLane = ctx.lane === "slow" ? "slow" : effectiveLane;
  const primaryPhase = planEnginePhase({ ctx, entry, adapter, lane: effectiveLane });
  const primaryMeta = phaseMeta(version, currentLeg, primaryPhase.selection, omissions);
  if (primaryPhase.runs.length === 0) {
    if (ctx.lane !== "slow" && ratchetPlan.enforceMeasured) {
      return ratchetEmptySelectionFailure(entry, primaryMeta, ratchetPlan);
    }
    return buildEmptySelectionSubResult({
      ctx,
      entry,
      version,
      leg: currentLeg,
      selection: primaryPhase.selection,
      omissions,
      fallbackReason: "no in-scope files selected",
      allowSlowLaneNa: ctx.lane === "slow",
    });
  }
  const phases: EnginePhasePlan[] = [];
  if (ratchetPlan.isTightening && (ctx.lane === "normal" || ctx.lane === "slow")) {
    phases.push(planEnginePhase({ ctx, entry, adapter, lane: ctx.lane }));
  }
  phases.push(primaryPhase);
  for (const phase of phases) {
    const planErr = findPlanError(phase.runs);
    if (planErr) return buildEngineFailureSubResult(entry, primaryMeta, planErr.kind, planErr.reason);
  }
  const timeoutMs = laneTimeoutMs(deadlineLane, entry.normalLane);
  const laneStartedMs = ctx.now().getTime();
  let baseSnap: string | undefined;
  if (effectiveLane === "compare" && primaryPhase.selection.wholeFiles.length > 0) {
    baseSnap = await ctx.materializeBaseSnapshot?.(primaryPhase.selection.wholeFiles, ctx.baseSha);
    if (!baseSnap) {
      return buildEngineFailureSubResult(
        entry,
        primaryMeta,
        "incomplete-report",
        `G6: failed to materialize base snapshot for ${entry.tool} comparison`,
      );
    }
    if (adapter.planRuns) {
      const basePlanned = adapter.planRuns({ ...primaryPhase.selection, measuredNewFiles: [] }, "compare", {
        scanRoot: baseSnap,
        candidateFiles: ctx.baseFiles,
        baseFiles: ctx.baseFiles,
      });
      const basePlanErr = findPlanError(basePlanned);
      if (basePlanErr) return buildEngineFailureSubResult(entry, primaryMeta, basePlanErr.kind, basePlanErr.reason);
      primaryPhase.runs = [
        ...basePlanned.filter((run) => run.revision === "base"),
        ...primaryPhase.runs.filter((run) => run.revision !== "base"),
      ];
    }
  }
  const ownedRoot = mkdtempSync(join(tmpdir(), "superman-g6-"));
  try {
    const sentinelPath = join(ownedRoot, ".sentinel");
    writeFileSync(sentinelPath, "", "utf8");
    const sentinelMtimeMs = lstatSync(sentinelPath).mtimeMs;
    const candControlMs = remainingLaneMs(ctx, laneStartedMs, timeoutMs);
    if (candControlMs <= 0) {
      const fail = deadlineExceededFailure(entry, deadlineLane);
      return buildEngineFailureSubResult(entry, primaryMeta, fail.kind, fail.reason);
    }
    const controlRes = await adapter.runControl({
      cwd: ctx.scanRoot,
      env: ctx.env,
      declaredEnv: ctx.declaredEnv,
      host: ctx.host,
      timeoutMs: candControlMs,
      scope: entry.scope,
      candidateFiles: ctx.candidateFiles,
    });
    if (!controlRes.ok) {
      return buildEngineFailureSubResult(entry, primaryMeta, controlRes.kind, controlRes.reason);
    }
    if (baseSnap !== undefined) {
      const baseControlMs = remainingLaneMs(ctx, laneStartedMs, timeoutMs);
      if (baseControlMs <= 0) {
        const fail = deadlineExceededFailure(entry, deadlineLane);
        return buildEngineFailureSubResult(entry, primaryMeta, fail.kind, fail.reason);
      }
      const baseControl = await adapter.runControl({
        cwd: baseSnap,
        env: ctx.env,
        declaredEnv: ctx.declaredEnv,
        host: ctx.host,
        timeoutMs: baseControlMs,
        scope: entry.scope,
        candidateFiles: ctx.baseFiles,
      });
      if (!baseControl.ok) {
        return buildEngineFailureSubResult(entry, primaryMeta, baseControl.kind, baseControl.reason);
      }
    }
    const phasePreRuns: PhasePreRun[] = [];
    let totalBudgetCount = 0;
    for (let phaseIndex = 0; phaseIndex < phases.length; phaseIndex += 1) {
      const phase = phases[phaseIndex] as EnginePhasePlan;
      const meta = phaseMeta(version, currentLeg, phase.selection, omissions);
      const preRun = await collectPreRunCounts({
        ctx,
        entry,
        adapter,
        lane: phase.lane,
        deadlineLane,
        selection: phase.selection,
        runs: phase.runs,
        phaseIndex,
        declaredOptions,
        ownedRoot,
        baseSnap,
        laneStartedMs,
        timeoutMs,
      });
      if (!preRun.ok) {
        return buildEngineFailureSubResult(entry, meta, preRun.kind, preRun.reason);
      }
      totalBudgetCount += preRun.totalBudgetCount;
      phasePreRuns.push({
        phase,
        meta,
        measuredRuns: preRun.measuredRuns,
        onlyEquivalentRuns: preRun.onlyEquivalentRuns,
        emptyReason: preRun.emptyReason,
      });
    }
    if (ctx.lane === "slow") {
      const budget = (entry.normalLane as MutationNormalLane).budget;
      if (!phasePreRuns.some((item) => item.measuredRuns.length > 0)) {
        return buildEmptySelectionSubResult({
          ctx,
          entry,
          version,
          leg: currentLeg,
          selection: primaryPhase.selection,
          omissions,
          fallbackReason: "pre-run count started no measured run",
          allowSlowLaneNa: true,
        });
      }
      if (totalBudgetCount <= budget) {
        return buildEmptySelectionSubResult({
          ctx,
          entry,
          version,
          leg: currentLeg,
          selection: primaryPhase.selection,
          omissions,
          fallbackReason: `mutant count ${totalBudgetCount} within normalLane.budget ${budget}`,
          allowSlowLaneNa: true,
        });
      }
    }
    const phaseOnlyEquivs: { mutants: EngineMutantRecord[]; perRun: MeasuredRunOutput[] }[] = [];
    for (const item of phasePreRuns) {
      const onlyEquivValidated = validateCollectedOnlyEquivalentRuns({
        ctx,
        entry,
        adapter,
        lane: item.phase.lane,
        version,
        meta: item.meta,
        onlyEquivalentRuns: item.onlyEquivalentRuns,
        baseSnap,
        sentinelMtimeMs,
      });
      if (!onlyEquivValidated.ok) return onlyEquivValidated.sub;
      phaseOnlyEquivs.push({ mutants: onlyEquivValidated.mutants, perRun: onlyEquivValidated.perRun });
    }
    if (ctx.lane === "normal") {
      const budget = (entry.normalLane as MutationNormalLane).budget;
      if (totalBudgetCount > budget) {
        return buildEngineFailureSubResult(
          entry,
          primaryMeta,
          "slow-lane-required",
          `G6: ${entry.tool} mutant count ${totalBudgetCount} exceeds normalLane.budget ${budget}`,
        );
      }
    }
    const runMeasuredPhase = (item: PhasePreRun, phaseIndex: number) =>
      executeMeasuredRuns({
        ctx,
        entry,
        adapter,
        lane: item.phase.lane,
        deadlineLane,
        selection: item.phase.selection,
        measuredRuns: item.measuredRuns,
        phaseIndex,
        declaredOptions,
        ownedRoot,
        baseSnap,
        sentinelMtimeMs,
        laneStartedMs,
        timeoutMs,
      });
    const finalIndex = phasePreRuns.length - 1;
    if (finalIndex > 0) {
      const guard = phasePreRuns[0] as PhasePreRun;
      const guardMeasured = await runMeasuredPhase(guard, 0);
      if (!guardMeasured.ok) {
        return buildEngineFailureSubResult(entry, guard.meta, guardMeasured.kind, guardMeasured.reason);
      }
      const guardEval = evaluatePhaseOutcomes({
        ctx,
        entry,
        adapter,
        lane: guard.phase.lane,
        version,
        mutants: guardMeasured.mutants,
      });
      if (!guardEval.ok) {
        return buildEngineFailureSubResult(entry, guard.meta, guardEval.kind, guardEval.reason);
      }
      if (guardEval.blocking.length > 0) {
        return blockingMutantsSubResult(entry, guard.meta, guardEval, "blocking mutant(s)");
      }
    }
    const finalItem = phasePreRuns[finalIndex] as PhasePreRun;
    const finalOnlyEquivs = phaseOnlyEquivs[finalIndex] as {
      mutants: EngineMutantRecord[];
      perRun: MeasuredRunOutput[];
    };
    if (finalItem.measuredRuns.length === 0 && finalOnlyEquivs.mutants.length === 0) {
      if (ratchetPlan.enforceMeasured) {
        return ratchetEmptySelectionFailure(entry, finalItem.meta, ratchetPlan);
      }
      return buildEmptySelectionSubResult({
        ctx,
        entry,
        version,
        leg: currentLeg,
        selection: finalItem.phase.selection,
        omissions,
        fallbackReason: finalItem.emptyReason as string,
      });
    }
    const measured = await runMeasuredPhase(finalItem, finalIndex);
    if (!measured.ok) {
      return buildEngineFailureSubResult(entry, finalItem.meta, measured.kind, measured.reason);
    }
    if (finalItem.phase.lane === "compare") {
      return evaluateComparePhase({
        ctx,
        entry,
        adapter,
        version,
        currentLeg,
        selection: finalItem.phase.selection,
        omissions,
        perRun: [...finalOnlyEquivs.perRun, ...measured.perRun],
        baseSnap,
        ratchetPlan,
      });
    }
    return evaluateCollectedMutants({
      ctx,
      entry,
      adapter,
      lane: finalItem.phase.lane,
      version,
      currentLeg,
      selection: finalItem.phase.selection,
      omissions,
      mutants: [...finalOnlyEquivs.mutants, ...measured.mutants],
      ratchetPlan,
    });
  } finally {
    rmSync(ownedRoot, { recursive: true });
  }
}

type PreparedLocalEngine = {
  entry: MutationEngineDeclaration;
  adapter?: MutationEngineAdapter;
  isStryker: boolean;
  selectionRule: string;
  declaredOptions: string[];
  omissions: string[];
};

async function runSingleLocalEngine(params: {
  ctx: MutationEngineSeamContext;
  prepared: PreparedLocalEngine;
  currentLeg: string;
  ratchets: RatchetRecords;
}): Promise<{ sub: MutationEngineSubResult; strykerOutcome?: StrykerDelegateOutcome }> {
  const { ctx, prepared, currentLeg, ratchets } = params;
  const { entry, adapter, isStryker, selectionRule, declaredOptions, omissions } = prepared;
  const pin = isStryker
    ? readStrykerPin({ scanRoot: ctx.scanRoot, lockTools: ctx.lockTools, policyTools: ctx.policyTools })
    : (adapter as MutationEngineAdapter).readPin({
        root: ctx.root,
        scanRoot: ctx.scanRoot,
        lockTools: ctx.lockTools,
        policyTools: ctx.policyTools,
      });
  if (!pin) {
    return {
      sub: buildEngineFailureSubResult(
        entry,
        { leg: currentLeg, selectionRule, omissions },
        "policy-refusal",
        `G6: missing version pin for mutation engine ${entry.tool}`,
      ),
    };
  }
  const installed = isStryker
    ? await readStrykerInstalledVersion({ cwd: ctx.scanRoot, env: ctx.env, host: ctx.host })
    : await (adapter as MutationEngineAdapter).readInstalledVersion({
        cwd: ctx.scanRoot,
        env: ctx.env,
        host: ctx.host,
      });
  if (!installed.ok) {
    return {
      sub: buildEngineFailureSubResult(
        entry,
        { leg: currentLeg, selectionRule, omissions },
        installed.kind,
        `G6: ${installed.reason}`,
      ),
    };
  }
  if (installed.version !== pin) {
    return {
      sub: buildEngineFailureSubResult(
        entry,
        { version: installed.version, leg: currentLeg, selectionRule, omissions },
        "policy-refusal",
        `G6: ${entry.tool} installed version ${installed.version} does not match pin ${pin}`,
      ),
    };
  }
  if (isStryker) {
    const runnerCheck = verifyStrykerRunnerPin(ctx.scanRoot);
    if (!runnerCheck.ok) {
      return {
        sub: buildEngineFailureSubResult(
          entry,
          { version: installed.version, leg: currentLeg, selectionRule, omissions },
          runnerCheck.kind,
          `G6: ${runnerCheck.reason}`,
        ),
      };
    }
    if (!ctx.runStrykerEngine) {
      return {
        sub: buildEngineFailureSubResult(
          entry,
          { version: installed.version, leg: currentLeg, selectionRule, omissions },
          "policy-refusal",
          "G6: Stryker runner is not wired into the mutation engine seam",
        ),
      };
    }
    const outcome = await ctx.runStrykerEngine(entry, {
      declaredOptions,
      version: installed.version,
    });
    const status = outcome.result.status === "pass" ? "pass" : outcome.result.status === "n/a" ? "n/a" : "fail";
    const sub: MutationEngineSubResult = {
      language: entry.language,
      engine: STRYKER_ENGINE_NAME,
      version: installed.version,
      leg: currentLeg,
      status,
      ...(outcome.result.kind ? { kind: outcome.result.kind as MutationEngineFailureKind } : {}),
      ...(outcome.result.reason ? { reason: outcome.result.reason } : {}),
      selectionRule: outcome.result.selectionRule ?? selectionRule,
      ...(outcome.result.score !== undefined ? { score: outcome.result.score } : {}),
      ...(outcome.result.survivors ? { survivors: outcome.result.survivors } : {}),
    };
    return { sub, strykerOutcome: outcome };
  }
  const sub = await runAdapterEngine({
    ctx,
    entry,
    adapter: adapter as MutationEngineAdapter,
    version: installed.version,
    declaredOptions,
    omissions,
    currentLeg,
    ratchets,
  });
  return { sub };
}

function wrapLegOutcome(
  ctx: MutationEngineSeamContext,
  result: ReceiptResultInput,
  subResults: MutationEngineSubResult[],
  strykerOutcome?: StrykerDelegateOutcome,
): MutationEngineSeamOutcome {
  return {
    result: { ...result, engines: subResults },
    quality: { ...(strykerOutcome?.quality ?? {}), lane: ctx.lane, engines: subResults },
    ...(strykerOutcome?.broadAudit !== undefined ? { broadAudit: strykerOutcome.broadAudit } : {}),
  };
}

function policyRefusalOutcome(reason: string, leg?: string): MutationEngineSeamOutcome {
  return {
    result: {
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      reason,
      ...(leg !== undefined ? { leg } : {}),
    },
  };
}
function aggregateLegResults(
  ctx: MutationEngineSeamContext,
  subResults: MutationEngineSubResult[],
  currentLeg: string,
  strykerOutcome?: StrykerDelegateOutcome,
): MutationEngineSeamOutcome {
  const single = subResults.length === 1 ? subResults[0] : undefined;
  const singleFields = single
    ? {
        engine: single.engine,
        ...(single.version !== undefined ? { version: single.version, toolVersion: single.version } : {}),
        leg: single.leg,
        ...(single.delegatedTo !== undefined ? { delegatedTo: single.delegatedTo } : {}),
        selectionRule: single.selectionRule,
        ...(single.notMeasured ? { notMeasured: single.notMeasured } : {}),
        ...(single.omissions ? { omissions: single.omissions } : {}),
        ...(single.rawCounts ? { rawCounts: single.rawCounts } : {}),
        ...(strykerOutcome?.result.evidence !== undefined ? { evidence: strykerOutcome.result.evidence } : {}),
        ...(strykerOutcome?.result.metrics !== undefined ? { metrics: strykerOutcome.result.metrics } : {}),
      }
    : { leg: currentLeg };
  const nonBudgetFails = subResults.filter((sub) => sub.status === "fail" && sub.kind !== "slow-lane-required");
  if (nonBudgetFails.length > 0) {
    const primary = nonBudgetFails[0] as MutationEngineSubResult;
    return wrapLegOutcome(
      ctx,
      {
        gate: "G6",
        status: "fail",
        kind: primary.kind ?? "policy-refusal",
        reason: nonBudgetFails.map((sub) => sub.reason ?? `${sub.engine}: fail`).join("; "),
        ...singleFields,
        ...(single?.score !== undefined ? { score: single.score } : {}),
        ...(primary.survivors ? { survivors: primary.survivors } : {}),
      },
      subResults,
      strykerOutcome,
    );
  }
  const budgetFails = subResults.filter((sub) => sub.kind === "slow-lane-required");
  if (budgetFails.length > 0) {
    const names = budgetFails
      .map((sub) => (sub.engine === STRYKER_ENGINE_NAME ? "g6-slow" : `g6-slow (${sub.engine})`))
      .join(", ");
    const reason =
      ctx.stage === "ci" ? `slow lane: ${names} carries the verdict` : budgetFails.map((sub) => sub.reason).join("; ");
    return wrapLegOutcome(
      ctx,
      {
        gate: "G6",
        status: ctx.stage === "ci" ? "deferred" : "fail",
        kind: "slow-lane-required",
        reason,
        ...singleFields,
      },
      subResults,
      strykerOutcome,
    );
  }
  const allNa = subResults.every((sub) => sub.status === "n/a");
  if (allNa) {
    const allDelegated = subResults.every((sub) => sub.delegatedTo !== undefined);
    if (allDelegated) {
      const gateVerdict = evaluateGateStatus(
        { gate: "G6", status: "n/a", reason: "all declared mutation engines delegated on this leg" },
        ctx.gateDeclarations,
        { stage: ctx.stage, leg: currentLeg },
      );
      if (!gateVerdict.ok) {
        return wrapLegOutcome(
          ctx,
          {
            gate: "G6",
            status: "fail",
            kind: "policy-refusal",
            reason: gateVerdict.reason,
            ...singleFields,
          },
          subResults,
        );
      }
      return wrapLegOutcome(
        ctx,
        { gate: "G6", status: "n/a", reason: gateVerdict.reason, ...singleFields },
        subResults,
      );
    }
    return wrapLegOutcome(
      ctx,
      {
        gate: "G6",
        status: "n/a",
        reason: subResults.map((sub) => sub.reason).join("; "),
        ...singleFields,
      },
      subResults,
      strykerOutcome,
    );
  }
  return wrapLegOutcome(
    ctx,
    {
      gate: "G6",
      status: "pass",
      ...singleFields,
      ...(single?.score !== undefined ? { score: single.score } : {}),
    },
    subResults,
    strykerOutcome,
  );
}

export async function executeMutationEngineSeam(ctx: MutationEngineSeamContext): Promise<MutationEngineSeamOutcome> {
  const currentLeg = normalizePlatformLeg(ctx.leg);
  const configErrors = validateMutationEnginesConfig(ctx.mutationEngines);
  if (configErrors.length > 0) {
    return policyRefusalOutcome(
      `G6: invalid gates.mutation.engines: ${configErrors.map((e) => `${e.pointer}: ${e.message}`).join("; ")}`,
    );
  }
  const detectedLanguages = await detectRepositoryLanguages(ctx);
  const declaredByLanguage = new Map(ctx.mutationEngines.map((entry) => [entry.language, entry]));
  const missingLanguages = detectedLanguages.filter((lang) => !declaredByLanguage.has(lang));
  if (missingLanguages.length > 0) {
    return policyRefusalOutcome(
      `G6: detected language(s) with no declared mutation engine or n/a: ${missingLanguages.join(", ")}`,
    );
  }
  const activeDeclarations = ctx.mutationEngines.filter(isEngineDeclaration);
  const slowTarget = ctx.lane === "slow" ? ctx.mutationEngine : undefined;
  if (slowTarget !== undefined && !activeDeclarations.some((entry) => entry.tool === slowTarget)) {
    return policyRefusalOutcome(`G6: requested slow-lane mutation engine "${slowTarget}" is not declared`);
  }
  if (activeDeclarations.length === 0) {
    const naReasons = ctx.mutationEngines
      .map((entry) => `${entry.language}: ${(entry as { reason: string }).reason}`)
      .join("; ");
    return {
      result: {
        gate: "G6",
        status: "n/a",
        reason: naReasons || "all detected languages declared n/a",
        leg: currentLeg,
        engines: [],
      },
    };
  }
  let selectedDeclarations: MutationEngineDeclaration[];
  if (slowTarget !== undefined) {
    selectedDeclarations = activeDeclarations.filter((entry) => entry.tool === slowTarget);
  } else if (ctx.lane === "slow") {
    const strykerOnly = activeDeclarations.filter((entry) => entry.tool === STRYKER_ENGINE_NAME);
    if (strykerOnly.length > 0) {
      selectedDeclarations = strykerOnly;
    } else if (activeDeclarations.length === 1) {
      selectedDeclarations = activeDeclarations;
    } else {
      return policyRefusalOutcome(
        "G6: slow lane requires --mutation-engine when multiple non-Stryker engines are declared",
      );
    }
  } else {
    selectedDeclarations = activeDeclarations;
  }
  const adapterByName = new Map<string, MutationEngineAdapter>();
  for (const adapter of ctx.adapters) adapterByName.set(adapter.name, adapter);
  const subResults: MutationEngineSubResult[] = [];
  const localRuns: { entry: MutationEngineDeclaration; adapter?: MutationEngineAdapter }[] = [];
  for (const entry of selectedDeclarations) {
    const adapter = adapterByName.get(entry.tool);
    const targetLeg = resolveStageEngineLeg(entry, ctx.stage, adapter?.canonicalLeg);
    const delegation = resolveEngineLegDelegation({
      engine: entry.tool,
      targetLeg,
      stage: ctx.stage,
      leg: currentLeg,
      declarations: ctx.gateDeclarations,
    });
    const rule =
      entry.tool === STRYKER_ENGINE_NAME
        ? STRYKER_ENGINE_DESCRIPTOR.selectionRule
        : (adapter?.selectionRule ?? "unregistered");
    if (!delegation.ok) {
      subResults.push(
        buildEngineFailureSubResult(
          entry,
          { leg: currentLeg, selectionRule: rule },
          delegation.kind,
          delegation.reason,
        ),
      );
      continue;
    }
    if (delegation.mode === "delegated") {
      subResults.push({
        language: entry.language,
        engine: entry.tool,
        leg: delegation.delegatedTo,
        status: "n/a",
        delegatedTo: delegation.delegatedTo,
        reason: delegation.reason,
        selectionRule: rule,
      });
      continue;
    }
    if ((ctx.lane === "normal" || ctx.lane === "slow") && entry.tool !== STRYKER_ENGINE_NAME && !entry.normalLane) {
      subResults.push(
        buildEngineFailureSubResult(
          entry,
          { leg: currentLeg, selectionRule: rule },
          "policy-refusal",
          `G6: ${entry.tool} requires normalLane configuration in ${ctx.lane} lane`,
        ),
      );
      continue;
    }
    localRuns.push({ entry, adapter });
  }
  if (ctx.lane === "normal") {
    const nonStrykerHard = localRuns
      .filter(({ entry }) => entry.tool !== STRYKER_ENGINE_NAME)
      .map(({ entry }) => ({ tool: entry.tool, hardSeconds: (entry.normalLane as MutationNormalLane).hardSeconds }));
    const strykerRunsOnLeg = localRuns.some(({ entry }) => entry.tool === STRYKER_ENGINE_NAME);
    const capCheck = checkLegHardSecondsBudget({
      leg: currentLeg,
      nonStrykerEngines: nonStrykerHard,
      strykerRunsOnLeg,
    });
    if (!capCheck.ok) return policyRefusalOutcome(capCheck.reason, currentLeg);
  }
  const preparedLocalRuns: PreparedLocalEngine[] = [];
  let optionPrecheckFailed = false;
  for (const { entry, adapter } of localRuns) {
    const isStryker = entry.tool === STRYKER_ENGINE_NAME;
    if (!isStryker && !adapter) {
      subResults.push(
        buildEngineFailureSubResult(
          entry,
          { leg: currentLeg, selectionRule: "unregistered" },
          "policy-refusal",
          `G6: no registered mutation adapter for engine "${entry.tool}"`,
        ),
      );
      continue;
    }
    const selectionRule = isStryker
      ? STRYKER_ENGINE_DESCRIPTOR.selectionRule
      : (adapter as MutationEngineAdapter).selectionRule;
    const allowlist = isStryker
      ? STRYKER_ENGINE_DESCRIPTOR.optionsAllowlist
      : (adapter as MutationEngineAdapter).optionsAllowlist;
    const builtInOmissions = isStryker ? [] : (adapter as MutationEngineAdapter).builtInOmissions;
    const optCheck = validateEngineOptions(entry.options, allowlist);
    if (!optCheck.ok) {
      optionPrecheckFailed = true;
      subResults.push(
        buildEngineFailureSubResult(entry, { leg: currentLeg, selectionRule }, "policy-refusal", optCheck.reason),
      );
      continue;
    }
    preparedLocalRuns.push({
      entry,
      adapter,
      isStryker,
      selectionRule,
      declaredOptions: optCheck.args,
      omissions: [...builtInOmissions, ...optCheck.omissions],
    });
  }
  if (optionPrecheckFailed) {
    return aggregateLegResults(ctx, subResults, currentLeg);
  }
  const ratchetsRes = await loadVersionedRatchets(ctx);
  if (!ratchetsRes.ok) return policyRefusalOutcome(ratchetsRes.reason, currentLeg);
  let strykerOutcome: StrykerDelegateOutcome | undefined;
  for (const prepared of preparedLocalRuns) {
    const ran = await runSingleLocalEngine({
      ctx,
      prepared,
      currentLeg,
      ratchets: ratchetsRes.records,
    });
    subResults.push(ran.sub);
    if (ran.strykerOutcome) strykerOutcome = ran.strykerOutcome;
  }
  return aggregateLegResults(ctx, subResults, currentLeg, strykerOutcome);
}
