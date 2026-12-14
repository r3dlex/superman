/**
 * Shared change-model orchestrator (GLOSSARY.md, ADR 0010, ADR 0016,
 * spec §5.5, §5.7, §5.10). Produces the exact `AffectedReceiptBlock` consumed
 * identically by `superman affected --json` and every gate stage receipt.
 */
import type { AffectedTargetKind, SupermanConfig } from "../config.ts";
import type { ExecHost } from "../exec.ts";
import { asObject, nonEmptyText } from "../json.ts";
import {
  buildForceFullRecord,
  classifyForceFullPath,
  collectFileForceFullTriggers,
  compareText,
  isIgnorableDocumentation,
  normalizeRepoPath,
} from "./forceFull.ts";
import { collectBranchDiff, collectStagedDiff, type DiffCollection } from "./gitDiff.ts";
import { expandChangedPaths, resolveProviders } from "./providers.ts";
import {
  computeModelHash,
  computeTargetIdentities,
  type RuntimeIdentityOverrides,
  resolveRuntimeIdentity,
} from "./runtimeIdentity.ts";
import type {
  AffectedExecutionPolicy,
  AffectedProvider,
  AffectedProviderSummary,
  AffectedReceiptBlock,
  AffectedRuntimeIdentity,
  AffectedTarget,
  ChangedFile,
  CriticalAcceptanceCase,
  CriticalAcceptanceRecord,
  ForceFullRecord,
  ForceFullTrigger,
  ProviderTarget,
  RepoContext,
  SafetyLedgerSummary,
  TypecheckFallbackRecord,
} from "./types.ts";

const FRESH_ONLY_GATES = ["G1", "G4", "G6", "G7", "G8", "G9", "G11", "G12", "critical-acceptance"];
const COMPLETE_SCOPE_GATES = ["G5", "G2-coverage"];
const MONOREPO_PROVIDER_IDS = new Set(["moon", "nx", "turbo"]);
const DOWNSTREAM_OF_MONOREPO_IDS = new Set(["projects", "ts", "elixir", "rust", "csharp", "python", "haskell"]);
const DEFAULT_SAFETY_LEDGER: SafetyLedgerSummary = {
  state: "on",
  selectionMissRate: 0,
  cacheQuarantines: [],
};

type StageContext = "affected" | "pre-commit" | "pre-pr" | "ci" | "nightly";

type SharedAffectedOptions = {
  root: string;
  config: SupermanConfig;
  stage?: StageContext;
  affectedRequested?: boolean;
  providers?: readonly AffectedProvider[];
  safetyLedger?: SafetyLedgerSummary;
  runtimeOverrides?: RuntimeIdentityOverrides;
  criticalCases?: readonly Omit<CriticalAcceptanceCase, "reason">[];
  host?: ExecHost;
  env?: Record<string, string | undefined>;
};

export type EvaluateChangeModelOptions = SharedAffectedOptions & {
  diff: DiffCollection;
};

export type ComputeRepoAffectedOptions = SharedAffectedOptions & {
  staged?: boolean;
  baseRef?: string;
  baseSha?: string;
  headSha?: string;
  testedMergeSha?: string;
  evaluatedSha?: string;
  branch?: string;
};

type TargetContribution = { target: ProviderTarget; providerId: string; typecheckVerified: boolean };

type ProviderRunResult = {
  summary: AffectedProviderSummary;
  targets: TargetContribution[];
  claimed: string[];
  rootClaimed?: string[];
  verifiedTypecheckClaimed: string[];
  typecheckUnavailableReason?: string;
  triggers: ForceFullTrigger[];
};

function parseBootstrapJson(raw: string): Record<string, unknown> | null {
  try {
    return asObject(JSON.parse(raw)) ?? null;
  } catch {
    return null;
  }
}

