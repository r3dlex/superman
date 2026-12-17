import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { computeRollingPrIncidence, evaluateAuditSafetyState } from "../src/audit/incidents.ts";
import { applyCacheRecovery, applySelectionRecovery } from "../src/audit/recovery.ts";
import type { CulpritReplayRunner } from "../src/audit/types.ts";
import { runAudit } from "../src/audit.ts";
import { signSafetyLedgerEnvelope, verifySafetyLedgerEnvelope } from "../src/cache/safetyLedgerEnvelope.ts";
import type { ExecHost } from "../src/exec.ts";
import { evaluateBroadAuditApplicability, evaluateBroadAuditClock } from "../src/gates/broadAudit.ts";
import { evaluateMutationAudit } from "../src/mergeReady/mutationAudit.ts";
import type { ProtectedPolicyBundle } from "../src/mergeReady/policyLoader.ts";
import {
  AUDIT_NOW_MS,
  AUDIT_REPO,
  makeBaseAuditEvaluationInput,
  makeCacheQuarantine,
  makeCacheRecoveryRequest,
  makeCandidatePr,
  makeExecutionEvidence,
  makeFreshVerification,
  makeLatestTrustedAudit,
  makeLinearPrWindow,
  makeRuntimeEvidence,
  makeSafetyLedgerPayload,
  makeSelectionQuarantine,
  makeSelectionRecoveryRequest,
  signLedgerFixtureWith,
} from "./support/auditFixtures.ts";
import { makeEd25519Keys, sha } from "./support/gateCacheFixtures.ts";

