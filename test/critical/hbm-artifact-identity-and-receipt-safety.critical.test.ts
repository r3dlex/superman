import { expect, test, vi } from "vitest";
import { gitIn } from "../support/affectedEnv.ts";
import { criticalRepo, runCiOnMerge, TICKET_13 } from "../support/criticalRepo.ts";
import { commitChange, type GateRun } from "../support/gateRepo.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

function pullRequest() {
  const repo = criticalRepo({ ...TICKET_13 });
  commitChange(repo.cwd, { "src/feature.ts": "export const feature = 1;\n" });
  const head = gitIn(repo.cwd, "rev-parse", "HEAD");
  const commitOf = (...parents: string[]): string => {
    const parentArgs = parents.flatMap((parent) => ["-p", parent]);
    return gitIn(repo.cwd, "commit-tree", `${head}^{tree}`, ...parentArgs, "-m", "fixture");
  };
  const runMergeOf = (...parents: string[]): Promise<GateRun> =>
    runCiOnMerge(repo, { head, merge: commitOf(...parents) }, ["--gate", "G4"]);
  return { base: repo.baseSha, head, unrelated: commitOf(repo.baseSha), runMergeOf };
}

test("a tested merge whose parents are not the recorded base and head is refused", async () => {
  const { base, head, unrelated, runMergeOf } = pullRequest();

  const refused = [
    await runMergeOf(head),
    await runMergeOf(head, base),
    await runMergeOf(base, unrelated),
    await runMergeOf(unrelated, head),
    await runMergeOf(base, head, unrelated),
  ];

  for (const run of refused) {
    expect(run.code).toBe(1);
    expect(run.receipt).toMatchObject({
      verdict: "fail",
      results: [
        {
          gate: "G9",
          status: "fail",
          reason: "G9: CI H/B/M tested merge is not the recorded base/head integration",
        },
      ],
    });
  }
});

test("a tested merge of the recorded base and head is the identity its receipt records", async () => {
  const { base, head, runMergeOf } = pullRequest();

  const accepted = await runMergeOf(base, head);

  expect(accepted.code, accepted.stderr).toBe(0);
  expect(accepted.receipt).toMatchObject({ baseSha: base, headSha: head });
  expect(accepted.receipt.testedMergeSha).toBe(accepted.receipt.evaluatedSha);
  expect([base, head]).not.toContain(accepted.receipt.testedMergeSha);
});
