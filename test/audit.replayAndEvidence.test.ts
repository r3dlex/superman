import { describe, expect, test } from "vitest";
import {
  evaluateAuditLegs,
  validateAuditExecutionEvidence,
  validateAuditRuntimeEvidence,
} from "../src/audit/evidence.ts";
import { runBoundedCulpritReplay } from "../src/audit/replay.ts";
import type { AuditLegAttempt, CulpritReplayRunner } from "../src/audit/types.ts";
import {
  AUDIT_NOW_MS,
  makeCandidatePr,
  makeExecutionEvidence,
  makeExpectedProfiles,
  makeExpectedRuntime,
  makeExpectedTools,
  makeHexCommit,
  makeLinearPrWindow,
  makePassingLegAttempts,
  makeRuntimeEvidence,
  REQUIRED_PLATFORMS,
} from "./support/auditFixtures.ts";
import { sha } from "./support/gateCacheFixtures.ts";

function makeCommitOutcomeRunner(
  failingCommits: ReadonlySet<string>,
  overrides: Partial<Awaited<ReturnType<CulpritReplayRunner>>> = {},
): CulpritReplayRunner {
  return async ({ commitSha }: { commitSha: string }) => ({
    outcome: failingCommits.has(commitSha) ? "fail" : "pass",
    runtimeEvidence: makeRuntimeEvidence(),
    executionEvidence: makeExecutionEvidence("linux-x64"),
    ...overrides,
  });
}