function parseCriticalCasesFromBootstrap(raw: string): Omit<CriticalAcceptanceCase, "reason">[] {
  const rootObj = parseBootstrapJson(raw);
  if (rootObj === null) return [];
  const quality = asObject(rootObj.quality);
  if (!quality) return [];
  const mutation = asObject(quality.mutation);
  if (!mutation || !Array.isArray(mutation.critical)) return [];
  const cases: Omit<CriticalAcceptanceCase, "reason">[] = [];
  for (const item of mutation.critical) {
    const obj = asObject(item);
    if (!obj) continue;
    const id = nonEmptyText(obj.id);
    const mod = nonEmptyText(obj.module);
    const testCase = nonEmptyText(obj.case);
    const runner = obj.runner;
    if (id && mod && testCase && (runner === "vitest" || runner === "node-test")) {
      cases.push({ id, module: mod, case: testCase, runner });
    }
  }
  return cases;
}

function buildCriticalAcceptance(
  rawCases: readonly Omit<CriticalAcceptanceCase, "reason">[],
): CriticalAcceptanceRecord {
  const cases = [...rawCases]
    .sort((left, right) => compareText(left.id, right.id))
    .map((entry) => ({
      ...entry,
      reason: "owner-governed critical acceptance runs fresh outside ordinary selection",
    }));
  return { outsideOrdinarySelection: true, cacheReuseAllowed: false, policyProtected: true, cases };
}

function buildProviderFailure(id: string, version: string, error: unknown): ProviderRunResult {
  const raw = error instanceof Error ? error.message : String(error);
  const message = raw.trim() || "unknown provider error";
  const reason = message.startsWith("provider-missing:") ? message : `provider ${id} failed: ${message}`;
  return {
    summary: { id, version, precision: "project", confidence: "heuristic", status: "error", error: message },
    targets: [],
    claimed: [],
    verifiedTypecheckClaimed: [],
    typecheckUnavailableReason: reason,
    triggers: [{ group: "provider-error", provider: id, reason }],
  };
}

function resolveProviderTypecheck(
  providerId: string,
  output: {
    targets: ProviderTarget[];
    claimed: string[];
    rootClaimed?: string[];
    typecheckGraph: { status: "verified" | "unavailable" | "not-applicable"; reason: string };
  },
): { verifiedTypecheckClaimed: string[]; typecheckUnavailableReason?: string } {
  if (output.typecheckGraph.status === "not-applicable") return { verifiedTypecheckClaimed: [] };
  if (output.typecheckGraph.status !== "verified") {
    return {
      verifiedTypecheckClaimed: [],
      typecheckUnavailableReason:
        output.typecheckGraph.reason.trim() || `provider ${providerId} did not supply a verified typecheck graph`,
    };
  }
  const tcTargets = output.targets.filter((target) => Boolean(target.commands.typecheck?.length));
  if (output.targets.length > 0 && tcTargets.length === 0) {
    return {
      verifiedTypecheckClaimed: [],
      typecheckUnavailableReason: `provider ${providerId} emitted a compiler target without explicit typecheck argv`,
    };
  }
  const coveredFiles = new Set<string>();
  for (const target of tcTargets) {
    for (const file of target.files) coveredFiles.add(file);
  }
  if (coveredFiles.size === 0) {
    return {
      verifiedTypecheckClaimed: [],
      ...(output.claimed.length > 0
        ? { typecheckUnavailableReason: `provider ${providerId} claimed files without emitting any typecheck target` }
        : {}),
    };
  }
  const typecheckScope = output.rootClaimed ?? output.claimed;
  return { verifiedTypecheckClaimed: typecheckScope.filter((file) => coveredFiles.has(file)) };
}

