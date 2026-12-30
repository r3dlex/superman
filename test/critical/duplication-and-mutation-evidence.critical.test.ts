import { expect, test, vi } from "vitest";
import { gitIn } from "../support/affectedEnv.ts";
import {
  BOOTSTRAP_POLICY,
  criticalRepo,
  runCiOnMerge,
  stagePolicy,
  TESTED_PRODUCT,
  TOOL_ASSETS,
  trivyAssets,
} from "../support/criticalRepo.ts";
import { commitChange, type GateRepo, type GateRun, runGate } from "../support/gateRepo.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

type CloneFloors = { minTokens: number; minLines: number };

const EMPTY_CORPUS = { status: "n/a", reason: "no source files in declared duplication corpus" };

function floorPolicy(floors: CloneFloors): string {
  return stagePolicy(["G2", "G5"], {
    declarations: { G5: { "pre-pr": EMPTY_CORPUS, ci: EMPTY_CORPUS } },
    quality: { duplication: { corpus: "lib/**/*.ts", ...floors } },
  });
}

function repoWithFloors(approved: CloneFloors, declared: CloneFloors): GateRepo {
  const repo = criticalRepo({
    ...TESTED_PRODUCT,
    [BOOTSTRAP_POLICY]: floorPolicy(approved),
    [TOOL_ASSETS]: trivyAssets("accepted"),
  });
  commitChange(repo.cwd, { "docs/note.md": "note\n", [BOOTSTRAP_POLICY]: floorPolicy(declared) });
  return repo;
}

function runWithFloors(approved: CloneFloors, declared: CloneFloors): Promise<GateRun> {
  return runGate(repoWithFloors(approved, declared), ["pre-pr"]);
}

test("a clone floor that differs from the base commit is refused", async () => {
  const changes = [
    { minTokens: 49, minLines: 5 },
    { minTokens: 51, minLines: 5 },
    { minTokens: 50, minLines: 4 },
    { minTokens: 50, minLines: 6 },
  ];

  const refused = await Promise.all(changes.map((declared) => runWithFloors({ minTokens: 50, minLines: 5 }, declared)));

  for (const [index, { minTokens, minLines }] of changes.entries()) {
    expect(refused[index].code).toBe(1);
    expect(refused[index].receipt.results).toEqual([
      expect.objectContaining({ gate: "G2", status: "pass" }),
      expect.objectContaining({
        gate: "G5",
        status: "fail",
        kind: "policy-refusal",
        reason: `G5: the declared clone floors changed from 50 tokens, 5 lines to ${minTokens} tokens, ${minLines} lines`,
      }),
    ]);
  }
});

test("a repository that keeps its own approved clone floors is not refused", async () => {
  const kept = await runWithFloors({ minTokens: 60, minLines: 6 }, { minTokens: 60, minLines: 6 });

  expect(kept.code, kept.stderr).toBe(0);
  expect(kept.receipt.results).toEqual([
    expect.objectContaining({ gate: "G2", status: "pass" }),
    expect.objectContaining({ gate: "G5", status: "n/a" }),
  ]);
});

test("a changed clone floor forces the full selection and is refused by the whole ci stage", async () => {
  const repo = repoWithFloors({ minTokens: 50, minLines: 5 }, { minTokens: 40, minLines: 5 });
  const head = gitIn(repo.cwd, "rev-parse", "HEAD");
  const merge = gitIn(repo.cwd, "commit-tree", "HEAD^{tree}", "-p", repo.baseSha, "-p", head, "-m", "tested merge");

  const refused = await runCiOnMerge(repo, { head, merge }, ["--affected"]);

  expect(refused.code).toBe(1);
  expect(refused.receipt).toMatchObject({ kind: "gate.ci", verdict: "fail", satisfiesFullBar: false });
  expect(refused.receipt.affected).toMatchObject({
    mode: "full",
    forceFull: { triggers: expect.arrayContaining([expect.objectContaining({ file: BOOTSTRAP_POLICY })]) },
  });
  expect(refused.receipt.results).toContainEqual(
    expect.objectContaining({
      gate: "G5",
      status: "fail",
      kind: "policy-refusal",
      reason: "G5: the declared clone floors changed from 50 tokens, 5 lines to 40 tokens, 5 lines",
    }),
  );
});
