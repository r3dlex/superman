import { join } from "node:path";
import { normalizeRepoPath } from "../affected/forceFull.ts";
import { computeAffectedPolicyHash, resolveSafetyLedger } from "../affected/safetyLedger.ts";
import type { SafetyLedgerSummary } from "../affected/types.ts";
import type { SupermanConfig } from "../config.ts";
import { nonEmptyText } from "../core/json.ts";
import type { ReceiptResultInput } from "../receipt.ts";
import { findActiveLockout, isGateQuarantined, readLockouts } from "./eligibility.ts";
import { type ExecuteCachedGateOutcome, executeCachedGateCheck } from "./executor.ts";
import { validateStageIdentities } from "./key.ts";
import { canAttemptRemoteRead, createRemoteCacheReader } from "./remoteTransport.ts";
import {
  type LatestTrustedAuditIdentity,
  type SafetyLedgerExecutionBinding,
  type SafetyLedgerRuntimeBinding,
  verifySafetyLedgerEnvelope,
} from "./safetyLedgerEnvelope.ts";
import {
  buildDefaultExecutionIdentity,
  buildDefaultRuntimeIdentity,
  buildUnitKeyInput,
  type PrepareStageCacheParams,
  type StageGateCacheUnitInput,
} from "./stageInputs.ts";
import { resolveActionsNamespace, resolveLocalCacheDirectory } from "./store.ts";
import type { AttemptProvenance, GateCacheRuntimeOptions, StalePassLockoutRecord } from "./types.ts";

export type { PrepareStageCacheParams };

export type StageGateCacheContext =
  | {
      active: false;
      policyRefusal?: undefined;
      stageUncachedFullRequired: false;
      stageUncachedFullReason?: undefined;
    }
  | {
      active: true;
      localDir?: string;
      actionsDir?: string;
      readNamespaces: string[];
      policyRefusal?: string;
      stageUncachedFullRequired: boolean;
      stageUncachedFullReason?: string;
      runUnit: (
        unit: StageGateCacheUnitInput,
        executeFresh: () => Promise<ReceiptResultInput>,
      ) => Promise<ExecuteCachedGateOutcome>;
      commitPendingWrites: () => void;
    };

function parseAttemptNumber(raw: string | undefined): number {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 2 ? parsed : 1;
}

function resolveStageCacheFlags(params: {
  stage: "pre-pr" | "ci" | "nightly";
  config?: SupermanConfig;
  gateCache?: GateCacheRuntimeOptions;
  env: Record<string, string | undefined>;
}): {
  localEnabled: boolean;
  actionsDir: string | undefined;
  actionsEnabled: boolean;
  remoteReady: boolean;
  active: boolean;
} {
  const cacheCfg = params.config?.affected?.cache;
  const localEnabled =
    params.stage === "pre-pr" && (cacheCfg?.local === true || Boolean(params.gateCache?.localCacheDir));
  const actionsDir = params.gateCache?.actionsCacheDir ?? nonEmptyText(params.env.SUPERMAN_ACTIONS_CACHE_DIR);
  const actionsEnabled = cacheCfg?.actions === true || Boolean(actionsDir);
  const remoteReady =
    params.stage !== "nightly" &&
    (Boolean(params.gateCache?.remoteReader) ||
      canAttemptRemoteRead({ config: cacheCfg?.remote, env: params.env }).ready);
  return {
    localEnabled,
    actionsDir,
    actionsEnabled,
    remoteReady,
    active: localEnabled || actionsEnabled || remoteReady || Boolean(params.gateCache),
  };
}

export function isStageGateCacheActive(params: {
  stage: "pre-pr" | "ci" | "nightly";
  config?: SupermanConfig;
  gateCache?: GateCacheRuntimeOptions;
  env: Record<string, string | undefined>;
}): boolean {
  return resolveStageCacheFlags(params).active;
}