async function runSingleProvider(
  provider: AffectedProvider,
  diff: DiffCollection,
  repo: RepoContext,
): Promise<ProviderRunResult | undefined> {
  const version = provider.version ?? "superman 0.0.0";
  try {
    if (!(await provider.detect(repo))) return undefined;
    const output = await provider.affected({ changed: diff.changedFiles, base: diff.base, head: diff.head, repo });
    const triggers: ForceFullTrigger[] = [];
    for (const reason of output.forceFullReasons ?? []) {
      const trimmed = reason.trim();
      if (trimmed) triggers.push({ group: "unknown-ownership", provider: provider.id, reason: trimmed });
    }
    if (output.confidence === "heuristic" && output.conservativeCoverage !== true && triggers.length === 0) {
      triggers.push({
        group: "unknown-ownership",
        provider: provider.id,
        reason: `provider ${provider.id} reports heuristic confidence without proved conservative coverage`,
      });
    }
    for (const trigger of output.forceFullTriggers ?? []) {
      triggers.push({ group: "unknown-ownership", provider: provider.id, ...trigger });
    }
    const verified = output.typecheckGraph.status === "verified";
    const targets = output.targets.map((target) => ({ target, providerId: provider.id, typecheckVerified: verified }));
    const tc = resolveProviderTypecheck(provider.id, output);
    return {
      summary: {
        id: provider.id,
        version: output.toolVersion ?? version,
        precision: output.precision,
        confidence: output.confidence,
        status: "ok",
      },
      targets,
      claimed: output.claimed,
      rootClaimed: output.rootClaimed,
      verifiedTypecheckClaimed: tc.verifiedTypecheckClaimed,
      typecheckUnavailableReason: tc.typecheckUnavailableReason,
      triggers,
    };
  } catch (error) {
    return buildProviderFailure(provider.id, version, error);
  }
}

type MergedTargetState = {
  id: string;
  provider: string;
  kind: AffectedTargetKind;
  files: Set<string>;
  reasons: Set<string>;
  runtimeAssets: Set<string>;
  nonImportInputs: Set<string>;
  testArgv?: string[];
  typecheckArgv?: string[];
};

function shouldReplaceProvider(state: MergedTargetState, entry: TargetContribution, id: string): boolean {
  if (id.startsWith(`${entry.providerId}:`)) return true;
  const stateHasCommands = Boolean(state.testArgv || state.typecheckArgv);
  const entryHasCommands = Boolean(
    entry.target.commands.test?.length || (entry.typecheckVerified && entry.target.commands.typecheck?.length),
  );
  return entryHasCommands && !stateHasCommands;
}

function addInputs(targetFiles: Set<string>, bucket: Set<string>, items: readonly string[] | undefined): void {
  for (const item of items ?? []) {
    bucket.add(item);
    targetFiles.add(item);
  }
}

function mergeContribution(byId: Map<string, MergedTargetState>, entry: TargetContribution): void {
  const { target, providerId, typecheckVerified } = entry;
  const id = target.id.includes(":") ? target.id : `${providerId}:${target.id}`;
  const state = byId.get(id) ?? {
    id,
    provider: providerId,
    kind: target.kind ?? "ordinary",
    files: new Set<string>(),
    reasons: new Set<string>(),
    runtimeAssets: new Set<string>(),
    nonImportInputs: new Set<string>(),
  };
  if (shouldReplaceProvider(state, entry, id)) state.provider = providerId;
  if (target.kind && target.kind !== "ordinary") state.kind = target.kind;
  for (const file of target.files) state.files.add(file);
  for (const reason of target.reasons) state.reasons.add(reason);
  addInputs(state.files, state.runtimeAssets, target.runtimeAssets);
  addInputs(state.files, state.nonImportInputs, target.nonImportInputs);
  if (!state.testArgv && target.commands.test?.length) state.testArgv = [...target.commands.test];
  if (!state.typecheckArgv && typecheckVerified && target.commands.typecheck?.length) {
    state.typecheckArgv = [...target.commands.typecheck];
  }
  byId.set(id, state);
}