const signLedgerFixture = (params: Parameters<typeof signLedgerFixtureWith>[1]) =>
  signLedgerFixtureWith(signSafetyLedgerEnvelope, params);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeEmptyForgeHost(): ExecHost {
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeGh {
    constructor(program: string) {
      if (program !== "gh") throw new Error(`unexpected ${program}`);
    }
    spawn() {
      const body = "HTTP/2 200\r\ncontent-type: application/json\r\n\r\n[]";
      return {
        pid: 1,
        stdout: stream(body),
        stderr: stream(""),
        status: Promise.resolve({ code: 0, signal: null }),
        kill() {},
      };
    }
  }
  return { Command: FakeGh as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake" };
}

function makeReplayForPr(failingCommits: ReadonlySet<string>): CulpritReplayRunner {
  return async ({ commitSha }: { commitSha: string }) => ({
    outcome: failingCommits.has(commitSha) ? "fail" : "pass",
    runtimeEvidence: makeRuntimeEvidence(),
    executionEvidence: makeExecutionEvidence("linux-x64"),
  });
}

describe("incident classification, rolling-50 incidence, and immediate quarantine", () => {
  test("classifies a target that fails once and passes on rerun as a flake rather than a selection miss", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/flaky.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "pass",
          },
        ],
      }),
    );
    expect(res.trusted).toBe(true);
    expect(res.flakes).toHaveLength(1);
    expect(res.selectionMisses).toEqual([]);
    expect(res.staleCachedPasses).toEqual([]);
    expect(res.unresolved).toEqual([]);
    expect(res.selectionMissRate).toBe(0);
    expect(res.payload.state).toBe("on");
    expect(res.payload.providerQuarantines).toEqual([]);
  });

  test("quarantines the implicated provider on the first confirmed selection miss with zero grace even across 50 PRs", async () => {
    const window50 = makeLinearPrWindow(50, ["ts"]);
    const targetPr = window50[49] as (typeof window50)[number];
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        configuredProviders: ["ts", "elixir"],
        candidatePrs: window50,
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/omitted.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
        replayRunner: makeReplayForPr(new Set([targetPr.headSha])),
      }),
    );
    expect(res.selectionMisses).toHaveLength(1);
    expect(res.selectionMisses[0]?.pr).toBe(targetPr.pr);
    expect(res.windowPrCount).toBe(50);
    expect(res.selectionMissRate).toBe(0.02);
    expect(res.payload.providers.ts).toBe("quarantined");
    expect(res.payload.providers.elixir).toBe("on");
    expect(res.payload.providerQuarantines).toEqual(["ts"]);
    expect(res.payload.cacheQuarantines).toEqual([]);
    expect(res.payload.state).toBe("on");
    expect(res.payload.reason).toBe("quarantined providers: ts");
    expect(res.payload.missResetAt).toBeNull();
    expect(res.payload.cacheResetAt).toBeNull();
  });

  test("counts ten omitted targets in one PR once in rolling-50 incidence and scopes each provider denominator to its users", async () => {
    const prs = Array.from({ length: 50 }, (_, idx) =>
      makeCandidatePr(idx + 1, {
        providers: idx >= 40 ? ["ts", "elixir"] : ["ts"],
      }),
    );
    const culprit = prs[49] as (typeof prs)[number];
    const tenOmitted = Array.from({ length: 10 }, (_, idx) => ({
      gate: "G2-test",
      targetId: `elixir:test/mod_${idx}.exs`,
      provider: "elixir",
      wasSelected: false,
      usedCache: false,
      initialOutcome: "fail" as const,
      rerunOutcome: "fail" as const,
    }));
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        configuredProviders: ["ts", "elixir"],
        candidatePrs: prs,
        observations: tenOmitted,
        replayRunner: makeReplayForPr(new Set([culprit.headSha])),
      }),
    );
    expect(res.selectionMisses).toHaveLength(10);
    expect(res.windowPrCount).toBe(50);
    expect(res.selectionMissRate).toBe(1 / 50);
    expect(res.providerIncidence.elixir).toEqual({
      prCount: 50,
      affectedPrCount: 10,
      missPrCount: 1,
      rate: 0.1,
    });
    expect(res.providerIncidence.ts).toEqual({
      prCount: 50,
      affectedPrCount: 50,
      missPrCount: 0,
      rate: 0,
    });
    expect(res.selectionQuarantines).toHaveLength(1);
    expect(res.payload.providers.elixir).toBe("quarantined");
    expect(res.payload.providers.ts).toBe("on");
  });

  test("quarantines only the implicated gate cache on the first confirmed stale cached pass without affecting selection incidence", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        observations: [
          {
            gate: "G5",
            targetId: "repo:jscpd",
            wasSelected: true,
            usedCache: true,
            cacheKey: sha("5"),
            inputModelHash: sha("d"),
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
          {
            gate: "G5",
            targetId: "repo:jscpd-dup",
            wasSelected: true,
            usedCache: true,
            cacheKey: sha("6"),
            inputModelHash: sha("d"),
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
      }),
    );
    expect(res.staleCachedPasses).toHaveLength(2);
    expect(res.staleCachedPasses[0]?.id).toBe("stale-100-1-1");
    expect(res.staleCachedPasses[1]?.id).toBe("stale-100-1-2");
    expect(res.staleCachedPasses[0]?.cacheKey).toBe(sha("5"));
    expect(res.staleCachedPasses[0]?.inputModelHash).toBe(sha("d"));
    expect(res.selectionMisses).toEqual([]);
    expect(res.selectionMissRate).toBe(0);
    expect(res.cacheQuarantines).toHaveLength(1);
    expect(res.payload.cacheQuarantines).toEqual(["G5"]);
    expect(res.payload.providerQuarantines).toEqual([]);
    expect(res.payload.state).toBe("on");
    expect(res.payload.reason).toBe("quarantined caches: G5");
  });

  test("keeps ordinary missing or invalid cache lookup misses out of correctness counts and quarantines", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        observations: [
          {
            gate: "G3",
            targetId: "repo:knip",
            wasSelected: true,
            usedCache: false,
            cacheLookupMiss: true,
            cacheLookupMissReason: "remote cache returned HTTP 404",
            initialOutcome: "pass",
          },
          {
            gate: "G10",
            targetId: "repo:biome",
            wasSelected: true,
            usedCache: false,
            cacheLookupMiss: true,
            initialOutcome: "pass",
          },
        ],
      }),
    );
    expect(res.trusted).toBe(true);
    expect(res.lookupMisses).toHaveLength(2);
    expect(res.lookupMisses[0]?.reason).toBe("remote cache returned HTTP 404");
    expect(res.lookupMisses[1]?.reason).toBe("ordinary cache lookup miss executed fresh");
    expect(res.staleCachedPasses).toEqual([]);
    expect(res.selectionMisses).toEqual([]);
    expect(res.payload.cacheQuarantines).toEqual([]);
    expect(res.payload.state).toBe("on");
    expect(res.payload.reason).toBeUndefined();
  });

  test("conservatively disables affected selection on unknown provider attribution", async () => {
    const prs = [
      makeCandidatePr(1, { providers: ["ts", "elixir"] }),
      makeCandidatePr(2, { providers: ["ts", "elixir"] }),
    ];
    const culprit = prs[1] as (typeof prs)[number];
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        candidatePrs: prs,
        observations: [
          {
            gate: "G2-test",
            targetId: "test/shared.test.ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
        replayRunner: makeReplayForPr(new Set([culprit.headSha])),
      }),
    );
    expect(res.trusted).toBe(false);
    expect(res.unresolved).toHaveLength(1);
    expect(res.payload.state).toBe("quarantined");
    expect(res.payload.providers.ts).toBe("quarantined");
    expect(res.payload.providers.elixir).toBe("quarantined");
  });

  test("infers provider when confirmed culprit used a single provider", async () => {
    const prs = makeLinearPrWindow(2, ["ts"]);
    const culprit = prs[1] as (typeof prs)[number];
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        candidatePrs: prs,
        observations: [
          {
            gate: "G2-test",
            targetId: "test/inferred.test.ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
        replayRunner: makeReplayForPr(new Set([culprit.headSha])),
      }),
    );
    expect(res.selectionMisses).toHaveLength(1);
    expect(res.selectionMisses[0]?.provider).toBe("ts");
  });

  test.each([
    {
      label: "missing rerun outcome",
      patch: {
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/a.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail" as const,
          },
        ],
      },
      expectedKind: "rerun-inconclusive" as const,
    },
    {
      label: "missing replay runner",
      patch: {
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/a.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail" as const,
            rerunOutcome: "fail" as const,
          },
        ],
        replayRunner: undefined,
      },
      expectedKind: "selection-attribution" as const,
    },
    {
      label: "missing PR receipts in rolling window",
      patch: {
        candidatePrs: [makeCandidatePr(1, { receiptsPresent: false })],
      },
      expectedKind: "missing-receipts" as const,
    },
    {
      label: "culprit that ran in full mode",
      patch: {
        candidatePrs: [makeCandidatePr(1, { mode: "full" as const })],
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/a.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail" as const,
            rerunOutcome: "fail" as const,
          },
        ],
        replayRunner: makeReplayForPr(new Set([makeCandidatePr(1).headSha])),
      },
      expectedKind: "selection-attribution" as const,
    },
    {
      label: "timeout during culprit replay",
      patch: {
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/a.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail" as const,
            rerunOutcome: "fail" as const,
          },
        ],
        timeoutMs: 1,
        startedAtMs: AUDIT_NOW_MS - 10,
        replayRunner: makeReplayForPr(new Set()),
      },
      expectedKind: "replay-bound" as const,
    },
    {
      label: "untrusted missing native platform leg",
      patch: {
        legAttempts: [],
      },
      expectedKind: "untrusted-evidence" as const,
    },
  ])(
    "evaluateAuditSafetyState disables affected selection conservatively on $label",
    async ({ patch, expectedKind }) => {
      const res = await evaluateAuditSafetyState(makeBaseAuditEvaluationInput(patch));
      expect(res.trusted).toBe(false);
      expect(res.unresolved.some((u: { kind: string }) => u.kind === expectedKind)).toBe(true);
      expect(res.payload.state).toBe("quarantined");
    },
  );

  test("ignores fresh failures on selected uncached targets when classifying misses and stale passes", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/already-selected.test.ts",
            provider: "ts",
            wasSelected: true,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
      }),
    );
    expect(res.selectionMisses).toEqual([]);
    expect(res.staleCachedPasses).toEqual([]);
    expect(res.unresolved).toEqual([]);
    expect(res.payload.state).toBe("on");
  });

  test("returns null selectionMissRate when zero affected-mode PRs exist in the rolling window", () => {
    const incidence = computeRollingPrIncidence({
      candidatePrs: [makeCandidatePr(1, { mode: "full" })],
      selectionMisses: [],
      configuredProviders: ["ts"],
      windowSize: 0,
    });
    expect(incidence.windowPrCount).toBe(0);
    expect(incidence.selectionMissRate).toBeNull();
    expect(incidence.providerIncidence.ts).toEqual({
      prCount: 0,
      affectedPrCount: 0,
      missPrCount: 0,
      rate: null,
    });
  });

  test("preserves existing quarantine history across untrusted audits without erasing prior records", async () => {
    const priorSelection = Object.freeze([Object.freeze(makeSelectionQuarantine())]);
    const priorCache = Object.freeze([Object.freeze(makeCacheQuarantine())]);
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        legAttempts: [],
        priorSelectionQuarantines: priorSelection,
        priorCacheQuarantines: priorCache,
        missResetAt: "2026-12-16T11:00:00.000Z",
        cacheResetAt: "2026-12-16T11:00:00.000Z",
        modelHash: sha("e"),
      }),
    );
    expect(res.selectionQuarantines).toEqual(priorSelection);
    expect(res.cacheQuarantines).toEqual(priorCache);
    expect(res.payload.state).toBe("quarantined");
    expect(res.payload.providerQuarantines).toContain("ts");
    expect(res.payload.cacheQuarantines).toEqual(["G5"]);
    expect(res.payload.missResetAt).toBe("2026-12-16T11:00:00.000Z");
    expect(res.payload.cacheResetAt).toBe("2026-12-16T11:00:00.000Z");
    expect(res.payload.reason).toContain("audit execution or runtime evidence is untrusted");
    expect(res.payload.reason).toContain("1 unresolved attribution incident(s)");
  });

  test("caps computeRollingPrIncidence at 50 PRs by default and ignores misses outside the rolling window", () => {
    const prs = makeLinearPrWindow(55, ["ts"]);
    const oldest = prs[0] as (typeof prs)[number];
    const newest = prs[54] as (typeof prs)[number];
    const incidence = computeRollingPrIncidence({
      candidatePrs: prs,
      selectionMisses: [
        {
          id: "miss-old",
          pr: oldest.pr,
          provider: "ts",
          gate: "G2-test",
          targetId: "ts:test/old.test.ts",
          commitSha: oldest.headSha,
          detectedAt: "2026-12-16T10:00:00.000Z",
          reason: "old miss outside window",
        },
        {
          id: "miss-new",
          pr: newest.pr,
          provider: "ts",
          gate: "G2-test",
          targetId: "ts:test/new.test.ts",
          commitSha: newest.headSha,
          detectedAt: "2026-12-16T10:00:00.000Z",
          reason: "new miss inside window",
        },
      ],
      configuredProviders: ["ts"],
    });
    expect(incidence.windowPrCount).toBe(50);
    expect(incidence.selectionMissRate).toBe(1 / 50);
    expect(incidence.providerIncidence.ts?.missPrCount).toBe(1);
  });

  test("honors a rolling window size of one in computeRollingPrIncidence", () => {
    const prs = makeLinearPrWindow(3, ["ts"]);
    const incidence = computeRollingPrIncidence({
      candidatePrs: prs,
      selectionMisses: [],
      configuredProviders: ["ts"],
      windowSize: 1,
    });
    expect(incidence.windowPrCount).toBe(1);
  });

  test.each([
    { label: "non-integer windowSize", windowSize: 2.5 },
    { label: "zero windowSize", windowSize: 0 },
    { label: "negative windowSize", windowSize: -1 },
  ])("computeRollingPrIncidence falls back to 50 for $label", ({ windowSize }) => {
    const prs = makeLinearPrWindow(3, ["ts"]);
    const incidence = computeRollingPrIncidence({
      candidatePrs: prs,
      selectionMisses: [],
      configuredProviders: ["ts"],
      windowSize,
    });
    expect(incidence.windowPrCount).toBe(3);
  });

  test("computeRollingPrIncidence clamps windowSize above 50 to 50", () => {
    const prs = makeLinearPrWindow(55, ["ts"]);
    const incidence = computeRollingPrIncidence({
      candidatePrs: prs,
      selectionMisses: [],
      configuredProviders: ["ts"],
      windowSize: 80,
    });
    expect(incidence.windowPrCount).toBe(50);
  });

  test("sorts providerIncidence keys across configured, PR-observed, and miss-reported providers", () => {
    const prs = [makeCandidatePr(1, { providers: ["zeta"] })];
    const incidence = computeRollingPrIncidence({
      candidatePrs: prs,
      selectionMisses: [
        {
          id: "miss-1",
          pr: 101,
          provider: "alpha",
          gate: "G2-test",
          targetId: "alpha:test",
          commitSha: prs[0]?.headSha ?? "a".repeat(40),
          detectedAt: "2026-12-16T10:00:00.000Z",
          reason: "alpha miss",
        },
      ],
      configuredProviders: ["middle"],
    });
    expect(Object.keys(incidence.providerIncidence)).toEqual(["alpha", "middle", "zeta"]);
  });

  test("keeps optimization state on when configuredProviders is empty and no incidents occur", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        configuredProviders: [],
        candidatePrs: [],
      }),
    );
    expect(res.payload.state).toBe("on");
    expect(res.payload.reason).toBeUndefined();
  });

  test("quarantines repository state when every configured provider is quarantined", async () => {
    const prs = makeLinearPrWindow(2, ["ts"]);
    const culprit = prs[1] as (typeof prs)[number];
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        configuredProviders: ["ts"],
        candidatePrs: prs,
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/a.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
          {
            gate: "G2-test",
            targetId: "ts:test/b.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
        replayRunner: makeReplayForPr(new Set([culprit.headSha])),
      }),
    );
    expect(res.payload.state).toBe("quarantined");
    expect(res.selectionMisses[0]?.id).toBe("miss-100-1-1");
    expect(res.selectionMisses[1]?.id).toBe("miss-100-1-2");
    expect(res.selectionQuarantines).toHaveLength(1);
  });

  test("sorts provider quarantine lists, ignores recovered records, and retains extra active providers", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        configuredProviders: ["ts", "elixir"],
        priorSelectionQuarantines: [
          makeSelectionQuarantine({ provider: "ts", status: "recovered" }),
          makeSelectionQuarantine({ provider: "alpine", status: "quarantined" }),
          makeSelectionQuarantine({ provider: "elixir", status: "quarantined" }),
        ],
      }),
    );
    expect(Object.keys(res.payload.providers)).toEqual(["alpine", "elixir", "ts"]);
    expect(res.payload.providers.alpine).toBe("quarantined");
    expect(res.payload.providers.ts).toBe("on");
    expect(res.payload.providers.elixir).toBe("quarantined");
    expect(res.payload.providerQuarantines).toEqual(["alpine", "elixir"]);
  });

  test("keeps optimization quarantined when configuredProviders is empty and an active prior provider quarantine exists", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        configuredProviders: [],
        candidatePrs: [],
        observations: [],
        priorSelectionQuarantines: [makeSelectionQuarantine({ provider: "ts", status: "quarantined" })],
      }),
    );
    expect(res.payload.state).toBe("quarantined");
    expect(res.payload.providers).toEqual({ ts: "quarantined" });
    expect(res.payload.providerQuarantines).toEqual(["ts"]);
  });

  test("disables repository selection when an active prior quarantine names the all wildcard provider", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        configuredProviders: ["ts", "elixir"],
        priorSelectionQuarantines: [
          makeSelectionQuarantine({ scope: "provider", provider: "all", status: "quarantined" }),
        ],
      }),
    );
    expect(res.payload.state).toBe("quarantined");
    expect(res.payload.providers).toEqual({ elixir: "quarantined", ts: "quarantined" });
    expect(res.payload.providerQuarantines).toEqual(["elixir", "ts"]);
  });

  test("sorts active cache quarantines and excludes recovered cache records", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        configuredProviders: ["ts"],
        priorCacheQuarantines: [
          makeCacheQuarantine({ gate: "G5", status: "quarantined" }),
          makeCacheQuarantine({ gate: "G10", status: "quarantined" }),
          makeCacheQuarantine({ gate: "G3", status: "recovered" }),
        ],
      }),
    );
    expect(res.payload.cacheQuarantines).toEqual(["G10", "G5"]);
  });

  test("quarantines optimization state when all configuredProviders are quarantined even if an unconfigured PR provider is on", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        configuredProviders: ["ts"],
        candidatePrs: [makeCandidatePr(1, { providers: ["elixir"] })],
        priorSelectionQuarantines: [makeSelectionQuarantine({ provider: "ts", status: "quarantined" })],
      }),
    );
    expect(res.payload.providers).toEqual({ elixir: "on", ts: "quarantined" });
    expect(res.payload.state).toBe("quarantined");
  });

  test("quarantines optimization state when configuredProviders is empty and every discovered provider is quarantined", async () => {
    const prs = makeLinearPrWindow(2, ["ts"]);
    const culprit = prs[1] as (typeof prs)[number];
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        configuredProviders: [],
        candidatePrs: prs,
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/missed.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
        replayRunner: makeReplayForPr(new Set([culprit.headSha])),
      }),
    );
    expect(res.payload.providers).toEqual({ ts: "quarantined" });
    expect(res.payload.state).toBe("quarantined");
  });

  test("disables repository selection for active repository-scope quarantine without emitting wildcard provider", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        configuredProviders: ["ts", "elixir"],
        priorSelectionQuarantines: [
          makeSelectionQuarantine({ scope: "repository", provider: "*", status: "quarantined" }),
        ],
      }),
    );
    expect(res.payload.state).toBe("quarantined");
    expect(res.payload.providerQuarantines).toEqual(["elixir", "ts"]);
    expect(res.payload.providerQuarantines).not.toContain("*");
  });

  test("disables repository selection when an active repository-scope quarantine names a specific provider", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        configuredProviders: ["ts", "elixir"],
        priorSelectionQuarantines: [
          makeSelectionQuarantine({ scope: "repository", provider: "ts", status: "quarantined" }),
        ],
      }),
    );
    expect(res.payload.state).toBe("quarantined");
    expect(res.payload.providers.elixir).toBe("quarantined");
  });

  test("disables repository selection when an active wildcard provider quarantine uses provider scope", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        configuredProviders: ["ts", "elixir"],
        priorSelectionQuarantines: [
          makeSelectionQuarantine({ scope: "provider", provider: "*", status: "quarantined" }),
        ],
      }),
    );
    expect(res.payload.state).toBe("quarantined");
    expect(res.payload.providers.ts).toBe("quarantined");
    expect(res.payload.providerQuarantines).not.toContain("*");
  });

  test("uses now() when startedAtMs is omitted in evaluateAuditSafetyState", async () => {
    const customNow = Date.parse("2026-12-16T11:22:33.000Z");
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        startedAtMs: undefined,
        now: () => customNow,
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/flake.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "pass",
          },
        ],
      }),
    );
    expect(res.flakes[0]?.detectedAt).toBe("2026-12-16T11:22:33.000Z");
  });

  test("ignores missing receipts for PRs outside the rolling window", async () => {
    const prs = [
      makeCandidatePr(1, { mode: "affected", receiptsPresent: false }),
      makeCandidatePr(2, { mode: "full", receiptsPresent: false }),
      makeCandidatePr(3, { mode: "affected", receiptsPresent: true }),
    ];
    const narrow = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        candidatePrs: prs,
        windowSize: 1,
      }),
    );
    expect(narrow.unresolved).toEqual([]);
  });

  test("flags missing receipts for full-mode PRs inside the rolling window", async () => {
    const prs = [
      makeCandidatePr(1, { mode: "full", receiptsPresent: false }),
      makeCandidatePr(2, { mode: "affected", receiptsPresent: true }),
      makeCandidatePr(3, { mode: "full", receiptsPresent: false }),
    ];
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        candidatePrs: prs,
        windowSize: 2,
      }),
    );
    expect(res.unresolved).toHaveLength(1);
    expect(res.unresolved[0]?.kind).toBe("missing-receipts");
    expect(res.unresolved[0]?.candidatePrs).toEqual([103]);
  });

  test("flags missing receipts for an older affected PR followed by windowSize receipt-bearing full PRs", async () => {
    const prs = [
      makeCandidatePr(1, { mode: "affected", receiptsPresent: false }),
      makeCandidatePr(2, { mode: "full", receiptsPresent: true }),
      makeCandidatePr(3, { mode: "full", receiptsPresent: true }),
    ];
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        candidatePrs: prs,
        windowSize: 2,
      }),
    );
    expect(res.payload.state).toBe("quarantined");
    expect(res.unresolved).toEqual([
      expect.objectContaining({
        kind: "missing-receipts",
        candidatePrs: [101],
      }),
    ]);
  });

  test("fails closed without throwing when audit startedAtMs is NaN", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        startedAtMs: Number.NaN,
        now: () => AUDIT_NOW_MS,
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/flake.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "pass",
          },
        ],
      }),
    );
    expect(res.trusted).toBe(false);
    expect(res.payload.state).toBe("quarantined");
    expect(res.flakes[0]?.detectedAt).toBe("1970-01-01T00:00:00.000Z");
    expect(res.payload.updatedAt).toBe("2026-12-16T12:00:00.000Z");
    expect(res.unresolved).toContainEqual(
      expect.objectContaining({
        kind: "untrusted-evidence",
        reason: "audit start clock timestamp is invalid",
      }),
    );
  });

  test("fails closed without throwing when audit completion clock now() returns NaN", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        startedAtMs: AUDIT_NOW_MS,
        now: () => Number.NaN,
      }),
    );
    expect(res.trusted).toBe(false);
    expect(res.payload.state).toBe("quarantined");
    expect(res.payload.updatedAt).toBe("2026-12-16T12:00:00.000Z");
    expect(res.unresolved).toContainEqual(
      expect.objectContaining({
        kind: "untrusted-evidence",
        reason: "audit completion clock timestamp is invalid",
      }),
    );
  });

  test("records payload updatedAt from completion clock now() when it advances past startedAtMs", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        startedAtMs: Date.parse("2026-12-16T10:00:00.000Z"),
        now: () => AUDIT_NOW_MS,
      }),
    );
    expect(res.trusted).toBe(true);
    expect(res.payload.updatedAt).toBe("2026-12-16T12:00:00.000Z");
  });

  test("flags missing receipts for affected PRs inside the rolling window", async () => {
    const prs = [
      makeCandidatePr(1, { mode: "full", receiptsPresent: false }),
      makeCandidatePr(2, { mode: "affected", receiptsPresent: false }),
      makeCandidatePr(3, { mode: "affected", receiptsPresent: true }),
    ];
    const wider = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        candidatePrs: prs,
        windowSize: 2,
      }),
    );
    expect(wider.unresolved).toHaveLength(1);
    expect(wider.unresolved[0]?.kind).toBe("missing-receipts");
    expect(wider.unresolved[0]?.candidatePrs).toEqual([102]);
  });

  test("records candidatePrs on untrusted-evidence when legAttempts is empty", async () => {
    const prs = makeLinearPrWindow(2, ["ts"]);
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        candidatePrs: prs,
        legAttempts: [],
      }),
    );
    const untrusted = res.unresolved.find((u: { kind: string }) => u.kind === "untrusted-evidence");
    expect(untrusted?.candidatePrs).toEqual([101, 102]);
  });

  test("records timeout rerun outcome and candidatePrs on an inconclusive rerun", async () => {
    const prs = makeLinearPrWindow(2, ["ts"]);
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        candidatePrs: prs,
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/timeout-rerun.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "timeout",
          },
        ],
      }),
    );
    expect(res.unresolved).toHaveLength(1);
    expect(res.unresolved[0]?.reason).toContain("(timeout)");
    expect(res.unresolved[0]?.candidatePrs).toEqual([101, 102]);
  });

  test("records missing-rerun label when rerunOutcome is omitted on a failed observation", async () => {
    const prs = makeLinearPrWindow(2, ["ts"]);
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        candidatePrs: prs,
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/missing-rerun.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
          },
        ],
      }),
    );
    expect(res.unresolved).toHaveLength(1);
    expect(res.unresolved[0]?.reason).toContain("(missing-rerun)");
  });

  test("records candidatePrs on selection-attribution when replayRunner is unavailable", async () => {
    const prs = makeLinearPrWindow(2, ["ts"]);
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        candidatePrs: prs,
        replayRunner: undefined,
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/no-runner.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
      }),
    );
    expect(res.unresolved).toHaveLength(1);
    expect(res.unresolved[0]?.kind).toBe("selection-attribution");
    expect(res.unresolved[0]?.candidatePrs).toEqual([101, 102]);
    expect(res.unresolved[0]?.reason).toContain("culprit replay runner unavailable");
  });

  test("preserves repeatable failures of selected uncached targets in failedTargets without counting misses", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/selected-fail.test.ts",
            provider: "ts",
            wasSelected: true,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
          {
            gate: "G3",
            targetId: "repo:knip",
            wasSelected: true,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
      }),
    );
    expect(res.selectionMisses).toEqual([]);
    expect(res.staleCachedPasses).toEqual([]);
    expect(res.failedTargets).toHaveLength(2);
    expect(res.failedTargets[0]).toMatchObject({
      gate: "G2-test",
      targetId: "ts:test/selected-fail.test.ts",
      provider: "ts",
    });
    expect(res.failedTargets[1]).toMatchObject({
      gate: "G3",
      targetId: "repo:knip",
    });
    expect("provider" in (res.failedTargets[1] ?? {})).toBe(false);
  });

  test.each([
    { label: "invalid missResetAt", patch: { missResetAt: "not-a-timestamp" }, field: "missResetAt" },
    { label: "blank missResetAt", patch: { missResetAt: "   " }, field: "missResetAt" },
    { label: "future-dated missResetAt", patch: { missResetAt: "2026-12-16T12:02:00.000Z" }, field: "missResetAt" },
    { label: "invalid cacheResetAt", patch: { cacheResetAt: "not-a-timestamp" }, field: "cacheResetAt" },
    { label: "future-dated cacheResetAt", patch: { cacheResetAt: "2026-12-16T12:02:00.000Z" }, field: "cacheResetAt" },
  ])("flags $label as untrusted evidence and emits null in the ledger payload", async ({ patch, field }) => {
    const prs = makeLinearPrWindow(2, ["ts"]);
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        candidatePrs: prs,
        ...patch,
      }),
    );
    expect(res.payload.state).toBe("quarantined");
    expect(res.payload[field as "missResetAt" | "cacheResetAt"]).toBeNull();
    expect(res.unresolved).toEqual([
      expect.objectContaining({
        kind: "untrusted-evidence",
        candidatePrs: [101, 102],
        reason: expect.stringContaining(`audit ${field} is invalid or future-dated`),
      }),
    ]);
  });

  test("accepts explicit null missResetAt and cacheResetAt without adding unresolved incidents", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        missResetAt: null,
        cacheResetAt: null,
      }),
    );
    expect(res.unresolved).toEqual([]);
    expect(res.payload.state).toBe("on");
    expect(res.payload.missResetAt).toBeNull();
    expect(res.payload.cacheResetAt).toBeNull();
  });

  test("accepts valid missResetAt and cacheResetAt at exact 60-second clock skew", async () => {
    const skewBoundary = "2026-12-16T12:01:00.000Z";
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        missResetAt: skewBoundary,
        cacheResetAt: skewBoundary,
      }),
    );
    expect(res.unresolved).toEqual([]);
    expect(res.payload.state).toBe("on");
    expect(res.payload.missResetAt).toBe(skewBoundary);
    expect(res.payload.cacheResetAt).toBe(skewBoundary);
  });

  test("defaults omitted cacheKey and inputModelHash on confirmed stale cached passes", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        modelHash: sha("d"),
        observations: [
          {
            gate: "G5",
            targetId: "repo:jscpd",
            wasSelected: true,
            usedCache: true,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
      }),
    );
    expect(res.staleCachedPasses[0]?.cacheKey).toBe("unknown-key");
    expect(res.staleCachedPasses[0]?.inputModelHash).toBe(sha("d"));
  });

  test("appends a cache quarantine when prior records are recovered or differ by gate or inputModelHash", async () => {
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        modelHash: sha("d"),
        priorCacheQuarantines: [
          makeCacheQuarantine({ gate: "G5", inputModelHash: sha("d"), status: "recovered" }),
          makeCacheQuarantine({ gate: "G3", inputModelHash: sha("d"), status: "quarantined" }),
          makeCacheQuarantine({ gate: "G5", inputModelHash: sha("e"), status: "quarantined" }),
        ],
        observations: [
          {
            gate: "G5",
            targetId: "repo:jscpd",
            wasSelected: true,
            usedCache: true,
            cacheKey: sha("5"),
            inputModelHash: sha("d"),
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
      }),
    );
    expect(res.cacheQuarantines).toHaveLength(4);
    expect(res.cacheQuarantines[3]?.gate).toBe("G5");
    expect(res.cacheQuarantines[3]?.inputModelHash).toBe(sha("d"));
  });

  test("classifies replay bounded by rolling window as replay-bound", async () => {
    const prs = makeLinearPrWindow(55, ["ts"]);
    const allFailing = new Set(prs.slice(1).map((p) => p.headSha));
    const bounded = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        candidatePrs: prs,
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/old-regression.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
        replayRunner: makeReplayForPr(allFailing),
      }),
    );
    expect(bounded.unresolved[0]?.kind).toBe("replay-bound");
  });

  test("classifies inconclusive replay within the window as selection-attribution", async () => {
    const inconclusive = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        candidatePrs: makeLinearPrWindow(2, ["ts"]),
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/inconclusive.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
        replayRunner: makeReplayForPr(new Set()),
      }),
    );
    expect(inconclusive.unresolved[0]?.kind).toBe("selection-attribution");
  });

  test("deduplicates repository quarantine across repeated unknown-provider selection misses", async () => {
    const prs = [
      makeCandidatePr(1, { providers: ["ts", "elixir"] }),
      makeCandidatePr(2, { providers: ["ts", "elixir"] }),
    ];
    const culprit = prs[1] as (typeof prs)[number];
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        candidatePrs: prs,
        modelHash: sha("d"),
        observations: [
          {
            gate: "G2-test",
            targetId: "test/shared-a.test.ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
          {
            gate: "G2-test",
            targetId: "test/shared-b.test.ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
        replayRunner: makeReplayForPr(new Set([culprit.headSha])),
      }),
    );
    expect(res.unresolved).toHaveLength(2);
    expect(res.selectionQuarantines).toHaveLength(1);
    expect(res.selectionQuarantines[0]?.incidentId).toBe("miss-unknown-100-1-1");
  });

  test("appends a repository quarantine when prior selection quarantines are recovered or differ by scope or model hash", async () => {
    const prs = [
      makeCandidatePr(1, { providers: ["ts", "elixir"] }),
      makeCandidatePr(2, { providers: ["ts", "elixir"] }),
    ];
    const culprit = prs[1] as (typeof prs)[number];
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        candidatePrs: prs,
        modelHash: sha("d"),
        priorSelectionQuarantines: [
          makeSelectionQuarantine({ scope: "repository", provider: "*", modelHash: sha("d"), status: "recovered" }),
          makeSelectionQuarantine({ scope: "provider", provider: "ts", modelHash: sha("d"), status: "quarantined" }),
          makeSelectionQuarantine({ scope: "repository", provider: "*", modelHash: sha("e"), status: "quarantined" }),
        ],
        observations: [
          {
            gate: "G2-test",
            targetId: "test/shared-a.test.ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
        replayRunner: makeReplayForPr(new Set([culprit.headSha])),
      }),
    );
    expect(res.selectionQuarantines).toHaveLength(4);
    expect(res.selectionQuarantines[3]?.scope).toBe("repository");
    expect(res.selectionQuarantines[3]?.incidentId).toBe("miss-unknown-100-1-1");
  });

  test("appends a new provider quarantine when prior quarantines are recovered or belong to another provider or modelHash", async () => {
    const prs = makeLinearPrWindow(2, ["ts"]);
    const culprit = prs[1] as (typeof prs)[number];
    const res = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        candidatePrs: prs,
        modelHash: sha("d"),
        priorSelectionQuarantines: [
          makeSelectionQuarantine({ provider: "ts", modelHash: sha("d"), status: "recovered" }),
          makeSelectionQuarantine({ provider: "elixir", modelHash: sha("d"), status: "quarantined" }),
          makeSelectionQuarantine({ provider: "ts", modelHash: sha("e"), status: "quarantined" }),
        ],
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/a.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
        replayRunner: makeReplayForPr(new Set([culprit.headSha])),
      }),
    );
    expect(res.selectionQuarantines).toHaveLength(4);
    expect(res.selectionQuarantines[3]?.provider).toBe("ts");
    expect(res.selectionQuarantines[3]?.modelHash).toBe(sha("d"));
  });
});