export function resolveRepoSafetyLedger(params: {
  root: string;
  repo: string;
  baseBranch?: string;
  affected?: SupermanConfig["affected"];
  activeProviders?: readonly string[];
  trustedPublicKey?: string | null;
  latestTrustedAudit?: LatestTrustedAuditIdentity;
  expectedRuntimeBinding?: SafetyLedgerRuntimeBinding;
  expectedExecutionBinding?: SafetyLedgerExecutionBinding;
  requireSignedLedger?: boolean;
  now: () => Date;
  env: Record<string, string | undefined>;
}): SafetyLedgerSummary {
  const configuredPublicKey =
    nonEmptyText(params.trustedPublicKey) ?? nonEmptyText(params.affected?.cache?.remote.publicKey);
  const requireSigned = Boolean(
    params.requireSignedLedger ||
      configuredPublicKey ||
      params.latestTrustedAudit ||
      params.expectedRuntimeBinding ||
      params.expectedExecutionBinding,
  );
  return resolveSafetyLedger({
    root: params.root,
    repo: params.repo,
    maxAgeHours: params.affected?.safetyLedgerMaxAgeHours,
    ...(params.activeProviders ? { activeProviders: params.activeProviders } : {}),
    ...(params.affected
      ? {
          policyHash: computeAffectedPolicyHash(params.affected),
          missResetAt: params.affected.missResetAt ?? null,
          cacheResetAt: params.affected.cache?.resetAt ?? null,
        }
      : {}),
    ...(requireSigned
      ? {
          requireSigned: true,
          verifySignedEnvelope: (doc, ctx) =>
            verifySafetyLedgerEnvelope(doc, {
              trustedPublicKey: configuredPublicKey ?? "",
              latestTrustedAudit: params.latestTrustedAudit,
              repo: ctx.repo,
              baseBranch: params.baseBranch,
              maxAgeHours: ctx.maxAgeHours,
              nowMs: ctx.nowMs,
              policyHash: ctx.policyHash,
              activeProviders: ctx.activeProviders,
              missResetAt: ctx.missResetAt,
              cacheResetAt: ctx.cacheResetAt,
              expectedRuntime: params.expectedRuntimeBinding,
              expectedExecution: params.expectedExecutionBinding,
            }),
        }
      : {}),
    now: params.now,
    env: params.env,
  });
}