function finalizeMergedTarget(state: MergedTargetState, runtimeIdentity: AffectedRuntimeIdentity): AffectedTarget {
  const files = [...state.files].sort(compareText);
  const reasons = [...state.reasons].sort(compareText);
  const runtimeAssets = [...state.runtimeAssets].sort(compareText);
  const nonImportInputs = [...state.nonImportInputs].sort(compareText);
  const commands = {
    ...(state.testArgv ? { test: state.testArgv } : {}),
    ...(state.typecheckArgv ? { typecheck: state.typecheckArgv } : {}),
  };
  const identities = computeTargetIdentities({
    targetId: state.id,
    provider: state.provider,
    commands,
    files,
    runtimeAssets,
    nonImportInputs,
    runtimeIdentity,
  });
  return {
    id: state.id,
    provider: state.provider,
    kind: state.kind,
    files,
    reasons,
    commands,
    identities,
    ...(runtimeAssets.length > 0 ? { runtimeAssets } : {}),
    ...(nonImportInputs.length > 0 ? { nonImportInputs } : {}),
  };
}

function mergeProviderTargets(
  entries: readonly TargetContribution[],
  runtimeIdentity: AffectedRuntimeIdentity,
): AffectedTarget[] {
  const byId = new Map<string, MergedTargetState>();
  for (const entry of entries) mergeContribution(byId, entry);
  return [...byId.values()]
    .sort((left, right) => compareText(left.id, right.id))
    .map((state) => finalizeMergedTarget(state, runtimeIdentity));
}

function collectPreconditionTriggers(
  options: EvaluateChangeModelOptions,
  safetyLedger: SafetyLedgerSummary,
): ForceFullTrigger[] {
  const triggers: ForceFullTrigger[] = [];
  const stage = options.stage ?? "affected";
  const affectedRequested = options.affectedRequested ?? true;
  if (stage === "nightly") {
    triggers.push({ group: "affected-disabled", reason: "nightly always runs uncached full checks" });
  } else if (options.diff.baseBranchPush) {
    triggers.push({
      group: "base-branch-push",
      reason: `push event on base branch ${options.config.forge.baseBranch} always runs in full mode`,
    });
  } else if (!affectedRequested) {
    triggers.push({ group: "affected-disabled", reason: "--affected not requested; running full mode" });
  } else if (options.config.affected?.enabled !== true) {
    triggers.push({
      group: "affected-disabled",
      reason: options.config.affected
        ? "affected.enabled is false in superman.config.json"
        : "affected is not enabled in superman.config.json",
    });
  }
  if (safetyLedger.state !== "on") {
    triggers.push({
      group: "safety-ledger",
      reason: safetyLedger.reason?.trim() || `safety ledger state is ${safetyLedger.state}; forcing uncached full run`,
    });
  }
  if (options.diff.shallowReason) triggers.push({ group: "shallow-clone", reason: options.diff.shallowReason });
  return triggers;
}

function collectTestCoveredFiles(targets: readonly AffectedTarget[]): Set<string> {
  const covered = new Set<string>();
  for (const target of targets) {
    if (!target.commands.test?.length) continue;
    for (const file of target.files) covered.add(file);
  }
  return covered;
}

function collectUnclaimedTriggers(params: {
  diff: DiffCollection;
  config: SupermanConfig;
  claimed: ReadonlySet<string>;
  testCovered: ReadonlySet<string>;
  declaredAssets: ReadonlySet<string>;
}): ForceFullTrigger[] {
  const triggers: ForceFullTrigger[] = [];
  for (const touch of expandChangedPaths(params.diff.changedFiles)) {
    if (classifyForceFullPath(touch.path, params.config)) continue;
    if (isIgnorableDocumentation(touch.path, params.config, params.declaredAssets)) continue;
    if (!params.claimed.has(touch.path)) {
      triggers.push({ group: "unclaimed", file: touch.path, reason: `unclaimed non-ignored input: ${touch.path}` });
      continue;
    }
    if (!params.testCovered.has(touch.path)) {
      triggers.push({
        group: "unknown-ownership",
        file: touch.path,
        reason: `no test target covers changed input: ${touch.path}`,
      });
    }
  }
  return triggers;
}