describe("separate reviewed selection and cache recovery", () => {
  test("recovers selection quarantine only with reviewed fix, conformance and replay fixtures, fresh full proof, and scoped activation", () => {
    const initial = Object.freeze([Object.freeze(makeSelectionQuarantine())]);
    const before = JSON.stringify(initial);
    const result = applySelectionRecovery(initial, makeSelectionRecoveryRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.recovered.status).toBe("recovered");
    expect(result.recovered.recovery?.approvedBy).toBe("br4vesirrobin");
    expect(result.records).toHaveLength(1);
    expect(result.activationRecord.kind).toBe("selection");
    expect(result.activationRecord.target).toBe("ts");
    expect(JSON.stringify(initial)).toBe(before);
  });

  test("recovers cache quarantine separately with reviewed fix, invalidation fixtures, fresh full proof, and cache-scoped activation", () => {
    const initial = Object.freeze([Object.freeze(makeCacheQuarantine())]);
    const before = JSON.stringify(initial);
    const result = applyCacheRecovery(initial, makeCacheRecoveryRequest());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.recovered.status).toBe("recovered");
    expect(result.recovered.recovery?.newInputModelHash).toBe(sha("e"));
    expect(result.records).toHaveLength(1);
    expect(result.activationRecord.kind).toBe("cache");
    expect(result.activationRecord.target).toBe("G5");
    expect(JSON.stringify(initial)).toBe(before);
  });

  test("keeps selection quarantine active when only cache recovery has been completed", async () => {
    const selQuarantines = [makeSelectionQuarantine()];
    const cacheQuarantines = [makeCacheQuarantine()];
    const cacheCleared = applyCacheRecovery(cacheQuarantines, makeCacheRecoveryRequest());
    expect(cacheCleared.ok).toBe(true);
    if (!cacheCleared.ok) return;

    const afterCacheOnly = await evaluateAuditSafetyState(
      makeBaseAuditEvaluationInput({
        priorSelectionQuarantines: selQuarantines,
        priorCacheQuarantines: cacheCleared.records,
        recoveryActivations: [cacheCleared.activationRecord],
      }),
    );
    expect(afterCacheOnly.payload.cacheQuarantines).toEqual([]);
    expect(afterCacheOnly.payload.providerQuarantines).toEqual(["ts"]);
    expect(afterCacheOnly.payload.providers.ts).toBe("quarantined");
  });

  test("refuses a cache-scoped activation when attempting to clear a selection quarantine", () => {
    const crossScopeSelection = applySelectionRecovery(
      [makeSelectionQuarantine()],
      makeSelectionRecoveryRequest({
        activation: { ...makeSelectionRecoveryRequest().activation, activationScope: "cache" },
      }),
    );
    expect(crossScopeSelection.ok).toBe(false);
    if (!crossScopeSelection.ok) {
      expect(crossScopeSelection.reasons[0]).toContain("cannot clear selection quarantine");
    }
  });

  test("refuses a selection-scoped activation when attempting to clear a cache quarantine", () => {
    const crossScopeCache = applyCacheRecovery(
      [makeCacheQuarantine()],
      makeCacheRecoveryRequest({
        activation: { ...makeCacheRecoveryRequest().activation, activationScope: "selection" },
      }),
    );
    expect(crossScopeCache.ok).toBe(false);
    if (!crossScopeCache.ok) {
      expect(crossScopeCache.reasons[0]).toContain("cannot clear cache quarantine");
    }
  });

  test.each([
    {
      label: "no matching active quarantine",
      patch: { provider: "elixir" },
      substr: "no active selection quarantine",
    },
    {
      label: "invalid fix commit sha",
      patch: { reviewedFix: { commitSha: "bad", reviewRef: "PR #1", newModelHash: sha("e") } },
      substr: "commitSha",
    },
    {
      label: "missing review reference",
      patch: { reviewedFix: { commitSha: "b".repeat(40), reviewRef: "", newModelHash: sha("e") } },
      substr: "reviewRef is required",
    },
    {
      label: "unchanged modelHash",
      patch: { reviewedFix: { commitSha: "b".repeat(40), reviewRef: "PR #1", newModelHash: sha("d") } },
      substr: "must differ from the quarantined modelHash",
    },
    {
      label: "empty conformance fixtures",
      patch: { conformanceFixtures: [] },
      substr: "conformance fixture",
    },
    {
      label: "blank entry in conformance fixtures",
      patch: { conformanceFixtures: ["test/valid.test.ts", "   "] },
      substr: "conformance fixture",
    },
    {
      label: "empty replay fixtures",
      patch: { replayFixtures: [] },
      substr: "replay fixture",
    },
    {
      label: "blank entry in replay fixtures",
      patch: { replayFixtures: ["test/valid.test.ts", ""] },
      substr: "replay fixture",
    },
    {
      label: "missing complete receipts",
      patch: { freshVerification: makeFreshVerification({ hasCompleteReceipts: false }) },
      substr: "missing complete verification receipts",
    },
    {
      label: "cached non-full verification",
      patch: { freshVerification: makeFreshVerification({ uncachedFull: false }) },
      substr: "uncached full run",
    },
    {
      label: "failing fresh verification",
      patch: { freshVerification: makeFreshVerification({ verdict: "fail" }) },
      substr: "did not pass",
    },
    {
      label: "invalid verification receiptSha",
      patch: { freshVerification: makeFreshVerification({ receiptSha: "bad" }) },
      substr: "receiptSha is invalid",
    },
    {
      label: "invalid verification evaluatedSha",
      patch: { freshVerification: makeFreshVerification({ evaluatedSha: "bad" }) },
      substr: "evaluatedSha is invalid",
    },
    {
      label: "verification predating detection",
      patch: { freshVerification: makeFreshVerification({ executedAt: "2026-12-16T09:59:59.000Z" }) },
      substr: "must follow detection",
    },
    {
      label: "verification equal to detection",
      patch: { freshVerification: makeFreshVerification({ executedAt: "2026-12-16T10:00:00.000Z" }) },
      substr: "must follow detection",
    },
    {
      label: "unparseable verification timestamp",
      patch: { freshVerification: makeFreshVerification({ executedAt: "not-a-timestamp" }) },
      substr: "must follow detection",
    },
    {
      label: "future-dated verification",
      patch: { freshVerification: makeFreshVerification({ executedAt: "2026-12-16T12:05:00.000Z" }) },
      substr: "not be future-dated",
    },
    {
      label: "old Node runtime in verification",
      patch: { freshVerification: makeFreshVerification({ runtimeEvidence: makeRuntimeEvidence({ engine: "node" }) }) },
      substr: "runtime evidence",
    },
    {
      label: "hosted runner in verification",
      patch: {
        freshVerification: makeFreshVerification({
          executionEvidence: makeExecutionEvidence("linux-x64", { runnerEnvironment: "github-hosted" }),
        }),
      },
      substr: "execution evidence",
    },
    {
      label: "hosted-fallback recovery route",
      patch: {
        activation: { ...makeSelectionRecoveryRequest().activation, recoveryRoute: "hosted-fallback" as const },
      },
      substr: "is not permitted; only existing-self-hosted is valid",
    },
    {
      label: "new-vm recovery route",
      patch: {
        activation: { ...makeSelectionRecoveryRequest().activation, recoveryRoute: "new-vm" as const },
      },
      substr: "is not permitted; only existing-self-hosted is valid",
    },
    {
      label: "unknown recovery route",
      patch: {
        activation: {
          ...makeSelectionRecoveryRequest().activation,
          recoveryRoute: "disposable-cloud" as unknown as "existing-self-hosted",
        },
      },
      substr: "is not permitted; only existing-self-hosted is valid",
    },
    {
      label: "wrong activation target",
      patch: {
        activation: { ...makeSelectionRecoveryRequest().activation, activatedTarget: "glob" },
      },
      substr: "does not match ts",
    },
    {
      label: "missing reviewedActivationRef",
      patch: {
        activation: { ...makeSelectionRecoveryRequest().activation, reviewedActivationRef: "" },
      },
      substr: "reviewedActivationRef",
    },
    {
      label: "non-approver activation signer",
      patch: {
        activation: { ...makeSelectionRecoveryRequest().activation, approvedBy: "bot" },
      },
      substr: "configured approver",
    },
    {
      label: "future-dated reset activation",
      patch: {
        activation: { ...makeSelectionRecoveryRequest().activation, activatedAt: "2026-12-16T12:05:00.000Z" },
      },
      substr: "cannot precede verification or be future-dated",
    },
    {
      label: "activation predating verification",
      patch: {
        activation: { ...makeSelectionRecoveryRequest().activation, activatedAt: "2026-12-16T10:30:00.000Z" },
      },
      substr: "cannot precede verification or be future-dated",
    },
    {
      label: "unparseable activation timestamp",
      patch: {
        activation: { ...makeSelectionRecoveryRequest().activation, activatedAt: "not-a-timestamp" },
      },
      substr: "cannot precede verification or be future-dated",
    },
    {
      label: "invalid clock timestamp",
      patch: { now: new Date(Number.NaN) },
      substr: "clock timestamp is invalid",
    },
  ])("applySelectionRecovery refuses $label and keeps history intact", ({ patch, substr }) => {
    const initial = [makeSelectionQuarantine()];
    const res = applySelectionRecovery(initial, makeSelectionRecoveryRequest(patch));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reasons.some((r: string) => r.includes(substr))).toBe(true);
      expect(res.records).toEqual(initial);
    }
  });

  test.each([
    { label: "no matching cache quarantine", patch: { gate: "G10" }, substr: "no active cache quarantine" },
    {
      label: "invalid cache fix commitSha",
      patch: { reviewedFix: { commitSha: "bad", reviewRef: "PR #2", newInputModelHash: sha("e") } },
      substr: "commitSha",
    },
    {
      label: "missing cache reviewRef",
      patch: { reviewedFix: { commitSha: "c".repeat(40), reviewRef: "", newInputModelHash: sha("e") } },
      substr: "reviewRef is required",
    },
    {
      label: "unchanged cache inputModelHash",
      patch: { reviewedFix: { commitSha: "c".repeat(40), reviewRef: "PR #2", newInputModelHash: sha("d") } },
      substr: "must differ from the quarantined inputModelHash",
    },
    {
      label: "empty invalidation fixtures",
      patch: { invalidationFixtures: [] },
      substr: "invalidation fixture",
    },
    {
      label: "blank entry in invalidation fixtures",
      patch: { invalidationFixtures: ["test/cache.test.ts", " "] },
      substr: "invalidation fixture",
    },
  ])("applyCacheRecovery refuses $label and keeps history intact", ({ patch, substr }) => {
    const initial = [makeCacheQuarantine()];
    const res = applyCacheRecovery(initial, makeCacheRecoveryRequest(patch));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reasons.some((r: string) => r.includes(substr))).toBe(true);
      expect(res.records).toEqual(initial);
    }
  });

  test("applySelectionRecovery rejects a quarantine record with corrupt detectedAt without misreporting ordering", () => {
    const corrupt = [makeSelectionQuarantine({ detectedAt: "not-a-date" })];
    const res = applySelectionRecovery(corrupt, makeSelectionRecoveryRequest());
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reasons).toEqual(["quarantine detectedAt timestamp is invalid"]);
  });

  test("applySelectionRecovery does not misreport activation ordering when executedAt is unparseable", () => {
    const res = applySelectionRecovery(
      [makeSelectionQuarantine()],
      makeSelectionRecoveryRequest({
        freshVerification: makeFreshVerification({ executedAt: "not-a-timestamp" }),
      }),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reasons).toEqual(["fresh verification executedAt must follow detection and not be future-dated"]);
    }
  });

  test("applySelectionRecovery accepts an omitted recoveryRoute on scoped activation", () => {
    const baseReq = makeSelectionRecoveryRequest();
    const res = applySelectionRecovery(
      [makeSelectionQuarantine()],
      makeSelectionRecoveryRequest({
        activation: { ...baseReq.activation, recoveryRoute: undefined },
      }),
    );
    expect(res.ok).toBe(true);
  });

  test("applySelectionRecovery accepts exact 60-second clock skew on verification executedAt", () => {
    const skewBoundary = "2026-12-16T12:01:00.000Z";
    const res = applySelectionRecovery(
      [makeSelectionQuarantine()],
      makeSelectionRecoveryRequest({
        freshVerification: makeFreshVerification({ executedAt: skewBoundary }),
        activation: { ...makeSelectionRecoveryRequest().activation, activatedAt: skewBoundary },
      }),
    );
    expect(res.ok).toBe(true);
  });

  test("applySelectionRecovery accepts exact 60-second clock skew on activation activatedAt", () => {
    const skewBoundary = "2026-12-16T12:01:00.000Z";
    const res = applySelectionRecovery(
      [makeSelectionQuarantine()],
      makeSelectionRecoveryRequest({
        freshVerification: makeFreshVerification({ executedAt: "2026-12-16T11:30:00.000Z" }),
        activation: { ...makeSelectionRecoveryRequest().activation, activatedAt: skewBoundary },
      }),
    );
    expect(res.ok).toBe(true);
  });

  test("applySelectionRecovery accepts an activation timestamp equal to verification executedAt", () => {
    const sameTime = "2026-12-16T11:15:00.000Z";
    const res = applySelectionRecovery(
      [makeSelectionQuarantine()],
      makeSelectionRecoveryRequest({
        freshVerification: makeFreshVerification({ executedAt: sameTime }),
        activation: { ...makeSelectionRecoveryRequest().activation, activatedAt: sameTime },
      }),
    );
    expect(res.ok).toBe(true);
  });

  test("applySelectionRecovery updates only the matching active quarantine and preserves other history records", () => {
    const recoveredRecord = makeSelectionQuarantine({ status: "recovered", incidentId: "miss-old" });
    const otherModel = makeSelectionQuarantine({ modelHash: sha("e"), incidentId: "miss-other" });
    const target = makeSelectionQuarantine({ modelHash: sha("d"), incidentId: "miss-target" });
    const res = applySelectionRecovery([recoveredRecord, otherModel, target], makeSelectionRecoveryRequest());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.records[0]).toEqual(recoveredRecord);
    expect(res.records[1]).toEqual(otherModel);
    expect(res.records[2]?.incidentId).toBe("miss-target");
    expect(res.records[2]?.status).toBe("recovered");
  });

  test("applyCacheRecovery updates only the matching active cache quarantine and preserves other history records", () => {
    const recoveredRecord = makeCacheQuarantine({ status: "recovered", incidentId: "stale-old" });
    const otherModel = makeCacheQuarantine({ inputModelHash: sha("e"), incidentId: "stale-other" });
    const target = makeCacheQuarantine({ inputModelHash: sha("d"), incidentId: "stale-target" });
    const res = applyCacheRecovery([recoveredRecord, otherModel, target], makeCacheRecoveryRequest());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.records[0]).toEqual(recoveredRecord);
    expect(res.records[1]).toEqual(otherModel);
    expect(res.records[2]?.incidentId).toBe("stale-target");
    expect(res.records[2]?.status).toBe("recovered");
  });
});

