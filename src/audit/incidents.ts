import { compareText } from "../affected/forceFull.ts";
import { parseStrictUtcTimestamp } from "../affected/safetyLedger.ts";
import type {
  SafetyLedgerPayload,
  SafetyLedgerProviderIncidence,
  SafetyLedgerProviderState,
} from "../cache/safetyLedgerEnvelope.ts";
import { nonEmptyText } from "../core/json.ts";
import { evaluateAuditLegs } from "./evidence.ts";
import { MAX_REPLAY_CANDIDATES, runBoundedCulpritReplay } from "./replay.ts";
import type {
  AuditSafetyEvaluationInput,
  AuditSafetyEvaluationResult,
  CacheQuarantineRecord,
  CandidatePrRecord,
  FlakeIncident,
  LookupMissEvent,
  SelectedTargetFailure,
  SelectionMissIncident,
  SelectionQuarantineRecord,
  StaleCachedPassIncident,
  UnresolvedIncident,
} from "./types.ts";

const MAX_FUTURE_SKEW_MS = 60_000;

export type RollingIncidenceResult = {
  windowPrCount: number;
  selectionMissRate: number | null;
  providerIncidence: Record<string, SafetyLedgerProviderIncidence>;
};

function resolveWindowCap(windowSize: number | undefined): number {
  const raw = windowSize ?? MAX_REPLAY_CANDIDATES;
  return Number.isSafeInteger(raw) && raw >= 1 ? Math.min(MAX_REPLAY_CANDIDATES, raw) : MAX_REPLAY_CANDIDATES;
}

export function computeRollingPrIncidence(params: {
  candidatePrs: readonly CandidatePrRecord[];
  selectionMisses: readonly SelectionMissIncident[];
  configuredProviders: readonly string[];
  windowSize?: number;
}): RollingIncidenceResult {
  const cap = resolveWindowCap(params.windowSize);
  const windowPrs = params.candidatePrs.filter((pr) => pr.mode === "affected").slice(-cap);
  const windowPrNumbers = new Set(windowPrs.map((pr) => pr.pr));
  const missedPrNumbers = new Set<number>();
  for (const miss of params.selectionMisses) {
    if (windowPrNumbers.has(miss.pr)) missedPrNumbers.add(miss.pr);
  }
  const windowPrCount = windowPrs.length;
  const selectionMissRate = windowPrCount === 0 ? null : missedPrNumbers.size / windowPrCount;

  const providerSet = new Set<string>(params.configuredProviders);
  for (const pr of windowPrs) {
    for (const provider of pr.providers) providerSet.add(provider);
  }
  for (const miss of params.selectionMisses) providerSet.add(miss.provider);

  const providerIncidence: Record<string, SafetyLedgerProviderIncidence> = {};
  for (const provider of [...providerSet].sort(compareText)) {
    const providerPrs = windowPrs.filter((pr) => pr.providers.includes(provider));
    const providerPrNumbers = new Set(providerPrs.map((pr) => pr.pr));
    const providerMissedPrs = new Set<number>();
    for (const miss of params.selectionMisses) {
      if (miss.provider === provider && providerPrNumbers.has(miss.pr)) {
        providerMissedPrs.add(miss.pr);
      }
    }
    const affectedPrCount = providerPrs.length;
    const missPrCount = providerMissedPrs.size;
    providerIncidence[provider] = {
      prCount: windowPrCount,
      affectedPrCount,
      missPrCount,
      rate: affectedPrCount === 0 ? null : missPrCount / affectedPrCount,
    };
  }
  return { windowPrCount, selectionMissRate, providerIncidence };
}

function resolveImplicatedProvider(explicit: string | undefined, culprit: CandidatePrRecord): string | undefined {
  const declared = nonEmptyText(explicit);
  if (declared) return declared;
  if (culprit.providers.length === 1) return nonEmptyText(culprit.providers[0]);
  return undefined;
}

