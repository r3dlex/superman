import type { SafetyLedgerSummary } from "../affected/types.ts";
import { asObject } from "../core/json.ts";
import type { ReceiptResultInput } from "../receipt.ts";
import { evaluateCachePermission, isCacheEligibleGate } from "./eligibility.ts";
import { computeGateCacheKey } from "./key.ts";
import {
  CACHE_ENTRY_SCHEMA,
  readActionsCacheEntry,
  readLocalCacheEntry,
  resolveActionsNamespace,
  validateCacheEntry,
  writeActionsCacheEntry,
  writeLocalCacheEntry,
} from "./store.ts";
import type {
  AttemptProvenance,
  CacheEligibleGate,
  GateCacheEntry,
  GateCacheKeyInput,
  RemoteCacheLookup,
  StalePassLockoutRecord,
} from "./types.ts";

type CachedGateExecutionConfig = {
  local: boolean;
  actions: boolean;
  localDir?: string;
  actionsDir?: string;
  baseBranch: string;
  eventName?: string;
  prNumber?: string;
  githubRef?: string;
  githubHeadRef?: string;
  lockouts?: readonly StalePassLockoutRecord[];
  globalLockoutReason?: string;
  remoteReader?: RemoteCacheLookup;
};

export type ExecuteCachedGateParams = {
  gate: string;
  target: string;
  stage: "pre-pr" | "ci" | "nightly";
  keyInput: GateCacheKeyInput;
  attempt: AttemptProvenance;
  safetyLedger: SafetyLedgerSummary;
  config: CachedGateExecutionConfig;
  executeFresh: () => Promise<ReceiptResultInput>;
  pendingWrites?: Array<() => void>;
  now?: () => Date;
};

export type ExecuteCachedGateOutcome = {
  result: ReceiptResultInput;
  hit: boolean;
  key?: string;
  uncachedFullRequired: boolean;
  rejectedReasons: string[];
  incompleteReasons: string[];
  permissionReasons: string[];
};

function buildHitResult(
  gate: string,
  target: string,
  entry: GateCacheEntry,
  attempt: AttemptProvenance,
): ReceiptResultInput {
  return {
    gate,
    target,
    status: "pass",
    ...(entry.result.toolVersion ? { toolVersion: entry.result.toolVersion } : {}),
    ...(entry.result.metrics ? { metrics: entry.result.metrics } : {}),
    ...(entry.result.advisories ? { advisories: entry.result.advisories } : {}),
    cached: {
      key: entry.key,
      tier: entry.tier,
      producerSha: entry.producerSha,
    },
    evidence: {
      cacheAttempt: {
        hit: true,
        tier: entry.tier,
        namespace: entry.namespace,
        currentRunId: attempt.runId,
        currentAttempt: attempt.attempt,
        ...(attempt.workerId ? { currentWorkerId: attempt.workerId } : {}),
        producerRunId: entry.producerRunId,
        producerAttempt: entry.producerAttempt,
        ...(entry.producerWorkerId ? { producerWorkerId: entry.producerWorkerId } : {}),
        producerBranch: entry.producerBranch,
        producerRefKind: entry.producerRefKind,
      },
    },
  };
}

function attachFreshAttemptEvidence(
  fresh: ReceiptResultInput,
  target: string,
  attempt: AttemptProvenance,
  meta: { rejectedReasons: string[]; incompleteReasons: string[]; permissionReasons: string[]; key?: string },
): ReceiptResultInput {
  const existingEv = asObject(fresh.evidence);
  const { cached: _stripCached, ...withoutCached } = fresh;
  return {
    ...withoutCached,
    target: fresh.target ?? target,
    evidence: {
      ...existingEv,
      cacheAttempt: {
        hit: false,
        currentRunId: attempt.runId,
        currentAttempt: attempt.attempt,
        ...(attempt.workerId ? { currentWorkerId: attempt.workerId } : {}),
        ...(meta.key ? { key: meta.key } : {}),
        ...(meta.rejectedReasons.length ? { rejectedReasons: meta.rejectedReasons } : {}),
        ...(meta.incompleteReasons.length ? { incompleteReasons: meta.incompleteReasons } : {}),
        ...(meta.permissionReasons.length ? { permissionReasons: meta.permissionReasons } : {}),
      },
    },
  };
}