describe("independence between optimization safety ledger and mutation broad audit", () => {
  test("acceptable 1-day broad mutation audit age cannot validate a 49-hour expired optimization ledger", () => {
    const keys = makeEd25519Keys();
    const clockNow = new Date("2026-12-16T12:00:00.000Z");
    const mutationClock = evaluateBroadAuditClock({
      now: clockNow,
      activatedAt: "2026-12-01T00:00:00.000Z",
      approvers: ["br4vesirrobin"],
      attempts: [
        {
          id: "broad-1",
          sha: "a".repeat(40),
          completedAt: "2026-12-15T12:00:00.000Z",
          status: "accepted",
          profile: "broad",
          qualityInputsHash: "1".repeat(64),
        },
      ],
      findings: [],
    });
    expect(mutationClock.blocked).toBe(false);
    expect(mutationClock.ageDays).toBe(1);

    const expiredAt = "2026-12-14T11:00:00.000Z";
    const { envelope } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(sha("f"), {
        updatedAt: expiredAt,
        audit: { ...makeSafetyLedgerPayload(sha("f")).audit, completedAt: expiredAt },
      }),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
      signedAt: expiredAt,
    });
    const safety = verifySafetyLedgerEnvelope(envelope, {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit({ completedAt: expiredAt }),
      repo: AUDIT_REPO,
      nowMs: clockNow.getTime(),
    });
    expect(safety.state).toBe("untrustworthy");
    expect(safety.reason).toContain("expired");
  });

  test("fresh signed safety ledger cannot reset the 14-day source-merge stop or resolve a critical mutation finding", () => {
    const keys = makeEd25519Keys();
    const clockNow = new Date("2026-12-16T12:00:00.000Z");
    const { envelope } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(sha("f"), { updatedAt: "2026-12-16T11:00:00.000Z" }),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
      signedAt: "2026-12-16T11:05:00.000Z",
    });
    const safety = verifySafetyLedgerEnvelope(envelope, {
      trustedPublicKey: keys.publicKeyPem,
      latestTrustedAudit: makeLatestTrustedAudit(),
      repo: AUDIT_REPO,
      nowMs: clockNow.getTime(),
    });
    expect(safety.state).toBe("on");

    const mutationClock = evaluateBroadAuditClock({
      now: clockNow,
      activatedAt: "2026-12-01T00:00:00.000Z",
      approvers: ["br4vesirrobin"],
      attempts: [
        {
          id: "broad-0",
          sha: "a".repeat(40),
          completedAt: "2026-12-01T12:00:00.000Z",
          status: "accepted",
          profile: "broad",
          qualityInputsHash: "1".repeat(64),
        },
      ],
      findings: [
        {
          id: "crit-1",
          kind: "critical",
          severity: "critical",
          status: "open",
          owner: "br4vesirrobin",
          openedAt: "2026-12-10T00:00:00.000Z",
          confirmed: true,
        },
      ],
    });
    expect(mutationClock.sourceMergeBlocked).toBe(true);
    expect(mutationClock.blockingCriticalFindings).toEqual(["crit-1"]);
    expect(mutationClock.blocked).toBe(true);
  });

  test("signed safety ledger envelope cannot substitute for broad-audit state during merge-ready evaluation", () => {
    const keys = makeEd25519Keys();
    const clockNow = new Date("2026-12-16T12:00:00.000Z");
    const { envelope } = signLedgerFixture({
      payload: makeSafetyLedgerPayload(sha("f"), { updatedAt: "2026-12-16T11:00:00.000Z" }),
      privateKeyPem: keys.privateKeyPem,
      publicKeyPem: keys.publicKeyPem,
      signedAt: "2026-12-16T11:05:00.000Z",
    });
    const bundle: ProtectedPolicyBundle = {
      bootstrap: {
        status: "ok",
        source: "forge",
        data: { broadAudit: { activated: true, activatedAt: "2026-12-01T00:00:00.000Z" } },
      },
      coverage: { status: "absent" },
      toolAssets: { status: "absent" },
      executionProfiles: { status: "absent" },
      broadAuditState: {
        status: "ok",
        source: "forge",
        data: envelope as unknown as Record<string, unknown>,
      },
    };
    const mergeAudit = evaluateMutationAudit({
      bundle,
      approvers: ["br4vesirrobin"],
      nowMs: clockNow.getTime(),
      changedFiles: ["src/main.ts"],
    });
    expect(mergeAudit.status).toBe("fail");
    expect(mergeAudit.reasons[0]).toContain("separate contract");
  });

  test("full-execution fallback from an expired safety ledger preserves weekly broad-mutation cadence without creating a daily obligation or clearing findings", () => {
    const clockNow = new Date("2026-12-04T12:00:00.000Z");
    const applicability = evaluateBroadAuditApplicability({
      now: clockNow,
      activatedAt: "2026-12-01T00:00:00.000Z",
      lastAccepted: {
        sha: "a".repeat(40),
        completedAt: "2026-12-01T12:00:00.000Z",
        qualityInputsHash: "1".repeat(64),
      },
      currentMainSha: "b".repeat(40),
      currentQualityInputsHash: "1".repeat(64),
    });
    expect(applicability.required).toBe(false);
    expect(applicability.mode).toBe("daily-skip");

    const clock = evaluateBroadAuditClock({
      now: clockNow,
      activatedAt: "2026-12-01T00:00:00.000Z",
      approvers: ["br4vesirrobin"],
      attempts: [
        {
          id: "broad-1",
          sha: "a".repeat(40),
          completedAt: "2026-12-01T12:00:00.000Z",
          status: "accepted",
          profile: "broad",
          qualityInputsHash: "1".repeat(64),
        },
      ],
      findings: [
        {
          id: "crit-2",
          kind: "critical",
          severity: "critical",
          status: "triaged",
          owner: "br4vesirrobin",
          openedAt: "2026-12-02T00:00:00.000Z",
          confirmed: true,
        },
      ],
    });
    expect(clock.blockingCriticalFindings).toEqual(["crit-2"]);
    expect(clock.blocked).toBe(true);
  });
});