function resolveTypecheckFallback(params: {
  forceFull: ForceFullRecord | null;
  config: SupermanConfig;
  diff: DiffCollection;
  verifiedTypecheckClaimed: ReadonlySet<string>;
  declaredAssets: ReadonlySet<string>;
  unavailableReasons: readonly string[];
}): TypecheckFallbackRecord | null {
  const { forceFull, config, diff, verifiedTypecheckClaimed, declaredAssets, unavailableReasons } = params;
  const fullCmd = config.gates.typecheck;
  if (forceFull) {
    return { reason: forceFull.reason, command: fullCmd };
  }
  const uncovered = expandChangedPaths(diff.changedFiles)
    .map((touch) => touch.path)
    .filter((path) => !verifiedTypecheckClaimed.has(path) && !isIgnorableDocumentation(path, config, declaredAssets))
    .sort(compareText);
  if (uncovered.length === 0) return null;
  const uniqueReasons = [...new Set(unavailableReasons)];
  const reason =
    uniqueReasons.length > 0
      ? uniqueReasons.join("; ")
      : `no verified compiler project graph covers ${uncovered[0]}; falling back to full typecheck`;
  return { reason, command: fullCmd };
}

function buildExecutionPolicy(params: {
  mode: "affected" | "full";
  stage: StageContext;
  safetyLedger: SafetyLedgerSummary;
}): AffectedExecutionPolicy {
  const { mode, stage, safetyLedger } = params;
  const isNightly = stage === "nightly";
  const ledgerUnsafe = safetyLedger.state !== "on" || safetyLedger.cacheQuarantines.length > 0;
  const cacheReuseAllowed = !isNightly && !ledgerUnsafe;
  const reason = isNightly
    ? "nightly always runs uncached full checks"
    : ledgerUnsafe
      ? safetyLedger.reason?.trim() || `cache reuse disabled while safety ledger is ${safetyLedger.state}`
      : undefined;
  return {
    selectionMode: mode,
    cacheReuseAllowed,
    uncachedFullRequired: mode === "full" && !cacheReuseAllowed,
    completeScopeGates: [...COMPLETE_SCOPE_GATES],
    freshOnlyGates: [...FRESH_ONLY_GATES],
    ...(reason ? { reason } : {}),
  };
}

function aggregateProviderRuns(runs: readonly ProviderRunResult[]): {
  claimed: Set<string>;
  verifiedTypecheckClaimed: Set<string>;
  unavailableReasons: string[];
  triggers: ForceFullTrigger[];
  contributions: TargetContribution[];
} {
  const claimed = new Set<string>();
  const verifiedTypecheckClaimed = new Set<string>();
  const blockedTypecheckFiles = new Set<string>();
  const unavailableReasons: string[] = [];
  const triggers: ForceFullTrigger[] = [];
  const contributions: TargetContribution[] = [];
  for (const run of runs) {
    for (const file of run.claimed) claimed.add(file);
    const verifiedSet = new Set(run.verifiedTypecheckClaimed);
    for (const file of verifiedSet) verifiedTypecheckClaimed.add(file);
    if (MONOREPO_PROVIDER_IDS.has(run.summary.id)) {
      for (const file of run.rootClaimed ?? run.claimed) {
        if (!verifiedSet.has(file)) blockedTypecheckFiles.add(file);
      }
    }
    if (run.typecheckUnavailableReason) unavailableReasons.push(run.typecheckUnavailableReason);
    triggers.push(...run.triggers);
    contributions.push(...run.targets);
  }
  for (const file of blockedTypecheckFiles) verifiedTypecheckClaimed.delete(file);
  return { claimed, verifiedTypecheckClaimed, unavailableReasons, triggers, contributions };
}

function collectDeclaredAssetSet(targets: readonly AffectedTarget[]): Set<string> {
  const assets = new Set<string>();
  for (const target of targets) {
    for (const asset of target.runtimeAssets ?? []) assets.add(asset);
    for (const nonImport of target.nonImportInputs ?? []) assets.add(nonImport);
  }
  return assets;
}

