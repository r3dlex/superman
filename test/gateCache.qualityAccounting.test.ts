import { describe, expect, test } from "vitest";
import { evaluateQualityAccounting } from "../src/mergeReady/qualityAccounting.ts";
import type { NativePlatformId, PairedJobReceipt } from "../src/mergeReady/types.ts";

const BASE_GATES = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];
const LEGS = new Map<string, NativePlatformId>([["ci-x64", "linux-x64"]]);
const ABSENT_COVERAGE = { status: "absent" as const };
const ACTIONS_CACHED = {
  key: `sha256-${"a".repeat(64)}`,
  tier: "actions",
  producerSha: "1".repeat(40),
};

function makeBootstrap(gates: string[] = BASE_GATES): Record<string, unknown> {
  return {
    stages: {
      "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G2", "G3", "G4", "G5", "G9", "G10"] },
      "pre-pr": { feedback: "full", scope: "full", gates },
      ci: { feedback: "full", scope: "full", gates },
      nightly: { feedback: "full", scope: "full", gates },
    },
    declarations: [],
  };
}

function makePaired(results: Record<string, unknown>[]): PairedJobReceipt[] {
  return [
    {
      workflow: ".github/workflows/ci.yml",
      check: { workflow: ".github/workflows/ci.yml", job: "ci-x64", app: "github-actions" },
      run: { id: 1, path: ".github/workflows/ci.yml", head_branch: "ticket/demo-01", run_number: 1, run_attempt: 1 },
      job: {
        id: 1,
        name: "ci-x64",
        conclusion: "success",
        started_at: "2026-12-13T10:00:00Z",
        completed_at: "2026-12-13T10:01:00Z",
      },
      artifact: "superman-receipt-1-1",
      receipt: {
        feedback: "full",
        satisfiesFullBar: true,
        verdict: "pass",
        results,
      },
    },
  ];
}

function passingBaseResults(): Record<string, unknown>[] {
  return BASE_GATES.map((gate) => ({ gate, status: "pass" }));
}

describe("merge-ready quality accounting for G2 target sub-results", () => {
  test("accepts cached CI receipt with G13, G2-typecheck, G2-test, and multiple fresh G2-critical target sub-results", () => {
    const reasons = evaluateQualityAccounting({
      bootstrap: makeBootstrap([...BASE_GATES, "G13"]),
      coveragePolicy: ABSENT_COVERAGE,
      paired: makePaired([
        ...passingBaseResults(),
        { gate: "G13", status: "pass" },
        { gate: "G2-typecheck", target: "repo:typecheck:0", status: "pass", cached: ACTIONS_CACHED },
        { gate: "G2-typecheck", target: "repo:typecheck:1", status: "pass" },
        { gate: "G2-typecheck", target: "packages/app", status: "pass", cached: ACTIONS_CACHED },
        { gate: "G2-test", target: "packages/app", status: "pass", cached: ACTIONS_CACHED },
        { gate: "G2-critical", target: "test/crit-a.test.ts", status: "pass" },
        { gate: "G2-critical", target: "test/crit-b.test.ts", status: "pass" },
      ]),
      legPlatforms: LEGS,
    });
    expect(reasons).toEqual([]);
  });

  test.each([
    { gate: "G2-typecheck", target: undefined },
    { gate: "G2-test", target: "   " },
    { gate: "G2-critical", target: "" },
  ])("rejects $gate target sub-result when target is missing or blank", ({ gate, target }) => {
    const entry: Record<string, unknown> = { gate, status: "pass" };
    if (target !== undefined) entry.target = target;
    const reasons = evaluateQualityAccounting({
      bootstrap: makeBootstrap(),
      coveragePolicy: ABSENT_COVERAGE,
      paired: makePaired([...passingBaseResults(), entry]),
      legPlatforms: LEGS,
    });
    expect(reasons).toContain(`execution identity: job ci-x64: ${gate} sub-result missing target`);
  });

  test.each([
    { gate: "G2-typecheck", target: "repo:typecheck" },
    { gate: "G2-test", target: "repo:test" },
    { gate: "G2-critical", target: "test/crit-a.test.ts" },
  ])("rejects duplicate ($gate, $target) sub-result pair within the same leg receipt", ({ gate, target }) => {
    const reasons = evaluateQualityAccounting({
      bootstrap: makeBootstrap(),
      coveragePolicy: ABSENT_COVERAGE,
      paired: makePaired([...passingBaseResults(), { gate, target, status: "pass" }, { gate, target, status: "pass" }]),
      legPlatforms: LEGS,
    });
    expect(reasons).toContain(`execution identity: job ci-x64: duplicate ${gate} target sub-result: ${target}`);
  });

  test("rejects failing G2-test target sub-result even when aggregate G2 passes", () => {
    const reasons = evaluateQualityAccounting({
      bootstrap: makeBootstrap(),
      coveragePolicy: ABSENT_COVERAGE,
      paired: makePaired([
        ...passingBaseResults(),
        { gate: "G2-test", target: "repo:test", status: "fail", reason: "test failed" },
      ]),
      legPlatforms: LEGS,
    });
    expect(reasons).toContain("execution identity: job ci-x64: test failed");
  });

  test("rejects undeclared n/a G2-typecheck target sub-result even when aggregate G2 passes", () => {
    const reasons = evaluateQualityAccounting({
      bootstrap: makeBootstrap(),
      coveragePolicy: ABSENT_COVERAGE,
      paired: makePaired([
        ...passingBaseResults(),
        { gate: "G2-typecheck", target: "repo:typecheck", status: "n/a", reason: "skipped" },
      ]),
      legPlatforms: LEGS,
    });
    expect(reasons).toContain("execution identity: job ci-x64: G2-typecheck: undeclared n/a for ci/linux-x64");
  });

  test("rejects G2-critical target sub-result carrying cached pass reuse metadata", () => {
    const reasons = evaluateQualityAccounting({
      bootstrap: makeBootstrap(),
      coveragePolicy: ABSENT_COVERAGE,
      paired: makePaired([
        ...passingBaseResults(),
        { gate: "G2-critical", target: "test/crit-a.test.ts", status: "pass", cached: ACTIONS_CACHED },
      ]),
      legPlatforms: LEGS,
    });
    expect(reasons).toContain("execution identity: job ci-x64: G2-critical sub-result cannot reuse a cached pass");
  });

  test("still rejects missing aggregate G2 stage result when only G2 target sub-results pass", () => {
    const withoutG2 = passingBaseResults().filter((entry) => entry.gate !== "G2");
    const reasons = evaluateQualityAccounting({
      bootstrap: makeBootstrap(),
      coveragePolicy: ABSENT_COVERAGE,
      paired: makePaired([
        ...withoutG2,
        { gate: "G2-typecheck", target: "repo:typecheck", status: "pass" },
        { gate: "G2-test", target: "repo:test", status: "pass" },
      ]),
      legPlatforms: LEGS,
    });
    expect(reasons.some((r) => r.includes("missing required gate result: G2"))).toBe(true);
  });

  test("rejects invalid blank gate result entry alongside valid G2 target sub-results", () => {
    const reasons = evaluateQualityAccounting({
      bootstrap: makeBootstrap(),
      coveragePolicy: ABSENT_COVERAGE,
      paired: makePaired([
        ...passingBaseResults(),
        { gate: "", status: "pass" },
        { gate: "G2-typecheck", target: "repo:typecheck", status: "pass" },
      ]),
      legPlatforms: LEGS,
    });
    expect(reasons).toContain("execution identity: job ci-x64 has invalid gate result entry");
  });
});
