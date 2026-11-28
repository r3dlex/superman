// Critical case: duplication-and-mutation-evidence (Deno twin).
// Decision: quality.ts, the reviewed clone floors (50 tokens, 5 lines) never move.
//
// Each case runs the twin's raw-gates G5 through the bridge over a fixture
// whose approved base declares the duplication policy, and reads the gate's
// decision from the receipt and the output.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { fixtureContext } from "../../ci/critical/fixture-context.ts";
import { fixture } from "../../ci/raw-fixture.ts";
import { runRawGates } from "./bridge.ts";

const REFUSAL = "G5: the declared clone floors changed";

/** Run G5 over a ticket whose approved base declares these clone floors. */
function g5WithFloors(minTokens: number, minLines: number) {
  const repo = fixture(fixtureContext(), "ticket/demo-01");
  const policy = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8")) as Record<
    string,
    unknown
  >;
  policy.quality = { duplication: { corpus: "src/**/*.ts", minTokens, minLines } };
  repo.write(".superman/ci/bootstrap.json", JSON.stringify(policy));
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.commit();
  const run = runRawGates(repo, ["--gate", "G5"], { HEAD_REF: "ticket/demo-01" });
  const results = (run.receipt?.results ?? []) as Array<{ gate?: string; status?: string; kind?: string }>;
  return { ...run, result: results[0], refused: run.output.includes(REFUSAL) };
}

test("a lowered token floor is refused", () => {
  const run = g5WithFloors(20, 5);
  expect(run.result?.gate, run.output).toBe("G5");
  // The intended rejection assertion: the refusal's kind and its diagnostic together.
  expect({ kind: run.result?.kind, refused: run.refused }).toEqual({ kind: "policy-refusal", refused: true });
});

test("a lowered line floor is refused", () => {
  const run = g5WithFloors(50, 3);
  expect({ kind: run.result?.kind, refused: run.refused }).toEqual({ kind: "policy-refusal", refused: true });
});

test("the reviewed clone floors are accepted and the gate moves on", () => {
  const run = g5WithFloors(50, 5);
  expect({
    refused: run.refused,
    next: run.output.includes("G5: reviewed superman.ratchet.json is missing"),
  }).toEqual({ refused: false, next: true });
});