function collectCommandlessTargetTriggers(targets: readonly AffectedTarget[]): ForceFullTrigger[] {
  const triggers: ForceFullTrigger[] = [];
  for (const target of targets) {
    if (!target.commands.test?.length && !target.commands.typecheck?.length) {
      triggers.push({
        group: "unknown-ownership",
        provider: target.provider,
        reason: `selected target ${target.id} has no executable test or verified typecheck command`,
      });
    }
  }
  return triggers;
}

function assembleAffectedReceipt(params: {
  options: EvaluateChangeModelOptions;
  runs: readonly ProviderRunResult[];
  runtimeIdentity: AffectedRuntimeIdentity;
  criticalAcceptance: CriticalAcceptanceRecord;
  safetyLedger: SafetyLedgerSummary;
}): AffectedReceiptBlock {
  const { options, runs, runtimeIdentity, criticalAcceptance, safetyLedger } = params;
  const agg = aggregateProviderRuns(runs);
  const targets = mergeProviderTargets(agg.contributions, runtimeIdentity);
  const declaredAssets = collectDeclaredAssetSet(targets);
  const testCovered = collectTestCoveredFiles(targets);
  const forceFull = buildForceFullRecord([
    ...collectPreconditionTriggers(options, safetyLedger),
    ...collectFileForceFullTriggers(options.diff.changedFiles, options.config),
    ...agg.triggers,
    ...collectCommandlessTargetTriggers(targets),
    ...collectUnclaimedTriggers({
      diff: options.diff,
      config: options.config,
      claimed: agg.claimed,
      testCovered,
      declaredAssets,
    }),
  ]);
  const mode: "affected" | "full" = forceFull ? "full" : "affected";
  const providers = runs.map((run) => run.summary);
  return {
    mode,
    base: options.diff.base,
    head: options.diff.head,
    ...(options.diff.testedMergeSha ? { testedMergeSha: options.diff.testedMergeSha } : {}),
    ...(options.diff.evaluatedSha ? { evaluatedSha: options.diff.evaluatedSha } : {}),
    snapshotHash: options.diff.snapshotHash,
    modelHash: computeModelHash({
      base: options.diff.base,
      head: options.diff.head,
      evaluatedSha: options.diff.evaluatedSha,
      snapshotHash: options.diff.snapshotHash,
      runtimeIdentity,
      affectedConfig: options.config.affected,
      providerIds: providers.map((provider) => provider.id),
    }),
    changedFiles: options.diff.changedFiles,
    providers,
    targets,
    forceFull,
    typecheckFallback: resolveTypecheckFallback({
      forceFull,
      config: options.config,
      diff: options.diff,
      verifiedTypecheckClaimed: agg.verifiedTypecheckClaimed,
      declaredAssets,
      unavailableReasons: agg.unavailableReasons,
    }),
    safetyLedger,
    execution: buildExecutionPolicy({ mode, stage: options.stage ?? "affected", safetyLedger }),
    runtimeIdentity,
    criticalAcceptance,
  };
}

function isFullyClaimed(entry: ChangedFile, claimed: ReadonlySet<string>): boolean {
  const currentClaimed = claimed.has(normalizeRepoPath(entry.path));
  const oldClaimed = !entry.oldPath || claimed.has(normalizeRepoPath(entry.oldPath));
  return currentClaimed && oldClaimed;
}

