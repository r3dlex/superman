// Critical case: hbm-artifact-identity-and-receipt-safety (Deno twin).
// Decision: raw-gates.ts, the tested merge's parents are the recorded base and head.
//
// A CI run binds the evaluated commit to the pull request's base and head
// through the commit's parent pair. Each case builds a fixture repository
// whose checkout is one candidate tested commit, runs the twin's raw-gates
// entry through the bridge with the pull-request event, and reads the receipt.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { fixtureGit, ownedDirectory, runRawGates, writeIn } from "./bridge.ts";

const REFUSAL = "G9: tested merge is not the recorded base/head integration";

/**
 * The approved base, a ticket head, an independently advanced base (origin/main)
 * and a side commit off the approved base. `tested` builds the commit the CI
 * checkout is at and returns it.
 */
function ciRun(
  tested: (repo: { git: (...args: string[]) => string; head: string; base: string }) => string,
  eventMerge?: (repo: { git: (...args: string[]) => string; head: string; base: string }) => string,
) {
  const owned = ownedDirectory("hbm");
  const root = join(owned, "fixture");
  const git = fixtureGit(root);
  writeIn(root, ".gitignore", "node_modules\n");
  writeIn(root, "package.json", `${JSON.stringify({ name: "hbm-fixture", type: "module" })}\n`);
  writeIn(
    root,
    ".superman/ci/bootstrap.json",
    `${JSON.stringify({
      version: 1,
      tools: { node: "26" },
      stages: {
        "pre-pr": { feedback: "partial", scope: "staged", gates: ["G4"] },
        ci: { feedback: "partial", scope: "staged", gates: ["G4"] },
      },
    })}\n`,
  );
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git("commit", "--quiet", "-m", "approved base");
  git("branch", "side");
  git("switch", "--quiet", "-c", "ticket/demo-01");
  writeIn(root, "README.md", "proposed documentation\n");
  git("add", "--all");
  git("commit", "--quiet", "-m", "candidate");
  const head = git("rev-parse", "HEAD");
  git("switch", "--quiet", "side");
  writeIn(root, "side.md", "a commit that is neither the base nor the head\n");
  git("add", "--all");
  git("commit", "--quiet", "-m", "side");
  git("switch", "--quiet", "main");
  writeIn(root, "base.md", "independently advanced base\n");
  git("add", "--all");
  git("commit", "--quiet", "-m", "advanced base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  const evaluated = tested({ git, head, base });
  const eventMergeSha = eventMerge?.({ git, head, base }) ?? evaluated;
  git("switch", "--quiet", "--detach", evaluated);
  const eventPath = join(owned, "event.json");
  writeFileSync(
    eventPath,
    `${JSON.stringify({
      pull_request: {
        head: { sha: head, ref: "ticket/demo-01" },
        base: { sha: base },
        merge_commit_sha: eventMergeSha,
      },
    })}\n`,
  );
  const run = runRawGates({ root }, ["--gate", "G4"], {
    GIT_CEILING_DIRECTORIES: owned,
    HEAD_REF: "ticket/demo-01",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_SHA: evaluated,
  });
  return {
    ...run,
    evaluated,
    eventMergeSha,
    refused: String(run.receipt?.error ?? "").includes(REFUSAL),
    tested: run.receipt?.testedMergeSha ?? null,
  };
}

/** A merge commit on a detached checkout of `first`, with `others` as its further parents. */
function mergeOf(git: (...args: string[]) => string, first: string, ...others: string[]): string {
  git("switch", "--quiet", "--detach", first);
  git("merge", "--quiet", "--no-ff", "-m", "tested integration", ...others);
  return git("rev-parse", "HEAD");
}

test("a CI run over the head alone is refused as an untested merge", () => {
  const run = ciRun(({ head }) => head);
  expect(run.receipt?.evaluatedSha, run.output).toBe(run.evaluated);
  // The intended rejection assertion: the refusal and the absent tested-merge binding together.
  expect({ refused: run.refused, tested: run.tested }).toEqual({ refused: true, tested: null });
});

test("a CI run over the merge of the recorded head into the recorded base is bound", () => {
  const run = ciRun(({ git, base, head }) => mergeOf(git, base, head));
  expect({ refused: run.refused, error: run.receipt?.error ?? null, tested: run.tested }).toEqual({
    refused: false,
    error: null,
    tested: run.evaluated,
  });
});

test("a stale event merge pointer from an earlier base is recorded, not refused", () => {
  const run = ciRun(
    ({ git, base, head }) => mergeOf(git, base, head),
    ({ git, head }) => mergeOf(git, "side", head),
  );
  expect({ refused: run.refused, tested: run.tested }).toEqual({ refused: false, tested: run.evaluated });
  expect(run.receipt?.eventMergeSha).toBe(run.eventMergeSha);
});

test("a CI run over a merge with a third parent is refused", () => {
  const run = ciRun(({ git, base, head }) => mergeOf(git, base, head, "side"));
  expect({ refused: run.refused, tested: run.tested }).toEqual({ refused: true, tested: null });
});

test("a CI run over a merge whose first parent is not the recorded base is refused", () => {
  const run = ciRun(({ git, head }) => mergeOf(git, "side", head));
  expect({ refused: run.refused, tested: run.tested }).toEqual({ refused: true, tested: null });
});

test("a CI run over a merge whose second parent is not the recorded head is refused", () => {
  const run = ciRun(({ git, base }) => mergeOf(git, base, "side"));
  expect({ refused: run.refused, tested: run.tested }).toEqual({ refused: true, tested: null });
});