describe("bounded base and head culprit replay", () => {
  test("attributes only the introducing PR when two candidate PRs sit in a linear merge window", async () => {
    const candidates = makeLinearPrWindow(2);
    const secondPr = candidates[1] as (typeof candidates)[number];
    const failing = new Set([secondPr.headSha]);
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      provider: "ts",
      candidates,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: makeCommitOutcomeRunner(failing),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("confirmed");
    if (result.status !== "confirmed") return;
    expect(result.culprits.map((c: { pr: number }) => c.pr)).toEqual([secondPr.pr]);
    expect(result.culprits).toHaveLength(1);
  });

  test("attributes only the first PR when two linear candidates both fail at the window head", async () => {
    const candidates = makeLinearPrWindow(2);
    const firstPr = candidates[0] as (typeof candidates)[number];
    const secondPr = candidates[1] as (typeof candidates)[number];
    const failing = new Set([firstPr.headSha, secondPr.headSha]);
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      provider: "ts",
      candidates,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: makeCommitOutcomeRunner(failing),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("confirmed");
    if (result.status !== "confirmed") return;
    expect(result.culprits.map((c: { pr: number }) => c.pr)).toEqual([firstPr.pr]);
  });

  test("attributes only the introducing PR among two non-chained parallel PRs sharing the same base", async () => {
    const sharedBase = makeHexCommit(1);
    const prA = makeCandidatePr(1, { pr: 201, baseSha: sharedBase, headSha: makeHexCommit(2) });
    const prB = makeCandidatePr(2, { pr: 202, baseSha: sharedBase, headSha: makeHexCommit(3) });
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      provider: "ts",
      candidates: [prA, prB],
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: makeCommitOutcomeRunner(new Set([prB.headSha])),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("confirmed");
    if (result.status !== "confirmed") return;
    expect(result.culprits.map((c: { pr: number }) => c.pr)).toEqual([202]);
    expect(result.replayedCommits).toEqual([sharedBase, prA.headSha, prB.headSha]);
  });

  test("bisects a 50-PR linear window in logarithmic replays to pinpoint one introducing PR", async () => {
    const candidates = makeLinearPrWindow(50);
    const culpritIdx = 36;
    const failing = new Set(candidates.slice(culpritIdx).map((c) => c.headSha));
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      provider: "ts",
      candidates,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: makeCommitOutcomeRunner(failing),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("confirmed");
    if (result.status !== "confirmed") return;
    expect(result.culprits.map((c: { pr: number }) => c.pr)).toEqual([candidates[culpritIdx]?.pr]);
    expect(result.replayedCommits.length).toBeLessThanOrEqual(8);
  });

  test("caps candidate replay to the rolling 50 relevant PRs and reports unresolved when regression predates the window", async () => {
    const candidates = makeLinearPrWindow(55);
    const failing = new Set(candidates.slice(2).map((c) => c.headSha));
    const seenCommits = new Set<string>();
    const innerRunner = makeCommitOutcomeRunner(failing);
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      provider: "ts",
      candidates,
      maxCandidates: 80,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: async (args: {
        candidate: (typeof candidates)[number];
        revision: "base" | "head";
        commitSha: string;
        gate: string;
        targetId: string;
        provider?: string;
      }) => {
        seenCommits.add(args.commitSha);
        return innerRunner(args);
      },
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    if (result.status !== "unresolved") return;
    expect(result.reason).toContain("bounded rolling candidate window");
    expect(result.remainingCandidatePrs).toHaveLength(55);
    expect(result.remainingCandidatePrs[0]).toBe(candidates[0]?.pr);
    expect(result.remainingCandidatePrs[54]).toBe(candidates[54]?.pr);
    for (const preWindow of candidates.slice(0, 5)) {
      expect(seenCommits.has(preWindow.baseSha)).toBe(false);
    }
  });

  test("reports unresolved when culprit replay runner throws an Error", async () => {
    const candidates = makeLinearPrWindow(2);
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      provider: "ts",
      candidates,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: async () => {
        throw new Error("worktree checkout failed");
      },
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    if (result.status !== "unresolved") return;
    expect(result.reason).toContain("replay runner threw");
    expect(result.reason).toContain("worktree checkout failed");
  });

  test("reports unresolved when culprit replay runner throws a non-Error value", async () => {
    const candidates = makeLinearPrWindow(2);
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      provider: "ts",
      candidates,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: async () => {
        throw "raw-crash";
      },
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    if (result.status !== "unresolved") return;
    expect(result.reason).toContain("raw-crash");
  });

  test("reports unresolved without invoking runner when startedAtMs is non-finite", async () => {
    const candidates = makeLinearPrWindow(2);
    let calls = 0;
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      provider: "ts",
      candidates,
      timeoutMs: 60_000,
      startedAtMs: Number.NaN,
      now: () => AUDIT_NOW_MS,
      runner: async () => {
        calls += 1;
        return {
          outcome: "pass" as const,
          runtimeEvidence: makeRuntimeEvidence(),
          executionEvidence: makeExecutionEvidence("linux-x64"),
        };
      },
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    expect(calls).toBe(0);
    if (result.status === "unresolved") {
      expect(result.reason).toContain("invalid audit replay start timestamp");
      expect(result.remainingCandidatePrs).toEqual([101, 102]);
    }
  });

  test("reports unresolved without invoking runner when clock now() returns NaN before replay", async () => {
    const candidates = makeLinearPrWindow(2);
    let calls = 0;
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      provider: "ts",
      candidates,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => Number.NaN,
      runner: async () => {
        calls += 1;
        return {
          outcome: "pass" as const,
          runtimeEvidence: makeRuntimeEvidence(),
          executionEvidence: makeExecutionEvidence("linux-x64"),
        };
      },
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    expect(calls).toBe(0);
    if (result.status === "unresolved") {
      expect(result.reason).toContain("invalid audit replay clock timestamp");
    }
  });

  test("reports unresolved when clock now() returns NaN after a replay invocation", async () => {
    const candidates = makeLinearPrWindow(2);
    let ticks = 0;
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      provider: "ts",
      candidates,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => {
        ticks += 1;
        return ticks === 1 ? AUDIT_NOW_MS : Number.NaN;
      },
      runner: makeCommitOutcomeRunner(new Set()),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    if (result.status === "unresolved") {
      expect(result.reason).toContain("invalid audit replay clock timestamp");
    }
  });

  test.each([
    { label: "non-hex baseSha", patch: { baseSha: "not-a-sha" } },
    { label: "non-hex headSha", patch: { headSha: "not-a-sha" } },
  ])("reports unresolved without invoking runner on candidate $label", async ({ patch }) => {
    const candidates = [makeCandidatePr(1, patch)];
    const seenCommits: string[] = [];
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      provider: "ts",
      candidates,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: async ({ commitSha }: { commitSha: string }) => {
        seenCommits.push(commitSha);
        return {
          outcome: "pass" as const,
          runtimeEvidence: makeRuntimeEvidence(),
          executionEvidence: makeExecutionEvidence("linux-x64"),
        };
      },
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    expect(seenCommits).not.toContain("not-a-sha");
    if (result.status === "unresolved") {
      expect(result.reason).toContain("invalid replay commit SHA");
    }
  });

  test("includes unexamined pre-window candidates when a truncated linear window fails on base replay", async () => {
    const candidates = makeLinearPrWindow(55);
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      provider: "ts",
      candidates,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: async () => ({
        outcome: "error" as const,
        runtimeEvidence: makeRuntimeEvidence(),
        executionEvidence: makeExecutionEvidence("linux-x64"),
        reason: "runner error on base",
      }),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    if (result.status !== "unresolved") return;
    expect(result.remainingCandidatePrs).toHaveLength(55);
    expect(result.remainingCandidatePrs[0]).toBe(candidates[0]?.pr);
  });

  test("includes unexamined pre-window candidates when a truncated parallel window aborts mid-loop on base replay", async () => {
    const candidates = Array.from({ length: 55 }, (_, i) =>
      makeCandidatePr(i + 1, {
        baseSha: makeHexCommit(1100 + i * 2),
        headSha: makeHexCommit(1101 + i * 2),
      }),
    );
    const secondBounded = candidates[6] as (typeof candidates)[number];
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      provider: "ts",
      candidates,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: async ({ commitSha }: { commitSha: string }) => ({
        outcome: commitSha === secondBounded.baseSha ? ("error" as const) : ("pass" as const),
        runtimeEvidence: makeRuntimeEvidence(),
        executionEvidence: makeExecutionEvidence("linux-x64"),
        reason: "mid-loop base failure",
      }),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    if (result.status !== "unresolved") return;
    expect(result.remainingCandidatePrs).toHaveLength(54);
    expect(result.remainingCandidatePrs[0]).toBe(candidates[0]?.pr);
    expect(result.remainingCandidatePrs).not.toContain(candidates[5]?.pr);
    expect(result.remainingCandidatePrs).toContain(secondBounded.pr);
  });

  test("includes unexamined pre-window candidates when a truncated parallel window aborts mid-loop on head replay", async () => {
    const candidates = Array.from({ length: 55 }, (_, i) =>
      makeCandidatePr(i + 1, {
        baseSha: makeHexCommit(1300 + i * 2),
        headSha: makeHexCommit(1301 + i * 2),
      }),
    );
    const secondBounded = candidates[6] as (typeof candidates)[number];
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      provider: "ts",
      candidates,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: async ({ commitSha }: { commitSha: string }) => ({
        outcome: commitSha === secondBounded.headSha ? ("timeout" as const) : ("pass" as const),
        runtimeEvidence: makeRuntimeEvidence(),
        executionEvidence: makeExecutionEvidence("linux-x64"),
        reason: "mid-loop head timeout",
      }),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    if (result.status !== "unresolved") return;
    expect(result.remainingCandidatePrs).toHaveLength(54);
    expect(result.remainingCandidatePrs[0]).toBe(candidates[0]?.pr);
    expect(result.remainingCandidatePrs).not.toContain(candidates[5]?.pr);
    expect(result.remainingCandidatePrs).toContain(secondBounded.pr);
  });

  test("includes unexamined pre-window candidates when a truncated parallel window ends unresolved", async () => {
    const candidates = Array.from({ length: 55 }, (_, i) =>
      makeCandidatePr(i + 1, {
        baseSha: makeHexCommit(900 + i * 2),
        headSha: makeHexCommit(901 + i * 2),
      }),
    );
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      provider: "ts",
      candidates,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: makeCommitOutcomeRunner(new Set()),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    if (result.status !== "unresolved") return;
    expect(result.remainingCandidatePrs).toHaveLength(55);
    expect(result.remainingCandidatePrs[0]).toBe(candidates[0]?.pr);
    expect(result.remainingCandidatePrs[54]).toBe(candidates[54]?.pr);
  });

  test("reports unresolved when protected audit timeout budget expires before replay completes", async () => {
    const candidates = makeLinearPrWindow(8);
    const failing = new Set(candidates.slice(4).map((c) => c.headSha));
    let elapsed = 0;
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      provider: "ts",
      candidates,
      timeoutMs: 1000,
      startedAtMs: 0,
      now: () => elapsed,
      runner: async ({ commitSha }: { commitSha: string }) => {
        elapsed += 400;
        return {
          outcome: failing.has(commitSha) ? "fail" : "pass",
          runtimeEvidence: makeRuntimeEvidence(),
          executionEvidence: makeExecutionEvidence("linux-x64"),
        };
      },
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    if (result.status !== "unresolved") return;
    expect(result.reason).toContain("timeout budget exceeded");
    expect(result.remainingCandidatePrs.length).toBeGreaterThan(0);
  });

  test("reports unresolved when protected audit timeout expires before the first commit replay starts", async () => {
    const candidates = makeLinearPrWindow(2);
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      candidates,
      timeoutMs: 1000,
      startedAtMs: 0,
      now: () => 1000,
      runner: makeCommitOutcomeRunner(new Set()),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    if (result.status === "unresolved") {
      expect(result.reason).toContain("timeout budget exceeded");
      expect(result.replayedCommits).toEqual([]);
    }
  });

  test("reports unresolved when parallel candidates show no single introducing regression", async () => {
    const sharedBase = makeHexCommit(1);
    const prA = makeCandidatePr(1, { pr: 301, baseSha: sharedBase, headSha: makeHexCommit(2) });
    const prB = makeCandidatePr(2, { pr: 302, baseSha: sharedBase, headSha: makeHexCommit(3) });
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      candidates: [prA, prB],
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: makeCommitOutcomeRunner(new Set()),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    if (result.status === "unresolved") {
      expect(result.reason).toContain("inconclusive");
      expect(result.remainingCandidatePrs).toEqual([301, 302]);
    }
  });

  test("reports unresolved when truncated parallel candidates contain no confirmed culprit", async () => {
    const sharedBase = makeHexCommit(1);
    const candidates = Array.from({ length: 3 }, (_, idx) =>
      makeCandidatePr(idx + 1, { pr: 400 + idx, baseSha: sharedBase, headSha: makeHexCommit(idx + 2) }),
    );
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      candidates,
      maxCandidates: 2,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: makeCommitOutcomeRunner(new Set()),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    if (result.status === "unresolved") {
      expect(result.reason).toContain("bounded rolling candidate window");
    }
  });

  test.each([
    { label: "empty candidate list", candidates: [], cap: 50, timeoutMs: 1000, substr: "no candidate PRs" },
    {
      label: "zero maxCandidates",
      candidates: makeLinearPrWindow(1),
      cap: 0,
      timeoutMs: 1000,
      substr: "invalid candidate replay cap",
    },
    {
      label: "zero timeoutMs",
      candidates: makeLinearPrWindow(1),
      cap: 50,
      timeoutMs: 0,
      substr: "invalid audit replay timeout budget",
    },
  ])("runBoundedCulpritReplay reports unresolved on $label", async ({ candidates, cap, timeoutMs, substr }) => {
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      candidates,
      maxCandidates: cap,
      timeoutMs,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: makeCommitOutcomeRunner(new Set()),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    if (result.status === "unresolved") {
      expect(result.reason).toContain(substr);
      expect(result.remainingCandidatePrs).toEqual(candidates.map((c) => c.pr));
    }
  });

  test("accepts a single-PR linear window when maxCandidates is one", async () => {
    const candidates = makeLinearPrWindow(1);
    const only = candidates[0] as (typeof candidates)[number];
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      candidates,
      maxCandidates: 1,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: makeCommitOutcomeRunner(new Set([only.headSha])),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("confirmed");
    if (result.status === "confirmed") expect(result.culprits.map((c: { pr: number }) => c.pr)).toEqual([only.pr]);
  });

  test("treats a linear window equal to maxCandidates as non-truncated when base already fails", async () => {
    const candidates = makeLinearPrWindow(2);
    const allCommits = new Set(candidates.flatMap((c) => [c.baseSha, c.headSha]));
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      candidates,
      maxCandidates: 2,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: makeCommitOutcomeRunner(allCommits),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    if (result.status === "unresolved") {
      expect(result.reason).toContain("already failed at merge window base");
      expect(result.remainingCandidatePrs).toEqual(candidates.map((c) => c.pr));
    }
  });

  test("reports unresolved when the timeout deadline is reached exactly as the final replay step completes", async () => {
    const candidates = makeLinearPrWindow(1);
    let nowMs = 0;
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      candidates,
      timeoutMs: 1000,
      startedAtMs: 0,
      now: () => nowMs,
      runner: async ({ revision }: { revision: "base" | "head" }) => {
        nowMs = revision === "base" ? 500 : 1000;
        return {
          outcome: revision === "base" ? "pass" : "fail",
          runtimeEvidence: makeRuntimeEvidence(),
          executionEvidence: makeExecutionEvidence("linux-x64"),
        };
      },
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    if (result.status === "unresolved") {
      expect(result.reason).toContain("timeout budget exceeded");
      expect(result.replayedCommits).toHaveLength(2);
    }
  });

  test("narrows remainingCandidatePrs to the active bisection subrange on midpoint failure", async () => {
    const candidates = makeLinearPrWindow(4);
    const pr3 = candidates[2] as (typeof candidates)[number];
    const pr4 = candidates[3] as (typeof candidates)[number];
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      candidates,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: async ({ commitSha }: { commitSha: string }) => {
        if (commitSha === pr4.headSha) {
          return {
            outcome: "fail",
            runtimeEvidence: makeRuntimeEvidence(),
            executionEvidence: makeExecutionEvidence("linux-x64"),
          };
        }
        if (commitSha === pr3.headSha) {
          return {
            outcome: "error",
            reason: "midpoint checkout failed",
            runtimeEvidence: makeRuntimeEvidence(),
            executionEvidence: makeExecutionEvidence("linux-x64"),
          };
        }
        return {
          outcome: "pass",
          runtimeEvidence: makeRuntimeEvidence(),
          executionEvidence: makeExecutionEvidence("linux-x64"),
        };
      },
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    if (result.status === "unresolved") {
      expect(result.reason).toContain("midpoint checkout failed");
      expect(result.remainingCandidatePrs).toEqual([pr3.pr, pr4.pr]);
    }
  });

  test("does not attribute a parallel candidate whose base commit already fails", async () => {
    const prBrokenBase = makeCandidatePr(1, { pr: 601, baseSha: makeHexCommit(10), headSha: makeHexCommit(11) });
    const prRealCulprit = makeCandidatePr(2, { pr: 602, baseSha: makeHexCommit(12), headSha: makeHexCommit(13) });
    const failing = new Set([prBrokenBase.baseSha, prBrokenBase.headSha, prRealCulprit.headSha]);
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      candidates: [prBrokenBase, prRealCulprit],
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: makeCommitOutcomeRunner(failing),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("confirmed");
    if (result.status === "confirmed") expect(result.culprits.map((c: { pr: number }) => c.pr)).toEqual([602]);
  });

  test.each([
    {
      label: "failing base in linear window",
      failing: () => new Set([makeHexCommit(1), makeHexCommit(2), makeHexCommit(3)]),
      override: {},
      substr: "already failed at merge window base",
    },
    {
      label: "passing head in linear window",
      failing: () => new Set<string>(),
      override: {},
      substr: "did not reproduce at merge window head",
    },
    {
      label: "inconclusive flake outcome",
      failing: () => new Set<string>(),
      override: { outcome: "flake" as const },
      substr: "inconclusive (flake)",
    },
    {
      label: "runner error with custom reason",
      failing: () => new Set<string>(),
      override: { outcome: "error" as const, reason: "checkout failed" },
      substr: "checkout failed",
    },
    {
      label: "old Node runtime evidence",
      failing: () => new Set([makeHexCommit(3)]),
      override: { runtimeEvidence: makeRuntimeEvidence({ engine: "node" }) },
      substr: "replay runtime evidence untrusted",
    },
    {
      label: "hosted runner execution evidence",
      failing: () => new Set([makeHexCommit(3)]),
      override: { executionEvidence: makeExecutionEvidence("linux-x64", { runnerEnvironment: "github-hosted" }) },
      substr: "replay execution evidence untrusted",
    },
  ])("runBoundedCulpritReplay reports unresolved on $label", async ({ failing, override, substr }) => {
    const candidates = makeLinearPrWindow(2);
    const result = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      candidates,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: makeCommitOutcomeRunner(failing(), override),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(result.status).toBe("unresolved");
    if (result.status === "unresolved") {
      expect(result.reason).toContain(substr);
      expect(result.remainingCandidatePrs).toEqual(candidates.map((c) => c.pr));
    }
  });

  test("reports unresolved when linear head replay returns untrusted Node runtime evidence", async () => {
    const linear = makeLinearPrWindow(2);
    const headBad = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      candidates: linear,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: async ({ revision }: { revision: "base" | "head" }) => ({
        outcome: revision === "base" ? "pass" : "fail",
        runtimeEvidence: revision === "base" ? makeRuntimeEvidence() : makeRuntimeEvidence({ engine: "node" }),
        executionEvidence: makeExecutionEvidence("linux-x64"),
      }),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(headBad.status).toBe("unresolved");
    if (headBad.status === "unresolved") {
      expect(headBad.reason).toContain("replay runtime evidence untrusted");
      expect(headBad.remainingCandidatePrs).toEqual(linear.map((c) => c.pr));
    }
  });

  test("reports unresolved with remaining suffix when a later parallel candidate base replay lacks evidence", async () => {
    const parallel = [
      makeCandidatePr(1, { pr: 501, baseSha: makeHexCommit(1), headSha: makeHexCommit(2) }),
      makeCandidatePr(2, { pr: 502, baseSha: makeHexCommit(3), headSha: makeHexCommit(4) }),
    ];
    const parBaseBad = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      candidates: parallel,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: async ({ candidate, revision }: { candidate: { pr: number }; revision: "base" | "head" }) => ({
        outcome: candidate.pr === 502 && revision === "base" ? "missing-evidence" : "pass",
        runtimeEvidence: makeRuntimeEvidence(),
        executionEvidence: makeExecutionEvidence("linux-x64"),
      }),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(parBaseBad.status).toBe("unresolved");
    if (parBaseBad.status === "unresolved") {
      expect(parBaseBad.reason).toContain("missing-evidence");
      expect(parBaseBad.remainingCandidatePrs).toEqual([502]);
    }
  });

  test("reports unresolved with remaining suffix when a later parallel candidate head replay times out", async () => {
    const parallel = [
      makeCandidatePr(1, { pr: 501, baseSha: makeHexCommit(1), headSha: makeHexCommit(2) }),
      makeCandidatePr(2, { pr: 502, baseSha: makeHexCommit(3), headSha: makeHexCommit(4) }),
    ];
    const parHeadBad = await runBoundedCulpritReplay({
      gate: "G2-test",
      targetId: "ts:test/app.test.ts",
      candidates: parallel,
      timeoutMs: 60_000,
      startedAtMs: AUDIT_NOW_MS,
      now: () => AUDIT_NOW_MS,
      runner: async ({ candidate, revision }: { candidate: { pr: number }; revision: "base" | "head" }) => ({
        outcome: candidate.pr === 502 && revision === "head" ? "timeout" : "pass",
        runtimeEvidence: makeRuntimeEvidence(),
        executionEvidence: makeExecutionEvidence("linux-x64"),
      }),
      expectedRuntime: makeExpectedRuntime(),
      expectedProfiles: makeExpectedProfiles(),
      expectedTools: makeExpectedTools(),
    });
    expect(parHeadBad.status).toBe("unresolved");
    if (parHeadBad.status === "unresolved") {
      expect(parHeadBad.reason).toContain("timeout");
      expect(parHeadBad.remainingCandidatePrs).toEqual([502]);
    }
  });
});

