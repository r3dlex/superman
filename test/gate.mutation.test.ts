import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  confirmTimeouts,
  createMutationBudgetTracker,
  evaluateMutationComparison,
  evaluateSlowLaneEntry,
  executeFreshCriticalCases,
  introducedSurvivors,
  LANE_LIMITS,
  type MutationMeasurement,
  type StrykerMutantRecord,
  shouldRerunFaultControls,
  validateCriticalCampaign,
  validateReviewedDispositions,
  validateStrykerReport,
} from "../src/gates/mutation.ts";
import { mutantIdentity, sourceShape } from "../src/gates/mutationScope.ts";
import { responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "superman-mut-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

const PASS_VITEST_JSON = JSON.stringify({
  numTotalTests: 1,
  numPassedTests: 1,
  numFailedTests: 0,
  numPendingTests: 0,
  numTodoTests: 0,
  success: true,
});

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeMutant(overrides: Partial<StrykerMutantRecord> = {}): StrykerMutantRecord {
  return {
    id: overrides.id ?? "m1",
    file: overrides.file ?? "src/legacy.ts",
    identity: overrides.identity ?? "EqualityOperator:function:abc+1:a > 0->a >= 0",
    unit: overrides.unit ?? "function",
    mutatorName: overrides.mutatorName ?? "EqualityOperator",
    replacement: overrides.replacement ?? "a >= 0",
    location: overrides.location ?? { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
    status: overrides.status ?? "Killed",
    testsCompleted: overrides.testsCompleted ?? 1,
    ...(overrides.status === "Killed" || overrides.status === undefined ? { killedBy: ["t1"] } : {}),
    ...overrides,
  };
}

function makeMeasurement(mutants: StrykerMutantRecord[], files = ["src/legacy.ts"]): MutationMeasurement {
  const counts = {
    Killed: 0,
    Survived: 0,
    NoCoverage: 0,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
  };
  for (const m of mutants) counts[m.status as keyof typeof counts] += 1;
  const totalMutants = mutants.length;
  return {
    files,
    totalMutants,
    excluded: 0,
    counts,
    mutationScore: totalMutants > 0 ? (100 * counts.Killed) / totalMutants : 100,
    mutants,
    survivors: mutants.filter((m) => m.status === "Survived" || m.status === "NoCoverage"),
    restored: true,
  };
}

describe("mutation same-scope comparison, legacy improvement, critical survivors, and dispositions", () => {
  const legacyBaseMeasurement = makeMeasurement([
    makeMutant({ id: "1", identity: "id1", status: "Killed" }),
    makeMutant({ id: "2", identity: "id2", status: "Killed" }),
    ...Array.from({ length: 8 }, (_, i) =>
      makeMutant({ id: `s${i}`, identity: `s${i}`, status: "Survived", killedBy: undefined }),
    ),
  ]);
  const legacyCandidateMeasurement = makeMeasurement([
    makeMutant({ id: "1", identity: "id1", status: "Killed" }),
    makeMutant({ id: "2", identity: "id2", status: "Killed" }),
    makeMutant({ id: "3", identity: "id3", status: "Killed" }),
    ...Array.from({ length: 7 }, (_, i) =>
      makeMutant({ id: `s${i}`, identity: `s${i}`, status: "Survived", killedBy: undefined }),
    ),
  ]);

  it("evaluateMutationComparison passes a noncritical legacy file improving 20 percent to 30 percent despite an 80 percent whole-repo baseline", () => {
    expect(legacyBaseMeasurement.mutationScore).toBe(20);
    expect(legacyCandidateMeasurement.mutationScore).toBe(30);

    const improved = evaluateMutationComparison({
      base: legacyBaseMeasurement,
      candidate: legacyCandidateMeasurement,
      wholeRepoIllustrativeBaseline: 80,
    });
    expect(improved.status).toBe("pass");
  });

  it("evaluateMutationComparison fails a genuine same-scope mutation regression from 30 percent to 20 percent", () => {
    const regressed = evaluateMutationComparison({
      base: legacyCandidateMeasurement,
      candidate: legacyBaseMeasurement,
      wholeRepoIllustrativeBaseline: 80,
    });
    expect(regressed.status).toBe("fail");
    expect(regressed.kind).toBe("policy-refusal");
    expect(regressed.reason).toContain("regression");
  });

  it("blocks unresolved mandatory critical Survived or NoCoverage outcomes despite aggregate improvement", () => {
    const base = makeMeasurement([
      makeMutant({ id: "1", identity: "c1", status: "Survived", killedBy: undefined }),
      makeMutant({ id: "2", identity: "c2", status: "Survived", killedBy: undefined }),
    ]);
    const candidate = makeMeasurement([
      makeMutant({ id: "1", identity: "c1", status: "Killed" }),
      makeMutant({
        id: "2",
        identity: "c2",
        status: "NoCoverage",
        killedBy: undefined,
        testsCompleted: 0,
        critical: "protected-path-and-traceability-policy",
      }),
    ]);

    const verdict = evaluateMutationComparison({ base, candidate });
    expect(verdict.status).toBe("fail");
    expect(verdict.kind).toBe("critical-survivor");
  });

  const reviewedCheckSource = "export function check(a: number): boolean {\n  return a > 0;\n}\n";
  const reviewedCheckId = mutantIdentity(
    {
      mutatorName: "EqualityOperator",
      replacement: "a >= 0",
      location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
    },
    sourceShape(reviewedCheckSource),
  );

  it("validateReviewedDispositions keeps a reviewed equivalent disposition active and reopens it when assumption bytes change", () => {
    const dispositions = validateReviewedDispositions(
      {
        version: 1,
        dispositions: [
          {
            identity: reviewedCheckId.identity,
            file: "src/check.ts",
            kind: "equivalent",
            status: "Survived",
            behaviour: "check tests positivity",
            domain: "all callers pass non-zero",
            argument: "equivalent under domain invariant",
            evidence: "decision-61",
            approved: "2026-12-05",
            assumptions: [{ path: "src/check.ts", sha256: sha256(reviewedCheckSource) }],
          },
        ],
      },
      (p: string) => (p === "src/check.ts" ? reviewedCheckSource : undefined),
    );
    expect(dispositions).toHaveLength(1);
    expect(dispositions[0].reopened).toBeUndefined();

    const reopenedDisps = validateReviewedDispositions(
      {
        version: 1,
        dispositions: [
          {
            identity: reviewedCheckId.identity,
            file: "src/check.ts",
            kind: "equivalent",
            status: "Survived",
            behaviour: "check tests positivity",
            domain: "all callers pass non-zero",
            argument: "equivalent under domain invariant",
            evidence: "decision-61",
            approved: "2026-12-05",
            assumptions: [{ path: "src/check.ts", sha256: sha256(reviewedCheckSource) }],
          },
        ],
      },
      () => `${reviewedCheckSource}// modified\n`,
    );
    expect(reopenedDisps[0].reopened).toContain("src/check.ts");
  });

  it("evaluateMutationComparison preserves raw Survived status and the uninflated Killed/totalMutants denominator under reviewed dispositions", () => {
    const base = makeMeasurement([
      makeMutant({
        id: "m1",
        file: "src/check.ts",
        identity: reviewedCheckId.identity,
        status: "Survived",
        killedBy: undefined,
      }),
      makeMutant({ id: "m2", file: "src/check.ts", identity: "other", status: "Killed" }),
    ]);
    const candidate = makeMeasurement([
      makeMutant({
        id: "m1",
        file: "src/check.ts",
        identity: reviewedCheckId.identity,
        status: "Survived",
        killedBy: undefined,
        critical: "policy-selection",
        disposition: { kind: "equivalent", approved: "2026-12-05" },
      }),
      makeMutant({ id: "m2", file: "src/check.ts", identity: "other", status: "Killed" }),
    ]);

    const res = evaluateMutationComparison({ base, candidate });
    expect(res.status).toBe("pass");
    expect(candidate.mutants[0].status).toBe("Survived");
    expect(candidate.counts.Killed).toBe(1);
    expect(candidate.totalMutants).toBe(2);
    expect(candidate.mutationScore).toBe(50);
  });

  it("never allows a temporal or equivalent disposition to resolve a named fail-open fault control", () => {
    const base = makeMeasurement([makeMutant({ id: "1", identity: "f1", status: "Killed" })]);
    const candidate = makeMeasurement([
      makeMutant({
        id: "1",
        identity: "f1",
        status: "Timeout",
        killedBy: undefined,
        nontermination: "confirmed",
        critical: "protected-path-and-traceability-policy",
        namedFault: {
          replaced: "policy.paths.has(f)",
          case: "a ticket PR that changes a protected path is refused",
          intendedKill: false,
        },
        disposition: { kind: "temporal", approved: "2026-12-05" },
      }),
    ]);

    const res = evaluateMutationComparison({ base, candidate });
    expect(res.status).toBe("fail");
    expect(res.kind).toBe("critical-survivor");
  });

  it("detects introduced survivors by identity even when counts stay equal", () => {
    const introduced = introducedSurvivors(
      [{ identity: "id-old", file: "src/a.ts" }],
      [{ identity: "id-new", file: "src/a.ts" }],
    );
    expect(introduced).toEqual([{ identity: "id-new", file: "src/a.ts" }]);
  });
});

describe("Stryker report validation, discovery/activation/attribution, and timeout confirmation", () => {
  const source = "export function guard(flag: boolean): boolean {\n  if (flag) return true;\n  return false;\n}\n";

  function baseReport(mutants: Record<string, unknown>[], extraConfig: Record<string, unknown> = {}) {
    return {
      schemaVersion: "1.0",
      framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
      projectRoot: "/repo",
      thresholds: { high: 80, low: 60, break: null },
      config: {
        inPlace: true,
        force: true,
        incremental: false,
        dryRunOnly: false,
        testRunner: "vitest",
        mutate: ["src/guard.ts"],
        mutator: { excludedMutations: ["StringLiteral"] },
        ...extraConfig,
      },
      testFiles: {
        "test/guard.test.ts": {
          tests: [{ id: "t1", name: "guard refuses false" }],
        },
      },
      files: {
        "src/guard.ts": {
          language: "typescript",
          source,
          mutants,
        },
      },
    };
  }

  it("refuses NoCoverage until discovery, activation, and attribution controls have passed", () => {
    const report = baseReport([
      {
        id: "m1",
        mutatorName: "ConditionalExpression",
        replacement: "false",
        location: { start: { line: 2, column: 7 }, end: { line: 2, column: 11 } },
        status: "NoCoverage",
      },
    ]);

    const blocked = validateStrykerReport({
      report,
      projectRoot: "/repo",
      expectedFiles: ["src/guard.ts"],
      originals: new Map([["src/guard.ts", source]]),
      expectedSelectors: ["src/guard.ts"],
      pins: { stryker: "10.1.1", typescript: "5.9.3" },
      excludedMutations: ["StringLiteral"],
      controls: { discoveryPassed: true, activationPassed: false, attributionPassed: true },
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.kind).toBe("incomplete-report");

    const allowed = validateStrykerReport({
      report,
      projectRoot: "/repo",
      expectedFiles: ["src/guard.ts"],
      originals: new Map([["src/guard.ts", source]]),
      expectedSelectors: ["src/guard.ts"],
      pins: { stryker: "10.1.1", typescript: "5.9.3" },
      excludedMutations: ["StringLiteral"],
      controls: { discoveryPassed: true, activationPassed: true, attributionPassed: true },
    });
    expect(allowed.ok).toBe(true);
  });

  it("refuses CompileError/RuntimeError/Pending and verifies named fail-open fault attribution", () => {
    const campaign = validateCriticalCampaign({
      version: 1,
      root: "src",
      groups: [
        {
          id: "guard-group",
          case: "test/guard.test.ts",
          name: "guard refuses false",
          platform: "canonical-linux-x64",
          spans: [
            {
              module: "guard.ts",
              anchor: "if (flag) return true;",
              faults: [
                {
                  replaced: "flag",
                  mutatorName: "ConditionalExpression",
                  replacement: "false",
                  case: "guard refuses false",
                },
              ],
            },
          ],
        },
      ],
    });

    const errReport = baseReport([
      {
        id: "m1",
        mutatorName: "ConditionalExpression",
        replacement: "false",
        location: { start: { line: 2, column: 7 }, end: { line: 2, column: 11 } },
        status: "RuntimeError",
      },
    ]);
    const errRes = validateStrykerReport({
      report: errReport,
      projectRoot: "/repo",
      expectedFiles: ["src/guard.ts"],
      originals: new Map([["src/guard.ts", source]]),
      expectedSelectors: ["src/guard.ts"],
      pins: { stryker: "10.1.1", typescript: "5.9.3" },
      excludedMutations: ["StringLiteral"],
      campaign,
    });
    expect(errRes.ok).toBe(false);

    const killedReport = baseReport([
      {
        id: "m1",
        mutatorName: "ConditionalExpression",
        replacement: "false",
        location: { start: { line: 2, column: 7 }, end: { line: 2, column: 11 } },
        status: "Killed",
        killedBy: ["t1"],
        testsCompleted: 1,
      },
    ]);
    const okRes = validateStrykerReport({
      report: killedReport,
      projectRoot: "/repo",
      expectedFiles: ["src/guard.ts"],
      originals: new Map([["src/guard.ts", source]]),
      expectedSelectors: ["src/guard.ts"],
      pins: { stryker: "10.1.1", typescript: "5.9.3" },
      excludedMutations: ["StringLiteral"],
      campaign,
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.measurement.mutants[0].namedFault?.intendedKill).toBe(true);
    }
  });

  it("confirmTimeouts confirms a deterministic timeout within 2 isolated replays inside remaining budget", async () => {
    let nowMs = 0;
    const budget = createMutationBudgetTracker("normal", () => nowMs);
    const timeoutMutant = makeMutant({
      id: "t-mut",
      file: "src/loop.ts",
      identity: "loop-id",
      status: "Timeout",
      killedBy: undefined,
      statusReason: "Hit limit reached (10001/10000)",
    });

    let calls = 0;
    const confirmed = await confirmTimeouts({
      mutants: [timeoutMutant],
      budget,
      healthyControls: true,
      replayMutant: async () => {
        calls += 1;
        nowMs += 500;
        return makeMeasurement([
          makeMutant({
            id: "t-mut",
            file: "src/loop.ts",
            identity: "loop-id",
            status: "Timeout",
            killedBy: undefined,
            statusReason: "Hit limit reached (10001/10000)",
          }),
        ]);
      },
    });
    expect(confirmed.ok).toBe(true);
    expect(calls).toBe(1);
    expect(timeoutMutant.nontermination).toBe("confirmed");
  });

  it("confirmTimeouts stops after 2 replays and invalidates measurement on an unexplained timeout", async () => {
    let nowMs = 0;
    const budget = createMutationBudgetTracker("normal", () => nowMs);
    const badMutant = makeMutant({
      id: "bad-t",
      file: "src/loop.ts",
      identity: "bad-id",
      status: "Timeout",
      killedBy: undefined,
      statusReason: "Timed out after 5000 ms",
    });
    let badCalls = 0;
    const failed = await confirmTimeouts({
      mutants: [badMutant],
      budget,
      healthyControls: true,
      replayMutant: async () => {
        badCalls += 1;
        nowMs += 500;
        return makeMeasurement([
          makeMutant({
            id: "bad-t",
            file: "src/loop.ts",
            identity: "bad-id",
            status: "Timeout",
            killedBy: undefined,
            statusReason: "Timed out after 5000 ms",
          }),
        ]);
      },
    });
    expect(failed.ok).toBe(false);
    expect(badCalls).toBe(2);
    if (!failed.ok) expect(failed.kind).toBe("incomplete-report");
  });

  it.each([
    { outcome: "survives", replay: { status: "Survived" as const } },
    { outcome: "times out without the hit limit", replay: { status: "Timeout" as const, statusReason: "Timed out" } },
  ])("refuses a static mutant's timeout with what its author can do when its replay $outcome", async ({ replay }) => {
    const mutant = { file: "src/loop.ts", identity: "loop-id", static: true as const, killedBy: undefined };
    const refused = await confirmTimeouts({
      mutants: [makeMutant({ ...mutant, status: "Timeout" })],
      budget: createMutationBudgetTracker("normal", () => 0),
      healthyControls: true,
      now: () => 0,
      replayMutant: async () => makeMeasurement([makeMutant({ ...mutant, ...replay })]),
    });
    expect(refused).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason:
        "G6: unexplained mutant timeout for src/loop.ts (loop-id) after 2 replay(s); static mutant: its code runs outside a test, usually while the module loads, where Stryker counts no hits; move the call out of the module's top level and let a test run into the loop",
    });
  });

  it("confirms a static mutant's timeout by the hit limit and marks each of its replays static", async () => {
    const mutant = { identity: "loop-id", static: true as const, killedBy: undefined };
    const hitLimit = { status: "Timeout" as const, statusReason: "Hit limit reached (801/800)" };
    const replays = [
      { ...mutant, status: "Survived" as const },
      { ...mutant, ...hitLimit },
    ];
    const timeout = makeMutant({ ...mutant, status: "Timeout" });
    const confirmed = await confirmTimeouts({
      mutants: [timeout],
      budget: createMutationBudgetTracker("normal", () => 0),
      healthyControls: true,
      now: () => 0,
      replayMutant: async () => makeMeasurement([makeMutant(replays.shift())]),
    });
    expect(confirmed).toEqual({ ok: true });
    expect(timeout.nontermination).toBe("confirmed");
    expect(timeout.replays).toEqual([
      { attempt: 1, durationMs: 0, status: "Survived", static: true },
      { attempt: 2, durationMs: 0, ...hitLimit, static: true },
    ]);
  });
});

describe("aggregate deadlines (5/60/60 min), job caps (15/120/120 min), slow-lane entry, and fresh critical cases", () => {
  it("LANE_LIMITS sets the target, aggregate deadline, and job cap of each lane, and createMutationBudgetTracker reports the normal and slow targets", () => {
    expect(LANE_LIMITS.normal).toEqual({
      targetMs: 120_000,
      aggregateDeadlineMs: 300_000,
      jobCapMs: 900_000,
    });
    expect(LANE_LIMITS.slow).toEqual({
      targetMs: 1_800_000,
      aggregateDeadlineMs: 3_600_000,
      jobCapMs: 5_400_000,
    });
    expect(LANE_LIMITS.broad).toEqual({
      targetMs: 1_800_000,
      aggregateDeadlineMs: 3_600_000,
      jobCapMs: 7_200_000,
    });
    expect(createMutationBudgetTracker("normal", () => 0).checkStatus()).toMatchObject({ targetMs: 120_000 });
    expect(createMutationBudgetTracker("slow", () => 0).checkStatus()).toMatchObject({ targetMs: 1_800_000 });
  });

  it("createMutationBudgetTracker records performanceDebt between the target and hard deadline and fails past the 300s aggregate deadline", () => {
    let clock = 0;
    const tracker = createMutationBudgetTracker("normal", () => clock);
    tracker.recordPhase("startup", 10_000);
    clock += 10_000;
    tracker.recordPhase("baseRun", 80_000);
    clock += 80_000;
    tracker.recordPhase("candidateRun", 90_000);
    clock += 90_000;
    const mid = tracker.checkStatus();
    expect(mid.ok).toBe(true);
    if (mid.ok) expect(mid.performanceDebt?.exceededByMs).toBe(60_000);

    tracker.recordPhase("replays", 130_000);
    clock += 130_000;
    const over = tracker.checkStatus();
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.kind).toBe("incomplete-report");
  });

  it("createMutationBudgetTracker records a decoupled dryRun phase without charging elapsed time, remaining time, or the deadline", () => {
    let clock = 0;
    const tracker = createMutationBudgetTracker("normal", () => clock);
    clock = 600_000;
    tracker.recordPhase("dryRun", 600_000, { decoupled: true });
    clock = 690_000;
    tracker.recordPhase("candidateRun", 90_000);
    const under = tracker.checkStatus();
    expect(under.ok).toBe(true);
    if (under.ok) {
      expect(under.elapsedMs).toBe(90_000);
      expect(under.remainingMs).toBe(210_000);
      expect(under.phases).toMatchObject({ dryRun: 600_000, candidateRun: 90_000 });
    }
    clock = 900_001;
    tracker.recordPhase("replays", 210_000);
    const over = tracker.checkStatus();
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.reason).toContain("exceeded aggregate mutation deadline");
  });

  it("createMutationBudgetTracker ignores decoupled options for non-dryRun phases and non-decoupled dry runs", () => {
    let clock = 0;
    const tracker = createMutationBudgetTracker("normal", () => clock);
    clock = 100_000;
    tracker.recordPhase("candidateRun", 100_000, { decoupled: true });
    expect(tracker.checkStatus()).toMatchObject({ ok: true, elapsedMs: 100_000 });
    clock = 150_000;
    tracker.recordPhase("dryRun", 50_000, { decoupled: false });
    expect(tracker.checkStatus()).toMatchObject({ ok: true, elapsedMs: 150_000, phases: { dryRun: 50_000 } });
    clock = 200_000;
    tracker.recordPhase("dryRun", 50_000);
    expect(tracker.checkStatus()).toMatchObject({ ok: true, elapsedMs: 200_000, phases: { dryRun: 100_000 } });
    clock = 300_000;
    tracker.recordPhase("dryRun", 100_000, { decoupled: true });
    expect(tracker.checkStatus()).toMatchObject({
      ok: true,
      elapsedMs: 200_000,
      remainingMs: 100_000,
      phases: { dryRun: 200_000 },
    });
  });

  it("requires justified slow-lane entry preserving H/B/M identity and prior failures", () => {
    const hbm = { headSha: "h1", baseSha: "b1", mergeSha: "m1" };
    const refusedUnjustified = evaluateSlowLaneEntry({
      originatingHbm: hbm,
      currentHbm: hbm,
      priorFailures: [{ attempt: 1, gate: "G6", kind: "failed-command", reason: "normal budget spent" }],
    });
    expect(refusedUnjustified.ok).toBe(false);

    const refusedMismatchedHbm = evaluateSlowLaneEntry({
      originatingHbm: hbm,
      currentHbm: { headSha: "h2", baseSha: "b1", mergeSha: "m2" },
      justification: { kind: "normal-budget-exhausted", detail: "300s spent on normal lane" },
      priorFailures: [{ attempt: 1, gate: "G6", kind: "failed-command", reason: "normal budget spent" }],
    });
    expect(refusedMismatchedHbm.ok).toBe(false);

    const accepted = evaluateSlowLaneEntry({
      originatingHbm: hbm,
      currentHbm: hbm,
      justification: { kind: "mutant-budget-exceeded", mutants: 420, budget: 300 },
      priorFailures: [{ attempt: 1, gate: "G6", kind: "slow-lane-required", reason: "420 > 300" }],
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(accepted.hbm).toEqual(hbm);
      expect(accepted.priorFailures).toHaveLength(1);
    }
  });

  const guardHardeningSource =
    "export function guard(flag: boolean): boolean {\n  if (flag) return true;\n  return false;\n}\n";
  const makeGuardHardeningReport = (mutants: Record<string, unknown>[], extraFiles: Record<string, unknown> = {}) => ({
    schemaVersion: "1.0",
    framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
    projectRoot: "/repo",
    thresholds: { high: 80, low: 60, break: null },
    config: {
      inPlace: true,
      force: true,
      incremental: false,
      dryRunOnly: false,
      testRunner: "vitest",
      mutate: ["src/guard.ts"],
      mutator: { excludedMutations: ["StringLiteral"] },
    },
    testFiles: { "test/guard.test.ts": { tests: [{ id: "t1", name: "guard" }] } },
    files: {
      "src/guard.ts": { language: "typescript", source: guardHardeningSource, mutants },
      ...extraFiles,
    },
  });

  const eightCriticalCases = Array.from({ length: 8 }, (_, i) => ({
    id: `critical-${i + 1}`,
    module: `src/mod${i + 1}.ts`,
    case: `test/critical-${i + 1}.test.ts`,
    runner: "vitest" as const,
  }));

  it("executeFreshCriticalCases runs all 8 critical cases with --no-cache, the JSON reporter, and SUPERMAN_CRITICAL_CASE_CHILD=1", async () => {
    const { host, calls } = responderHost([[() => true, { status: 0, stdout: PASS_VITEST_JSON, stderr: "" }]]);

    const result = await executeFreshCriticalCases({
      root: "/repo",
      cases: eightCriticalCases,
      host,
      env: { PATH: "/usr/bin" },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.outcomes).toHaveLength(8);
    }
    expect(calls).toHaveLength(8);
    for (const call of calls) {
      expect(call.args).toContain("--no-cache");
      expect(call.args).toContain("--reporter=json");
      expect(call.env?.SUPERMAN_CRITICAL_CASE_CHILD).toBe("1");
    }
  });

  it("shouldRerunFaultControls ignores README.md and reruns for a changed critical module, critical case, or stryker.config.json", () => {
    expect(shouldRerunFaultControls(["README.md"], eightCriticalCases)).toBe(false);
    expect(shouldRerunFaultControls(["src/mod1.ts"], eightCriticalCases)).toBe(true);
    expect(shouldRerunFaultControls(["test/critical-1.test.ts"], eightCriticalCases)).toBe(true);
    expect(shouldRerunFaultControls(["stryker.config.json"], eightCriticalCases)).toBe(true);
  });

  it("executeFreshCriticalCases succeeds with an omitted host when cases is empty", async () => {
    const noHost = await executeFreshCriticalCases({
      root: "/repo",
      cases: [],
      env: { PATH: "/usr/bin" },
    });
    expect(noHost).toEqual({ ok: true, outcomes: [] });
  });

  it("validateStrykerReport defaults controls fail-closed on NoCoverage and rejects empty expectedFiles and unexpected file keys", () => {
    const noControls = validateStrykerReport({
      report: makeGuardHardeningReport([
        {
          id: "m1",
          mutatorName: "ConditionalExpression",
          replacement: "false",
          location: { start: { line: 2, column: 7 }, end: { line: 2, column: 11 } },
          status: "NoCoverage",
        },
      ]),
      projectRoot: "/repo",
      expectedFiles: ["src/guard.ts"],
      originals: new Map([["src/guard.ts", guardHardeningSource]]),
      expectedSelectors: ["src/guard.ts"],
      pins: { stryker: "10.1.1", typescript: "5.9.3" },
      excludedMutations: ["StringLiteral"],
    });
    expect(noControls.ok).toBe(false);
    if (!noControls.ok) expect(noControls.kind).toBe("incomplete-report");

    const emptyExpected = validateStrykerReport({
      report: makeGuardHardeningReport([]),
      projectRoot: "/repo",
      expectedFiles: [],
      originals: new Map(),
      expectedSelectors: ["src/guard.ts"],
      pins: { stryker: "10.1.1", typescript: "5.9.3" },
      excludedMutations: ["StringLiteral"],
    });
    expect(emptyExpected.ok).toBe(false);
    if (!emptyExpected.ok) expect(emptyExpected.kind).toBe("incomplete-report");

    const extraFile = validateStrykerReport({
      report: makeGuardHardeningReport([], {
        "src/sneaky.ts": { language: "typescript", source: guardHardeningSource, mutants: [] },
      }),
      projectRoot: "/repo",
      expectedFiles: ["src/guard.ts"],
      originals: new Map([["src/guard.ts", guardHardeningSource]]),
      expectedSelectors: ["src/guard.ts"],
      pins: { stryker: "10.1.1", typescript: "5.9.3" },
      excludedMutations: ["StringLiteral"],
    });
    expect(extraFile.ok).toBe(false);
    if (!extraFile.ok) expect(extraFile.kind).toBe("incomplete-report");
  });

  it("validateStrykerReport rejects out-of-bounds or invalid mutant locations as incomplete-report", () => {
    for (const badLoc of [
      null,
      { start: { line: 0, column: 1 }, end: { line: 1, column: 2 } },
      { start: { line: 99, column: 1 }, end: { line: 99, column: 2 } },
      { start: { line: 2, column: 999 }, end: { line: 2, column: 1000 } },
      { start: { line: 2, column: 11 }, end: { line: 2, column: 7 } },
      { start: { line: 1.5, column: 1 }, end: { line: 2, column: 1 } },
      { start: { line: "2", column: 1 }, end: { line: 2, column: 3 } },
    ]) {
      const badLocRes = validateStrykerReport({
        report: makeGuardHardeningReport([
          {
            id: "m1",
            mutatorName: "ConditionalExpression",
            replacement: "false",
            location: badLoc,
            status: "Killed",
            killedBy: ["t1"],
            testsCompleted: 1,
          },
        ]),
        projectRoot: "/repo",
        expectedFiles: ["src/guard.ts"],
        originals: new Map([["src/guard.ts", guardHardeningSource]]),
        expectedSelectors: ["src/guard.ts"],
        pins: { stryker: "10.1.1", typescript: "5.9.3" },
        excludedMutations: ["StringLiteral"],
      });
      expect(badLocRes.ok, `expected rejection for ${JSON.stringify(badLoc)}`).toBe(false);
      if (!badLocRes.ok) expect(badLocRes.kind).toBe("incomplete-report");
    }
  });

  it("validateReviewedDispositions rejects unsafe file and assumption paths", () => {
    const baseDisp = {
      identity: "id1",
      file: "src/check.ts",
      kind: "equivalent",
      status: "Survived",
      behaviour: "b",
      domain: "d",
      argument: "a",
      evidence: "e",
      approved: "2026-12-05",
      assumptions: [{ path: "src/check.ts", sha256: sha256("x") }],
    };
    expect(() =>
      validateReviewedDispositions({ version: 1, dispositions: [{ ...baseDisp, file: "../etc/passwd" }] }, () => "x"),
    ).toThrow();
    expect(() =>
      validateReviewedDispositions({ version: 1, dispositions: [{ ...baseDisp, file: "/abs/file.ts" }] }, () => "x"),
    ).toThrow();
    expect(() =>
      validateReviewedDispositions(
        {
          version: 1,
          dispositions: [{ ...baseDisp, assumptions: [{ path: "../outside.ts", sha256: sha256("x") }] }],
        },
        () => "x",
      ),
    ).toThrow();
  });

  it("evaluateMutationComparison rejects mismatched base and candidate file populations and unconfirmed non-critical timeouts", () => {
    const mismatch = evaluateMutationComparison({
      base: makeMeasurement([makeMutant()], ["src/a.ts"]),
      candidate: makeMeasurement([makeMutant()], ["src/b.ts"]),
    });
    expect(mismatch.status).toBe("fail");
    expect(mismatch.kind).toBe("policy-refusal");

    const unconfirmedTimeout = evaluateMutationComparison({
      base: makeMeasurement([makeMutant({ id: "1", identity: "id1", status: "Killed" })], ["src/a.ts"]),
      candidate: makeMeasurement(
        [makeMutant({ id: "1", identity: "id1", status: "Timeout", killedBy: undefined })],
        ["src/a.ts"],
      ),
    });
    expect(unconfirmedTimeout.status).toBe("fail");
    expect(unconfirmedTimeout.kind).toBe("incomplete-report");
  });

  it("confirmTimeouts fails closed when the budget is exceeded during replay even if replay confirms", async () => {
    let clock = 0;
    const tightBudget = createMutationBudgetTracker("normal", () => clock);
    const tMut = makeMutant({ id: "t1", identity: "tid", status: "Timeout", killedBy: undefined });
    const overBudgetReplay = await confirmTimeouts({
      mutants: [tMut],
      budget: tightBudget,
      healthyControls: true,
      now: () => clock,
      replayMutant: async () => {
        clock += 350_000;
        return makeMeasurement([
          makeMutant({
            id: "t1",
            identity: "tid",
            status: "Timeout",
            killedBy: undefined,
            statusReason: "Hit limit reached (10001/10000)",
          }),
        ]);
      },
    });
    expect(overBudgetReplay.ok).toBe(false);
    if (!overBudgetReplay.ok) {
      expect(overBudgetReplay.kind).toBe("incomplete-report");
      expect(overBudgetReplay.reason).toContain("deadline");
    }
  });

  it("createMutationBudgetTracker passes on the default clock, fails past the normal job cap, and records debt past the broad target", () => {
    const defaultTracker = createMutationBudgetTracker("slow");
    expect(defaultTracker.checkStatus().ok).toBe(true);

    let clock = 0;
    const capTracker = createMutationBudgetTracker("normal", () => clock);
    clock = 950_000;
    const capRes = capTracker.checkStatus();
    expect(capRes.ok).toBe(false);
    if (!capRes.ok) expect(capRes.reason).toContain("job cap");

    let broadClock = 0;
    const broadTracker = createMutationBudgetTracker("broad", () => broadClock);
    broadClock = 2_000_000;
    const broadMid = broadTracker.checkStatus();
    expect(broadMid.ok).toBe(true);
    if (broadMid.ok) expect(broadMid.performanceDebt?.exceededByMs).toBe(200_000);
  });

  it("evaluateSlowLaneEntry refuses a mutant count within budget and a blank timing detail and accepts a described timing", () => {
    const hbm = { headSha: "h1", baseSha: "b1", mergeSha: "m1" };
    expect(
      evaluateSlowLaneEntry({
        originatingHbm: hbm,
        currentHbm: hbm,
        justification: { kind: "mutant-budget-exceeded", mutants: 100, budget: 300 },
        priorFailures: [],
      }).ok,
    ).toBe(false);
    expect(
      evaluateSlowLaneEntry({
        originatingHbm: hbm,
        currentHbm: hbm,
        justification: { kind: "resolved-scope-timing", detail: "   " },
        priorFailures: [],
      }).ok,
    ).toBe(false);
    expect(
      evaluateSlowLaneEntry({
        originatingHbm: hbm,
        currentHbm: hbm,
        justification: { kind: "resolved-scope-timing", detail: "verified 400s scope" },
        priorFailures: [],
      }).ok,
    ).toBe(true);
  });

  it("validateCriticalCampaign and validateReviewedDispositions reject schema errors and resolve occurrence and temporal dispositions", () => {
    expect(validateCriticalCampaign(undefined)).toEqual([]);
    const badCampaigns: unknown[] = [
      { version: 2, root: "src", groups: [] },
      { version: 1, root: "../src", groups: [] },
      { version: 1, root: "src", groups: ["not-obj"] },
      { version: 1, root: "src", groups: [{ id: "g1", name: "n", platform: "p", case: "../c.ts", spans: [] }] },
      { version: 1, root: "src", groups: [{ id: "g1", name: "n", platform: "p", case: "test/c.ts", spans: [] }] },
      {
        version: 1,
        root: "src",
        groups: [{ id: "g1", name: "n", platform: "p", case: "test/c.ts", spans: ["bad"] }],
      },
      {
        version: 1,
        root: "src",
        groups: [
          {
            id: "g1",
            name: "n",
            platform: "p",
            case: "test/c.ts",
            spans: [{ module: "a.ts", anchor: "x", occurrence: -1 }],
          },
        ],
      },
      {
        version: 1,
        root: "src",
        groups: [
          {
            id: "g1",
            name: "n",
            platform: "p",
            case: "test/c.ts",
            spans: [{ module: "a.ts", anchor: "x", faults: "bad" }],
          },
        ],
      },
      {
        version: 1,
        root: "src",
        groups: [
          {
            id: "g1",
            name: "n",
            platform: "p",
            case: "test/c.ts",
            spans: [{ module: "a.ts", anchor: "x", faults: ["bad"] }],
          },
        ],
      },
      {
        version: 1,
        root: "src",
        groups: [
          {
            id: "g1",
            name: "n",
            platform: "p",
            case: "test/c.ts",
            spans: [
              {
                module: "a.ts",
                anchor: "x",
                faults: [{ replaced: "missing", mutatorName: "M", replacement: "r", case: "c" }],
              },
            ],
          },
        ],
      },
    ];
    for (const c of badCampaigns) expect(() => validateCriticalCampaign(c)).toThrow();
    const withOcc = validateCriticalCampaign({
      version: 1,
      root: "src",
      groups: [
        {
          id: "g1",
          name: "n",
          platform: "p",
          case: "test/c.ts",
          spans: [{ module: "a.ts", anchor: "x", occurrence: 0 }],
        },
      ],
    });
    expect(withOcc[0].occurrence).toBe(0);

    expect(validateReviewedDispositions(undefined, () => undefined)).toEqual([]);
    const okDisp = {
      identity: "id1",
      file: "src/a.ts",
      kind: "temporal",
      status: "Timeout",
      behaviour: "b",
      domain: "d",
      argument: "a",
      evidence: "e",
      approved: "2026-12-05",
      assumptions: [],
    };
    expect(validateReviewedDispositions({ version: 1, dispositions: [okDisp] }, () => undefined)).toHaveLength(1);
    for (const bad of [
      { version: 2, dispositions: [] },
      { version: 1, dispositions: ["bad"] },
      { version: 1, dispositions: [{ ...okDisp, behaviour: "" }] },
      { version: 1, dispositions: [{ ...okDisp, approved: "bad-date" }] },
      { version: 1, dispositions: [{ ...okDisp, assumptions: "bad" }] },
      { version: 1, dispositions: [{ ...okDisp, assumptions: [{ path: "src/a.ts", sha256: "short" }] }] },
      { version: 1, dispositions: [{ ...okDisp, kind: "equivalent", status: "Survived", assumptions: [] }] },
      { version: 1, dispositions: [okDisp, okDisp] },
    ]) {
      expect(() => validateReviewedDispositions(bad, () => undefined)).toThrow();
    }
  });

  it("validateStrykerReport rejects malformed reports and ambiguous anchors, reopens a disposition of another status, excludes Ignored mutants, and scores an empty file 100 percent", () => {
    const src = "export function f(a: number): number {\n  return a + a;\n}\n";
    const mkBase = (mutants: Record<string, unknown>[], overrides: Record<string, unknown> = {}) => ({
      schemaVersion: "1.0",
      framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
      projectRoot: "/repo",
      thresholds: { high: 80, low: 60, break: null },
      config: {
        inPlace: true,
        force: true,
        incremental: false,
        dryRunOnly: false,
        testRunner: "vitest",
        mutate: ["src/f.ts"],
        mutator: { excludedMutations: ["StringLiteral"] },
      },
      testFiles: { "test/f.test.ts": { tests: [{ id: "t1", name: "f works" }] } },
      files: { "src/f.ts": { language: "typescript", source: src, mutants } },
      ...overrides,
    });
    const baseOpts = (report: unknown, extra: Record<string, unknown> = {}) => ({
      report,
      projectRoot: "/repo",
      expectedFiles: ["src/f.ts"],
      originals: new Map([["src/f.ts", src]]),
      expectedSelectors: ["src/f.ts"],
      pins: { stryker: "10.1.1", typescript: "5.9.3" },
      excludedMutations: ["StringLiteral"],
      ...extra,
    });

    for (const badReport of [
      null,
      mkBase([], { schemaVersion: "2.0" }),
      mkBase([], {
        config: {
          inPlace: false,
          force: true,
          incremental: false,
          dryRunOnly: false,
          testRunner: "vitest",
          mutate: ["src/f.ts"],
          mutator: { excludedMutations: ["StringLiteral"] },
        },
      }),
      mkBase([], {
        config: {
          inPlace: true,
          force: true,
          incremental: false,
          dryRunOnly: false,
          testRunner: "vitest",
          mutate: ["src/f.ts"],
          mutator: { excludedMutations: [] },
        },
      }),
      mkBase([], { thresholds: { break: 50 } }),
      mkBase([], { testFiles: null }),
      mkBase([], { testFiles: {} }),
      mkBase([], { testFiles: { "test/f.test.ts": { tests: "bad" } } }),
      mkBase([], {
        testFiles: {
          "test/f.test.ts": {
            tests: [
              { id: "t1", name: "a" },
              { id: "t1", name: "b" },
            ],
          },
        },
      }),
      mkBase([], { files: null }),
      mkBase([], { files: { "src/f.ts": { language: "javascript", source: src, mutants: [] } } }),
      mkBase(["not-obj" as unknown as Record<string, unknown>]),
      mkBase([
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
          status: "Killed",
          killedBy: ["unknown"],
          testsCompleted: 1,
        },
      ]),
      mkBase([
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
          status: "Killed",
          killedBy: "not-array",
          testsCompleted: 1,
        },
      ]),
      mkBase([
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
          status: "Killed",
          killedBy: ["t1"],
          testsCompleted: 99,
        },
      ]),
      mkBase([
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
          status: "Killed",
          killedBy: [],
          testsCompleted: 0,
        },
      ]),
      mkBase([
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
          status: "Survived",
          testsCompleted: 0,
        },
      ]),
      mkBase([
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
          status: "Survived",
          killedBy: ["t1"],
          testsCompleted: 1,
        },
      ]),
      mkBase([
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
          status: "NoCoverage",
          coveredBy: ["t1"],
        },
      ]),
    ]) {
      expect(validateStrykerReport(baseOpts(badReport)).ok).toBe(false);
    }

    const ambigCampaign = validateCriticalCampaign({
      version: 1,
      root: "src",
      groups: [{ id: "g", name: "n", platform: "p", case: "test/f.test.ts", spans: [{ module: "f.ts", anchor: "a" }] }],
    });
    expect(validateStrykerReport(baseOpts(mkBase([]), { campaign: ambigCampaign })).ok).toBe(false);

    const mutLoc = { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } };
    const ident = mutantIdentity(
      { mutatorName: "ArithmeticOperator", replacement: "a - a", location: mutLoc },
      sourceShape(src),
    );
    const okIgnoredAndSurvived = validateStrykerReport(
      baseOpts(
        mkBase([
          {
            id: "ex1",
            mutatorName: "StringLiteral",
            replacement: '""',
            location: mutLoc,
            status: "Ignored",
            statusReason: 'Ignored because of excluded mutation "StringLiteral"',
          },
          {
            id: "s1",
            mutatorName: "ArithmeticOperator",
            replacement: "a - a",
            location: mutLoc,
            status: "Survived",
            statusReason: "survived",
            coveredBy: ["t1"],
            testsCompleted: 1,
          },
        ]),
        {
          dispositions: [
            {
              identity: ident.identity,
              file: "src/f.ts",
              kind: "equivalent",
              status: "NoCoverage",
              approved: "2026-12-05",
            },
          ],
        },
      ),
    );
    expect(okIgnoredAndSurvived.ok).toBe(true);
    if (okIgnoredAndSurvived.ok) {
      expect(okIgnoredAndSurvived.measurement.excluded).toBe(1);
      expect(okIgnoredAndSurvived.measurement.mutants[0].disposition?.reopened).toContain("differs");
    }
    const zeroMutants = validateStrykerReport(baseOpts(mkBase([])));
    expect(zeroMutants.ok && zeroMutants.measurement.mutationScore === 100).toBe(true);
  });

  it("confirmTimeouts handles empty timeouts, unhealthy controls, non-regenerated replays, and exhausted budgets", async () => {
    const okBudget = createMutationBudgetTracker("normal", () => 0);
    let capClock = 0;
    const capTracker = createMutationBudgetTracker("normal", () => capClock);
    capClock = 950_000;
    expect(
      (
        await confirmTimeouts({
          mutants: [],
          budget: okBudget,
          healthyControls: false,
          replayMutant: async () => makeMeasurement([]),
        })
      ).ok,
    ).toBe(true);
    const tm = makeMutant({ id: "tm", identity: "tm-id", status: "Timeout", killedBy: undefined });
    expect(
      (
        await confirmTimeouts({
          mutants: [tm],
          budget: okBudget,
          healthyControls: false,
          replayMutant: async () => makeMeasurement([]),
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await confirmTimeouts({
          mutants: [tm],
          budget: okBudget,
          healthyControls: true,
          replayMutant: async () => makeMeasurement([]),
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await confirmTimeouts({
          mutants: [tm],
          budget: capTracker,
          healthyControls: true,
          replayMutant: async () => makeMeasurement([]),
        })
      ).ok,
    ).toBe(false);
  });

  it("introducedSurvivors and evaluateMutationComparison handle optional fields, file-order independence, confirmed temporal dispositions, and length mismatches", () => {
    expect(introducedSurvivors([{}], [{ identity: "new" }])).toEqual([{ identity: "new" }]);

    expect(evaluateMutationComparison({ candidate: makeMeasurement([makeMutant()], ["src/a.ts"]) }).status).toBe(
      "pass",
    );
    expect(
      evaluateMutationComparison({
        base: makeMeasurement([makeMutant()], ["src/b.ts", "src/a.ts"]),
        candidate: makeMeasurement([makeMutant()], ["src/a.ts", "src/b.ts"]),
      }).status,
    ).toBe("pass");
    expect(
      evaluateMutationComparison({
        base: makeMeasurement([makeMutant()], ["src/a.ts"]),
        candidate: makeMeasurement([makeMutant()], ["src/a.ts", "src/b.ts"]),
      }).status,
    ).toBe("fail");
    expect(
      evaluateMutationComparison({
        candidate: makeMeasurement([
          makeMutant({
            status: "Timeout",
            killedBy: undefined,
            nontermination: "confirmed",
            critical: "g1",
            disposition: { kind: "temporal", approved: "2026-12-05" },
          }),
        ]),
      }).status,
    ).toBe("pass");
    expect(
      evaluateMutationComparison({
        candidate: makeMeasurement([
          makeMutant({
            status: "Survived",
            killedBy: undefined,
            critical: "g1",
            disposition: { kind: "equivalent", approved: "2026-12-05", reopened: "bytes changed" },
          }),
        ]),
      }).kind,
    ).toBe("critical-survivor");
  });

  it("executeFreshCriticalCases runs node-test cases and reports command failures and spawn errors", async () => {
    const nodeTestHost = responderHost([[({ program }) => program === "node", { status: 0 }]], "/repo");
    const ntRes = await executeFreshCriticalCases({
      root: "/repo",
      cases: [{ id: "nt", module: "src/a.ts", case: "test/a.test.ts", runner: "node-test" }],
      host: nodeTestHost.host,
      env: { PATH: "/usr/bin" },
    });
    expect(ntRes.ok).toBe(true);
    expect(nodeTestHost.calls[0].args).toContain("--test-concurrency=1");

    const failHost = responderHost([[() => true, { status: 1 }]], "/repo").host;
    const failCrit = await executeFreshCriticalCases({
      root: "/repo",
      cases: [{ id: "f", module: "src/a.ts", case: "test/a.test.ts", runner: "vitest" }],
      host: failHost,
      env: { PATH: "/usr/bin" },
    });
    expect(failCrit).toMatchObject({ ok: false, kind: "failed-command" });

    const errHost = responderHost([[() => true, { throwNotFound: true }]], "/repo").host;
    const errCrit = await executeFreshCriticalCases({
      root: "/repo",
      cases: [{ id: "e", module: "src/a.ts", case: "test/a.test.ts", runner: "vitest" }],
      host: errHost,
      env: { PATH: "/usr/bin" },
    });
    expect(errCrit).toMatchObject({ ok: false, kind: "failed-command" });
  });
});

describe("exhaustive boundary, schema, control, attribution, timeout, and comparison checks", () => {
  it("enforces budget tracker default clock, phase sums, remainingMs, and exact deadline/cap/target boundaries", () => {
    const defaultTracker = createMutationBudgetTracker("slow");
    const defaultElapsed = defaultTracker.elapsedMs();
    expect(Number.isFinite(defaultElapsed)).toBe(true);
    expect(defaultElapsed).toBeGreaterThanOrEqual(0);
    expect(defaultElapsed).toBeLessThan(60_000);
    expect(defaultTracker.remainingMs()).toBeGreaterThan(0);
    expect(defaultTracker.remainingMs()).toBeLessThanOrEqual(LANE_LIMITS.slow.aggregateDeadlineMs);

    let clock = 0;
    const tracker = createMutationBudgetTracker("normal", () => clock);
    tracker.recordPhase("startup", 10_000);
    tracker.recordPhase("startup", 5_000);
    tracker.recordPhase("baseRun", 20_000);
    tracker.recordPhase("cleanup", -50);
    expect(tracker.elapsedMs()).toBe(35_000);
    expect(tracker.remainingMs()).toBe(265_000);
    const phaseStatus = tracker.checkStatus();
    expect(phaseStatus.ok).toBe(true);
    if (phaseStatus.ok) {
      expect(phaseStatus.remainingMs).toBe(265_000);
      expect(phaseStatus.phases.startup).toBe(15_000);
      expect(phaseStatus.phases.baseRun).toBe(20_000);
      expect(phaseStatus.phases.cleanup).toBe(0);
      expect(phaseStatus.performanceDebt).toBeUndefined();
    }

    clock = 120_000;
    const atTarget = tracker.checkStatus();
    expect(atTarget.ok).toBe(true);
    if (atTarget.ok) {
      expect(atTarget.remainingMs).toBe(180_000);
      expect(atTarget.performanceDebt).toBeUndefined();
    }

    clock = 180_000;
    const overTarget = tracker.checkStatus();
    expect(overTarget.ok).toBe(true);
    if (overTarget.ok) {
      expect(overTarget.remainingMs).toBe(120_000);
      expect(overTarget.performanceDebt).toEqual({ targetMs: 120_000, actualMs: 180_000, exceededByMs: 60_000 });
    }

    clock = 300_000;
    const atDeadline = tracker.checkStatus();
    expect(atDeadline.ok).toBe(true);
    if (atDeadline.ok) {
      expect(atDeadline.remainingMs).toBe(0);
      expect(atDeadline.performanceDebt?.exceededByMs).toBe(180_000);
    }
    expect(tracker.remainingMs()).toBe(0);

    clock = 900_000;
    const atJobCap = tracker.checkStatus();
    expect(atJobCap.ok).toBe(false);
    if (!atJobCap.ok) {
      expect(atJobCap.reason).toContain("aggregate mutation deadline");
      expect(atJobCap.reason).not.toContain("job cap");
    }

    clock = 900_001;
    const overJobCap = tracker.checkStatus();
    expect(overJobCap.ok).toBe(false);
    if (!overJobCap.ok) expect(overJobCap.reason).toContain("job cap");

    let slowClock = 0;
    const slowTracker = createMutationBudgetTracker("slow", () => slowClock);
    slowClock = 3_600_000;
    const slowAtDeadline = slowTracker.checkStatus();
    expect(slowAtDeadline.ok).toBe(true);
    if (slowAtDeadline.ok)
      expect(slowAtDeadline.performanceDebt).toMatchObject({ targetMs: 1_800_000, actualMs: 3_600_000 });
  });

  it("enforces slow-lane mutant budget strict inequalities and single-field H/B/M identity matching", () => {
    const hbm = { headSha: "h1", baseSha: "b1", mergeSha: "m1" };
    for (const justification of [
      { kind: "mutant-budget-exceeded" as const, mutants: 300, budget: 300 },
      { kind: "mutant-budget-exceeded" as const, mutants: 10, budget: 0 },
      { kind: "mutant-budget-exceeded" as const, mutants: 1, budget: -1 },
    ]) {
      const res = evaluateSlowLaneEntry({ originatingHbm: hbm, currentHbm: hbm, justification, priorFailures: [] });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.kind).toBe("policy-refusal");
    }

    const okJustification = { kind: "normal-budget-exhausted" as const, detail: "300s spent" };
    for (const currentHbm of [
      { headSha: "h2", baseSha: "b1", mergeSha: "m1" },
      { headSha: "h1", baseSha: "b2", mergeSha: "m1" },
      { headSha: "h1", baseSha: "b1", mergeSha: "m2" },
    ]) {
      const res = evaluateSlowLaneEntry({
        originatingHbm: hbm,
        currentHbm,
        justification: okJustification,
        priorFailures: [],
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.kind).toBe("policy-refusal");
    }
  });

  it("validates critical-campaign.json errors with exact diagnostics and preserves optional occurrence omission", () => {
    const validSpan = { module: "a.ts", anchor: "x" };
    const mkCampaign = (groups: unknown) => ({ version: 1, root: "src", groups });
    const mkGroup = (overrides: Record<string, unknown> = {}) => ({
      id: "g1",
      name: "n",
      platform: "p",
      case: "test/c.ts",
      spans: [validSpan],
      ...overrides,
    });

    for (const badHeader of [
      "not-an-object",
      { version: 1, root: "", groups: [] },
      { version: 1, root: "src\\sub", groups: [] },
      { version: 1, root: "src", groups: "not-array" },
    ]) {
      expect(() => validateCriticalCampaign(badHeader)).toThrow("G6: invalid critical-campaign.json header");
    }

    expect(() => validateCriticalCampaign(mkCampaign(["not-obj"]))).toThrow("G6: invalid campaign group");

    for (const badGroups of [
      [mkGroup({ id: "" })],
      [mkGroup({ name: "" })],
      [mkGroup({ platform: "" })],
      [mkGroup({ case: "../c.ts" })],
      [mkGroup({ id: "g1" }), mkGroup({ id: "g1" })],
    ]) {
      expect(() => validateCriticalCampaign(mkCampaign(badGroups))).toThrow(
        "G6: invalid or duplicate campaign group identity",
      );
    }

    for (const badSpan of ["bad", { module: "../evil.ts", anchor: "x" }, { module: "a.ts", anchor: "   " }]) {
      expect(() => validateCriticalCampaign(mkCampaign([mkGroup({ spans: [badSpan] })]))).toThrow(
        "G6: invalid span in campaign group g1",
      );
    }

    expect(() =>
      validateCriticalCampaign(mkCampaign([mkGroup({ spans: [{ module: "a.ts", anchor: "x", faults: "bad" }] })])),
    ).toThrow("G6: invalid faults array in campaign group g1");

    expect(() =>
      validateCriticalCampaign(mkCampaign([mkGroup({ spans: [{ module: "a.ts", anchor: "x", faults: ["bad"] }] })])),
    ).toThrow("G6: invalid campaign fault entry");

    for (const badSpanWithFault of [
      {
        module: "a.ts",
        anchor: "x !== undefined",
        faults: [{ replaced: "", mutatorName: "M", replacement: "r", case: "c" }],
      },
      { module: "a.ts", anchor: "x", faults: [{ replaced: "x", mutatorName: "", replacement: "r", case: "c" }] },
      { module: "a.ts", anchor: "x", faults: [{ replaced: "x", mutatorName: "M", replacement: "r", case: "" }] },
      { module: "a.ts", anchor: "x", faults: [{ replaced: "x", mutatorName: "M", replacement: 123, case: "c" }] },
    ]) {
      expect(() => validateCriticalCampaign(mkCampaign([mkGroup({ spans: [badSpanWithFault] })]))).toThrow(
        "G6: invalid campaign fault fields or anchor mismatch",
      );
    }

    const parsed = validateCriticalCampaign(
      mkCampaign([
        mkGroup({
          spans: [
            {
              module: "a.ts",
              anchor: "x",
              faults: [{ replaced: "x", mutatorName: "M", replacement: "", case: "c" }],
            },
          ],
        }),
      ]),
    );
    expect(parsed).toHaveLength(1);
    expect("occurrence" in parsed[0]).toBe(false);
    expect(parsed[0].faults[0].replacement).toBe("");
  });

  it("validates reviewed disposition schemas, anchored regexes, multi-assumption reopening, and equivalent NoCoverage", () => {
    const hashX = sha256("x");
    const hashY = sha256("y");
    const baseTemporal = {
      identity: "id1",
      file: "src/a.ts",
      kind: "temporal",
      status: "Timeout",
      behaviour: "b",
      domain: "d",
      argument: "a",
      evidence: "e",
      approved: "2026-12-05",
      assumptions: [] as unknown[],
    };
    const baseEquiv = {
      ...baseTemporal,
      kind: "equivalent",
      status: "NoCoverage",
      assumptions: [{ path: "src/a.ts", sha256: hashX }],
    };

    expect(() => validateReviewedDispositions("bad", () => undefined)).toThrow(
      "G6: invalid mutation-dispositions.json",
    );
    expect(() => validateReviewedDispositions({ version: 1, dispositions: ["bad"] }, () => undefined)).toThrow(
      "G6: invalid disposition record",
    );
    expect(() =>
      validateReviewedDispositions({ version: 1, dispositions: [{ ...baseTemporal, assumptions: "bad" }] }, () => "x"),
    ).toThrow("G6: disposition assumptions must be an array");

    for (const badAssumption of [
      null,
      { path: "src/a.ts", sha256: [hashX] },
      { path: "src/a.ts", sha256: `${hashX}z` },
      { path: "src/a.ts", sha256: `z${hashX}` },
    ]) {
      expect(() =>
        validateReviewedDispositions(
          { version: 1, dispositions: [{ ...baseEquiv, assumptions: [badAssumption] }] },
          () => "x",
        ),
      ).toThrow("G6: invalid disposition assumption entry");
    }

    const firstMismatchThenMatch = validateReviewedDispositions(
      {
        version: 1,
        dispositions: [
          {
            ...baseEquiv,
            assumptions: [
              { path: "src/a.ts", sha256: hashX },
              { path: "src/b.ts", sha256: hashY },
            ],
          },
        ],
      },
      (p: string) => (p === "src/a.ts" ? "changed" : "y"),
    );
    expect(firstMismatchThenMatch[0].reopened).toBe("domain assumption src/a.ts changed");

    const twoMismatches = validateReviewedDispositions(
      {
        version: 1,
        dispositions: [
          {
            ...baseEquiv,
            assumptions: [
              { path: "src/a.ts", sha256: hashX },
              { path: "src/b.ts", sha256: hashY },
            ],
          },
        ],
      },
      () => "changed",
    );
    expect(twoMismatches[0].reopened).toBe("domain assumption src/a.ts changed");

    for (const badApproved of [["2026-12-05"], "x2026-12-05", "2026-12-05x"]) {
      expect(() =>
        validateReviewedDispositions(
          { version: 1, dispositions: [{ ...baseTemporal, approved: badApproved }] },
          () => undefined,
        ),
      ).toThrow("G6: invalid disposition approved date");
    }

    const equivNoCov = validateReviewedDispositions({ version: 1, dispositions: [baseEquiv] }, (p: string) =>
      p === "src/a.ts" ? "x" : undefined,
    );
    expect(equivNoCov).toHaveLength(1);
    expect(equivNoCov[0].status).toBe("NoCoverage");
    expect(equivNoCov[0].reopened).toBeUndefined();

    for (const badPair of [
      { ...baseEquiv, kind: "equivalent", status: "Timeout" },
      { ...baseEquiv, kind: "other", status: "Survived" },
      { ...baseTemporal, kind: "temporal", status: "Survived" },
      { ...baseTemporal, kind: "other", status: "Timeout" },
    ]) {
      expect(() => validateReviewedDispositions({ version: 1, dispositions: [badPair] }, () => "x")).toThrow(
        "G6: disposition kind/status/assumptions mismatch",
      );
    }
  });

  const reportValidationSource = "export function g(x: number) {\n  return x + 1;\n}";
  const reportValidationConfig = {
    inPlace: true,
    force: true,
    incremental: false,
    dryRunOnly: false,
    testRunner: "vitest",
    mutate: ["src/g.ts"],
    mutator: { excludedMutations: ["StringLiteral"] },
  };
  const makeReportValidationFixture = (
    mutants: Record<string, unknown>[],
    overrides: Record<string, unknown> = {},
  ) => ({
    schemaVersion: "1.0",
    framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
    projectRoot: "/repo",
    thresholds: { high: 80, low: 60, break: null },
    config: reportValidationConfig,
    testFiles: { "test/g.test.ts": { tests: [{ id: "t1", name: "g works" }] } },
    files: { "src/g.ts": { language: "typescript", source: reportValidationSource, mutants } },
    ...overrides,
  });
  const validateFixtureReport = (report: unknown, extra: Record<string, unknown> = {}) =>
    validateStrykerReport({
      report,
      projectRoot: "/repo",
      expectedFiles: ["src/g.ts"],
      originals: new Map([["src/g.ts", reportValidationSource]]),
      expectedSelectors: ["src/g.ts"],
      pins: { stryker: "10.1.1", typescript: "5.9.3" },
      excludedMutations: ["StringLiteral"],
      ...extra,
    });
  const reportValidationLoc = { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } };
  const allPassingControls = { discoveryPassed: true, activationPassed: true, attributionPassed: true };

  it("validateStrykerReport rejects empty expectedFiles, sorts unexpected file names, and checks header, testFiles, and file-entry schemas", () => {
    const emptyFilesRes = validateFixtureReport(makeReportValidationFixture([], { files: {} }), {
      expectedFiles: [],
      originals: new Map(),
    });
    expect(emptyFilesRes.ok).toBe(false);
    if (!emptyFilesRes.ok) expect(emptyFilesRes.reason).toContain("expectedFiles cannot be empty");

    const extraRes = validateFixtureReport(
      makeReportValidationFixture([], {
        files: {
          "src/g.ts": { language: "typescript", source: reportValidationSource, mutants: [] },
          "src/z.ts": { language: "typescript", source: reportValidationSource, mutants: [] },
          "src/a.ts": { language: "typescript", source: reportValidationSource, mutants: [] },
        },
      }),
    );
    expect(extraRes.ok).toBe(false);
    if (!extraRes.ok) expect(extraRes.reason).toContain("src/a.ts, src/z.ts");

    for (const badHeaderReport of [
      makeReportValidationFixture([], { framework: null }),
      makeReportValidationFixture([], {
        framework: { name: "Other", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
      }),
      makeReportValidationFixture([], { framework: { name: "StrykerJS", version: "10.1.1", dependencies: null } }),
      makeReportValidationFixture([], {
        framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.0.0" } },
      }),
      makeReportValidationFixture([], { projectRoot: "/other" }),
      makeReportValidationFixture([], { config: null }),
      makeReportValidationFixture([], { config: { ...reportValidationConfig, force: false } }),
      makeReportValidationFixture([], { config: { ...reportValidationConfig, incremental: true } }),
      makeReportValidationFixture([], { config: { ...reportValidationConfig, dryRunOnly: true } }),
      makeReportValidationFixture([], { config: { ...reportValidationConfig, testRunner: "jest" } }),
      makeReportValidationFixture([], { config: { ...reportValidationConfig, mutate: ["src/other.ts"] } }),
      makeReportValidationFixture([], { config: { ...reportValidationConfig, mutator: undefined } }),
    ]) {
      const res = validateFixtureReport(badHeaderReport);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.kind).toBe("incomplete-report");
    }
    expect(
      validateFixtureReport(
        makeReportValidationFixture([], { config: { ...reportValidationConfig, mutator: undefined } }),
        {
          excludedMutations: [],
        },
      ).ok,
    ).toBe(true);

    for (const badTestFiles of [
      { "test/good.test.ts": { tests: [{ id: "t1", name: "ok" }] }, "test/bad.test.ts": { tests: "" } },
      { "test/good.test.ts": { tests: [{ id: "t1", name: "ok" }] }, "test/bad.test.ts": null },
      { "test/g.test.ts": { tests: ["not-obj"] } },
      { "test/g.test.ts": { tests: [{ id: "", name: "ok" }] } },
      { "test/g.test.ts": { tests: [{ id: "t1", name: "" }] } },
    ]) {
      expect(validateFixtureReport(makeReportValidationFixture([], { testFiles: badTestFiles })).ok).toBe(false);
    }

    expect(
      validateFixtureReport(
        makeReportValidationFixture([], {
          files: { "src/g.ts": { language: "typescript", source: undefined, mutants: [] } },
        }),
        { originals: new Map() },
      ).ok,
    ).toBe(false);
    expect(validateFixtureReport(makeReportValidationFixture([], { files: {} })).ok).toBe(false);
    expect(
      validateFixtureReport(
        makeReportValidationFixture([], {
          files: { "src/g.ts": { language: "typescript", source: "different", mutants: [] } },
        }),
      ).ok,
    ).toBe(false);
  });

  it("validateStrykerReport accepts exact location boundaries and rejects out-of-bounds or non-integer location coordinates", () => {
    const validLocs = [
      { start: { line: 1, column: 1 }, end: { line: 1, column: 6 } },
      { start: { line: 3, column: 1 }, end: { line: 3, column: 2 } },
      { start: { line: 2, column: 10 }, end: { line: 2, column: 16 } },
      { start: { line: 2, column: 10 }, end: { line: 2, column: 10 } },
    ];
    for (const [idx, location] of validLocs.entries()) {
      const res = validateFixtureReport(
        makeReportValidationFixture([
          {
            id: `v${idx}`,
            mutatorName: "ArithmeticOperator",
            replacement: "-",
            location,
            status: "Killed",
            killedBy: ["t1"],
            testsCompleted: 1,
          },
        ]),
      );
      expect(res.ok, `expected valid location ${JSON.stringify(location)}`).toBe(true);
    }

    for (const badLoc of [
      { start: null, end: { line: 1, column: 2 } },
      { start: { line: 2, column: 0 }, end: { line: 2, column: 2 } },
      { start: { line: 1, column: 1.5 }, end: { line: 1, column: 3 } },
      { start: { line: 1, column: "1" }, end: { line: 1, column: 3 } },
      { start: { line: 1, column: 32 }, end: { line: 1, column: 32 } },
      { start: { line: 2, column: 17 }, end: { line: 2, column: 17 } },
      { start: { line: 3, column: 3 }, end: { line: 3, column: 3 } },
    ]) {
      const res = validateFixtureReport(
        makeReportValidationFixture([
          {
            id: "b1",
            mutatorName: "ArithmeticOperator",
            replacement: "-",
            location: badLoc,
            status: "Killed",
            killedBy: ["t1"],
            testsCompleted: 1,
          },
        ]),
      );
      expect(res.ok, `expected invalid location ${JSON.stringify(badLoc)}`).toBe(false);
    }
  });

  it("validateStrykerReport validates mutant evidence, rejects NoCoverage with coveredBy, accepts Timeout with zero testsCompleted, and enforces the 3-way excluded Ignored check", () => {
    for (const badMutants of [
      [
        {
          id: "",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: reportValidationLoc,
          status: "Timeout",
        },
      ],
      [
        {
          id: "dup",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: reportValidationLoc,
          status: "Timeout",
        },
        {
          id: "dup",
          mutatorName: "ArithmeticOperator",
          replacement: "*",
          location: reportValidationLoc,
          status: "Timeout",
        },
      ],
      [
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: reportValidationLoc,
          status: "Bogus",
        },
      ],
      [{ id: "m1", mutatorName: "", replacement: "-", location: reportValidationLoc, status: "Timeout" }],
      [
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: reportValidationLoc,
          status: "Killed",
          killedBy: 123,
          testsCompleted: 1,
        },
      ],
      [
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: reportValidationLoc,
          status: "Killed",
          killedBy: [123],
          testsCompleted: 1,
        },
      ],
      [
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: reportValidationLoc,
          status: "Killed",
          killedBy: ["t1", "t1"],
          testsCompleted: 1,
        },
      ],
      [
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: reportValidationLoc,
          status: "Killed",
          testsCompleted: 1,
        },
      ],
      [
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: reportValidationLoc,
          status: "Killed",
          killedBy: [],
          testsCompleted: 1,
        },
      ],
      [
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: reportValidationLoc,
          status: "Killed",
          killedBy: ["t1"],
          testsCompleted: 0,
        },
      ],
      [
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: reportValidationLoc,
          status: "Killed",
          killedBy: ["t1"],
        },
      ],
      [
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: reportValidationLoc,
          status: "Survived",
        },
      ],
      [
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: reportValidationLoc,
          status: "Survived",
          killedBy: ["unknown"],
          testsCompleted: 1,
        },
      ],
      [
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: reportValidationLoc,
          status: "Survived",
          coveredBy: ["unknown"],
          testsCompleted: 1,
        },
      ],
      [
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: reportValidationLoc,
          status: "Survived",
          testsCompleted: 0.5,
        },
      ],
      [
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: reportValidationLoc,
          status: "Timeout",
          testsCompleted: -1,
        },
      ],
    ]) {
      expect(validateFixtureReport(makeReportValidationFixture(badMutants), { controls: allPassingControls }).ok).toBe(
        false,
      );
    }

    const noCovCovered = validateFixtureReport(
      makeReportValidationFixture([
        {
          id: "nc1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: reportValidationLoc,
          status: "NoCoverage",
          coveredBy: ["t1"],
        },
      ]),
      { controls: allPassingControls },
    );
    expect(noCovCovered.ok).toBe(false);
    if (!noCovCovered.ok) expect(noCovCovered.reason).toContain("NoCoverage mutant carries coveredBy");

    const timeoutZero = validateFixtureReport(
      makeReportValidationFixture([
        {
          id: "t0",
          mutatorName: "ArithmeticOperator",
          location: reportValidationLoc,
          status: "Timeout",
          testsCompleted: 0,
          statusReason: 123,
        },
      ]),
    );
    expect(timeoutZero.ok).toBe(true);
    if (timeoutZero.ok) {
      expect(timeoutZero.measurement.mutants[0].testsCompleted).toBe(0);
      expect(timeoutZero.measurement.mutants[0].replacement).toBe("");
      expect("statusReason" in timeoutZero.measurement.mutants[0]).toBe(false);
    }

    expect(
      validateFixtureReport(
        makeReportValidationFixture([
          {
            id: "ig1",
            mutatorName: "StringLiteral",
            replacement: '""',
            location: reportValidationLoc,
            status: "Ignored",
            statusReason: "Ignored manually",
          },
        ]),
      ).ok,
    ).toBe(false);
    expect(
      validateFixtureReport(
        makeReportValidationFixture([
          {
            id: "ig2",
            mutatorName: "ArithmeticOperator",
            replacement: "-",
            location: reportValidationLoc,
            status: "Ignored",
            statusReason: 'Ignored because of excluded mutation "ArithmeticOperator"',
          },
        ]),
      ).ok,
    ).toBe(false);
    const nonIgnoredWithExcludedReason = validateFixtureReport(
      makeReportValidationFixture([
        {
          id: "sv1",
          mutatorName: "StringLiteral",
          replacement: '""',
          location: reportValidationLoc,
          status: "Survived",
          statusReason: 'Ignored because of excluded mutation "StringLiteral"',
          testsCompleted: 1,
        },
      ]),
    );
    expect(nonIgnoredWithExcludedReason.ok).toBe(true);
    if (nonIgnoredWithExcludedReason.ok) {
      expect(nonIgnoredWithExcludedReason.measurement.excluded).toBe(0);
      expect(nonIgnoredWithExcludedReason.measurement.mutants).toHaveLength(1);
    }
  });

  it("validateStrykerReport requires every control flag for NoCoverage and computes score and survivor lists accurately", () => {
    const noCovReport = makeReportValidationFixture([
      {
        id: "nc",
        mutatorName: "ArithmeticOperator",
        replacement: "-",
        location: reportValidationLoc,
        status: "NoCoverage",
      },
    ]);
    for (const controls of [
      { discoveryPassed: false, activationPassed: true, attributionPassed: true },
      { discoveryPassed: true, activationPassed: false, attributionPassed: true },
      { discoveryPassed: true, activationPassed: true, attributionPassed: false },
    ]) {
      expect(validateFixtureReport(noCovReport, { controls }).ok).toBe(false);
    }

    const mixedRes = validateFixtureReport(
      makeReportValidationFixture([
        {
          id: "m1",
          mutatorName: "ArithmeticOperator",
          replacement: "-",
          location: reportValidationLoc,
          status: "Killed",
          killedBy: ["t1"],
          testsCompleted: 1,
        },
        {
          id: "m2",
          mutatorName: "ArithmeticOperator",
          replacement: "*",
          location: reportValidationLoc,
          status: "Killed",
          killedBy: ["t1"],
          testsCompleted: 1,
        },
        {
          id: "m3",
          mutatorName: "ArithmeticOperator",
          replacement: "/",
          location: reportValidationLoc,
          status: "Survived",
          testsCompleted: 1,
        },
        {
          id: "m4",
          mutatorName: "ArithmeticOperator",
          replacement: "%",
          location: reportValidationLoc,
          status: "NoCoverage",
        },
        {
          id: "m5",
          mutatorName: "ArithmeticOperator",
          replacement: "+",
          location: reportValidationLoc,
          status: "Timeout",
        },
      ]),
      { controls: allPassingControls },
    );
    expect(mixedRes.ok).toBe(true);
    if (mixedRes.ok) {
      expect(mixedRes.measurement.mutationScore).toBe(40);
      expect(mixedRes.measurement.survivors.map((m: { id: string }) => m.id)).toEqual(["m3", "m4"]);
      expect(mixedRes.measurement.restored).toBe(true);
      expect(mixedRes.measurement.mutants[0].testsCompleted).toBe(1);
      expect("statusReason" in mixedRes.measurement.mutants[0]).toBe(false);
      expect("testsCompleted" in mixedRes.measurement.mutants[3]).toBe(false);
    }
  });

  const campaignAttributionSource =
    "export function guard(flag: boolean): boolean {\n  if (flag) return true;\n  if (flag) return false;\n  return false;\n}\n";
  const validateCampaignAttributionReport = (mutants: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
    validateStrykerReport({
      report: {
        schemaVersion: "1.0",
        framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
        projectRoot: "/repo",
        thresholds: { high: 80, low: 60, break: null },
        config: {
          inPlace: true,
          force: true,
          incremental: false,
          dryRunOnly: false,
          testRunner: "vitest",
          mutate: ["src/guard.ts"],
          mutator: { excludedMutations: [] },
        },
        testFiles: {
          "test/guard.test.ts": {
            tests: [
              { id: "t1", name: "guard refuses false" },
              { id: "t2", name: "other guard test" },
            ],
          },
          "test/other.test.ts": {
            tests: [{ id: "t3", name: "guard refuses false" }],
          },
        },
        files: { "src/guard.ts": { language: "typescript", source: campaignAttributionSource, mutants } },
      },
      projectRoot: "/repo",
      expectedFiles: ["src/guard.ts"],
      originals: new Map([["src/guard.ts", campaignAttributionSource]]),
      expectedSelectors: ["src/guard.ts"],
      pins: { stryker: "10.1.1", typescript: "5.9.3" },
      excludedMutations: [],
      ...extra,
    });
  const campaignFlagLoc = { start: { line: 2, column: 7 }, end: { line: 2, column: 11 } };
  const campaignFlagIdent = mutantIdentity(
    { mutatorName: "ConditionalExpression", replacement: "false", location: campaignFlagLoc },
    sourceShape(campaignAttributionSource),
  );

  it("validateStrykerReport fails closed on missing campaign anchors and resolves repeated anchors with explicit occurrence", () => {
    const missingCampaign = validateCriticalCampaign({
      version: 1,
      root: "src",
      groups: [
        {
          id: "missing",
          name: "n",
          platform: "p",
          case: "test/guard.test.ts",
          spans: [{ module: "guard.ts", anchor: "never_appears" }],
        },
      ],
    });
    const missingRes = validateCampaignAttributionReport([], { campaign: missingCampaign });
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) expect(missingRes.kind).toBe("policy-refusal");

    const occCampaign = validateCriticalCampaign({
      version: 1,
      root: "src",
      groups: [
        {
          id: "second-occ",
          name: "n",
          platform: "p",
          case: "test/guard.test.ts",
          spans: [
            { module: "guard.ts", anchor: "if (flag)", occurrence: 1 },
            { module: "other.ts", anchor: "only_in_other_file" },
          ],
        },
      ],
    });
    expect(validateCampaignAttributionReport([], { campaign: occCampaign }).ok).toBe(true);
  });

  it("validateStrykerReport evaluates overlapping span boundaries, mutator/replacement/slice matching, intendedKill attribution, and non-matching disposition filtering", () => {
    const overlapCampaign = validateCriticalCampaign({
      version: 1,
      root: "src",
      groups: [
        {
          id: "outer-group",
          name: "outer",
          platform: "p",
          case: "test/outer.test.ts",
          spans: [{ module: "guard.ts", anchor: "if (flag) return true;" }],
        },
        {
          id: "guard-group",
          name: "guard",
          platform: "p",
          case: "test/guard.test.ts",
          spans: [
            {
              module: "guard.ts",
              anchor: "if (flag) return true;",
              faults: [
                {
                  replaced: "flag",
                  mutatorName: "ConditionalExpression",
                  replacement: "false",
                  case: "guard refuses false",
                },
              ],
            },
          ],
        },
      ],
    });

    const trueLoc = { start: { line: 2, column: 20 }, end: { line: 2, column: 24 } };
    const exactSpanLoc = { start: { line: 2, column: 3 }, end: { line: 2, column: 25 } };

    const res = validateCampaignAttributionReport(
      [
        {
          id: "before",
          mutatorName: "ConditionalExpression",
          replacement: "false",
          location: { start: { line: 1, column: 1 }, end: { line: 1, column: 7 } },
          status: "Killed",
          killedBy: ["t1"],
          testsCompleted: 1,
        },
        {
          id: "after",
          mutatorName: "BooleanLiteral",
          replacement: "true",
          location: { start: { line: 4, column: 10 }, end: { line: 4, column: 15 } },
          status: "Killed",
          killedBy: ["t1"],
          testsCompleted: 1,
        },
        {
          id: "exact",
          mutatorName: "BlockStatement",
          replacement: "{}",
          location: exactSpanLoc,
          status: "Killed",
          killedBy: ["t1"],
          testsCompleted: 1,
        },
        {
          id: "wrong-mut",
          mutatorName: "BooleanLiteral",
          replacement: "false",
          location: campaignFlagLoc,
          status: "Killed",
          killedBy: ["t1"],
          testsCompleted: 1,
        },
        {
          id: "wrong-repl",
          mutatorName: "ConditionalExpression",
          replacement: "true",
          location: campaignFlagLoc,
          status: "Killed",
          killedBy: ["t1"],
          testsCompleted: 1,
        },
        {
          id: "wrong-slice",
          mutatorName: "ConditionalExpression",
          replacement: "false",
          location: trueLoc,
          status: "Killed",
          killedBy: ["t1"],
          testsCompleted: 1,
        },
        {
          id: "intended",
          mutatorName: "ConditionalExpression",
          replacement: "false",
          location: campaignFlagLoc,
          status: "Killed",
          killedBy: ["t1"],
          testsCompleted: 1,
        },
        {
          id: "survived",
          mutatorName: "ConditionalExpression",
          replacement: "false",
          location: campaignFlagLoc,
          status: "Survived",
          testsCompleted: 1,
        },
        {
          id: "wrong-name",
          mutatorName: "ConditionalExpression",
          replacement: "false",
          location: campaignFlagLoc,
          status: "Killed",
          killedBy: ["t2"],
          testsCompleted: 1,
        },
        {
          id: "wrong-file",
          mutatorName: "ConditionalExpression",
          replacement: "false",
          location: campaignFlagLoc,
          status: "Killed",
          killedBy: ["t3"],
          testsCompleted: 1,
        },
      ],
      {
        campaign: overlapCampaign,
        dispositions: [
          {
            identity: campaignFlagIdent.identity,
            file: "src/other.ts",
            kind: "equivalent",
            status: "Survived",
            approved: "2026-12-05",
          },
          {
            identity: "different-identity",
            file: "src/guard.ts",
            kind: "equivalent",
            status: "Survived",
            approved: "2026-12-05",
          },
        ],
      },
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      type TaggedMutant = {
        id: string;
        critical?: string;
        namedFault?: { replaced: string; case: string; intendedKill: boolean };
        disposition?: unknown;
      };
      const byId = new Map<string, TaggedMutant>(res.measurement.mutants.map((m: TaggedMutant) => [m.id, m]));
      expect(byId.get("before")?.critical).toBeUndefined();
      expect("namedFault" in (byId.get("before") ?? {})).toBe(false);
      expect(byId.get("after")?.critical).toBeUndefined();
      expect(byId.get("exact")?.critical).toBe("outer-group");
      expect("namedFault" in (byId.get("exact") ?? {})).toBe(false);
      expect(byId.get("wrong-mut")?.critical).toBe("outer-group");
      expect("namedFault" in (byId.get("wrong-mut") ?? {})).toBe(false);
      expect(byId.get("wrong-repl")?.critical).toBe("outer-group");
      expect("namedFault" in (byId.get("wrong-repl") ?? {})).toBe(false);
      expect(byId.get("wrong-slice")?.critical).toBe("outer-group");
      expect("namedFault" in (byId.get("wrong-slice") ?? {})).toBe(false);
      expect(byId.get("intended")?.critical).toBe("guard-group");
      expect(byId.get("intended")?.namedFault).toEqual({
        replaced: "flag",
        case: "guard refuses false",
        intendedKill: true,
      });
      expect(byId.get("survived")?.namedFault?.intendedKill).toBe(false);
      expect(byId.get("survived")?.disposition).toBeUndefined();
      expect(byId.get("wrong-name")?.namedFault?.intendedKill).toBe(false);
      expect(byId.get("wrong-file")?.namedFault?.intendedKill).toBe(false);
    }
  });

  it("validateStrykerReport omits reopened on matching active dispositions and preserves reopened reason on pre-reopened dispositions", () => {
    const cleanDispRes = validateCampaignAttributionReport(
      [
        {
          id: "s-clean",
          mutatorName: "ConditionalExpression",
          replacement: "false",
          location: campaignFlagLoc,
          status: "Survived",
          testsCompleted: 1,
        },
      ],
      {
        dispositions: [
          {
            identity: campaignFlagIdent.identity,
            file: "src/guard.ts",
            kind: "equivalent",
            status: "Survived",
            approved: "2026-12-05",
          },
        ],
      },
    );
    expect(cleanDispRes.ok).toBe(true);
    if (cleanDispRes.ok) {
      const disp = cleanDispRes.measurement.mutants[0].disposition;
      expect(disp).toEqual({ kind: "equivalent", approved: "2026-12-05" });
      expect("reopened" in (disp ?? {})).toBe(false);
    }

    const preReopenedRes = validateCampaignAttributionReport(
      [
        {
          id: "s-reopened",
          mutatorName: "ConditionalExpression",
          replacement: "false",
          location: campaignFlagLoc,
          status: "Survived",
          testsCompleted: 1,
        },
      ],
      {
        dispositions: [
          {
            identity: campaignFlagIdent.identity,
            file: "src/guard.ts",
            kind: "equivalent",
            status: "Survived",
            approved: "2026-12-05",
            reopened: "domain assumption src/guard.ts changed",
          },
        ],
      },
    );
    expect(preReopenedRes.ok).toBe(true);
    if (preReopenedRes.ok) {
      expect(preReopenedRes.measurement.mutants[0].disposition?.reopened).toBe(
        "domain assumption src/guard.ts changed",
      );
    }
  });

  it("confirmTimeouts rejects non-string and non-anchored hit-limit statusReason values", async () => {
    for (const badReason of [
      ["Hit limit reached (10001/10000)"] as unknown as string,
      "prefix Hit limit reached (10001/10000)",
      "Hit limit reached (10001/10000) suffix",
    ]) {
      let clock = 1_000;
      const budget = createMutationBudgetTracker("normal", () => clock);
      const mut = makeMutant({ id: "r1", identity: "rid", status: "Timeout", killedBy: undefined });
      const res = await confirmTimeouts({
        mutants: [mut],
        budget,
        healthyControls: true,
        now: () => clock,
        replayMutant: async () => {
          clock += 100;
          return makeMeasurement([
            makeMutant({ id: "r1", identity: "rid", status: "Timeout", killedBy: undefined, statusReason: badReason }),
          ]);
        },
      });
      expect(res.ok).toBe(false);
    }
  });

  it("confirmTimeouts performs zero replays when remaining budget is zero and caps replay timeout at min(120s, remaining)", async () => {
    let exactClock = 0;
    const zeroRemBudget = createMutationBudgetTracker("normal", () => exactClock);
    exactClock = 300_000;
    let zeroRemCalls = 0;
    const zeroRemMut = makeMutant({ id: "z1", identity: "zid", status: "Timeout", killedBy: undefined });
    const zeroRemRes = await confirmTimeouts({
      mutants: [zeroRemMut],
      budget: zeroRemBudget,
      healthyControls: true,
      now: () => exactClock,
      replayMutant: async () => {
        zeroRemCalls += 1;
        return makeMeasurement([
          makeMutant({
            id: "z1",
            identity: "zid",
            status: "Timeout",
            killedBy: undefined,
            statusReason: "Hit limit reached (10001/10000)",
          }),
        ]);
      },
    });
    expect(zeroRemRes.ok).toBe(false);
    expect(zeroRemCalls).toBe(0);
    if (!zeroRemRes.ok) expect(zeroRemRes.reason).toContain("after 0 replay(s)");

    let clock = 1_000;
    const budget = createMutationBudgetTracker("normal", () => clock);
    const seenTimeouts: number[] = [];
    const targetA = makeMutant({ id: "ta", identity: "id-a", status: "Timeout", killedBy: undefined });
    const confirmA = await confirmTimeouts({
      mutants: [targetA],
      budget,
      healthyControls: true,
      now: () => clock,
      replayMutant: async (_range: string, timeoutMs: number) => {
        seenTimeouts.push(timeoutMs);
        clock += 500;
        return makeMeasurement([
          makeMutant({ id: "sib-k", identity: "other-killed", status: "Killed" }),
          makeMutant({
            id: "sib-t",
            identity: "other-confirmed",
            status: "Timeout",
            killedBy: undefined,
            statusReason: "Hit limit reached (10001/10000)",
          }),
          makeMutant({
            id: "ta",
            identity: "id-a",
            status: "Timeout",
            killedBy: undefined,
            statusReason: "Hit limit reached (10001/10000)",
          }),
        ]);
      },
    });
    expect(confirmA.ok).toBe(true);
    expect(seenTimeouts[0]).toBe(120_000);
    expect(targetA.replays?.[0]).toEqual({
      attempt: 1,
      durationMs: 500,
      status: "Timeout",
      statusReason: "Hit limit reached (10001/10000)",
    });
    const budgetAfterA = budget.checkStatus();
    expect(budgetAfterA.ok).toBe(true);
    if (budgetAfterA.ok) expect(budgetAfterA.phases.replays).toBe(500);

    clock = 251_000;
    const targetB = makeMutant({ id: "tb", identity: "id-b", status: "Timeout", killedBy: undefined });
    const confirmB = await confirmTimeouts({
      mutants: [targetB],
      budget,
      healthyControls: true,
      now: () => clock,
      replayMutant: async (_range: string, timeoutMs: number) => {
        seenTimeouts.push(timeoutMs);
        clock += 100;
        return makeMeasurement([
          makeMutant({
            id: "tb",
            identity: "id-b",
            status: "Timeout",
            killedBy: undefined,
            statusReason: "Hit limit reached (10001/10000)",
          }),
        ]);
      },
    });
    expect(confirmB.ok).toBe(true);
    expect(seenTimeouts[1]).toBe(50_000);
  });

  it("confirmTimeouts invalidates on unhealthy sibling timeout, records not-regenerated replays, gates on unhealthy controls, and uses default clock", async () => {
    let unhealthyClock = 0;
    const unhealthyBudget = createMutationBudgetTracker("normal", () => unhealthyClock);
    const targetC = makeMutant({ id: "tc", identity: "id-c", status: "Timeout", killedBy: undefined });
    const unhealthyRes = await confirmTimeouts({
      mutants: [targetC],
      budget: unhealthyBudget,
      healthyControls: true,
      now: () => unhealthyClock,
      replayMutant: async () => {
        unhealthyClock += 100;
        return makeMeasurement([
          makeMutant({
            id: "tc",
            identity: "id-c",
            status: "Timeout",
            killedBy: undefined,
            statusReason: "Hit limit reached (10001/10000)",
          }),
          makeMutant({
            id: "sib-bad",
            identity: "other-bad",
            status: "Timeout",
            killedBy: undefined,
            statusReason: "Timed out after 5000 ms",
          }),
        ]);
      },
    });
    expect(unhealthyRes.ok).toBe(false);

    const missingMut = makeMutant({ id: "tm", identity: "id-missing", status: "Timeout", killedBy: undefined });
    const missingReplay = await confirmTimeouts({
      mutants: [missingMut],
      budget: createMutationBudgetTracker("normal", () => 0),
      healthyControls: true,
      now: () => 0,
      replayMutant: async () => makeMeasurement([]),
    });
    expect(missingReplay.ok).toBe(false);
    expect(missingMut.replays?.[0].status).toBe("not-regenerated");

    let gatedCalls = 0;
    const gatedMut = makeMutant({ id: "tg", identity: "id-g", status: "Timeout", killedBy: undefined });
    const gatedRes = await confirmTimeouts({
      mutants: [gatedMut],
      budget: createMutationBudgetTracker("normal", () => 0),
      healthyControls: false,
      replayMutant: async () => {
        gatedCalls += 1;
        return makeMeasurement([
          makeMutant({
            id: "tg",
            identity: "id-g",
            status: "Timeout",
            killedBy: undefined,
            statusReason: "Hit limit reached (10001/10000)",
          }),
        ]);
      },
    });
    expect(gatedRes.ok).toBe(false);
    expect(gatedCalls).toBe(0);
    if (!gatedRes.ok) expect(gatedRes.reason).toContain("healthy control checks");

    const defaultClockMut = makeMutant({ id: "td", identity: "id-d", status: "Timeout", killedBy: undefined });
    const defaultClockRes = await confirmTimeouts({
      mutants: [defaultClockMut],
      budget: createMutationBudgetTracker("normal", () => 0),
      healthyControls: true,
      replayMutant: async () =>
        makeMeasurement([
          makeMutant({
            id: "td",
            identity: "id-d",
            status: "Timeout",
            killedBy: undefined,
            statusReason: "Hit limit reached (10001/10000)",
          }),
        ]),
    });
    expect(defaultClockRes.ok).toBe(true);
    expect(Number.isFinite(defaultClockMut.replays?.[0].durationMs)).toBe(true);
    expect(defaultClockMut.replays?.[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  it("introducedSurvivors filters introduced survivors and evaluateMutationComparison enforces kind-specific dispositions, killed critical pass, and sorted file populations", () => {
    expect(
      introducedSurvivors(
        [{ identity: "id-old", file: "src/a.ts" }],
        [
          { identity: "id-old", file: "src/a.ts" },
          { identity: "id-new", file: "src/a.ts" },
        ],
      ),
    ).toEqual([{ identity: "id-new", file: "src/a.ts" }]);
    expect(introducedSurvivors([{}], [{}])).toEqual([]);
    expect(introducedSurvivors([{ identity: "a" }], [{}])).toEqual([{ identity: "" }]);

    expect(
      evaluateMutationComparison({
        candidate: makeMeasurement([
          makeMutant({
            status: "NoCoverage",
            killedBy: undefined,
            critical: "g1",
            disposition: { kind: "equivalent", approved: "2026-12-05" },
          }),
        ]),
      }).status,
    ).toBe("pass");

    expect(
      evaluateMutationComparison({
        candidate: makeMeasurement([
          makeMutant({
            status: "Timeout",
            killedBy: undefined,
            nontermination: "confirmed",
            critical: "g1",
            disposition: { kind: "equivalent", approved: "2026-12-05" },
          }),
        ]),
      }).kind,
    ).toBe("critical-survivor");
    expect(
      evaluateMutationComparison({
        candidate: makeMeasurement([
          makeMutant({
            status: "Survived",
            killedBy: undefined,
            critical: "g1",
            disposition: { kind: "temporal", approved: "2026-12-05" },
          }),
        ]),
      }).kind,
    ).toBe("critical-survivor");

    expect(
      evaluateMutationComparison({
        candidate: makeMeasurement([makeMutant({ status: "Killed", critical: "g1" })]),
      }).status,
    ).toBe("pass");

    expect(
      evaluateMutationComparison({
        base: makeMeasurement([makeMutant()], ["src/a.ts", "src/b.ts"]),
        candidate: makeMeasurement([makeMutant()], ["src/b.ts", "src/a.ts"]),
      }).status,
    ).toBe("pass");
    expect(
      evaluateMutationComparison({
        base: makeMeasurement([makeMutant()], ["src/a.ts", "src/b.ts"]),
        candidate: makeMeasurement([makeMutant()], ["src/a.ts", "src/c.ts"]),
      }),
    ).toMatchObject({ status: "fail", kind: "policy-refusal" });
  });

  it("evaluateMutationComparison formats unconfirmed timeout and unresolved critical mutant identifiers", () => {
    const unconfirmed = evaluateMutationComparison({
      candidate: makeMeasurement(
        [makeMutant({ file: "src/a.ts", identity: "id-timeout", status: "Timeout", killedBy: undefined })],
        ["src/a.ts"],
      ),
    });
    expect(unconfirmed.reason).toContain("src/a.ts:id-timeout");

    const unresolved = evaluateMutationComparison({
      candidate: makeMeasurement([
        makeMutant({ identity: "crit-id", status: "Survived", killedBy: undefined, critical: "g1" }),
      ]),
    });
    expect(unresolved.reason).toContain("g1:crit-id");
  });

  it("executeFreshCriticalCases distinguishes exit-code vs spawn-error diagnostics and shouldRerunFaultControls checks module and case prefixes", async () => {
    const failHost = responderHost([[() => true, { status: 1 }]], "/repo").host;
    const failCrit = await executeFreshCriticalCases({
      root: "/repo",
      cases: [{ id: "f1", module: "src/a.ts", case: "test/a.test.ts", runner: "vitest" }],
      host: failHost,
      env: { PATH: "/usr/bin" },
    });
    expect(failCrit.ok).toBe(false);
    if (!failCrit.ok) expect(failCrit.reason).toContain("exit 1");

    const errHost = responderHost([[() => true, { throwNotFound: true }]], "/repo").host;
    const errCrit = await executeFreshCriticalCases({
      root: "/repo",
      cases: [{ id: "e1", module: "src/a.ts", case: "test/a.test.ts", runner: "vitest" }],
      host: errHost,
      env: { PATH: "/usr/bin" },
    });
    expect(errCrit.ok).toBe(false);
    if (!errCrit.ok) {
      expect(errCrit.reason).toContain("ENOENT");
      expect(errCrit.reason).not.toContain("exit ");
    }

    const customCases = [
      { id: "c1", module: "scripts/verify.ts", case: "checks/verify.test.ts", runner: "vitest" as const },
    ];
    expect(shouldRerunFaultControls(["scripts/verify.ts"], customCases)).toBe(true);
    expect(shouldRerunFaultControls(["checks/verify.test.ts"], customCases)).toBe(true);
    expect(shouldRerunFaultControls(["README.md", "src/other.ts"], customCases)).toBe(true);
    expect(shouldRerunFaultControls(["test/other.test.ts"], customCases)).toBe(true);
    expect(shouldRerunFaultControls(["docs/src/", "docs/test/"], customCases)).toBe(false);
  });

  it("executeFreshCriticalCases selects bootstrap critical vitest.config.mjs when present, falls back to vitest.config.ts when absent, and uses root config for ordinary cases", async () => {
    const critCase = ".superman/deno-bootstrap/critical/path-and-process-safety.critical.test.ts";
    const critConfig = ".superman/deno-bootstrap/critical/vitest.config.mjs";

    const withConfigRoot = makeTempRepo({ [critConfig]: "export default {};\n" });
    const nestedBannerJson =
      'Running critical suite...\n{"meta":{"nested":true},"numTotalTests":2,"numPassedTests":2,"numFailedTests":0,"numPendingTests":0,"numTodoTests":0,"success":true}\ndone\n';
    const withConfigHost = responderHost([[() => true, { status: 0, stdout: nestedBannerJson }]], withConfigRoot);
    const critPass = await executeFreshCriticalCases({
      root: withConfigRoot,
      cases: [
        { id: "crit-boot", module: ".superman/deno-bootstrap/exec.ts", case: critCase, runner: "vitest" },
        { id: "crit-ordinary", module: "src/a.ts", case: "test/ordinary.test.ts", runner: "vitest" },
      ],
      host: withConfigHost.host,
      env: { PATH: "/usr/bin" },
    });
    expect(critPass.ok).toBe(true);
    expect(withConfigHost.calls).toHaveLength(2);
    expect(withConfigHost.calls[0].args).toEqual([
      "exec",
      "vitest",
      "run",
      "--config",
      critConfig,
      "--no-cache",
      "--reporter=json",
      "--outputFile",
      expect.stringMatching(/superman-crit-.*\/report\.json$/u),
      critCase,
    ]);
    expect(withConfigHost.calls[0].env?.SUPERMAN_CRITICAL_CASE_CHILD).toBe("1");
    expect(withConfigHost.calls[1].args).toEqual([
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.config.ts",
      "--no-cache",
      "--reporter=json",
      "--outputFile",
      expect.stringMatching(/superman-crit-.*\/report\.json$/u),
      "test/ordinary.test.ts",
    ]);

    const withoutConfigRoot = makeTempRepo({});
    const minimalValidJson = JSON.stringify({
      success: true,
      numPassedTests: 1,
      numFailedTests: "1",
      numPendingTests: "1",
      numTodoTests: "1",
    });
    const withoutConfigHost = responderHost([[() => true, { status: 0, stdout: minimalValidJson }]], withoutConfigRoot);
    const fallbackPass = await executeFreshCriticalCases({
      root: withoutConfigRoot,
      cases: [{ id: "crit-fallback", module: ".superman/deno-bootstrap/exec.ts", case: critCase, runner: "vitest" }],
      host: withoutConfigHost.host,
      env: { PATH: "/usr/bin" },
    });
    expect(fallbackPass.ok).toBe(true);
    expect(withoutConfigHost.calls[0].args).toContain("vitest.config.ts");
    expect(withoutConfigHost.calls[0].args).not.toContain(critConfig);
  });

  it("executeFreshCriticalCases fails closed as incomplete-report on malformed, zero-test, failed, pending, or todo Vitest JSON stdout", async () => {
    const withoutConfigRoot = makeTempRepo({});
    for (const badStdout of ["", "ok", "{bad json", "[1, 2]"]) {
      const badHost = responderHost([[() => true, { status: 0, stdout: badStdout }]], withoutConfigRoot).host;
      const res = await executeFreshCriticalCases({
        root: withoutConfigRoot,
        cases: [{ id: "c-bad-json", module: "src/a.ts", case: "test/a.test.ts", runner: "vitest" }],
        host: badHost,
        env: { PATH: "/usr/bin" },
      });
      expect(res).toEqual({
        ok: false,
        kind: "incomplete-report",
        reason: "G6: fresh critical case c-bad-json produced no readable Vitest JSON report (test/a.test.ts)",
      });
    }

    for (const payload of [
      { success: true, numTotalTests: 0, numPassedTests: 0, numFailedTests: 0, numPendingTests: 0 },
      { success: false, numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0 },
      { success: true, numTotalTests: 1, numPassedTests: 1, numFailedTests: 1, numPendingTests: 0 },
      { success: true, numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 1 },
      { success: true, numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 1 },
      { success: true, numTotalTests: 2, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0 },
    ]) {
      const rejectHost = responderHost(
        [[() => true, { status: 0, stdout: JSON.stringify(payload) }]],
        withoutConfigRoot,
      ).host;
      const res = await executeFreshCriticalCases({
        root: withoutConfigRoot,
        cases: [{ id: "c-reject", module: "src/a.ts", case: "test/a.test.ts", runner: "vitest" }],
        host: rejectHost,
        env: { PATH: "/usr/bin" },
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.kind).toBe("incomplete-report");
        expect(res.reason).toContain("c-reject");
      }
    }
  });

  it("executeFreshCriticalCases runs node-test cases without Vitest JSON stdout while setting SUPERMAN_CRITICAL_CASE_CHILD=1", async () => {
    const withoutConfigRoot = makeTempRepo({});
    const nodeHost = responderHost([[() => true, { status: 0, stdout: "TAP version 13\nok 1\n" }]], withoutConfigRoot);
    const nodePass = await executeFreshCriticalCases({
      root: withoutConfigRoot,
      cases: [{ id: "c-node", module: "src/a.ts", case: "test/a.test.ts", runner: "node-test" }],
      host: nodeHost.host,
      env: { PATH: "/usr/bin" },
    });
    expect(nodePass.ok).toBe(true);
    expect(nodeHost.calls[0].env?.SUPERMAN_CRITICAL_CASE_CHILD).toBe("1");
  });

  it("evaluateMutationComparison under requireAllKilled passes when all mutants are killed or resolved by reviewed dispositions", () => {
    expect(
      evaluateMutationComparison({
        candidate: makeMeasurement([makeMutant({ id: "k1", file: "src/new.ts", status: "Killed" })], ["src/new.ts"]),
        requireAllKilled: true,
      }).status,
    ).toBe("pass");

    const dispPass = evaluateMutationComparison({
      candidate: makeMeasurement(
        [
          makeMutant({
            id: "s1",
            file: "src/new.ts",
            identity: "eq-surv",
            status: "Survived",
            killedBy: undefined,
            disposition: { kind: "equivalent", approved: "2026-12-07" },
          }),
          makeMutant({
            id: "n1",
            file: "src/new.ts",
            identity: "eq-nocov",
            status: "NoCoverage",
            killedBy: undefined,
            disposition: { kind: "equivalent", approved: "2026-12-07" },
          }),
          makeMutant({
            id: "t1",
            file: "src/new.ts",
            identity: "temp-to",
            status: "Timeout",
            killedBy: undefined,
            nontermination: "confirmed",
            disposition: { kind: "temporal", approved: "2026-12-07" },
          }),
        ],
        ["src/new.ts"],
      ),
      requireAllKilled: true,
    });
    expect(dispPass.status).toBe("pass");
  });

  it("evaluateMutationComparison under requireAllKilled fails non-critical Survived, NoCoverage, un-dispositioned confirmed Timeout, and reopened dispositions as mutation-survivor", () => {
    const survFail = evaluateMutationComparison({
      candidate: makeMeasurement(
        [
          makeMutant({ id: "k1", file: "src/new.ts", identity: "k1", status: "Killed" }),
          makeMutant({ id: "s1", file: "src/new.ts", identity: "surv-1", status: "Survived", killedBy: undefined }),
          makeMutant({
            id: "n1",
            file: "src/new.ts",
            identity: "nocov-1",
            status: "NoCoverage",
            killedBy: undefined,
            testsCompleted: 0,
          }),
        ],
        ["src/new.ts"],
      ),
      requireAllKilled: true,
    });
    expect(survFail).toEqual({
      gate: "G6",
      status: "fail",
      kind: "mutation-survivor",
      reason: "G6: unresolved new-source mutant(s): src/new.ts:surv-1, src/new.ts:nocov-1",
    });

    expect(
      evaluateMutationComparison({
        candidate: makeMeasurement(
          [
            makeMutant({
              id: "t2",
              file: "src/new.ts",
              identity: "raw-to",
              status: "Timeout",
              killedBy: undefined,
              nontermination: "confirmed",
            }),
          ],
          ["src/new.ts"],
        ),
        requireAllKilled: true,
      }).kind,
    ).toBe("mutation-survivor");
    expect(
      evaluateMutationComparison({
        candidate: makeMeasurement(
          [
            makeMutant({
              id: "s2",
              file: "src/new.ts",
              identity: "reopened-eq",
              status: "Survived",
              killedBy: undefined,
              disposition: { kind: "equivalent", approved: "2026-12-07", reopened: "assumption changed" },
            }),
          ],
          ["src/new.ts"],
        ),
        requireAllKilled: true,
      }).kind,
    ).toBe("mutation-survivor");
  });

  it("evaluateMutationComparison gives critical-survivor precedence over mutation-survivor and allows non-critical Survived when requireAllKilled is false", () => {
    expect(
      evaluateMutationComparison({
        candidate: makeMeasurement(
          [
            makeMutant({ id: "c1", file: "src/new.ts", identity: "crit-1", status: "Survived", critical: "grp" }),
            makeMutant({ id: "s1", file: "src/new.ts", identity: "surv-1", status: "Survived" }),
          ],
          ["src/new.ts"],
        ),
        requireAllKilled: true,
      }).kind,
    ).toBe("critical-survivor");

    expect(
      evaluateMutationComparison({
        candidate: makeMeasurement(
          [makeMutant({ id: "s1", file: "src/new.ts", identity: "surv-1", status: "Survived", killedBy: undefined })],
          ["src/new.ts"],
        ),
      }).status,
    ).toBe("pass");
  });

  const omittedZeroMutantCritSrc =
    "export function guard(flag: boolean): boolean {\n  if (flag) return true;\n  return false;\n}\n";
  const omittedZeroMutantTypeSrc = "export type Marker = { id: string };\n";
  const omittedZeroMutantCampaign = validateCriticalCampaign({
    version: 1,
    root: "src",
    groups: [
      {
        id: "guard-critical",
        case: "test/guard.test.ts",
        name: "guard",
        platform: "all",
        spans: [{ module: "guard.ts", anchor: "if (flag) return true;" }],
      },
    ],
  });
  const makeOmittedZeroMutantReport = (files: Record<string, unknown>, mutate: string[]) => ({
    schemaVersion: "1.0",
    framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
    projectRoot: "/repo",
    thresholds: { high: 80, low: 60, break: null },
    config: {
      inPlace: true,
      force: true,
      incremental: false,
      dryRunOnly: false,
      testRunner: "vitest",
      mutate,
      mutator: { excludedMutations: ["StringLiteral"] },
    },
    testFiles: { "test/guard.test.ts": { tests: [{ id: "t1", name: "guard" }] } },
    files,
  });

  it("validateStrykerReport allows omitting a non-campaign zero-mutant file when allowOmittedZeroMutantFiles is enabled", () => {
    const nonCritOmitted = validateStrykerReport({
      report: makeOmittedZeroMutantReport(
        {
          "src/guard.ts": {
            language: "typescript",
            source: omittedZeroMutantCritSrc,
            mutants: [
              {
                id: "m1",
                mutatorName: "ConditionalExpression",
                replacement: "false",
                location: { start: { line: 2, column: 7 }, end: { line: 2, column: 11 } },
                status: "Killed",
                killedBy: ["t1"],
                testsCompleted: 1,
              },
            ],
          },
        },
        ["src/guard.ts", "src/types.ts"],
      ),
      projectRoot: "/repo",
      expectedFiles: ["src/guard.ts", "src/types.ts"],
      originals: new Map([
        ["src/guard.ts", omittedZeroMutantCritSrc],
        ["src/types.ts", omittedZeroMutantTypeSrc],
      ]),
      expectedSelectors: ["src/guard.ts", "src/types.ts"],
      pins: { stryker: "10.1.1", typescript: "5.9.3" },
      excludedMutations: ["StringLiteral"],
      campaign: omittedZeroMutantCampaign,
      allowOmittedZeroMutantFiles: true,
    });
    expect(nonCritOmitted.ok).toBe(true);
  });

  it("validateStrykerReport fails closed as policy-refusal when allowOmittedZeroMutantFiles omits a declared critical campaign file", () => {
    const critOmitted = validateStrykerReport({
      report: makeOmittedZeroMutantReport(
        {
          "src/other.ts": {
            language: "typescript",
            source: omittedZeroMutantTypeSrc,
            mutants: [],
          },
        },
        ["src/guard.ts", "src/other.ts"],
      ),
      projectRoot: "/repo",
      expectedFiles: ["src/guard.ts", "src/other.ts"],
      originals: new Map([
        ["src/guard.ts", omittedZeroMutantCritSrc],
        ["src/other.ts", omittedZeroMutantTypeSrc],
      ]),
      expectedSelectors: ["src/guard.ts", "src/other.ts"],
      pins: { stryker: "10.1.1", typescript: "5.9.3" },
      excludedMutations: ["StringLiteral"],
      campaign: omittedZeroMutantCampaign,
      allowOmittedZeroMutantFiles: true,
    });
    expect(critOmitted.ok).toBe(false);
    if (!critOmitted.ok) {
      expect(critOmitted.kind).toBe("policy-refusal");
      expect(critOmitted.reason).toContain("critical campaign file src/guard.ts produced zero mutants");
    }
  });

  const anchoredSource = [
    'import { log } from "./log.ts";',
    "export function guard(flag: boolean): boolean {",
    "  if (flag) return true;",
    "  return false;",
    "}",
    "export { log };",
    "",
  ].join("\n");

  const validateOmittedAnchoredFile = (options: {
    anchors?: string[];
    selection?: Record<string, { start: number; end: number }[]>;
    source?: string;
  }) => {
    const peerSource = "export const peer = (n: number) => n > 0;\n";
    const selectors = ["src/guard.ts:1-1", "src/peer.ts"];
    return validateStrykerReport({
      report: {
        schemaVersion: "1.0",
        framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
        projectRoot: "/repo",
        thresholds: { high: 80, low: 60, break: null },
        config: {
          inPlace: true,
          force: true,
          incremental: false,
          dryRunOnly: false,
          testRunner: "vitest",
          mutate: selectors,
          mutator: { excludedMutations: ["StringLiteral"] },
        },
        testFiles: { "test/guard.test.ts": { tests: [{ id: "t1", name: "guard" }] } },
        files: { "src/peer.ts": { language: "typescript", source: peerSource, mutants: [] } },
      },
      projectRoot: "/repo",
      expectedFiles: ["src/guard.ts", "src/peer.ts"],
      originals: new Map([
        ["src/guard.ts", options.source ?? anchoredSource],
        ["src/peer.ts", peerSource],
      ]),
      expectedSelectors: selectors,
      pins: { stryker: "10.1.1", typescript: "5.9.3" },
      excludedMutations: ["StringLiteral"],
      campaign:
        options.anchors &&
        validateCriticalCampaign({
          version: 1,
          root: "src",
          groups: [
            {
              id: "guard-critical",
              case: "test/guard.test.ts",
              name: "guard",
              platform: "all",
              spans: options.anchors.map((anchor) => ({ module: "guard.ts", anchor })),
            },
          ],
        }),
      allowOmittedZeroMutantFiles: true,
      selection: options.selection,
    });
  };

  const ONE_LINE_ANCHOR = "if (flag) return true;";
  const TWO_LINE_ANCHOR = "if (flag) return true;\n  return false;";

  it.each([
    { anchor: ONE_LINE_ANCHOR, ranges: [{ start: 1, end: 1 }], where: "an import line above a one-line anchor" },
    { anchor: ONE_LINE_ANCHOR, ranges: [{ start: 1, end: 2 }], where: "lines that end just above a one-line anchor" },
    { anchor: ONE_LINE_ANCHOR, ranges: [{ start: 4, end: 6 }], where: "lines that start just below a one-line anchor" },
    { anchor: TWO_LINE_ANCHOR, ranges: [{ start: 5, end: 6 }], where: "lines that start just below a two-line anchor" },
    {
      anchor: TWO_LINE_ANCHOR,
      ranges: [
        { start: 1, end: 2 },
        { start: 5, end: 5 },
      ],
      where: "lines on both sides of a two-line anchor",
    },
  ])("accepts a changed critical campaign file without mutants when it adds only $where", ({ anchor, ranges }) => {
    const res = validateOmittedAnchoredFile({ anchors: [anchor], selection: { "src/guard.ts": ranges } });
    expect(res).toMatchObject({ ok: true, measurement: { files: ["src/guard.ts", "src/peer.ts"], totalMutants: 0 } });
  });

  it.each([
    { anchor: ONE_LINE_ANCHOR, ranges: [{ start: 3, end: 3 }], where: "the anchored line" },
    { anchor: ONE_LINE_ANCHOR, ranges: [{ start: 1, end: 3 }], where: "lines that end on the anchored line" },
    { anchor: ONE_LINE_ANCHOR, ranges: [{ start: 3, end: 6 }], where: "lines that start on the anchored line" },
    { anchor: TWO_LINE_ANCHOR, ranges: [{ start: 3, end: 3 }], where: "the first line of a two-line anchor" },
    { anchor: TWO_LINE_ANCHOR, ranges: [{ start: 4, end: 4 }], where: "the last line of a two-line anchor" },
    {
      anchor: ONE_LINE_ANCHOR,
      ranges: [
        { start: 1, end: 1 },
        { start: 3, end: 3 },
      ],
      where: "an import line and the anchored line",
    },
  ])("refuses a changed critical campaign file without mutants when it adds $where", ({ anchor, ranges }) => {
    const res = validateOmittedAnchoredFile({ anchors: [anchor], selection: { "src/guard.ts": ranges } });
    expect(res).toEqual({
      ok: false,
      kind: "policy-refusal",
      reason: "G6: critical campaign file src/guard.ts produced zero mutants; a spec-kind PR must redeclare it",
    });
  });

  it.each([
    {
      state: "is gone",
      anchor: ONE_LINE_ANCHOR,
      source: anchoredSource.replace(ONE_LINE_ANCHOR, "if (!flag) return false;"),
    },
    {
      state: "occurs twice",
      anchor: ONE_LINE_ANCHOR,
      source: `${anchoredSource}export const copy = "${ONE_LINE_ANCHOR}";\n`,
    },
    {
      state: "lost one of its lines to a deletion",
      anchor: TWO_LINE_ANCHOR,
      source: anchoredSource.replace("  return false;\n", ""),
    },
  ])("refuses a changed critical campaign file without mutants when its anchor $state", ({ anchor, source }) => {
    const res = validateOmittedAnchoredFile({
      anchors: [anchor],
      selection: { "src/guard.ts": [{ start: 1, end: 1 }] },
      source,
    });
    expect(res).toEqual({
      ok: false,
      kind: "policy-refusal",
      reason: "G6: campaign anchor missing/ambiguous in src/guard.ts",
    });
  });

  it("accepts a whole file without mutants when no critical campaign is declared", () => {
    expect(validateOmittedAnchoredFile({})).toMatchObject({ ok: true, measurement: { totalMutants: 0 } });
  });

  it("refuses a changed critical campaign file without mutants when it adds a line of only one of its two anchors", () => {
    const res = validateOmittedAnchoredFile({
      anchors: [ONE_LINE_ANCHOR, "export { log };"],
      selection: { "src/guard.ts": [{ start: 3, end: 3 }] },
    });
    expect(res).toMatchObject({ ok: false, kind: "policy-refusal" });
  });

  it("refuses a whole-file critical campaign file without mutants when only another file is measured by changed lines", () => {
    const res = validateOmittedAnchoredFile({
      anchors: [ONE_LINE_ANCHOR],
      selection: { "src/peer.ts": [{ start: 1, end: 1 }] },
    });
    expect(res).toMatchObject({ ok: false, kind: "policy-refusal" });
  });

  const flagLocation = { start: { line: 3, column: 7 }, end: { line: 3, column: 11 } };
  const trueLocation = { start: { line: 3, column: 20 }, end: { line: 3, column: 24 } };
  const killedMutant = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    mutatorName: "ConditionalExpression",
    replacement: "false",
    location: flagLocation,
    status: "Killed",
    killedBy: ["t1"],
    testsCompleted: 1,
    ...over,
  });
  const flagFault = {
    replaced: "flag",
    mutatorName: "ConditionalExpression",
    replacement: "false",
    case: "a cleared flag is refused",
  };
  const trueFault = {
    replaced: "true",
    mutatorName: "BooleanLiteral",
    replacement: "false",
    case: "a raised flag is accepted",
  };

  const validateDeclaredFaults = (options: {
    groups: { id: string; faults: Record<string, string>[] }[];
    mutants: Record<string, unknown>[];
    selector?: string;
  }) => {
    const selectors = [options.selector ?? "src/guard.ts"];
    return validateStrykerReport({
      report: {
        schemaVersion: "1.0",
        framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
        projectRoot: "/repo",
        thresholds: { high: 80, low: 60, break: null },
        config: {
          inPlace: true,
          force: true,
          incremental: false,
          dryRunOnly: false,
          testRunner: "vitest",
          mutate: selectors,
          mutator: { excludedMutations: ["BooleanLiteral"] },
        },
        testFiles: { "test/guard.test.ts": { tests: [{ id: "t1", name: flagFault.case }] } },
        files: { "src/guard.ts": { language: "typescript", source: anchoredSource, mutants: options.mutants } },
      },
      projectRoot: "/repo",
      expectedFiles: ["src/guard.ts"],
      originals: new Map([["src/guard.ts", anchoredSource]]),
      expectedSelectors: selectors,
      pins: { stryker: "10.1.1", typescript: "5.9.3" },
      excludedMutations: ["BooleanLiteral"],
      campaign: validateCriticalCampaign({
        version: 1,
        root: "src",
        groups: options.groups.map((group) => ({
          id: group.id,
          case: "test/guard.test.ts",
          name: group.id,
          platform: "all",
          spans: [{ module: "guard.ts", anchor: ONE_LINE_ANCHOR, faults: group.faults }],
        })),
      }),
    });
  };

  it.each([
    { mutants: [], state: "holds no mutant" },
    { mutants: [killedMutant("m1", { mutatorName: "LogicalOperator" })], state: "holds only another mutator's mutant" },
    { mutants: [killedMutant("m1", { replacement: "true" })], state: "holds only another replacement" },
    { mutants: [killedMutant("m1", { location: trueLocation })], state: "holds the mutant only at other text" },
  ])("refuses a declared fault by name when the wholly measured file $state", ({ mutants }) => {
    const res = validateDeclaredFaults({ groups: [{ id: "guard-group", faults: [flagFault] }], mutants });
    expect(res).toEqual({
      ok: false,
      kind: "policy-refusal",
      reason:
        'G6: campaign group guard-group declares a fault that matches no mutant in src/guard.ts: ConditionalExpression of "flag" to "false"',
    });
  });

  it("refuses the one declared fault that only an excluded mutator would generate when its neighbour matches", () => {
    const res = validateDeclaredFaults({
      groups: [{ id: "guard-group", faults: [flagFault, trueFault] }],
      mutants: [
        killedMutant("m1"),
        {
          id: "m2",
          mutatorName: "BooleanLiteral",
          replacement: "false",
          location: trueLocation,
          status: "Ignored",
          statusReason: 'Ignored because of excluded mutation "BooleanLiteral"',
        },
      ],
    });
    expect(res).toEqual({
      ok: false,
      kind: "policy-refusal",
      reason:
        'G6: campaign group guard-group declares a fault that matches no mutant in src/guard.ts: BooleanLiteral of "true" to "false"',
    });
  });

  it("refuses a fault that a second group declares again when the first group already owns its mutant", () => {
    const res = validateDeclaredFaults({
      groups: [
        { id: "guard-group", faults: [flagFault] },
        { id: "shadowed-group", faults: [flagFault] },
      ],
      mutants: [killedMutant("m1")],
    });
    expect(res).toMatchObject({ ok: false, kind: "policy-refusal" });
    expect(res).toHaveProperty("reason", expect.stringContaining("campaign group shadowed-group declares a fault"));
  });

  it("accepts a wholly measured file when every declared fault matches a mutant", () => {
    const res = validateDeclaredFaults({
      groups: [{ id: "guard-group", faults: [flagFault] }],
      mutants: [killedMutant("m1")],
    });
    expect(res).toMatchObject({ ok: true, measurement: { totalMutants: 1 } });
  });

  it("accepts a declared fault without a mutant when only some lines of the file were measured", () => {
    const res = validateDeclaredFaults({
      groups: [{ id: "guard-group", faults: [flagFault] }],
      mutants: [],
      selector: "src/guard.ts:1-1",
    });
    expect(res).toMatchObject({ ok: true, measurement: { totalMutants: 0 } });
  });
});
