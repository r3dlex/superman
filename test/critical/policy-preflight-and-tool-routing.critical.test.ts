import { expect, test, vi } from "vitest";
import {
  BOOTSTRAP_POLICY,
  criticalRepo,
  stagePolicy,
  TESTED_PRODUCT,
  TOOL_ASSETS,
  trivyAssets,
} from "../support/criticalRepo.ts";
import { type GateRun, runGate } from "../support/gateRepo.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

function runStage(policy: string, assets: string): Promise<GateRun> {
  const repo = criticalRepo({ ...TESTED_PRODUCT, [BOOTSTRAP_POLICY]: policy, [TOOL_ASSETS]: assets });
  return runGate(repo, ["pre-pr"]);
}

function gateTools(run: GateRun): string[] {
  return run.recorded.filter((argv) => argv.startsWith("pnpm exec"));
}

test("an invalid bootstrap policy refuses the stage before any gate runs", async () => {
  const refused = await runStage("{", trivyAssets("accepted"));

  expect(refused.code).toBe(1);
  expect(refused.receipt.results).toEqual([
    expect.objectContaining({ gate: "pre-pr", status: "fail", kind: "policy-refusal" }),
  ]);
  expect(gateTools(refused)).toEqual([]);
});

test("an unverified tool asset refuses the stage before any gate runs", async () => {
  const refused = await runStage(stagePolicy(["G2"]), trivyAssets("candidate"));

  expect(refused.code).toBe(1);
  expect(refused.receipt.results).toEqual([
    expect.objectContaining({
      gate: "G1",
      status: "fail",
      kind: "policy-refusal",
      reason: expect.stringMatching(/^GC05: .*candidate/u),
    }),
  ]);
  expect(gateTools(refused)).toEqual([]);
});

test("a valid policy and verified tool assets let the stage run its gates", async () => {
  const passed = await runStage(stagePolicy(["G2"]), trivyAssets("accepted"));

  expect(passed.code, passed.stderr).toBe(0);
  expect(passed.receipt.results).toEqual([expect.objectContaining({ gate: "G2", status: "pass" })]);
  expect(gateTools(passed)).not.toEqual([]);
});
