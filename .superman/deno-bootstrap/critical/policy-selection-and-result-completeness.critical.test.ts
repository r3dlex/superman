// Critical case: policy-selection-and-result-completeness (Deno twin).
// Decision: raw-gates.ts, whether a run satisfies the full bar.
//
// Only a complete full-stage evaluation without a gate selection may claim the
// full bar. Each case runs the twin's raw-gates entry through the bridge over
// a fixture repository whose reviewed policy declares the stages, and reads
// the receipt it wrote.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { fixtureContext } from "../../ci/critical/fixture-context.ts";
import { fixture } from "../../ci/raw-fixture.ts";
import { runRawGates } from "./bridge.ts";

const ALL_GATES = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];

/** A fixture whose approved base declares these stages, and whose candidate writes `candidate`. */
function staged(branch: string, stages: Record<string, unknown>, candidate: Record<string, string> = {}) {
  const repo = fixture(fixtureContext(), branch);
  const policy = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8")) as Record<
    string,
    unknown
  >;
  policy.stages = stages;
  repo.write(".superman/ci/bootstrap.json", JSON.stringify(policy));
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const [file, content] of Object.entries(candidate)) repo.write(file, content);
  repo.commit();
  return repo;
}

test("a partial stage run without a gate selection never claims the full bar", () => {
  const repo = staged("spec/demo", { "pre-commit": { feedback: "partial", scope: "staged", gates: ["G4"] } });
  const run = runRawGates(repo, ["--stage", "pre-commit"], { HEAD_REF: "spec/demo" });
  expect(run.receipt?.stage, run.output).toBe("pre-commit");
  // The intended rejection assertion: a partial run never claims the full bar.
  expect(run.receipt?.satisfiesFullBar).toBe(false);
});

test("a full stage run without a gate selection claims the full bar", () => {
  // The candidate touches a protected path, so the policy preflight blocks every gate before any tool runs;
  // the bar the run claims is decided before the preflight.
  const full = { feedback: "full", scope: "full", gates: ALL_GATES };
  const repo = staged("ticket/demo-01", { "pre-pr": full, ci: full }, { "biome.json": "{}\n" });
  const run = runRawGates(repo, ["--stage", "pre-pr"], { HEAD_REF: "ticket/demo-01" });
  expect(run.receipt?.stage, run.output).toBe("pre-pr");
  expect(run.receipt?.satisfiesFullBar).toBe(true);
});
