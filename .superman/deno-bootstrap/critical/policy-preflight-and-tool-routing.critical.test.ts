// Critical case: policy-preflight-and-tool-routing (Deno twin).
// Decision: direct-gates.ts stagePolicy, partial feedback must be staged.
//
// A stage that claims a partial result while scanning the whole repository is
// refused before any gate runs. Each case runs the twin's raw-gates entry
// through the bridge over a fixture whose reviewed policy declares the stage,
// and reads the refusal from the receipt and the output.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { fixtureContext } from "../../ci/critical/fixture-context.ts";
import { fixture } from "../../ci/raw-fixture.ts";
import { runRawGates } from "./bridge.ts";

const ALL_GATES = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];
const REFUSAL = "partial feedback must be staged";

/** Run one declared stage over a fixture whose approved base declares `stages`. */
function runStage(stage: string, stages: Record<string, unknown>, branch = "spec/demo", candidate = {}) {
  const repo = fixture(fixtureContext(), branch);
  const policy = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8")) as Record<
    string,
    unknown
  >;
  policy.stages = stages;
  repo.write(".superman/ci/bootstrap.json", JSON.stringify(policy));
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const [file, content] of Object.entries(candidate as Record<string, string>)) repo.write(file, content);
  repo.commit();
  const run = runRawGates(repo, ["--stage", stage], { HEAD_REF: branch });
  return { ...run, kind: run.receipt?.errorKind ?? null, refused: run.output.includes(REFUSAL) };
}

test("a partial stage declared over the whole repository is refused", () => {
  const run = runStage("pre-commit", { "pre-commit": { feedback: "partial", scope: "full", gates: ["G4"] } });
  expect(run.receipt?.stage, run.output).toBe("pre-commit");
  // The intended rejection assertion: the refusal's kind and its diagnostic together.
  expect({ kind: run.kind, refused: run.refused }).toEqual({ kind: "skipped-required-work", refused: true });
});

test("a partial stage declared over the staged scope is accepted", () => {
  const run = runStage("pre-commit", { "pre-commit": { feedback: "partial", scope: "staged", gates: ["G4"] } });
  expect({ kind: run.kind, refused: run.refused, stage: run.receipt?.stage }).toEqual({
    kind: null,
    refused: false,
    stage: "pre-commit",
  });
});

test("a full stage declared over the whole repository is accepted", () => {
  // The candidate touches a protected path, so the policy preflight blocks every gate before any tool runs.
  const full = { feedback: "full", scope: "full", gates: ALL_GATES };
  const run = runStage("pre-pr", { "pre-pr": full, ci: full }, "ticket/demo-01", { "biome.json": "{}\n" });
  expect({ kind: run.kind, refused: run.refused, stage: run.receipt?.stage }).toEqual({
    kind: null,
    refused: false,
    stage: "pre-pr",
  });
});