function makeTargetUnresolved(
  kind: UnresolvedIncident["kind"],
  obs: AuditSafetyEvaluationInput["observations"][number],
  candidatePrs: readonly number[],
  reason: string,
): UnresolvedIncident {
  return {
    kind,
    gate: obs.gate,
    targetId: obs.targetId,
    ...(obs.provider ? { provider: obs.provider } : {}),
    candidatePrs: [...candidatePrs],
    reason,
  };
}

function sanitizeAuditReset(
  field: "missResetAt" | "cacheResetAt",
  raw: string | null | undefined,
  nowMs: number,
  candidatePrs: readonly number[],
  unresolved: UnresolvedIncident[],
): string | null {
  if (raw === null || raw === undefined) return null;
  const text = nonEmptyText(raw);
  const ms = text ? parseStrictUtcTimestamp(text) : undefined;
  if (ms === undefined || ms > nowMs + MAX_FUTURE_SKEW_MS) {
    unresolved.push({
      kind: "untrusted-evidence",
      candidatePrs: [...candidatePrs],
      reason: `audit ${field} is invalid or future-dated: ${String(raw)}`,
    });
    return null;
  }
  return text as string;
}

function isWildcardProvider(provider: string): boolean {
  return provider === "*" || provider === "all";
}

function buildSafetyLedgerPayload(params: {
  input: AuditSafetyEvaluationInput;
  legTrusted: boolean;
  unavailableCount: number;
  unresolved: readonly UnresolvedIncident[];
  incidence: RollingIncidenceResult;
  selectionQuarantines: readonly SelectionQuarantineRecord[];
  cacheQuarantines: readonly CacheQuarantineRecord[];
  missResetAt: string | null;
  cacheResetAt: string | null;
  updatedAt: string;
}): SafetyLedgerPayload {
  const { input, legTrusted, unavailableCount, unresolved, incidence, selectionQuarantines, cacheQuarantines } = params;
  const activeSelection = selectionQuarantines.filter((rec) => rec.status === "quarantined");
  const activeCache = cacheQuarantines.filter((rec) => rec.status === "quarantined");
  const repoSelectionDisabled =
    !legTrusted ||
    unresolved.length > 0 ||
    activeSelection.some((rec) => rec.scope === "repository" || isWildcardProvider(rec.provider));

  const providers: Record<string, SafetyLedgerProviderState> = {};
  const providerQuarantines: string[] = [];
  const activeQuarantinedProviders = activeSelection
    .map((rec) => rec.provider)
    .filter((provider) => !isWildcardProvider(provider));
  const allProviders = [
    ...new Set([
      ...input.configuredProviders,
      ...Object.keys(incidence.providerIncidence),
      ...activeQuarantinedProviders,
    ]),
  ].sort(compareText);
  for (const provider of allProviders) {
    const directlyQuarantined = activeSelection.some((rec) => rec.provider === provider);
    if (repoSelectionDisabled || directlyQuarantined) {
      providers[provider] = "quarantined";
      providerQuarantines.push(provider);
    } else {
      providers[provider] = "on";
    }
  }
  const activeCacheGates = [...new Set(activeCache.map((rec) => rec.gate))].sort(compareText);
  const checkedProviders = input.configuredProviders.length > 0 ? input.configuredProviders : allProviders;
  const allConfiguredQuarantined =
    checkedProviders.length > 0 && checkedProviders.every((id) => providers[id] !== "on");
  const state: SafetyLedgerPayload["state"] = repoSelectionDisabled || allConfiguredQuarantined ? "quarantined" : "on";

  const reasonParts: string[] = [];
  if (!legTrusted) reasonParts.push("audit execution or runtime evidence is untrusted");
  if (unresolved.length > 0) reasonParts.push(`${unresolved.length} unresolved attribution incident(s)`);
  if (providerQuarantines.length > 0) reasonParts.push(`quarantined providers: ${providerQuarantines.join(", ")}`);
  if (activeCacheGates.length > 0) reasonParts.push(`quarantined caches: ${activeCacheGates.join(", ")}`);

  return {
    version: 1,
    ledgerKind: "optimization-safety",
    repo: input.repo,
    baseBranch: input.baseBranch,
    state,
    updatedAt: params.updatedAt,
    policyHash: input.policyHash,
    audit: input.audit,
    providers,
    providerQuarantines,
    cacheQuarantines: activeCacheGates,
    selectionMissRate: incidence.selectionMissRate,
    windowPrCount: incidence.windowPrCount,
    providerIncidence: incidence.providerIncidence,
    missResetAt: params.missResetAt,
    cacheResetAt: params.cacheResetAt,
    recoveryActivations: [...(input.recoveryActivations ?? [])],
    runtimeIdentity: input.ledgerRuntimeBinding,
    executionBinding: input.ledgerExecutionBinding,
    unresolvedIncidents: unresolved.length,
    unavailableSelfHostedAttempts: unavailableCount,
    ...(reasonParts.length > 0 ? { reason: reasonParts.join("; ") } : {}),
  };
}