async function lookupCachedEntry(params: {
  gate: CacheEligibleGate;
  target: string;
  key: string;
  keyInput: GateCacheKeyInput;
  attempt: AttemptProvenance;
  config: CachedGateExecutionConfig;
  localAllowed: boolean;
  readNamespaces: readonly string[];
  consumerRefKind: "main" | "pr";
  rejectedReasons: string[];
}): Promise<GateCacheEntry | undefined> {
  const {
    gate,
    target,
    key,
    keyInput,
    attempt,
    config,
    localAllowed,
    readNamespaces,
    consumerRefKind,
    rejectedReasons,
  } = params;
  const corpusScope = keyInput.comparisonInputs.corpusScope;
  if (localAllowed && config.localDir) {
    const local = readLocalCacheEntry(config.localDir, {
      key,
      gate,
      target,
      repo: attempt.repo,
      consumerRefKind: "local",
      corpusScope,
    });
    if (local.hit) return local.entry;
    if (local.rejectionReason) rejectedReasons.push(`local: ${local.rejectionReason}`);
  }
  if (config.actions && config.actionsDir) {
    const actions = readActionsCacheEntry(
      config.actionsDir,
      {
        key,
        gate,
        target,
        repo: attempt.repo,
        allowedNamespaces: readNamespaces,
        consumerRefKind,
        corpusScope,
      },
      { os: keyInput.os, arch: keyInput.arch, gate, target },
    );
    if (actions.hit) return actions.entry;
    if (actions.rejectionReason) rejectedReasons.push(`actions: ${actions.rejectionReason}`);
  }
  if (config.remoteReader) {
    const remote = await config.remoteReader({ key, gate, target, repo: attempt.repo, consumerRefKind, corpusScope });
    if (remote.hit) {
      const checked = validateCacheEntry(remote.entry, {
        key,
        gate,
        target,
        repo: attempt.repo,
        tier: "remote",
        consumerRefKind,
        corpusScope,
      });
      if (checked.ok) return checked.entry;
      rejectedReasons.push(`remote: ${checked.reason}`);
    } else if (remote.rejectionReason) {
      rejectedReasons.push(`remote: ${remote.rejectionReason}`);
    }
  }
  return undefined;
}

function storePassedEntry(params: {
  gate: CacheEligibleGate;
  target: string;
  key: string;
  keyInput: GateCacheKeyInput;
  attempt: AttemptProvenance;
  config: CachedGateExecutionConfig;
  localAllowed: boolean;
  writeNamespace: string;
  refKind: "main" | "pr";
  fresh: ReceiptResultInput;
  recordedAt: string;
}): void {
  const { gate, target, key, keyInput, attempt, config, localAllowed, writeNamespace, refKind, fresh, recordedAt } =
    params;
  const baseEntry: Omit<GateCacheEntry, "tier" | "namespace" | "producerRefKind"> = {
    schema: CACHE_ENTRY_SCHEMA,
    key,
    innerKeyDigest: key,
    gate,
    target,
    producerBranch: attempt.branch,
    producerSha: attempt.sha,
    producerRunId: attempt.runId,
    producerAttempt: attempt.attempt,
    ...(attempt.workerId ? { producerWorkerId: attempt.workerId } : {}),
    corpusScope: keyInput.comparisonInputs.corpusScope,
    repo: attempt.repo,
    recordedAt,
    result: {
      status: "pass",
      ...(fresh.toolVersion ? { toolVersion: fresh.toolVersion } : {}),
      ...(fresh.metrics ? { metrics: fresh.metrics } : {}),
      ...(fresh.advisories ? { advisories: fresh.advisories } : {}),
    },
  };
  if (localAllowed && config.localDir) {
    writeLocalCacheEntry(config.localDir, {
      ...baseEntry,
      tier: "local",
      namespace: "local",
      producerRefKind: "local",
    });
  }
  if (config.actions && config.actionsDir) {
    writeActionsCacheEntry(
      config.actionsDir,
      {
        ...baseEntry,
        tier: "actions",
        namespace: writeNamespace,
        producerRefKind: refKind,
      },
      { os: keyInput.os, arch: keyInput.arch, gate, target },
    );
  }
}

