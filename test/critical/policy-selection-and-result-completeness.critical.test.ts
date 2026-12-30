import { expect, test, vi } from "vitest";
import { BOOTSTRAP_POLICY, criticalRepo, stagePolicy, TESTED_PRODUCT } from "../support/criticalRepo.ts";
import { type GateRepo, runGate } from "../support/gateRepo.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

function stageRepo(tools: Record<string, string> = {}): GateRepo {
  return criticalRepo({ ...TESTED_PRODUCT, [BOOTSTRAP_POLICY]: stagePolicy(["G2"]) }, tools);
}

test("a run of a single gate reports partial feedback", async () => {
  const single = await runGate(stageRepo(), ["pre-pr", "--gate", "G2"]);

  expect(single.code, single.stderr).toBe(0);
  expect(single.receipt).toMatchObject({ verdict: "pass", feedback: "partial", satisfiesFullBar: false });
});

test("a stage that does not pass never satisfies the full bar", async () => {
  const failed = await runGate(stageRepo({ pnpm: "#!/bin/sh\nexit 1\n" }), ["pre-pr"]);

  expect(failed.code).toBe(1);
  expect(failed.receipt).toMatchObject({ verdict: "fail", feedback: "full", satisfiesFullBar: false });
});

test("a whole stage that passes reports full feedback and satisfies the full bar", async () => {
  const passed = await runGate(stageRepo(), ["pre-pr"]);

  expect(passed.code, passed.stderr).toBe(0);
  expect(passed.receipt).toMatchObject({ verdict: "pass", feedback: "full", satisfiesFullBar: true });
});