export async function evaluateAuditSafetyState(
  input: AuditSafetyEvaluationInput,
): Promise<AuditSafetyEvaluationResult> {
  const rawStartedAtMs = input.startedAtMs ?? input.now();
  const startedAtMs = Number.isFinite(rawStartedAtMs) ? rawStartedAtMs : 0;
  const detectedAt = new Date(startedAtMs).toISOString();
  const cap = resolveWindowCap(input.windowSize);

  const legEvaluation = evaluateAuditLegs({
    attempts: input.legAttempts,
    requiredPlatforms: input.requiredPlatforms,
    expectedProfiles: input.expectedProfiles,
    expectedRuntime: input.expectedRuntime,
    expectedTools: input.expectedTools,
    expectedRunId: input.audit.runId,
  });

  const selectionMisses: SelectionMissIncident[] = [];
  const staleCachedPasses: StaleCachedPassIncident[] = [];
  const failedTargets: SelectedTargetFailure[] = [];
  const flakes: FlakeIncident[] = [];
  const lookupMisses: LookupMissEvent[] = [];
  const unresolved: UnresolvedIncident[] = [];
  const newSelectionQuarantines: SelectionQuarantineRecord[] = [];
  const newCacheQuarantines: CacheQuarantineRecord[] = [];
  const allCandidatePrNumbers = input.candidatePrs.map((pr) => pr.pr);

  if (!Number.isFinite(rawStartedAtMs)) {
    unresolved.push({
      kind: "untrusted-evidence",
      candidatePrs: allCandidatePrNumbers,
      reason: "audit start clock timestamp is invalid",
    });
  }

  const missResetAt = sanitizeAuditReset(
    "missResetAt",
    input.missResetAt,
    startedAtMs,
    allCandidatePrNumbers,
    unresolved,
  );
  const cacheResetAt = sanitizeAuditReset(
    "cacheResetAt",
    input.cacheResetAt,
    startedAtMs,
    allCandidatePrNumbers,
    unresolved,
  );

  if (!legEvaluation.trusted) {
    unresolved.push({
      kind: "untrusted-evidence",
      candidatePrs: allCandidatePrNumbers,
      reason: legEvaluation.untrustedReasons.join("; "),
    });
  }

  const receiptWindowSet = new Set([
    ...input.candidatePrs.slice(-cap),
    ...input.candidatePrs.filter((pr) => pr.mode === "affected").slice(-cap),
  ]);
  const missingReceiptPrs = input.candidatePrs
    .filter((pr) => receiptWindowSet.has(pr) && !pr.receiptsPresent)
    .map((pr) => pr.pr);
  if (missingReceiptPrs.length > 0) {
    unresolved.push({
      kind: "missing-receipts",
      candidatePrs: missingReceiptPrs,
      reason: `missing verified receipts for PR(s): ${missingReceiptPrs.join(", ")}`,
    });
  }

  let incidentCounter = 0;
  for (const obs of input.observations) {
    if (obs.cacheLookupMiss) {
      lookupMisses.push({
        gate: obs.gate,
        targetId: obs.targetId,
        reason: nonEmptyText(obs.cacheLookupMissReason) ?? "ordinary cache lookup miss executed fresh",
      });
    }
    if (obs.initialOutcome === "pass") continue;
    if (obs.rerunOutcome === "pass") {
      flakes.push({
        gate: obs.gate,
        targetId: obs.targetId,
        ...(obs.provider ? { provider: obs.provider } : {}),
        detectedAt,
        reason: `target ${obs.targetId} failed once and passed on fresh rerun`,
      });
      continue;
    }
    if (obs.rerunOutcome !== "fail") {
      unresolved.push(
        makeTargetUnresolved(
          "rerun-inconclusive",
          obs,
          input.candidatePrs.map((pr) => pr.pr),
          `target ${obs.targetId} lacks repeatable failure confirmation (${String(obs.rerunOutcome ?? "missing-rerun")})`,
        ),
      );
      continue;
    }
    if (obs.usedCache) {
      incidentCounter += 1;
      const id = `stale-${input.audit.runId}-${input.audit.attempt}-${incidentCounter}`;
      const cacheKey = nonEmptyText(obs.cacheKey) ?? "unknown-key";
      const inputModelHash = nonEmptyText(obs.inputModelHash) ?? input.modelHash;
      const reason = `confirmed stale cached pass for ${obs.gate}/${obs.targetId}`;
      staleCachedPasses.push({
        id,
        gate: obs.gate,
        targetId: obs.targetId,
        cacheKey,
        inputModelHash,
        detectedAt,
        reason,
      });
      const alreadyLocked = [...(input.priorCacheQuarantines ?? []), ...newCacheQuarantines].some(
        (rec) => rec.status === "quarantined" && rec.gate === obs.gate && rec.inputModelHash === inputModelHash,
      );
      if (!alreadyLocked) {
        newCacheQuarantines.push({
          version: 1,
          gate: obs.gate,
          inputModelHash,
          cacheKey,
          detectedAt,
          incidentId: id,
          reason,
          status: "quarantined",
        });
      }
      continue;
    }
    if (obs.wasSelected) {
      failedTargets.push({
        gate: obs.gate,
        targetId: obs.targetId,
        ...(obs.provider ? { provider: obs.provider } : {}),
        detectedAt,
        reason: `selected uncached target ${obs.gate}/${obs.targetId} failed repeatably`,
      });
      continue;
    }
    if (!input.replayRunner) {
      unresolved.push(
        makeTargetUnresolved(
          "selection-attribution",
          obs,
          input.candidatePrs.map((pr) => pr.pr),
          `culprit replay runner unavailable for omitted target ${obs.targetId}`,
        ),
      );
      continue;
    }
    const replay = await runBoundedCulpritReplay({
      gate: obs.gate,
      targetId: obs.targetId,
      provider: obs.provider,
      candidates: input.candidatePrs,
      maxCandidates: cap,
      timeoutMs: input.timeoutMs,
      startedAtMs,
      now: input.now,
      runner: input.replayRunner,
      expectedRuntime: input.expectedRuntime,
      expectedProfiles: input.expectedProfiles,
      expectedTools: input.expectedTools,
    });
    if (replay.status === "unresolved") {
      unresolved.push(
        makeTargetUnresolved(
          replay.reason.includes("bounded rolling candidate window") || replay.reason.includes("timeout")
            ? "replay-bound"
            : "selection-attribution",
          obs,
          replay.remainingCandidatePrs,
          replay.reason,
        ),
      );
      continue;
    }
    for (const culprit of replay.culprits) {
      if (culprit.mode !== "affected") {
        unresolved.push({
          kind: "selection-attribution",
          gate: obs.gate,
          targetId: obs.targetId,
          candidatePrs: [culprit.pr],
          reason: `confirmed culprit PR #${culprit.pr} did not run in affected mode`,
        });
        continue;
      }
      const provider = resolveImplicatedProvider(obs.provider, culprit);
      if (!provider) {
        incidentCounter += 1;
        const id = `miss-unknown-${input.audit.runId}-${input.audit.attempt}-${incidentCounter}`;
        const reason = `confirmed culprit PR #${culprit.pr} has unknown provider attribution for ${obs.targetId}`;
        unresolved.push({
          kind: "selection-attribution",
          gate: obs.gate,
          targetId: obs.targetId,
          candidatePrs: [culprit.pr],
          reason,
        });
        const repoLocked = [...(input.priorSelectionQuarantines ?? []), ...newSelectionQuarantines].some(
          (rec) => rec.status === "quarantined" && rec.scope === "repository" && rec.modelHash === input.modelHash,
        );
        if (!repoLocked) {
          newSelectionQuarantines.push({
            version: 1,
            scope: "repository",
            provider: "*",
            modelHash: input.modelHash,
            detectedAt,
            incidentId: id,
            reason,
            status: "quarantined",
          });
        }
        continue;
      }
      incidentCounter += 1;
      const id = `miss-${input.audit.runId}-${input.audit.attempt}-${incidentCounter}`;
      const reason = `confirmed selection miss in PR #${culprit.pr} for ${provider}/${obs.targetId}`;
      selectionMisses.push({
        id,
        pr: culprit.pr,
        provider,
        gate: obs.gate,
        targetId: obs.targetId,
        commitSha: culprit.headSha,
        detectedAt,
        reason,
      });
      const providerLocked = [...(input.priorSelectionQuarantines ?? []), ...newSelectionQuarantines].some(
        (rec) => rec.status === "quarantined" && rec.provider === provider && rec.modelHash === input.modelHash,
      );
      if (!providerLocked) {
        newSelectionQuarantines.push({
          version: 1,
          scope: "provider",
          provider,
          modelHash: input.modelHash,
          detectedAt,
          incidentId: id,
          reason,
          status: "quarantined",
        });
      }
    }
  }

  const incidence = computeRollingPrIncidence({
    candidatePrs: input.candidatePrs,
    selectionMisses,
    configuredProviders: input.configuredProviders,
    windowSize: cap,
  });
  const selectionQuarantines = [...(input.priorSelectionQuarantines ?? []), ...newSelectionQuarantines];
  const cacheQuarantines = [...(input.priorCacheQuarantines ?? []), ...newCacheQuarantines];
  const rawUpdatedAtMs = input.now();
  if (!Number.isFinite(rawUpdatedAtMs)) {
    unresolved.push({
      kind: "untrusted-evidence",
      candidatePrs: allCandidatePrNumbers,
      reason: "audit completion clock timestamp is invalid",
    });
  }
  const updatedAt = new Date(Number.isFinite(rawUpdatedAtMs) ? rawUpdatedAtMs : startedAtMs).toISOString();
  const payload = buildSafetyLedgerPayload({
    input,
    legTrusted: legEvaluation.trusted,
    unavailableCount: legEvaluation.unavailableAttempts.length,
    unresolved,
    incidence,
    selectionQuarantines,
    cacheQuarantines,
    missResetAt,
    cacheResetAt,
    updatedAt,
  });

  return {
    trusted: legEvaluation.trusted && unresolved.length === 0,
    selectionMisses,
    staleCachedPasses,
    failedTargets,
    flakes,
    lookupMisses,
    unresolved,
    unavailableSelfHostedAttempts: legEvaluation.unavailableAttempts,
    failedSelfHostedAttempts: legEvaluation.failedAttempts,
    legEvaluation,
    windowPrCount: incidence.windowPrCount,
    selectionMissRate: incidence.selectionMissRate,
    providerIncidence: incidence.providerIncidence,
    selectionQuarantines,
    cacheQuarantines,
    payload,
  };
}
