import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { sanitizeChildToolEnv } from "../../src/exec.ts";
import { affectedTestConfig } from "../support/affectedEnv.ts";
import { BOOTSTRAP_POLICY, criticalRepo, stagePolicy, TESTED_PRODUCT } from "../support/criticalRepo.ts";
import { runGate, VITEST_PASS } from "../support/gateRepo.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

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

function callerWith(names: readonly string[]): Record<string, string> {
  return Object.fromEntries(names.map((name) => [name, "caller-value"]));
}

function configDeclaring(env: readonly string[]): string {
  const { gates, ...config } = affectedTestConfig({ enabled: false });
  return JSON.stringify({ ...config, gates: { ...gates, comments: { enabled: false }, env } });
}

async function variablesSeenByTheTestRun(names: readonly string[], declared: readonly string[]): Promise<string[]> {
  const repo = criticalRepo(
    {
      ...TESTED_PRODUCT,
      [BOOTSTRAP_POLICY]: stagePolicy(["G2"]),
      "superman.config.json": configDeclaring(declared),
    },
    { pnpm: PNPM_WHOSE_TEST_RUN_NAMES_ITS_ENVIRONMENT },
  );
  const callerEnvironment = callerWith(names);
  const run = await runGate(repo, ["pre-pr"], callerEnvironment);
  expect(run.code, run.stderr).toBe(0);
  return readFileSync(join(repo.cwd, "node_modules/.bin/seen.txt"), "utf8").split("\n").filter(Boolean);
}

test("no caller credential reaches the tests a gate runs", async () => {
  const sanitized = sanitizeChildToolEnv(callerWith(CREDENTIALS));
  expect(CREDENTIALS.filter((name) => name in sanitized)).toEqual([]);
  expect(await variablesSeenByTheTestRun(CREDENTIALS, [])).toEqual([]);
});

test("an ordinary caller variable and the declared Node path reach the tests a gate runs", async () => {
  expect(await variablesSeenByTheTestRun(ORDINARY, ["CALLER_SETTING"])).toEqual(ORDINARY);
});
