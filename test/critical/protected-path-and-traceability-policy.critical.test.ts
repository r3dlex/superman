import { expect, test, vi } from "vitest";
import { criticalRepo, TICKET_13 } from "../support/criticalRepo.ts";
import { commitChange, type GateRun, runGate } from "../support/gateRepo.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

function runTicketChange(files: Record<string, string>): Promise<GateRun> {
  const repo = criticalRepo({ ...TICKET_13, ".superman/policy.md": "approved\n" });
  commitChange(repo.cwd, files);
  return runGate(repo, ["pre-pr", "--gate", "G4"]);
}

test("a ticket PR that changes a protected path is refused", async () => {
  const refused = await runTicketChange({
    ".superman/policy.md": "loosened\n",
    "src/feature.ts": "export const feature = 1;\n",
  });

  expect(refused.code).toBe(1);
  expect(refused.receipt.results).toEqual([
    expect.objectContaining({
      gate: "G4",
      status: "fail",
      reason: expect.stringContaining(".superman/policy.md"),
    }),
  ]);
});

test("a ticket PR that changes only product files passes the path policy", async () => {
  const passed = await runTicketChange({ "src/feature.ts": "export const feature = 1;\n" });

  expect(passed.code, passed.stderr).toBe(0);
  expect(passed.receipt.results).toEqual([expect.objectContaining({ gate: "G4", status: "pass" })]);
});
