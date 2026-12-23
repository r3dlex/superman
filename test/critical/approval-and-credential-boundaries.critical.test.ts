import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { BOOTSTRAP_POLICY, criticalRepo, stagePolicy, TESTED_PRODUCT } from "../support/criticalRepo.ts";
import { runGate, VITEST_PASS } from "../support/gateRepo.ts";

const CREDENTIALS = [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GIT_CREDENTIAL_FIXTURE",
  "RUNNER_TOKEN_FIXTURE",
  "SUPERMAN_APP_PRIVATE_KEY",
  "HEAD_SHA",
  "BASE_SHA",
  "HEAD_REF",
  "BASE_REF",
];
const ORDINARY = ["CALLER_SETTING", "SUPERMAN_NODE_BIN"];

const PNPM_WHOSE_TEST_RUN_NAMES_ITS_ENVIRONMENT = [
  "#!/bin/sh",
  'case " $* " in *" vitest "*) ;; *) exit 0 ;; esac',
  `for name in ${[...CREDENTIALS, ...ORDINARY].join(" ")}; do`,
  '  if printenv "$name" >/dev/null; then echo "$name"; fi',
  'done > "$(dirname "$0")/seen.txt"',
  `printf '%s\\n' '${VITEST_PASS}'`,
  "",
].join("\n");

async function variablesSeenByTheTestRun(names: readonly string[]): Promise<string[]> {
  const repo = criticalRepo(
    { ...TESTED_PRODUCT, [BOOTSTRAP_POLICY]: stagePolicy(["G2"]) },
    { pnpm: PNPM_WHOSE_TEST_RUN_NAMES_ITS_ENVIRONMENT },
  );
  const callerEnvironment = Object.fromEntries(names.map((name) => [name, "caller-value"]));
  const run = await runGate(repo, ["pre-pr"], callerEnvironment);
  expect(run.code, run.stderr).toBe(0);
  return readFileSync(join(repo.cwd, "node_modules/.bin/seen.txt"), "utf8").split("\n").filter(Boolean);
}

test("no caller credential reaches the tests a gate runs", async () => {
  expect(await variablesSeenByTheTestRun(CREDENTIALS)).toEqual([]);
});

test("an ordinary caller variable and the declared Node path reach the tests a gate runs", async () => {
  expect(await variablesSeenByTheTestRun(ORDINARY)).toEqual(ORDINARY);
});