export async function executeCachedGateCheck(params: ExecuteCachedGateParams): Promise<ExecuteCachedGateOutcome> {
  const { gate, target, stage, keyInput, attempt, safetyLedger, config, executeFresh } = params;
  const now = params.now ?? (() => new Date());
  const actionsNs = resolveActionsNamespace({
    branch: attempt.branch,
    baseBranch: config.baseBranch,
    eventName: config.eventName,
    prNumber: config.prNumber,
    githubRef: config.githubRef,
    githubHeadRef: config.githubHeadRef,
  });
  const localAllowed = stage === "pre-pr" && config.local && Boolean(config.localDir);
  const permission = evaluateCachePermission({
    gate,
    stage,
    safetyLedger,
    cacheEnabled: localAllowed || config.actions || Boolean(config.remoteReader),
    lockouts: config.lockouts,
    globalLockoutReason: config.globalLockoutReason,
    runtimeProfileApproved: keyInput.runtimeIdentity.profileApproved,
    corpusScope: keyInput.comparisonInputs.corpusScope,
  });
  if (permission.policyRefusal) {
    return {
      result: { gate, target, status: "fail", kind: "policy-refusal", reason: permission.policyRefusal },
      hit: false,
      uncachedFullRequired: true,
      rejectedReasons: [permission.policyRefusal],
      incompleteReasons: [],
      permissionReasons: permission.reasons,
    };
  }
  const keyRes = computeGateCacheKey(keyInput);
  const rejectedReasons: string[] = [];
  const incompleteReasons = keyRes.ok ? [] : keyRes.reasons;
  if (keyRes.ok && permission.readAllowed && isCacheEligibleGate(gate)) {
    const hitEntry = await lookupCachedEntry({
      gate,
      target,
      key: keyRes.key,
      keyInput,
      attempt,
      config,
      localAllowed,
      readNamespaces: actionsNs.readNamespaces,
      consumerRefKind: actionsNs.refKind,
      rejectedReasons,
    });
    if (hitEntry) {
      return {
        result: buildHitResult(gate, target, hitEntry, attempt),
        hit: true,
        key: keyRes.key,
        uncachedFullRequired: false,
        rejectedReasons,
        incompleteReasons,
        permissionReasons: [],
      };
    }
  }
  const fresh = await executeFresh();
  if (fresh.status === "pass" && keyRes.ok && permission.writeAllowed && isCacheEligibleGate(gate)) {
    const recordedAt = now().toISOString();
    const persist = () =>
      storePassedEntry({
        gate,
        target,
        key: keyRes.key,
        keyInput,
        attempt,
        config,
        localAllowed,
        writeNamespace: actionsNs.writeNamespace,
        refKind: actionsNs.refKind,
        fresh,
        recordedAt,
      });
    if (params.pendingWrites) params.pendingWrites.push(persist);
    else persist();
  }
  return {
    result: attachFreshAttemptEvidence(fresh, target, attempt, {
      rejectedReasons,
      incompleteReasons,
      permissionReasons: permission.reasons,
      key: keyRes.ok ? keyRes.key : undefined,
    }),
    hit: false,
    key: keyRes.ok ? keyRes.key : undefined,
    uncachedFullRequired: permission.uncachedFullRequired || !keyRes.ok,
    rejectedReasons,
    incompleteReasons,
    permissionReasons: permission.reasons,
  };
}
