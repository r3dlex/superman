import { isHexSha } from "../cache/key.ts";
import { validateAuditExecutionEvidence, validateAuditRuntimeEvidence } from "./evidence.ts";
import type {
  CandidatePrRecord,
  CulpritReplayOutcome,
  CulpritReplayRunner,
  ExpectedAuditExecutionProfile,
  ExpectedAuditRuntimePolicy,
} from "./types.ts";

export const MAX_REPLAY_CANDIDATES = 50;

export type BoundedCulpritReplayParams = {
  gate: string;
  targetId: string;
  provider?: string;
  candidates: readonly CandidatePrRecord[];
  maxCandidates?: number;
  timeoutMs: number;
  startedAtMs: number;
  now: () => number;
  runner: CulpritReplayRunner;
  expectedRuntime: ExpectedAuditRuntimePolicy;
  expectedProfiles: readonly ExpectedAuditExecutionProfile[];
  expectedTools: Record<string, string>;
};

type EvalResult = { ok: true; outcome: "pass" | "fail" } | { ok: false; reason: string };

function isLinearChain(candidates: readonly CandidatePrRecord[]): boolean {
  for (let i = 1; i < candidates.length; i += 1) {
    const prev = candidates[i - 1] as CandidatePrRecord;
    const curr = candidates[i] as CandidatePrRecord;
    if (curr.baseSha !== prev.headSha) return false;
  }
  return true;
}

