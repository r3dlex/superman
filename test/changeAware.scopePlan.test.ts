import { describe, expect, test } from "vitest";
import { planGateScopes } from "../src/affected/gateScopes.ts";
import { evaluateChangeModel } from "../src/affected/model.ts";
import type { AffectedReceiptBlock, SafetyLedgerSummary } from "../src/affected/types.ts";
import { affectedConfig, memoryDiff } from "./support/changeModel.ts";

const FULL_TESTS = ["pnpm", "exec", "vitest", "run"];
const CRITICAL = ["node", "--test", "test/crit.mjs"];

const TREE = {
  "packages/a/x.ts": "export const x = 1;\n",
  "packages/b/y.ts": "export const y = 1;\n",
  "docs/notes.md": "# notes\n",
  ".superman/ci/bootstrap.json": `${JSON.stringify({
    quality: {
      mutation: { critical: [{ id: "crit", module: "src/a.ts", case: "test/crit.mjs", runner: "node-test" }] },
    },
  })}\n`,
};

async function modelFor(changed: string, safetyLedger?: SafetyLedgerSummary): Promise<AffectedReceiptBlock> {
  const config = affectedConfig({
    globs: [
      { match: "packages/a/**", target: "a-tests", test: ["pnpm", "exec", "vitest", "run", "packages/a"] },
      { match: "packages/b/**", target: "b-tests", test: ["pnpm", "exec", "vitest", "run", "packages/b"] },
    ],
  });
  const diff = memoryDiff([{ path: changed, status: "M" }], TREE);
  return evaluateChangeModel({ root: "/repo", config, diff, ...(safetyLedger ? { safetyLedger } : {}) });
}

function plan(model: AffectedReceiptBlock) {
  return planGateScopes(model, { fullTestArgv: FULL_TESTS, criticalArgvs: [CRITICAL] });
}

describe("per-gate scope plan (ticket 13)", () => {
  test("AC 9: a safety ledger that is not on forces uncached full tests and keeps every critical case", async () => {
    const trusted = plan(await modelFor("packages/a/x.ts"));
    expect(trusted.G2.tests).toMatchObject({ mode: "affected", cache: "eligible", targets: ["glob:a-tests"] });

    const expired = plan(
      await modelFor("packages/a/x.ts", { state: "missing", selectionMissRate: null, cacheQuarantines: [] }),
    );
    expect(expired.G2).toEqual({
      tests: {
        mode: "full",
        cache: "never",
        reason: "change model forced full selection: safety ledger state is missing; forcing uncached full run",
        argvs: [FULL_TESTS],
      },
      critical: {
        mode: "full",
        cache: "never",
        reason: "owner-governed critical cases run fresh outside affected selection",
        targets: ["crit"],
        argvs: [CRITICAL],
      },
    });

    const quarantined = plan(
      await modelFor("packages/a/x.ts", { state: "on", selectionMissRate: 0, cacheQuarantines: ["glob"] }),
    );
    expect(quarantined.G2.tests).toEqual({
      mode: "affected",
      cache: "never",
      reason: "conservatively selected test targets",
      targets: ["glob:a-tests"],
      argvs: [["pnpm", "exec", "vitest", "run", "packages/a"]],
    });
  });
});
