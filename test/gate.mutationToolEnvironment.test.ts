import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import type { ExecHost } from "../src/exec.ts";
import { createCargoMutantsAdapter } from "../src/gates/cargoMutantsEngine.ts";
import { createMuexAdapter } from "../src/gates/muexEngine.ts";
import type { EngineRunSpec, MutationEngineAdapter } from "../src/gates/mutationEngine.ts";
import { executeStageG6 } from "../src/gates/stageMutation.ts";
import { type Call, type Row, responderHost } from "./support/execHost.ts";
import { VITEST_PASS } from "./support/gateRepo.ts";

vi.setConfig({ testTimeout: 1_320_000, hookTimeout: 1_320_000 });

const CALLER = {
  PATH: "/caller/bin",
  HOME: "/home/dev",
  NODE_OPTIONS: "--made-up-flag",
  MIX_ENV: "made-up-environment",
  DECLARED_SETTING: "declared value",
  CALLER_SETTING: "made-up",
  GIT_INDEX_FILE: "/elsewhere/index",
};
const DECLARED = ["NODE_OPTIONS", "MIX_ENV", "DECLARED_SETTING"];
const TWO_LEFT_OUT =
  "\n2 variable(s) of the caller were not passed on; declare a needed name in gates.env of superman.config.json";
const SOURCE = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
const SHA = "b".repeat(40);

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folderWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "superman-mutation-environment-"));
  dirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

async function runG6(host: ExecHost) {
  const root = folderWith({
    "src/a.ts": SOURCE,
    "stryker.config.json": JSON.stringify({
      testRunner: "vitest",
      incremental: false,
      mutator: { excludedMutations: ["StringLiteral"] },
    }),
  });
  const { result } = await executeStageG6({
    root,
    scanRoot: root,
    stage: "ci",
    leg: "linux-x64",
    branch: "ticket/demo-01",
    baseSha: "a".repeat(40),
    headSha: SHA,
    testedMergeSha: SHA,
    evaluatedSha: SHA,
    baseFiles: ["src/a.ts"],
    candidateFiles: ["src/a.ts"],
    changedFiles: ["src/a.ts"],
    policyInputs: ["stryker.config.json"],
    tools: { stryker: "10.1.1" },
    mutationPolicy: {
      scope: ["src/**/*.ts"],
      pullRequestSelection: "changed-hunks",
      budget: 40,
      critical: [{ id: "c1", module: "src/a.ts", case: "test/a.test.ts", runner: "vitest" }],
    },
    gateDeclarations: [],
    host,
    env: CALLER,
    declaredEnv: DECLARED,
    now: () => new Date("2026-12-07T12:00:00.000Z"),
    readGitBlob: async () => undefined,
    readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
  });
  return result;
}

const isCriticalCase = ({ args }: Call) => args.includes("vitest");
const isDryRun = ({ args }: Call) => args.includes("--dryRunOnly");
const isMeasurement = ({ args }: Call) => args.includes("stryker") && !args.includes("--dryRunOnly");
const criticalCasePasses: Row = [isCriticalCase, { stdout: VITEST_PASS }];
const dryRunCounts: Row = [isDryRun, { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" }];

describe("G6 starts the critical cases and Stryker with the variables they need", () => {
  test("the declared names reach all three, and Stryker keeps superman's own NODE_OPTIONS", async () => {
    const { host, calls } = responderHost([criticalCasePasses, dryRunCounts]);
    await runG6(host);

    const stryker = expect.stringMatching(/^--import=file:.*\.mjs$/u);
    for (const [started, nodeOptions] of [
      [isCriticalCase, "--made-up-flag"],
      [isDryRun, stryker],
      [isMeasurement, stryker],
    ] as const) {
      const call = calls.find(started);
      expect(call?.env).toMatchObject({
        HOME: "/home/dev",
        DECLARED_SETTING: "declared value",
        MIX_ENV: "made-up-environment",
        NODE_OPTIONS: nodeOptions,
      });
      expect(call?.env).not.toHaveProperty("CALLER_SETTING");
      expect(call?.env).not.toHaveProperty("GIT_INDEX_FILE");
    }
  });

  test.each([
    ["critical case", [[isCriticalCase, { status: 1 }]]],
    ["dry run", [criticalCasePasses, [isDryRun, { status: 1, stderr: "broken" }]]],
    ["measurement", [criticalCasePasses, dryRunCounts, [isMeasurement, { status: 1, stderr: "broken" }]]],
  ] as [string, Row[]][])("a failed %s tells how many variables were left out", async (_title, table) => {
    const result = await runG6(responderHost(table).host);

    expect(result.status).toBe("fail");
    expect(result.reason?.slice(-TWO_LEFT_OUT.length)).toBe(TWO_LEFT_OUT);
  });
});

const RUN: EngineRunSpec = { id: "all", mode: "whole-files", files: ["lib/a.ex"] };

function startsOf(adapter: MutationEngineAdapter, host: ExecHost, cwd: string) {
  const command = { cwd, env: CALLER, declaredEnv: DECLARED, host, timeoutMs: 1_000 };
  const run = { ...command, run: RUN, argv: ["--made-up-argument"], outputPath: join(cwd, "report.json") };
  return {
    control: () => adapter.runControl(command),
    count: () => adapter.runPreRunCount(run),
    measurement: () => adapter.runMeasured(run),
  };
}

const SANITIZED_GIT = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_OPTIONAL_LOCKS: "0",
};

describe.each([
  ["muex", createMuexAdapter, "test", ["control", "count", "measurement"]],
  ["cargo-mutants", createCargoMutantsAdapter, "made-up-environment", ["count", "measurement"]],
] as const)("%s", (_engine, createAdapter, mixEnv, phases) => {
  test.each(phases)("the %s gets the declared names and tells after a failure what was left out", async (phase) => {
    const { host, calls } = responderHost([]);
    const outcome = await startsOf(createAdapter(), host, folderWith({}))[phase]();

    expect(calls).toHaveLength(1);
    expect(calls[0].env).toMatchObject({
      ...SANITIZED_GIT,
      HOME: "/home/dev",
      DECLARED_SETTING: "declared value",
      NODE_OPTIONS: "--made-up-flag",
      MIX_ENV: mixEnv,
    });
    expect(calls[0].env).not.toHaveProperty("CALLER_SETTING");
    expect(outcome).toMatchObject({ ok: false, reason: expect.stringContaining(TWO_LEFT_OUT) });
  });
});

test("the version probe of cargo-mutants gets no declared name", async () => {
  const { host, calls } = responderHost([]);
  await createCargoMutantsAdapter().readInstalledVersion({ cwd: "/repo", env: CALLER, host });

  expect(calls[0].env).toMatchObject({
    ...SANITIZED_GIT,
    HOME: "/home/dev",
    PATH: "/repo/node_modules/.bin:/caller/bin",
  });
  for (const name of [...DECLARED, "CALLER_SETTING"]) expect(calls[0].env).not.toHaveProperty(name);
});