export async function prepareStageGateCache(params: PrepareStageCacheParams): Promise<StageGateCacheContext> {
  const { localEnabled, actionsDir, actionsEnabled, remoteReady, active } = resolveStageCacheFlags(params);
  if (!active) {
    return {
      active: false,
      stageUncachedFullRequired: false,
    };
  }
  const normalizedCandidates = params.candidateFiles.map(normalizeRepoPath);
  const executionIdentity = buildDefaultExecutionIdentity(params);
  const runtimeIdentity = buildDefaultRuntimeIdentity(params, normalizedCandidates);
  const actionsNs = resolveActionsNamespace({
    branch: params.branch,
    baseBranch: params.baseBranch,
    eventName: params.env.GITHUB_EVENT_NAME,
    prNumber: params.env.SUPERMAN_PR_NUMBER,
    githubRef: params.env.GITHUB_REF,
    githubHeadRef: params.env.GITHUB_HEAD_REF,
  });
  const attempt: AttemptProvenance = {
    runId: params.gateCache?.attempt?.runId ?? nonEmptyText(params.env.GITHUB_RUN_ID) ?? "local",
    attempt: params.gateCache?.attempt?.attempt ?? parseAttemptNumber(params.env.GITHUB_RUN_ATTEMPT),
    ...((params.gateCache?.attempt?.workerId ?? nonEmptyText(params.env.SUPERMAN_WORKER_ID))
      ? { workerId: params.gateCache?.attempt?.workerId ?? nonEmptyText(params.env.SUPERMAN_WORKER_ID) }
      : {}),
    branch: params.branch,
    refKind: actionsNs.refKind,
    sha: params.evaluatedSha,
    repo: params.config?.forge.repo ?? "unknown/repo",
  };
  const activeProviders = params.affectedModel?.providers.length
    ? params.affectedModel.providers.map((p) => p.id)
    : Array.isArray(params.config?.affected?.providers)
      ? params.config.affected.providers
      : undefined;
  const safetyLedger: SafetyLedgerSummary =
    params.safetyLedger ??
    resolveRepoSafetyLedger({
      root: params.root,
      repo: attempt.repo,
      baseBranch: params.baseBranch,
      affected: params.config?.affected,
      activeProviders,
      latestTrustedAudit: params.gateCache?.latestTrustedAudit,
      requireSignedLedger: params.gateCache?.requireSignedLedger,
      now: params.now,
      env: params.env,
    });
  let localDir = localEnabled ? params.gateCache?.localCacheDir : undefined;
  let globalLockoutReason: string | undefined = params.dirtyWorkingTreeReason;
  const lockouts: StalePassLockoutRecord[] = [...(params.gateCache?.lockouts ?? [])];
  let lockoutsPath: string | undefined = params.gateCache?.localCacheDir
    ? join(params.gateCache.localCacheDir, "lockouts.json")
    : undefined;
  if (!lockoutsPath) {
    const resolvedLocal = await resolveLocalCacheDirectory(params.root, params.gitTarget);
    if (resolvedLocal.ok) {
      if (localEnabled) localDir = resolvedLocal.dir;
      lockoutsPath = resolvedLocal.lockoutsPath;
    } else {
      globalLockoutReason = resolvedLocal.reason;
    }
  }
  if (lockoutsPath) {
    const loaded = readLockouts(lockoutsPath);
    if (loaded.ok) lockouts.push(...loaded.records);
    else globalLockoutReason = loaded.reason;
  }
  const policyRefusal =
    runtimeIdentity.profileApproved === false ? "missing required runtime/profile approval (§5.10)" : undefined;
  const identityErr = validateStageIdentities(executionIdentity, runtimeIdentity);
  const safetyLedgerReason =
    safetyLedger.state !== "on"
      ? (safetyLedger.reason ?? `safety ledger state ${safetyLedger.state} forces uncached full checks`)
      : undefined;
  const quarantinedG2 = (["G2-coverage", "G2-test", "G2-typecheck"] as const).find((gate) =>
    isGateQuarantined(gate, safetyLedger.cacheQuarantines),
  );
  const g2QuarantineReason = quarantinedG2 ? `safety ledger cache quarantine active for ${quarantinedG2}` : undefined;
  const activeG2Lockout =
    findActiveLockout("G2-coverage", lockouts, globalLockoutReason) ??
    findActiveLockout("G2-test", lockouts, globalLockoutReason) ??
    findActiveLockout("G2-typecheck", lockouts, globalLockoutReason);
  const stageUncachedFullReason = identityErr ?? safetyLedgerReason ?? g2QuarantineReason ?? activeG2Lockout?.reason;
  const stageUncachedFullRequired = Boolean(stageUncachedFullReason);
  const remoteCfg = params.config?.affected?.cache?.remote;
  const remoteReader =
    params.gateCache?.remoteReader ??
    (remoteReady && remoteCfg
      ? createRemoteCacheReader({ config: remoteCfg, env: params.env, now: params.now })
      : undefined);
  const pendingWrites: Array<() => void> = [];
  const runUnit = (
    unit: StageGateCacheUnitInput,
    executeFresh: () => Promise<ReceiptResultInput>,
  ): Promise<ExecuteCachedGateOutcome> => {
    const keyInput = buildUnitKeyInput(unit, params, normalizedCandidates, { executionIdentity, runtimeIdentity });
    return executeCachedGateCheck({
      gate: unit.gate,
      target: unit.target,
      stage: params.stage,
      keyInput,
      attempt,
      safetyLedger,
      config: {
        local: localEnabled,
        actions: actionsEnabled,
        localDir,
        actionsDir,
        baseBranch: params.baseBranch,
        eventName: params.env.GITHUB_EVENT_NAME,
        prNumber: params.env.SUPERMAN_PR_NUMBER,
        githubRef: params.env.GITHUB_REF,
        githubHeadRef: params.env.GITHUB_HEAD_REF,
        lockouts,
        globalLockoutReason: unit.bypassCacheReason || globalLockoutReason,
        remoteReader,
      },
      executeFresh,
      pendingWrites,
      now: params.now,
    });
  };
  return {
    active: true,
    localDir,
    actionsDir,
    readNamespaces: actionsNs.readNamespaces,
    policyRefusal,
    stageUncachedFullRequired,
    stageUncachedFullReason,
    runUnit,
    commitPendingWrites: () => {
      for (const persist of pendingWrites.splice(0)) persist();
    },
  };
}