export async function runBoundedCulpritReplay(params: BoundedCulpritReplayParams): Promise<CulpritReplayOutcome> {
  const requestedCap = params.maxCandidates ?? MAX_REPLAY_CANDIDATES;
  if (!Number.isSafeInteger(requestedCap) || requestedCap < 1) {
    return {
      status: "unresolved",
      reason: `invalid candidate replay cap: ${String(requestedCap)}`,
      remainingCandidatePrs: params.candidates.map((c) => c.pr),
      replayedCommits: [],
    };
  }
  if (!Number.isFinite(params.timeoutMs) || params.timeoutMs <= 0) {
    return {
      status: "unresolved",
      reason: `invalid audit replay timeout budget: ${String(params.timeoutMs)}`,
      remainingCandidatePrs: params.candidates.map((c) => c.pr),
      replayedCommits: [],
    };
  }
  if (!Number.isFinite(params.startedAtMs)) {
    return {
      status: "unresolved",
      reason: "invalid audit replay start timestamp",
      remainingCandidatePrs: params.candidates.map((c) => c.pr),
      replayedCommits: [],
    };
  }
  if (params.candidates.length === 0) {
    return {
      status: "unresolved",
      reason: "no candidate PRs available for culprit replay",
      remainingCandidatePrs: [],
      replayedCommits: [],
    };
  }

  const cap = Math.min(MAX_REPLAY_CANDIDATES, requestedCap);
  const preWindowCount = Math.max(0, params.candidates.length - cap);
  const truncated = preWindowCount > 0;
  const truncatedPrs = params.candidates.slice(0, preWindowCount).map((c) => c.pr);
  const bounded = params.candidates.slice(preWindowCount);
  const deadlineMs = params.startedAtMs + params.timeoutMs;
  const memo = new Map<string, "pass" | "fail">();
  const replayedCommits: string[] = [];

  const evalCommit = async (
    candidate: CandidatePrRecord,
    revision: "base" | "head",
    commitSha: string,
  ): Promise<EvalResult> => {
    if (!isHexSha(commitSha)) {
      return { ok: false, reason: `invalid replay commit SHA: ${commitSha}` };
    }
    const cached = memo.get(commitSha);
    if (cached !== undefined) return { ok: true, outcome: cached };
    const beforeMs = params.now();
    if (!Number.isFinite(beforeMs) || beforeMs >= deadlineMs) {
      return {
        ok: false,
        reason: !Number.isFinite(beforeMs)
          ? "invalid audit replay clock timestamp"
          : "protected audit replay timeout budget exceeded",
      };
    }
    let step: Awaited<ReturnType<CulpritReplayRunner>>;
    try {
      step = await params.runner({
        candidate,
        revision,
        commitSha,
        gate: params.gate,
        targetId: params.targetId,
        provider: params.provider,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: `replay runner threw: ${msg}` };
    }
    replayedCommits.push(commitSha);
    const afterMs = params.now();
    if (!Number.isFinite(afterMs) || afterMs >= deadlineMs) {
      return {
        ok: false,
        reason: !Number.isFinite(afterMs)
          ? "invalid audit replay clock timestamp"
          : "protected audit replay timeout budget exceeded",
      };
    }
    const rtErrors = validateAuditRuntimeEvidence(step.runtimeEvidence, params.expectedRuntime);
    if (rtErrors.length > 0) {
      return { ok: false, reason: `replay runtime evidence untrusted: ${rtErrors.join("; ")}` };
    }
    const execErrors = validateAuditExecutionEvidence(
      step.executionEvidence,
      params.expectedProfiles,
      params.expectedTools,
    );
    if (execErrors.length > 0) {
      return { ok: false, reason: `replay execution evidence untrusted: ${execErrors.join("; ")}` };
    }
    if (step.outcome !== "pass" && step.outcome !== "fail") {
      return { ok: false, reason: step.reason ?? `replay step inconclusive (${step.outcome})` };
    }
    memo.set(commitSha, step.outcome);
    return { ok: true, outcome: step.outcome };
  };

  if (isLinearChain(bounded)) {
    const first = bounded[0] as CandidatePrRecord;
    const last = bounded[bounded.length - 1] as CandidatePrRecord;
    const baseEval = await evalCommit(first, "base", first.baseSha);
    if (!baseEval.ok) {
      return {
        status: "unresolved",
        reason: baseEval.reason,
        remainingCandidatePrs: params.candidates.map((c) => c.pr),
        replayedCommits,
      };
    }
    if (baseEval.outcome !== "pass") {
      return {
        status: "unresolved",
        reason: truncated
          ? "regression already present before bounded rolling candidate window"
          : "target already failed at merge window base",
        remainingCandidatePrs: params.candidates.map((c) => c.pr),
        replayedCommits,
      };
    }
    const headEval = await evalCommit(last, "head", last.headSha);
    if (!headEval.ok) {
      return {
        status: "unresolved",
        reason: headEval.reason,
        remainingCandidatePrs: bounded.map((c) => c.pr),
        replayedCommits,
      };
    }
    if (headEval.outcome !== "fail") {
      return {
        status: "unresolved",
        reason: "target failure did not reproduce at merge window head",
        remainingCandidatePrs: bounded.map((c) => c.pr),
        replayedCommits,
      };
    }
    let lo = 0;
    let hi = bounded.length;
    for (const _step of bounded) {
      if (lo + 1 >= hi) break;
      const mid = Math.floor((lo + hi) / 2);
      const midCandidate = bounded[mid - 1] as CandidatePrRecord;
      const midEval = await evalCommit(midCandidate, "head", midCandidate.headSha);
      if (!midEval.ok) {
        return {
          status: "unresolved",
          reason: midEval.reason,
          remainingCandidatePrs: bounded.slice(lo, hi).map((c) => c.pr),
          replayedCommits,
        };
      }
      if (midEval.outcome === "pass") lo = mid;
      else hi = mid;
    }
    return { status: "confirmed", culprits: [bounded[lo] as CandidatePrRecord], replayedCommits };
  }

  const culprits: CandidatePrRecord[] = [];
  for (let i = 0; i < bounded.length; i += 1) {
    const candidate = bounded[i] as CandidatePrRecord;
    const baseEval = await evalCommit(candidate, "base", candidate.baseSha);
    if (!baseEval.ok) {
      return {
        status: "unresolved",
        reason: baseEval.reason,
        remainingCandidatePrs: [...truncatedPrs, ...bounded.slice(i).map((c) => c.pr)],
        replayedCommits,
      };
    }
    const headEval = await evalCommit(candidate, "head", candidate.headSha);
    if (!headEval.ok) {
      return {
        status: "unresolved",
        reason: headEval.reason,
        remainingCandidatePrs: [...truncatedPrs, ...bounded.slice(i).map((c) => c.pr)],
        replayedCommits,
      };
    }
    if (baseEval.outcome === "pass" && headEval.outcome === "fail") {
      culprits.push(candidate);
    }
  }
  if (culprits.length > 0) {
    return { status: "confirmed", culprits, replayedCommits };
  }
  return {
    status: "unresolved",
    reason: truncated
      ? "no culprit confirmed within bounded rolling candidate window"
      : "culprit replay was inconclusive across merge window candidates",
    remainingCandidatePrs: params.candidates.map((c) => c.pr),
    replayedCommits,
  };
}