describe("runtime and self-hosted execution evidence validation", () => {
  test.each([
    { label: "missing runtime evidence", evidence: undefined, substr: "missing actual deno runtime evidence" },
    {
      label: "historical Node evidence",
      evidence: makeRuntimeEvidence({ historicalNodeEvidence: true }),
      substr: "historical Node evidence",
    },
    {
      label: "process.version compat label",
      evidence: makeRuntimeEvidence({ verifiedBy: "process.version" }),
      substr: "compatibility version label",
    },
    {
      label: "process.versions.node compat label",
      evidence: makeRuntimeEvidence({ verifiedBy: "process.versions.node" }),
      substr: "compatibility version label",
    },
    {
      label: "node-compat-label verification",
      evidence: makeRuntimeEvidence({ verifiedBy: "node-compat-label" }),
      substr: "compatibility version label",
    },
    {
      label: "unrecognized verifiedBy probe",
      evidence: makeRuntimeEvidence({ verifiedBy: "custom-probe" }),
      substr: "compatibility version label",
    },
    {
      label: "old Node runtime engine",
      evidence: makeRuntimeEvidence({ engine: "node" }),
      substr: "cannot establish a deno pass",
    },
    {
      label: "wrong channel",
      evidence: makeRuntimeEvidence({ channel: "canary" }),
      substr: "channel canary mismatches",
    },
    {
      label: "wrong deno version",
      evidence: makeRuntimeEvidence({ version: "2.9.7" }),
      substr: "version 2.9.7 mismatches",
    },
    {
      label: "wrong launchForm",
      evidence: makeRuntimeEvidence({ launchForm: "compiled" }),
      substr: "launchForm compiled mismatches",
    },
    {
      label: "blanket allowAll grant",
      evidence: makeRuntimeEvidence({ allowAll: true }),
      substr: "allowAll",
    },
    {
      label: "interactive promptEnabled",
      evidence: makeRuntimeEvidence({ promptEnabled: true }),
      substr: "interactive permission prompts",
    },
    {
      label: "mismatched hostExecutableDigest",
      evidence: makeRuntimeEvidence({ hostExecutableDigest: sha("0") }),
      substr: "hostExecutableDigest",
    },
    {
      label: "mismatched effectiveConfigDigest",
      evidence: makeRuntimeEvidence({ effectiveConfigDigest: sha("0") }),
      substr: "effectiveConfigDigest",
    },
    {
      label: "mismatched capabilityPolicyDigest",
      evidence: makeRuntimeEvidence({ capabilityPolicyDigest: sha("0") }),
      substr: "capabilityPolicyDigest",
    },
    {
      label: "mismatched declarationsDigest",
      evidence: makeRuntimeEvidence({ declarationsDigest: sha("0") }),
      substr: "declarationsDigest",
    },
    {
      label: "mismatched toolsDigest",
      evidence: makeRuntimeEvidence({ toolsDigest: sha("0") }),
      substr: "toolsDigest",
    },
    {
      label: "unverified Node tool host",
      evidence: makeRuntimeEvidence({ realNodeHostVerified: false }),
      substr: "real-Node verification",
    },
    {
      label: "mismatched Node tool host version",
      evidence: makeRuntimeEvidence({ nodeToolHostVersion: "20.0.0" }),
      substr: "Node tool host version mismatches",
    },
    {
      label: "mismatched Node tool host digest",
      evidence: makeRuntimeEvidence({ nodeToolHostDigest: sha("0") }),
      substr: "Node tool host digest mismatches",
    },
    {
      label: "source carrying compiledIdentity",
      evidence: makeRuntimeEvidence({
        compiledIdentity: {
          denortDigest: sha("1"),
          compilerDigest: sha("2"),
          buildInputsDigest: sha("3"),
          artifactDigest: sha("4"),
        },
      }),
      substr: "cannot carry compiledIdentity",
    },
  ])("validateAuditRuntimeEvidence rejects $label", ({ evidence, substr }) => {
    const errors = validateAuditRuntimeEvidence(evidence, makeExpectedRuntime());
    expect(errors.some((e: string) => e.includes(substr))).toBe(true);
  });

  test("validateAuditRuntimeEvidence accepts explicit actual-runtime-identity verifiedBy", () => {
    expect(
      validateAuditRuntimeEvidence(
        makeRuntimeEvidence({ verifiedBy: "actual-runtime-identity" }),
        makeExpectedRuntime(),
      ),
    ).toEqual([]);
  });

  test("validateAuditRuntimeEvidence rejects realNodeHostVerified false even when host fields are optional", () => {
    const expected = makeExpectedRuntime({
      requireRealNodeToolHost: false,
      nodeToolHostVersion: undefined,
      nodeToolHostDigest: undefined,
    });
    const evidence = makeRuntimeEvidence({
      nodeToolHostVersion: undefined,
      nodeToolHostDigest: undefined,
      realNodeHostVerified: false,
    });
    expect(validateAuditRuntimeEvidence(evidence, expected)).toEqual(["Node tool host failed real-Node verification"]);
  });

  test("validateAuditRuntimeEvidence rejects invalid nodeToolHostDigest even when host policy is optional", () => {
    const expected = makeExpectedRuntime({
      requireRealNodeToolHost: false,
      nodeToolHostVersion: undefined,
      nodeToolHostDigest: undefined,
    });
    const evidence = makeRuntimeEvidence({
      nodeToolHostVersion: undefined,
      nodeToolHostDigest: "not-a-digest",
      realNodeHostVerified: true,
    });
    expect(validateAuditRuntimeEvidence(evidence, expected)).toContain("Node tool host digest is invalid");
  });

  test("validateAuditRuntimeEvidence requires nodeToolHostVersion when requireRealNodeToolHost is true without pin", () => {
    const expected = makeExpectedRuntime({
      requireRealNodeToolHost: true,
      nodeToolHostVersion: undefined,
      nodeToolHostDigest: undefined,
    });
    const evidence = makeRuntimeEvidence({
      nodeToolHostVersion: "   ",
      nodeToolHostDigest: sha("7"),
      realNodeHostVerified: true,
    });
    expect(validateAuditRuntimeEvidence(evidence, expected)).toEqual(["Node tool host version is required"]);
  });

  test("validateAuditRuntimeEvidence requires valid nodeToolHostDigest when requireRealNodeToolHost is true without pin", () => {
    const expected = makeExpectedRuntime({
      requireRealNodeToolHost: true,
      nodeToolHostVersion: undefined,
      nodeToolHostDigest: undefined,
    });
    const evidence = makeRuntimeEvidence({
      nodeToolHostVersion: "26.15.0",
      nodeToolHostDigest: undefined,
      realNodeHostVerified: true,
    });
    expect(validateAuditRuntimeEvidence(evidence, expected)).toEqual(["Node tool host digest is required"]);
  });

  test("validateAuditRuntimeEvidence accepts sha256-colon nodeToolHostDigest matching sha256-dash expected policy", () => {
    const expected = makeExpectedRuntime({
      requireRealNodeToolHost: true,
      nodeToolHostDigest: `sha256-${"7".repeat(64)}`,
    });
    const evidence = makeRuntimeEvidence({
      nodeToolHostDigest: `sha256:${"7".repeat(64)}`,
      realNodeHostVerified: true,
    });
    expect(validateAuditRuntimeEvidence(evidence, expected)).toEqual([]);
  });

  test("validateAuditRuntimeEvidence rejects invalid expected nodeToolHostDigest even when evidence omits it", () => {
    const expected = makeExpectedRuntime({
      requireRealNodeToolHost: true,
      nodeToolHostDigest: "bad-expected-digest",
    });
    const evidence = makeRuntimeEvidence({
      nodeToolHostDigest: undefined,
      realNodeHostVerified: true,
    });
    expect(validateAuditRuntimeEvidence(evidence, expected)).toContain(
      "Node tool host digest mismatches expected policy",
    );
  });

  test("validateAuditRuntimeEvidence allows omitting Node tool host fields when not required", () => {
    const expected = makeExpectedRuntime({
      requireRealNodeToolHost: false,
      nodeToolHostVersion: undefined,
      nodeToolHostDigest: undefined,
    });
    const evidence = makeRuntimeEvidence({
      nodeToolHostVersion: undefined,
      nodeToolHostDigest: undefined,
      realNodeHostVerified: undefined,
    });
    expect(validateAuditRuntimeEvidence(evidence, expected)).toEqual([]);
  });

  test("validateAuditRuntimeEvidence requires real-Node verification when nodeToolHostVersion is reported", () => {
    const expected = makeExpectedRuntime({
      requireRealNodeToolHost: false,
      nodeToolHostVersion: undefined,
      nodeToolHostDigest: undefined,
    });
    const evidence = makeRuntimeEvidence({
      nodeToolHostVersion: "26.15.0",
      nodeToolHostDigest: undefined,
      realNodeHostVerified: undefined,
    });
    expect(validateAuditRuntimeEvidence(evidence, expected)).toEqual(["Node tool host failed real-Node verification"]);
  });

  test("validateAuditRuntimeEvidence requires real-Node verification when nodeToolHostDigest is reported", () => {
    const expected = makeExpectedRuntime({
      requireRealNodeToolHost: false,
      nodeToolHostVersion: undefined,
      nodeToolHostDigest: undefined,
    });
    const evidence = makeRuntimeEvidence({
      nodeToolHostVersion: undefined,
      nodeToolHostDigest: sha("7"),
      realNodeHostVerified: undefined,
    });
    expect(validateAuditRuntimeEvidence(evidence, expected)).toEqual(["Node tool host failed real-Node verification"]);
  });

  test("validateAuditRuntimeEvidence requires real-Node verification when policy mandates it without host fields", () => {
    const expected = makeExpectedRuntime({
      requireRealNodeToolHost: true,
      nodeToolHostVersion: undefined,
      nodeToolHostDigest: undefined,
    });
    const evidence = makeRuntimeEvidence({
      nodeToolHostVersion: undefined,
      nodeToolHostDigest: undefined,
      realNodeHostVerified: undefined,
    });
    expect(validateAuditRuntimeEvidence(evidence, expected)).toContain("Node tool host failed real-Node verification");
  });

  test("validateAuditRuntimeEvidence accepts verified real Node tool host without version or digest pins", () => {
    const expected = makeExpectedRuntime({
      requireRealNodeToolHost: true,
      nodeToolHostVersion: undefined,
      nodeToolHostDigest: undefined,
    });
    expect(validateAuditRuntimeEvidence(makeRuntimeEvidence({ realNodeHostVerified: true }), expected)).toEqual([]);
  });

  test("validateAuditRuntimeEvidence accepts matching compiled runtime identity digests", () => {
    const compiledId = {
      denortDigest: sha("1"),
      compilerDigest: sha("2"),
      buildInputsDigest: sha("3"),
      artifactDigest: sha("4"),
    };
    const expected = makeExpectedRuntime({ launchForm: "compiled", compiledIdentity: compiledId });
    expect(
      validateAuditRuntimeEvidence(
        makeRuntimeEvidence({ launchForm: "compiled", compiledIdentity: compiledId }),
        expected,
      ),
    ).toEqual([]);
  });

  test.each([
    {
      label: "missing expected compiledIdentity",
      expectedCompiled: undefined,
      gotCompiled: {
        denortDigest: sha("1"),
        compilerDigest: sha("2"),
        buildInputsDigest: sha("3"),
        artifactDigest: sha("4"),
      },
    },
    {
      label: "missing evidence compiledIdentity",
      expectedCompiled: {
        denortDigest: sha("1"),
        compilerDigest: sha("2"),
        buildInputsDigest: sha("3"),
        artifactDigest: sha("4"),
      },
      gotCompiled: undefined,
    },
    {
      label: "non-sha256 denortDigest",
      expectedCompiled: {
        denortDigest: "bad",
        compilerDigest: sha("2"),
        buildInputsDigest: sha("3"),
        artifactDigest: sha("4"),
      },
      gotCompiled: {
        denortDigest: "bad",
        compilerDigest: sha("2"),
        buildInputsDigest: sha("3"),
        artifactDigest: sha("4"),
      },
    },
    {
      label: "non-sha256 compilerDigest",
      expectedCompiled: {
        denortDigest: sha("1"),
        compilerDigest: "bad",
        buildInputsDigest: sha("3"),
        artifactDigest: sha("4"),
      },
      gotCompiled: {
        denortDigest: sha("1"),
        compilerDigest: "bad",
        buildInputsDigest: sha("3"),
        artifactDigest: sha("4"),
      },
    },
    {
      label: "non-sha256 buildInputsDigest",
      expectedCompiled: {
        denortDigest: sha("1"),
        compilerDigest: sha("2"),
        buildInputsDigest: "bad",
        artifactDigest: sha("4"),
      },
      gotCompiled: {
        denortDigest: sha("1"),
        compilerDigest: sha("2"),
        buildInputsDigest: "bad",
        artifactDigest: sha("4"),
      },
    },
    {
      label: "non-sha256 artifactDigest",
      expectedCompiled: {
        denortDigest: sha("1"),
        compilerDigest: sha("2"),
        buildInputsDigest: sha("3"),
        artifactDigest: "bad",
      },
      gotCompiled: {
        denortDigest: sha("1"),
        compilerDigest: sha("2"),
        buildInputsDigest: sha("3"),
        artifactDigest: "bad",
      },
    },
    {
      label: "mismatched denortDigest",
      expectedCompiled: {
        denortDigest: sha("1"),
        compilerDigest: sha("2"),
        buildInputsDigest: sha("3"),
        artifactDigest: sha("4"),
      },
      gotCompiled: {
        denortDigest: sha("9"),
        compilerDigest: sha("2"),
        buildInputsDigest: sha("3"),
        artifactDigest: sha("4"),
      },
    },
    {
      label: "mismatched compilerDigest",
      expectedCompiled: {
        denortDigest: sha("1"),
        compilerDigest: sha("2"),
        buildInputsDigest: sha("3"),
        artifactDigest: sha("4"),
      },
      gotCompiled: {
        denortDigest: sha("1"),
        compilerDigest: sha("9"),
        buildInputsDigest: sha("3"),
        artifactDigest: sha("4"),
      },
    },
    {
      label: "mismatched buildInputsDigest",
      expectedCompiled: {
        denortDigest: sha("1"),
        compilerDigest: sha("2"),
        buildInputsDigest: sha("3"),
        artifactDigest: sha("4"),
      },
      gotCompiled: {
        denortDigest: sha("1"),
        compilerDigest: sha("2"),
        buildInputsDigest: sha("9"),
        artifactDigest: sha("4"),
      },
    },
    {
      label: "mismatched artifactDigest",
      expectedCompiled: {
        denortDigest: sha("1"),
        compilerDigest: sha("2"),
        buildInputsDigest: sha("3"),
        artifactDigest: sha("4"),
      },
      gotCompiled: {
        denortDigest: sha("1"),
        compilerDigest: sha("2"),
        buildInputsDigest: sha("3"),
        artifactDigest: sha("9"),
      },
    },
  ])("validateAuditRuntimeEvidence rejects compiled runtime with $label", ({ expectedCompiled, gotCompiled }) => {
    const expected = makeExpectedRuntime({ launchForm: "compiled", compiledIdentity: expectedCompiled });
    expect(
      validateAuditRuntimeEvidence(
        makeRuntimeEvidence({ launchForm: "compiled", compiledIdentity: gotCompiled }),
        expected,
      ),
    ).toContain("compiled runtime identity is missing or mismatches expected denort/build/artifact digests");
  });

  test.each([
    { label: "missing execution evidence", evidence: undefined, substr: "missing self-hosted execution evidence" },
    {
      label: "hosted fallback route",
      evidence: makeExecutionEvidence("linux-x64", { hostedFallback: true }),
      substr: "hosted runner fallback",
    },
    {
      label: "new VM infrastructure route",
      evidence: makeExecutionEvidence("linux-x64", { requiresNewVmInfrastructure: true }),
      substr: "new VM infrastructure",
    },
    {
      label: "non-self-hosted runnerEnvironment",
      evidence: makeExecutionEvidence("linux-x64", { runnerEnvironment: "github-hosted" }),
      substr: "must be self-hosted",
    },
    {
      label: "hosted runner name",
      evidence: makeExecutionEvidence("linux-x64", { runnerName: "GitHub Actions 42" }),
      substr: "hosted runner",
    },
    {
      label: "leading-space hosted runner name",
      evidence: makeExecutionEvidence("linux-x64", { runnerName: "  GitHub Actions 2" }),
      substr: "hosted runner",
    },
    {
      label: "hosted ubuntu-latest label",
      evidence: makeExecutionEvidence("linux-x64", { runsOn: ["self-hosted", "ubuntu-latest"] }),
      substr: "hosted label ubuntu-latest",
    },
    {
      label: "wrong native platform",
      evidence: makeExecutionEvidence("darwin-arm64"),
      expectedPlatform: "linux-x64" as const,
      substr: "mismatches expected linux-x64",
    },
    {
      label: "unapproved profile id",
      evidence: makeExecutionEvidence("linux-x64", { profileId: "rogue-profile" }),
      substr: "unapproved or mismatched",
    },
    {
      label: "existing-native inventing imageDigest",
      evidence: makeExecutionEvidence("linux-x64", { imageDigest: sha("c") }),
      substr: "cannot invent imageDigest",
    },
    {
      label: "existing-native inventory mismatch",
      evidence: makeExecutionEvidence("linux-x64", {
        nativeInventory: { recordedAt: "2026-12-10T00:00:00.000Z", host: "other-host", runnerVersion: "2.338.2" },
      }),
      substr: "existing-native inventory mismatches",
    },
    {
      label: "existing-image digest mismatch",
      evidence: makeExecutionEvidence("linux-arm64", { imageDigest: sha("0") }),
      substr: "existing-image digest or provenance mismatches",
    },
    {
      label: "existing-image carrying nativeInventory",
      evidence: makeExecutionEvidence("linux-arm64", {
        nativeInventory: { recordedAt: "2026-12-10T00:00:00.000Z", host: "arm", runnerVersion: "2.338.2" },
      }),
      substr: "cannot carry nativeInventory",
    },
    {
      label: "write token permission",
      evidence: makeExecutionEvidence("linux-x64", {
        access: { tokenPermission: "write", persistedCredentials: false, privilegedSecrets: false },
      }),
      substr: "access boundary failed",
    },
    {
      label: "mismatched pinned tool version",
      evidence: makeExecutionEvidence("linux-x64", { tools: { ...makeExpectedTools(), archgate: "0.60.0" } }),
      substr: "tool archgate version 0.60.0 mismatches",
    },
    {
      label: "empty runner name",
      evidence: makeExecutionEvidence("linux-x64", { runnerName: "" }),
      substr: "runner <empty>",
    },
    {
      label: "extra runsOn label beyond profile",
      evidence: makeExecutionEvidence("linux-x64", {
        runsOn: ["self-hosted", "Linux", "X64", "r3dlex-org", "extra-label"],
      }),
      substr: "unapproved or mismatched",
    },
    {
      label: "missing required runsOn label",
      evidence: makeExecutionEvidence("linux-x64", {
        runsOn: ["self-hosted", "Linux", "X64"],
      }),
      substr: "unapproved or mismatched",
    },
    {
      label: "same-size mismatched runsOn label",
      evidence: makeExecutionEvidence("linux-x64", {
        runsOn: ["self-hosted", "Linux", "X64", "different-org"],
      }),
      substr: "unapproved or mismatched",
    },
    {
      label: "mismatched profilePolicyHash",
      evidence: makeExecutionEvidence("linux-x64", { profilePolicyHash: sha("0") }),
      substr: "unapproved or mismatched",
    },
    {
      label: "mismatched profile platform",
      evidence: makeExecutionEvidence("linux-x64", { platform: "darwin-arm64" }),
      substr: "unapproved or mismatched",
    },
    {
      label: "mismatched profile os",
      evidence: makeExecutionEvidence("linux-x64", { os: "macos" }),
      substr: "unapproved or mismatched",
    },
    {
      label: "mismatched profile arch",
      evidence: makeExecutionEvidence("linux-x64", { arch: "arm64" }),
      substr: "unapproved or mismatched",
    },
    {
      label: "mismatched profile runnerGroup",
      evidence: makeExecutionEvidence("linux-x64", { runnerGroup: "other-group" }),
      substr: "unapproved or mismatched",
    },
    {
      label: "mismatched profile environmentKind",
      evidence: makeExecutionEvidence("linux-arm64", { environmentKind: "existing-native" }),
      substr: "environmentKind existing-native mismatches profile linux-arm64-image",
    },
    {
      label: "existing-image provenance mismatch",
      evidence: makeExecutionEvidence("linux-arm64", { imageProvenance: "oci://rogue/runner" }),
      substr: "existing-image digest or provenance mismatches",
    },
    {
      label: "existing-native missing inventory",
      evidence: makeExecutionEvidence("linux-x64", { nativeInventory: undefined }),
      substr: "existing-native inventory mismatches",
    },
    {
      label: "existing-native recordedAt mismatch",
      evidence: makeExecutionEvidence("linux-x64", {
        nativeInventory: { recordedAt: "2026-12-11T00:00:00.000Z", host: "linux-x64-1", runnerVersion: "2.338.2" },
      }),
      substr: "existing-native inventory mismatches",
    },
    {
      label: "existing-native runnerVersion mismatch",
      evidence: makeExecutionEvidence("linux-x64", {
        nativeInventory: { recordedAt: "2026-12-10T00:00:00.000Z", host: "linux-x64-1", runnerVersion: "2.300.0" },
      }),
      substr: "existing-native inventory mismatches",
    },
    {
      label: "persisted credentials enabled",
      evidence: makeExecutionEvidence("linux-x64", {
        access: { tokenPermission: "read-only", persistedCredentials: true, privilegedSecrets: false },
      }),
      substr: "access boundary failed",
    },
    {
      label: "privileged secrets exposed",
      evidence: makeExecutionEvidence("linux-x64", {
        access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: true },
      }),
      substr: "access boundary failed",
    },
  ])("validateAuditExecutionEvidence rejects $label", ({ evidence, expectedPlatform, substr }) => {
    const errors = validateAuditExecutionEvidence(
      evidence,
      makeExpectedProfiles(),
      makeExpectedTools(),
      expectedPlatform,
    );
    expect(errors.some((e: string) => e.includes(substr))).toBe(true);
  });

  test("validateAuditExecutionEvidence permits self-hosted labels containing an OS substring after a prefix", () => {
    const baseProfile = makeExpectedProfiles().find((p) => p.platform === "linux-x64");
    expect(baseProfile).toBeDefined();
    if (!baseProfile) return;
    const runsOn = ["self-hosted", "r3dlex-ubuntu-x64"];
    const customProfiles = [{ ...baseProfile, runsOn }];
    expect(
      validateAuditExecutionEvidence(
        makeExecutionEvidence("linux-x64", { runsOn }),
        customProfiles,
        makeExpectedTools(),
        "linux-x64",
      ),
    ).toEqual([]);
  });

  test("validateAuditExecutionEvidence rejects existing-native profile lacking nativeInventory", () => {
    const baseProfile = makeExpectedProfiles().find((p) => p.platform === "linux-x64");
    expect(baseProfile).toBeDefined();
    if (!baseProfile) return;
    const customProfiles = [{ ...baseProfile, nativeInventory: undefined }];
    const errors = validateAuditExecutionEvidence(
      makeExecutionEvidence("linux-x64"),
      customProfiles,
      makeExpectedTools(),
      "linux-x64",
    );
    expect(errors.some((e: string) => e.includes("existing-native inventory mismatches"))).toBe(true);
  });

  test("validateAuditExecutionEvidence accepts sha256-colon imageDigest matching sha256-dash expected profile", () => {
    const colonDigest = `sha256:${"c".repeat(64)}`;
    expect(
      validateAuditExecutionEvidence(
        makeExecutionEvidence("linux-arm64", { imageDigest: colonDigest }),
        makeExpectedProfiles(),
        makeExpectedTools(),
        "linux-arm64",
      ),
    ).toEqual([]);
  });

  test("validateAuditExecutionEvidence rejects existing-native inventory with non-UTC recordedAt", () => {
    const baseProfile = makeExpectedProfiles().find((p) => p.platform === "linux-x64");
    expect(baseProfile).toBeDefined();
    if (!baseProfile) return;
    const badInventory = { recordedAt: "not-a-utc-timestamp", host: "linux-x64-1", runnerVersion: "2.338.2" };
    const customProfiles = [{ ...baseProfile, nativeInventory: badInventory }];
    const errors = validateAuditExecutionEvidence(
      makeExecutionEvidence("linux-x64", { nativeInventory: badInventory }),
      customProfiles,
      makeExpectedTools(),
      "linux-x64",
    );
    expect(errors.some((e: string) => e.includes("existing-native inventory mismatches"))).toBe(true);
  });

  test("evaluateAuditLegs preserves unavailable existing self-hosted attempts separately without rewriting receipts", () => {
    const unavailable: AuditLegAttempt = Object.freeze({
      runId: "99",
      attempt: 1,
      leg: "gates (linux-arm64)",
      platform: "linux-arm64",
      status: "queued-timeout",
      occurredAt: "2026-12-16T09:00:00.000Z",
      receiptSha: "9".repeat(40),
      reason: "existing linux-arm64 self-hosted worker offline",
    });
    const passing = makePassingLegAttempts().map((a) => Object.freeze(a));
    const attempts = Object.freeze([unavailable, ...passing]);
    const beforeSnapshot = JSON.stringify(attempts);

    const evaluation = evaluateAuditLegs({
      attempts,
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    expect(evaluation.trusted).toBe(true);
    expect(evaluation.verifiedPassingPlatforms).toEqual(["darwin-arm64", "linux-arm64", "linux-x64"]);
    expect(evaluation.failedAttempts).toEqual([]);
    expect(evaluation.unavailableAttempts).toEqual([
      {
        runId: "99",
        attempt: 1,
        leg: "gates (linux-arm64)",
        platform: "linux-arm64",
        status: "queued-timeout",
        occurredAt: "2026-12-16T09:00:00.000Z",
        receiptSha: "9".repeat(40),
        reason: "existing linux-arm64 self-hosted worker offline",
      },
    ]);
    expect(JSON.stringify(attempts)).toBe(beforeSnapshot);
  });

  test("evaluateAuditLegs marks a required platform with only an unavailable attempt as untrusted", () => {
    const missingArm = makePassingLegAttempts().filter((a) => a.platform !== "linux-arm64");
    const offlineArm: AuditLegAttempt = {
      runId: "100",
      attempt: 1,
      leg: "gates (linux-arm64)",
      platform: "linux-arm64",
      status: "unavailable",
      occurredAt: "2026-12-16T10:00:00.000Z",
      receiptSha: "8".repeat(40),
      executionEvidence: makeExecutionEvidence("linux-arm64"),
    };
    const res = evaluateAuditLegs({
      attempts: [...missingArm, offlineArm],
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    expect(res.trusted).toBe(false);
    expect(res.unavailableAttempts).toHaveLength(1);
    expect(res.unavailableAttempts[0]?.profileId).toBe("linux-arm64-image");
    expect(res.unavailableAttempts[0]?.reason).toBe("existing self-hosted attempt unavailable");
    expect(res.untrustedReasons).toContain("missing verified passing leg for required native platform linux-arm64");
  });

  test("evaluateAuditLegs refuses a failing leg as a passing platform and preserves it in failedAttempts", () => {
    const attempts = makePassingLegAttempts().map((a) =>
      a.platform === "darwin-arm64" ? { ...a, status: "fail" as const, reason: "gate G2 failed" } : a,
    );
    const res = evaluateAuditLegs({
      attempts,
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    expect(res.trusted).toBe(false);
    expect(res.unavailableAttempts).toEqual([]);
    expect(res.failedAttempts).toHaveLength(1);
    expect(res.failedAttempts[0]).toMatchObject({
      platform: "darwin-arm64",
      status: "fail",
      profileId: "darwin-arm64-native",
      reason: "gate G2 failed",
    });
    expect(res.verifiedPassingPlatforms).toEqual(["linux-arm64", "linux-x64"]);
    expect(res.untrustedReasons).toContain("missing verified passing leg for required native platform darwin-arm64");
  });

  test("evaluateAuditLegs refuses a passing leg with old Node runtime evidence", () => {
    const attempts = makePassingLegAttempts().map((a) =>
      a.platform === "linux-x64" ? { ...a, runtimeEvidence: makeRuntimeEvidence({ engine: "node" }) } : a,
    );
    const res = evaluateAuditLegs({
      attempts,
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    expect(res.trusted).toBe(false);
    expect(res.unavailableAttempts).toEqual([]);
    expect(res.failedAttempts).toEqual([]);
    expect(res.verifiedPassingPlatforms).toEqual(["darwin-arm64", "linux-arm64"]);
    expect(res.untrustedReasons.some((r: string) => r.includes("cannot establish a deno pass"))).toBe(true);
  });

  test("evaluateAuditLegs fails closed when requiredPlatforms is empty", () => {
    const res = evaluateAuditLegs({
      attempts: makePassingLegAttempts(),
      requiredPlatforms: [],
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    expect(res.trusted).toBe(false);
    expect(res.untrustedReasons).toContain("requiredPlatforms must include at least one native platform");
  });

  test.each([
    { label: "blank runId", patch: { runId: "   " } },
    { label: "zero attempt", patch: { attempt: 0 } },
    { label: "non-integer attempt", patch: { attempt: 1.5 } },
    { label: "non-hex receiptSha", patch: { receiptSha: "not-a-sha" } },
    { label: "invalid occurredAt", patch: { occurredAt: "not-a-timestamp" } },
  ])("evaluateAuditLegs rejects a passing leg with $label", ({ patch }) => {
    const attempts = makePassingLegAttempts().map((a) => (a.platform === "linux-x64" ? { ...a, ...patch } : a));
    const res = evaluateAuditLegs({
      attempts,
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    expect(res.trusted).toBe(false);
    expect(res.verifiedPassingPlatforms).not.toContain("linux-x64");
    expect(res.untrustedReasons.some((r: string) => r.includes("invalid runId, attempt number"))).toBe(true);
  });

  test("evaluateAuditLegs rejects a passing leg whose runId mismatches expectedRunId", () => {
    const attempts = makePassingLegAttempts().map((a) => (a.platform === "linux-x64" ? { ...a, runId: "999" } : a));
    const res = evaluateAuditLegs({
      attempts,
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
      expectedRunId: "100",
    });
    expect(res.trusted).toBe(false);
    expect(res.verifiedPassingPlatforms).not.toContain("linux-x64");
    expect(res.untrustedReasons.some((r: string) => r.includes("runId 999 mismatches expected 100"))).toBe(true);
  });

  test("evaluateAuditLegs rejects passing legs spanning inconsistent audit runIds", () => {
    const attempts = makePassingLegAttempts().map((a) => (a.platform === "linux-x64" ? { ...a, runId: "101" } : a));
    const res = evaluateAuditLegs({
      attempts,
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    expect(res.trusted).toBe(false);
    expect(res.verifiedPassingPlatforms).toEqual([]);
    expect(res.untrustedReasons).toContain("passing legs span inconsistent audit runIds");
  });

  test("evaluateAuditLegs lets a newer failed attempt override an earlier pass on the same leg", () => {
    const passing = makePassingLegAttempts();
    const x64Pass = passing.find((a) => a.platform === "linux-x64") as AuditLegAttempt;
    const newerFail: AuditLegAttempt = {
      ...x64Pass,
      attempt: 2,
      status: "fail",
      occurredAt: "2026-12-16T10:30:00.000Z",
      receiptSha: "6".repeat(40),
    };
    const res = evaluateAuditLegs({
      attempts: [...passing, newerFail],
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    expect(res.trusted).toBe(false);
    expect(res.verifiedPassingPlatforms).toEqual(["darwin-arm64", "linux-arm64"]);
    expect(res.failedAttempts).toHaveLength(1);
    expect(res.failedAttempts[0]?.attempt).toBe(2);
    expect(res.failedAttempts[0]?.reason).toBe("existing self-hosted attempt fail");
  });

  test("evaluateAuditLegs lets a newer unavailable attempt override an earlier pass on the same leg", () => {
    const passing = makePassingLegAttempts();
    const x64Pass = passing.find((a) => a.platform === "linux-x64") as AuditLegAttempt;
    const newerOffline: AuditLegAttempt = {
      ...x64Pass,
      attempt: 2,
      status: "offline",
      occurredAt: "2026-12-16T10:30:00.000Z",
      receiptSha: "5".repeat(40),
    };
    const res = evaluateAuditLegs({
      attempts: [...passing, newerOffline],
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    expect(res.trusted).toBe(false);
    expect(res.verifiedPassingPlatforms).toEqual(["darwin-arm64", "linux-arm64"]);
    expect(res.unavailableAttempts).toHaveLength(1);
  });

  test("evaluateAuditLegs preserves an earlier failed attempt in failedAttempts when a later retry passes", () => {
    const passing = makePassingLegAttempts().map((a) =>
      a.platform === "linux-x64" ? { ...a, attempt: 2, occurredAt: "2026-12-16T10:30:00.000Z" } : a,
    );
    const x64Pass = passing.find((a) => a.platform === "linux-x64") as AuditLegAttempt;
    const earlierFail: AuditLegAttempt = {
      ...x64Pass,
      attempt: 1,
      status: "fail",
      occurredAt: "2026-12-16T10:00:00.000Z",
      receiptSha: "4".repeat(40),
      reason: "transient runner error",
    };
    const res = evaluateAuditLegs({
      attempts: [...passing, earlierFail],
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    expect(res.trusted).toBe(true);
    expect(res.verifiedPassingPlatforms).toEqual(["darwin-arm64", "linux-arm64", "linux-x64"]);
    expect(res.failedAttempts).toHaveLength(1);
    expect(res.failedAttempts[0]?.attempt).toBe(1);
  });

  test("evaluateAuditLegs prefers a higher attempt within the same runId even with an earlier occurredAt", () => {
    const passing = makePassingLegAttempts();
    const x64Pass = passing.find((a) => a.platform === "linux-x64") as AuditLegAttempt;
    const higherAttemptSkewedFail: AuditLegAttempt = {
      ...x64Pass,
      attempt: 2,
      status: "fail",
      occurredAt: "2026-12-16T09:50:00.000Z",
      receiptSha: "7".repeat(40),
    };
    const res = evaluateAuditLegs({
      attempts: [...passing, higherAttemptSkewedFail],
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    expect(res.trusted).toBe(false);
    expect(res.verifiedPassingPlatforms).toEqual(["darwin-arm64", "linux-arm64"]);
  });

  test("evaluateAuditLegs keeps a passing higher attempt when an older attempt arrives later with a skewed newer timestamp", () => {
    const passing = makePassingLegAttempts().map((a) =>
      a.platform === "linux-x64" ? { ...a, attempt: 2, occurredAt: "2026-12-16T10:00:00.000Z" } : a,
    );
    const x64Pass = passing.find((a) => a.platform === "linux-x64") as AuditLegAttempt;
    const lowerAttemptSkewedFail: AuditLegAttempt = {
      ...x64Pass,
      attempt: 1,
      status: "fail",
      occurredAt: "2026-12-16T10:30:00.000Z",
      receiptSha: "6".repeat(40),
    };
    const res = evaluateAuditLegs({
      attempts: [...passing, lowerAttemptSkewedFail],
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    expect(res.trusted).toBe(true);
    expect(res.verifiedPassingPlatforms).toEqual(["darwin-arm64", "linux-arm64", "linux-x64"]);
  });

  test("evaluateAuditLegs keeps a newer passing run when an older failing run arrives later in the list", () => {
    const newerPassing = makePassingLegAttempts().map((a) => ({
      ...a,
      runId: "101",
      occurredAt: "2026-12-16T10:30:00.000Z",
    }));
    const x64NewerPass = newerPassing.find((a) => a.platform === "linux-x64") as AuditLegAttempt;
    const olderRunFail: AuditLegAttempt = {
      ...x64NewerPass,
      runId: "100",
      attempt: 1,
      status: "fail",
      occurredAt: "2026-12-16T10:00:00.000Z",
      receiptSha: "5".repeat(40),
    };
    const res = evaluateAuditLegs({
      attempts: [...newerPassing, olderRunFail],
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    expect(res.trusted).toBe(true);
    expect(res.verifiedPassingPlatforms).toEqual(["darwin-arm64", "linux-arm64", "linux-x64"]);
    expect(res.failedAttempts).toHaveLength(1);
  });

  test("evaluateAuditLegs prefers a newer occurredAt across distinct runIds even when the older run has a higher attempt", () => {
    const passing = makePassingLegAttempts().map((a) =>
      a.platform === "linux-x64" ? { ...a, attempt: 2, occurredAt: "2026-12-16T10:00:00.000Z" } : a,
    );
    const x64Pass = passing.find((a) => a.platform === "linux-x64") as AuditLegAttempt;
    const newerRunFail: AuditLegAttempt = {
      ...x64Pass,
      runId: "101",
      attempt: 1,
      status: "fail",
      occurredAt: "2026-12-16T10:30:00.000Z",
      receiptSha: "3".repeat(40),
    };
    const res = evaluateAuditLegs({
      attempts: [newerRunFail, ...passing],
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    expect(res.trusted).toBe(false);
    expect(res.verifiedPassingPlatforms).toEqual(["darwin-arm64", "linux-arm64"]);
  });

  test("evaluateAuditLegs fails closed on a timestamp tie between a passing and failing attempt", () => {
    const passing = makePassingLegAttempts();
    const x64Pass = passing.find((a) => a.platform === "linux-x64") as AuditLegAttempt;
    const tiedFail: AuditLegAttempt = {
      ...x64Pass,
      runId: "100",
      attempt: 1,
      status: "fail",
      occurredAt: x64Pass.occurredAt,
      receiptSha: "2".repeat(40),
    };
    const passFirst = evaluateAuditLegs({
      attempts: [...passing, tiedFail],
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    const failFirst = evaluateAuditLegs({
      attempts: [tiedFail, ...passing],
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    expect(passFirst.trusted).toBe(false);
    expect(failFirst.trusted).toBe(false);
  });

  test("evaluateAuditLegs withholds a platform when one leg passes and another leg on that platform fails", () => {
    const passing = makePassingLegAttempts();
    const x64Pass = passing.find((a) => a.platform === "linux-x64") as AuditLegAttempt;
    const secondLegFail: AuditLegAttempt = {
      ...x64Pass,
      leg: "mutation (linux-x64)",
      status: "fail",
      receiptSha: "1".repeat(40),
    };
    const res = evaluateAuditLegs({
      attempts: [...passing, secondLegFail],
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    expect(res.trusted).toBe(false);
    expect(res.verifiedPassingPlatforms).toEqual(["darwin-arm64", "linux-arm64"]);
  });

  test("evaluateAuditLegs rejects a passing leg whose execution evidence fails even when runtime evidence is valid", () => {
    const attempts = makePassingLegAttempts().map((a) =>
      a.platform === "linux-x64"
        ? { ...a, executionEvidence: makeExecutionEvidence("linux-x64", { runnerEnvironment: "github-hosted" }) }
        : a,
    );
    const res = evaluateAuditLegs({
      attempts,
      requiredPlatforms: REQUIRED_PLATFORMS,
      expectedProfiles: makeExpectedProfiles(),
      expectedRuntime: makeExpectedRuntime(),
      expectedTools: makeExpectedTools(),
    });
    expect(res.trusted).toBe(false);
    expect(res.verifiedPassingPlatforms).toEqual(["darwin-arm64", "linux-arm64"]);
    expect(res.untrustedReasons.some((r: string) => r.includes("must be self-hosted"))).toBe(true);
  });
});