describe("runAudit integration with attributed safety evaluation", () => {
  test("reports clean safety summary and exits 0 when only flakes and ordinary lookup misses occurred", async () => {
    const root = makeTempDir("superman-run-audit-clean-");
    const validConfig = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
    writeFileSync(join(root, "superman.config.json"), validConfig, "utf8");

    const auditOptions = {
      cwd: root,
      host: makeEmptyForgeHost(),
      env: { PATH: "/bin" },
      since: "2026-12-01",
      safetyAudit: makeBaseAuditEvaluationInput({
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/flake.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "pass",
          },
          {
            gate: "G3",
            targetId: "repo:knip",
            wasSelected: true,
            usedCache: false,
            cacheLookupMiss: true,
            initialOutcome: "pass",
          },
        ],
      }),
    };
    const result = await runAudit(auditOptions);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("safety state=on");
    expect(result.stdout).toContain("flakes=1");
    expect(result.stdout).toContain("lookupMisses=1");
    expect((result as { safetyReport?: { trusted: boolean } }).safetyReport?.trusted).toBe(true);
  });

  test("aggregates combined selection miss, stale cached pass, and unresolved incidents into one failing summary", async () => {
    const root = makeTempDir("superman-run-audit-fail-");
    const validConfig = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
    writeFileSync(join(root, "superman.config.json"), validConfig, "utf8");
    const prs = makeLinearPrWindow(2, ["ts"]);
    const culprit = prs[1] as (typeof prs)[number];

    const auditOptions = {
      cwd: root,
      host: makeEmptyForgeHost(),
      env: { PATH: "/bin" },
      since: "2026-12-01",
      safetyAudit: makeBaseAuditEvaluationInput({
        candidatePrs: prs,
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/missed.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
          {
            gate: "G5",
            targetId: "repo:jscpd",
            wasSelected: true,
            usedCache: true,
            cacheKey: sha("5"),
            inputModelHash: sha("d"),
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
          {
            gate: "G2-test",
            targetId: "ts:test/no-rerun.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
          },
        ],
        replayRunner: makeReplayForPr(new Set([culprit.headSha])),
      }),
    };
    const result = await runAudit(auditOptions);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("safety state=quarantined");
    expect(result.stdout).toContain("misses=1");
    expect(result.stdout).toContain("stalePasses=1");
    expect(result.stdout).toContain("unresolved=1");
    expect(result.stderr).toContain("audit: selection-miss");
    expect(result.stderr).toContain("audit: stale-cached-pass");
    expect(result.stderr).toContain("audit: unresolved");
  });

  test("exits 1 and prints percentage selectionMissRate when only a confirmed selection miss occurred", async () => {
    const root = makeTempDir("superman-run-audit-miss-");
    const validConfig = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
    writeFileSync(join(root, "superman.config.json"), validConfig, "utf8");
    const prs = makeLinearPrWindow(2, ["ts"]);
    const culprit = prs[1] as (typeof prs)[number];

    const auditOptions = {
      cwd: root,
      host: makeEmptyForgeHost(),
      env: { PATH: "/bin" },
      since: "2026-12-01",
      safetyAudit: makeBaseAuditEvaluationInput({
        candidatePrs: prs,
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/missed.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
        replayRunner: makeReplayForPr(new Set([culprit.headSha])),
      }),
    };
    const result = await runAudit(auditOptions);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("selectionMissRate=50.0%");
    expect(result.stdout).toContain("misses=1");
    expect(result.stderr).toContain("audit: selection-miss");
  });

  test("exits 1 when only a confirmed stale cached pass occurred", async () => {
    const root = makeTempDir("superman-run-audit-stale-");
    const validConfig = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
    writeFileSync(join(root, "superman.config.json"), validConfig, "utf8");

    const auditOptions = {
      cwd: root,
      host: makeEmptyForgeHost(),
      env: { PATH: "/bin" },
      since: "2026-12-01",
      safetyAudit: makeBaseAuditEvaluationInput({
        observations: [
          {
            gate: "G5",
            targetId: "repo:jscpd",
            wasSelected: true,
            usedCache: true,
            cacheKey: sha("5"),
            inputModelHash: sha("d"),
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
      }),
    };
    const result = await runAudit(auditOptions);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("stalePasses=1");
    expect(result.stderr).toContain("audit: stale-cached-pass");
  });

  test("exits 1 when only an unresolved attribution incident occurred", async () => {
    const root = makeTempDir("superman-run-audit-unresolved-");
    const validConfig = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
    writeFileSync(join(root, "superman.config.json"), validConfig, "utf8");

    const auditOptions = {
      cwd: root,
      host: makeEmptyForgeHost(),
      env: { PATH: "/bin" },
      since: "2026-12-01",
      safetyAudit: makeBaseAuditEvaluationInput({
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/no-rerun.test.ts",
            provider: "ts",
            wasSelected: false,
            usedCache: false,
            initialOutcome: "fail",
          },
        ],
      }),
    };
    const result = await runAudit(auditOptions);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("unresolved=1");
    expect(result.stderr).toContain("audit: unresolved");
  });

  test("exits 1 and reports selected uncached target failures on stderr", async () => {
    const root = makeTempDir("superman-run-audit-target-fail-");
    const validConfig = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
    writeFileSync(join(root, "superman.config.json"), validConfig, "utf8");

    const auditOptions = {
      cwd: root,
      host: makeEmptyForgeHost(),
      env: { PATH: "/bin" },
      since: "2026-12-01",
      safetyAudit: makeBaseAuditEvaluationInput({
        observations: [
          {
            gate: "G2-test",
            targetId: "ts:test/selected-fail.test.ts",
            provider: "ts",
            wasSelected: true,
            usedCache: false,
            initialOutcome: "fail",
            rerunOutcome: "fail",
          },
        ],
      }),
    };
    const result = await runAudit(auditOptions);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("failedTargets=1");
    expect(result.stderr).toContain(
      "audit: failed-target selected uncached target G2-test/ts:test/selected-fail.test.ts",
    );
  });

  test("renders n/a selectionMissRate in audit safety summary when no affected PRs exist in window", async () => {
    const root = makeTempDir("superman-run-audit-na-");
    const validConfig = readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8");
    writeFileSync(join(root, "superman.config.json"), validConfig, "utf8");

    const auditOptions = {
      cwd: root,
      host: makeEmptyForgeHost(),
      env: { PATH: "/bin" },
      since: "2026-12-01",
      safetyAudit: makeBaseAuditEvaluationInput({ candidatePrs: [] }),
    };
    const result = await runAudit(auditOptions);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("selectionMissRate=n/a");
  });
});
