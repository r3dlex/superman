// Critical case: coverage-inventory-and-floor-safety (Deno twin).
// Decisions: coverage.ts, an unmodeled source file in the declared root is
// refused; a metric below its floor is a shortfall.
//
// Each case builds a small tree whose coverage policy declares a one-member
// Deno root and a process suite that runs it under actual Deno, runs the
// twin's own collector through the bridge in that tree, and reads its exit
// status, its output and its receipt.
import { readdirSync, readFileSync, symlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { childEnvironment, DENO_ROOT, fixtureGit, LAUNCH_FLAGS, ownedDirectory, runDeno, writeIn } from "./bridge.ts";

const SNAPSHOT = join(DENO_ROOT, "../..");

/**
 * A process test that runs the member under actual Deno, so the collector
 * measures it. It spawns through the snapshot's own owned-child seam, as the
 * twin's process suites do, under the operational launch flags.
 */
const SUITE = `import assert from "node:assert/strict";
import { test } from "node:test";
import { runOwned } from ${JSON.stringify(pathToFileURL(join(SNAPSHOT, ".superman/ci/replay.ts")).href)};
test("the member runs under Deno", () => {
  const member = new URL("../value.ts", import.meta.url).pathname;
  const run = runOwned(process.env.FIXTURE_DENO ?? "", ["run", ...${JSON.stringify(LAUNCH_FLAGS)}, member], {
    env: process.env,
    encoding: "utf8",
    shell: false,
    timeout: 60000,
  });
  assert.equal(run.status, 0, run.stderr);
});
`;

/** Collect over a tree whose member is `member`, at this floor, with these extra root files. */
function collect(member: string, minimum: number, extra: Record<string, string> = {}) {
  const owned = ownedDirectory("coverage");
  const root = join(owned, "tree");
  const git = fixtureGit(root);
  const policy = JSON.parse(readFileSync(join(SNAPSHOT, ".superman/ci/coverage.json"), "utf8")) as Record<
    string,
    unknown
  >;
  policy.minimum = { lines: minimum, statements: minimum, branches: minimum, functions: minimum };
  policy.exclude = [];
  policy.deno = {
    root: "lib",
    patterns: ["lib/**/*.ts"],
    members: ["lib/value.ts"],
    // The collector is the snapshot's own, named as the tree sees it.
    collector: relative(root, join(DENO_ROOT, "coverage.ts")),
    receipt: ".superman-ci/coverage-deno-*/coverage-receipt.json",
  };
  writeIn(root, ".superman/ci/coverage.json", JSON.stringify(policy));
  writeIn(root, ".superman/ci/bootstrap.json", readFileSync(join(SNAPSHOT, ".superman/ci/bootstrap.json"), "utf8"));
  writeIn(root, "package.json", readFileSync(join(SNAPSHOT, "package.json"), "utf8"));
  writeIn(root, ".gitignore", ".superman-ci/\nnode_modules\n");
  writeIn(root, "lib/value.ts", member);
  writeIn(root, "lib/tests/value.test.ts", SUITE);
  for (const [file, content] of Object.entries(extra)) writeIn(root, file, content);
  symlinkSync(join(SNAPSHOT, "node_modules"), join(root, "node_modules"), "dir");
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git("commit", "--quiet", "-m", "collector fixture");
  const run = runDeno(join(DENO_ROOT, "coverage.ts"), [], {
    cwd: root,
    env: childEnvironment(owned, {
      GIT_CEILING_DIRECTORIES: owned,
      FIXTURE_DENO: process.env.SUPERMAN_DENO_BIN ?? "",
    }),
  });
  let verdict: unknown = null;
  try {
    const directory = readdirSync(join(root, ".superman-ci")).find((name) => name.startsWith("coverage-deno-"));
    verdict = JSON.parse(
      readFileSync(join(root, ".superman-ci", directory ?? "", "coverage-receipt.json"), "utf8"),
    ).verdict;
  } catch {
    verdict = null;
  }
  return { ...run, verdict, shortfall: run.output.includes("Coverage below") };
}

const COVERED = "export const value = 1;\nconsole.log(value);\n";
const UNDER_COVERED = 'export function unused(): number {\n  return 1;\n}\nconsole.log("only the module body runs");\n';

test("an unmodeled source file in the Deno root is refused by name", () => {
  const run = collect(COVERED, 90, { "lib/extra.ts": "export const extra = 1;\n" });
  // The intended rejection assertion: the exit status and the named refusal together.
  expect({
    status: run.status,
    refused: run.output.includes("Coverage scope does not model source file: lib/extra.ts"),
  }).toEqual({ status: 1, refused: true });
});

test("a fully modeled, fully covered root at a 100% floor passes", () => {
  const run = collect(COVERED, 100);
  expect({ status: run.status, verdict: run.verdict, shortfall: run.shortfall }, run.output).toEqual({
    status: 0,
    verdict: "pass",
    shortfall: false,
  });
});

test("a root below its floor reports the shortfall", () => {
  const run = collect(UNDER_COVERED, 90);
  expect({ status: run.status, verdict: run.verdict, shortfall: run.shortfall }, run.output).toEqual({
    status: 1,
    verdict: "fail",
    shortfall: true,
  });
});