async function runProvidersInPrecedenceOrder(
  candidates: readonly AffectedProvider[],
  diff: DiffCollection,
  repo: RepoContext,
): Promise<ProviderRunResult[]> {
  const monorepoCandidates = candidates.filter((provider) => MONOREPO_PROVIDER_IDS.has(provider.id));
  const otherCandidates = candidates.filter((provider) => !MONOREPO_PROVIDER_IDS.has(provider.id));

  const monorepoRuns: ProviderRunResult[] = [];
  const monorepoClaimed = new Set<string>();
  for (const provider of monorepoCandidates) {
    let activeDiff = diff;
    if (monorepoClaimed.size > 0) {
      const remaining = diff.changedFiles.filter((entry) => !isFullyClaimed(entry, monorepoClaimed));
      if (remaining.length === 0) continue;
      activeDiff = { ...diff, changedFiles: remaining };
    }
    const run = await runSingleProvider(provider, activeDiff, repo);
    if (!run) continue;
    monorepoRuns.push(run);
    for (const file of run.rootClaimed ?? run.claimed) monorepoClaimed.add(file);
  }

  const remainingChanged = diff.changedFiles.filter((entry) => !isFullyClaimed(entry, monorepoClaimed));
  const otherRepo: RepoContext = { ...repo, monorepoClaimed };

  const otherRuns = (
    await Promise.all(
      otherCandidates.map((provider) => {
        if (DOWNSTREAM_OF_MONOREPO_IDS.has(provider.id) && monorepoClaimed.size > 0) {
          if (remainingChanged.length === 0) return Promise.resolve(undefined);
          return runSingleProvider(provider, { ...diff, changedFiles: remainingChanged }, otherRepo);
        }
        return runSingleProvider(provider, diff, otherRepo);
      }),
    )
  ).filter((entry): entry is ProviderRunResult => entry !== undefined);

  return [...monorepoRuns, ...otherRuns].sort((left, right) => compareText(left.summary.id, right.summary.id));
}

/** Pure change-model evaluator given resolved Git diff, config, and providers. */
export async function evaluateChangeModel(options: EvaluateChangeModelOptions): Promise<AffectedReceiptBlock> {
  const safetyLedger: SafetyLedgerSummary = {
    ...(options.safetyLedger ?? DEFAULT_SAFETY_LEDGER),
    cacheQuarantines: [...(options.safetyLedger?.cacheQuarantines ?? [])].sort(compareText),
  };
  const [runtimeIdentity, bootstrapRaw] = await Promise.all([
    resolveRuntimeIdentity({
      evaluatedFiles: options.diff.evaluatedFiles,
      readContent: options.diff.readContent,
      host: options.host,
      overrides: options.runtimeOverrides,
    }),
    options.criticalCases ? Promise.resolve(undefined) : options.diff.readContent(".superman/ci/bootstrap.json"),
  ]);
  const criticalAcceptance = buildCriticalAcceptance(
    options.criticalCases ?? parseCriticalCasesFromBootstrap(bootstrapRaw ?? ""),
  );
  const repo: RepoContext = {
    root: options.root,
    config: options.config,
    baseFiles: options.diff.baseFiles,
    candidateFiles: options.diff.candidateFiles,
    staged: options.diff.staged,
    host: options.host,
    env: options.env,
    readBlob: options.diff.readBlob,
  };
  const candidates = resolveProviders(options.config, options.providers);
  const runs = await runProvidersInPrecedenceOrder(candidates, options.diff, repo);
  return assembleAffectedReceipt({ options, runs, runtimeIdentity, criticalAcceptance, safetyLedger });
}

/** Resolves the Git diff and computes the `AffectedReceiptBlock` for a repository. */
export async function computeAffectedForRepo(
  options: ComputeRepoAffectedOptions,
): Promise<{ ok: true; model: AffectedReceiptBlock } | { ok: false; error: string }> {
  const target = { host: options.host, env: options.env };
  const diffResult = options.staged
    ? await collectStagedDiff(options.root, target)
    : await collectBranchDiff({
        root: options.root,
        baseRef: options.baseRef,
        baseSha: options.baseSha,
        headSha: options.headSha,
        testedMergeSha: options.testedMergeSha,
        evaluatedSha: options.evaluatedSha,
        branch: options.branch,
        baseBranch: options.config.forge.baseBranch,
        target,
      });
  if (!diffResult.ok) return diffResult;
  return { ok: true, model: await evaluateChangeModel({ ...options, diff: diffResult.diff }) };
}
