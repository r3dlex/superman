import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import * as execMod from "../src/exec.ts";
import { runG1Archgate, runG2TypecheckAndTests } from "../src/gates/directGates.ts";
import { runStageGate } from "../src/gates/gateRunner.ts";
import { validatePolicyInventories } from "../src/gates/inventories.ts";
import { executeFreshCriticalCases, validateStrykerReport } from "../src/gates/mutation.ts";
import { mutantIdentity, sourceShape } from "../src/gates/mutationScope.ts";
import { computeSourceDigest } from "../src/gates/qualityRecord.ts";
import { runRefactorReplay } from "../src/gates/replay.ts";
import * as stageMutationMod from "../src/gates/stageMutation.ts";
import { computeQualityInputsHash, executeStageG6, type StageMutationContext } from "../src/gates/stageMutation.ts";
import * as stageQualityMod from "../src/gates/stageQuality.ts";
import { evaluateFullStageQuality } from "../src/gates/stageQuality.ts";
import { runMergeReady } from "../src/merge-ready.ts";
import { createReceipt, type ReceiptInput, writeReceipt } from "../src/receipt.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv, runGitSync, type SyncGitOptions, spawnGitSync } from "./support/affectedEnv.ts";
import { readBiomeConfigForFixture } from "./support/biomeConfig.ts";
import { type Call, nodeHost, type Row, responderHost } from "./support/execHost.ts";
import { createDelayedExecutable, readRecordedPidDead } from "./support/git.ts";

vi.setConfig({ testTimeout: 16_260_000, hookTimeout: 16_260_000 });

const dirs: string[] = [];
const FIXED_NOW = () => new Date("2026-12-08T12:00:00.000Z");
const DEFAULT_STAGE_G2_TYPECHECK = { typecheckCommands: [["pnpm", "exec", "tsrs", "--noEmit"]] } as const;
const CLEARED_SUPERMAN_WORKFLOW_ENV = { SUPERMAN_WORKFLOW: undefined, SUPERMAN_JOB: undefined } as const;

afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeDir(prefix = "superman-ci-parity-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const PARITY_GIT_ENV = {
  PATH: process.env.PATH,
  GIT_AUTHOR_NAME: "tester",
  GIT_AUTHOR_EMAIL: "tester@example.com",
  GIT_COMMITTER_NAME: "tester",
  GIT_COMMITTER_EMAIL: "tester@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, ...args: string[]): string;
function git(cwd: string, options: SyncGitOptions, ...args: string[]): string;
function git(cwd: string, first: string | SyncGitOptions, ...rest: string[]): string {
  const options = typeof first === "string" ? {} : first;
  const args = typeof first === "string" ? [first, ...rest] : rest;
  return runGitSync(cwd, args, { ...options, env: options.env ?? PARITY_GIT_ENV }).trim();
}

function writeKilledStrykerReport(cwd: string, selectors: string[], source: string): void {
  writeFile(
    cwd,
    ".superman-ci/mutation.json",
    JSON.stringify({
      schemaVersion: "1.0",
      framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
      projectRoot: realpathSync(cwd),
      thresholds: { high: 80, low: 60, break: null },
      config: {
        inPlace: true,
        force: true,
        incremental: false,
        dryRunOnly: false,
        testRunner: "vitest",
        mutate: selectors,
        mutator: { excludedMutations: ["StringLiteral"] },
      },
      testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "adds" }] } },
      files: {
        "src/a.ts": {
          language: "typescript",
          source,
          mutants: [
            {
              id: "1",
              mutatorName: "ArithmeticOperator",
              replacement: "-",
              location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
              status: "Killed",
              killedBy: ["t1"],
              testsCompleted: 1,
            },
          ],
        },
      },
    }),
  );
}

function writeChangedLineStrykerReport(
  cwd: string,
  selectors: string[],
  srcA: string,
  addedLineMutant: "Killed" | "Survived",
): void {
  const wholeFile = selectors.includes("src/a.ts");
  const filesMap: Record<string, unknown> = {
    "src/a.ts": {
      language: "typescript",
      source: srcA,
      mutants: [
        ...(wholeFile
          ? [
              {
                id: "m-untouched",
                mutatorName: "ArithmeticOperator",
                replacement: "a - b",
                location: { start: { line: 2, column: 13 }, end: { line: 2, column: 18 } },
                status: "Killed",
                killedBy: ["t1"],
                testsCompleted: 1,
              },
            ]
          : []),
        {
          id: "m-added",
          mutatorName: "ArithmeticOperator",
          replacement: "x / 2",
          location: { start: { line: 3, column: 10 }, end: { line: 3, column: 15 } },
          status: addedLineMutant,
          ...(addedLineMutant === "Killed" ? { killedBy: ["t1"] } : {}),
          testsCompleted: 1,
        },
      ],
    },
  };
  writeFile(
    cwd,
    ".superman-ci/mutation.json",
    JSON.stringify({
      schemaVersion: "1.0",
      framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "7.1.0-beta" } },
      projectRoot: realpathSync(cwd),
      thresholds: { high: 80, low: 60, break: null },
      config: {
        inPlace: true,
        force: true,
        incremental: false,
        dryRunOnly: false,
        testRunner: "vitest",
        mutate: selectors,
        mutator: { excludedMutations: ["StringLiteral"] },
      },
      testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "works" }] } },
      files: filesMap,
    }),
  );
}

describe("CI, nightly, and g6-slow stage parity", () => {
  test("buildExecutionIdentity normalizes runId, workflow and job overrides, and optional runner metadata", () => {
    const buildExecId = (stageQualityMod as Record<string, unknown>).buildExecutionIdentity as
      | typeof stageQualityMod.buildExecutionIdentity
      | undefined;
    expect(typeof buildExecId).toBe("function");
    if (!buildExecId) return;
    const sha40 = "a".repeat(40);
    const idPosInt = buildExecId("ci", sha40, "linux-x64", {
      GITHUB_RUN_ID: "9",
      GITHUB_REPOSITORY: "r3dlex/demo",
      GITHUB_WORKFLOW: "gh-wf",
      GITHUB_JOB: "gh-job",
      SUPERMAN_WORKFLOW: "  ci-override  ",
      SUPERMAN_JOB: "  job-override  ",
      RUNNER_NAME: "r1",
    });
    expect(idPosInt).toMatchObject({
      runId: 9,
      repository: "r3dlex/demo",
      workflow: "ci-override",
      job: "job-override",
      runnerName: "r1",
    });
    expect(Object.hasOwn(idPosInt, "runnerOs")).toBe(false);
    const idWsFallback = buildExecId("ci", sha40, "linux-x64", {
      GITHUB_RUN_ID: "9001",
      GITHUB_WORKFLOW: "gh-wf",
      GITHUB_JOB: "gh-job",
      SUPERMAN_WORKFLOW: "   ",
      SUPERMAN_JOB: "\t",
    });
    expect(idWsFallback.runId).toBe(9001);
    expect(idWsFallback.workflow).toBe("gh-wf");
    expect(idWsFallback.job).toBe("gh-job");
  });

  test("buildExecutionIdentity keeps non-canonical runId strings as given, falls back to local, and names the darwin platform macos", () => {
    const buildExecId = stageQualityMod.buildExecutionIdentity;
    const sha40 = "a".repeat(40);
    expect(buildExecId("ci", sha40, "linux-x64", {}).runId).toBe("local");
    expect(buildExecId("ci", sha40, "linux-x64", { GITHUB_RUN_ID: "09" }).runId).toBe("09");
    expect(buildExecId("ci", sha40, "linux-x64", { GITHUB_RUN_ID: "9 " }).runId).toBe("9 ");
    expect(buildExecId("ci", sha40, "linux-x64", { GITHUB_RUN_ID: "a9" }).runId).toBe("a9");
    expect(buildExecId("ci", sha40, "linux-x64", { GITHUB_RUN_ID: "99999999999999999999" }).runId).toBe(
      "99999999999999999999",
    );
    const savedPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    try {
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      const macId = buildExecId("ci", sha40, "darwin-arm64", {});
      expect(macId.platform).toBe(`macos-${process.arch}`);
      expect(macId.leg).toBe("darwin-arm64");
      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      const linId = buildExecId("ci", sha40, "linux-x64", {});
      expect(linId.platform).toBe(`linux-${process.arch}`);
      expect(linId.leg).toBe("linux-x64");
    } finally {
      if (savedPlatform) Object.defineProperty(process, "platform", savedPlatform);
    }
  });

  test("runG1Archgate accepts Archgate JSON output with an NDJSON prefix and fails on nonzero failed and errors counts", async () => {
    const root = makeDir();
    const ndjsonAndReport = [
      '{"type":"message","message":"Detected an AI agent environment, printing as NDJSON."}',
      JSON.stringify({
        pass: true,
        total: 16,
        passed: 16,
        failed: 0,
        warnings: 0,
        errors: 0,
        infos: 0,
        ruleErrors: 0,
        results: [],
        durationMs: 1200,
      }),
    ].join("\n");

    const passHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "0.61.0\n" }],
        [({ args }) => args.includes("check"), { stdout: ndjsonAndReport }],
      ],
      root,
    ).host;

    const ok = await runG1Archgate({
      root,
      scanRoot: root,
      baseSha: "1".repeat(40),
      stage: "ci",
      leg: "linux-x64",
      host: passHost,
      env: { PATH: "/usr/bin", ARCHGATE_BIN: "/tools/archgate" },
      now: FIXED_NOW,
      tools: { archgate: "0.61.0" },
      g11Delegations: [],
      gateDeclarations: [],
    });
    expect(ok).toMatchObject({ gate: "G1", status: "pass", toolVersion: "0.61.0" });

    const failHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "0.61.0\n" }],
        [
          ({ args }) => args.includes("check"),
          {
            status: 1,
            stdout: JSON.stringify({ pass: false, total: 16, passed: 15, failed: 1, errors: 1, ruleErrors: 0 }),
          },
        ],
      ],
      root,
    ).host;
    const failed = await runG1Archgate({
      root,
      scanRoot: root,
      baseSha: "1".repeat(40),
      stage: "ci",
      leg: "linux-x64",
      host: failHost,
      env: { PATH: "/usr/bin", ARCHGATE_BIN: "/tools/archgate" },
      now: FIXED_NOW,
      tools: { archgate: "0.61.0" },
      g11Delegations: [],
      gateDeclarations: [],
    });
    expect(failed).toMatchObject({ gate: "G1", status: "fail", kind: "failed-command" });
  });

  test("G2 and G6 fresh critical cases pass --outputFile for Vitest 5 JSON reports and clean up temp files", async () => {
    const root = makeDir();
    writeFile(root, "src/a.ts", "export const a = 1;\n");
    writeFile(root, "test/a.test.ts", "export const ok = true;\n");
    const observedOutputFiles: string[] = [];

    const vitest5Host = responderHost(
      [
        [({ args }) => args.includes("tsrs"), { stdout: "" }],
        [
          ({ args }) => args.includes("vitest"),
          ({ args }) => {
            const outIdx = args.indexOf("--outputFile");
            expect(outIdx).toBeGreaterThan(-1);
            const outFile = args[outIdx + 1];
            observedOutputFiles.push(outFile);
            mkdirSync(dirname(outFile), { recursive: true });
            writeFileSync(
              outFile,
              JSON.stringify({
                success: true,
                numTotalTests: 2,
                numPassedTests: 2,
                numFailedTests: 0,
                numPendingTests: 0,
                numTodoTests: 0,
              }),
            );
            return { status: 0, stdout: `JSON report written to ${outFile}\n` };
          },
        ],
      ],
      root,
    ).host;

    const g2 = await runG2TypecheckAndTests({
      root,
      scanRoot: root,
      baseSha: "1".repeat(40),
      stage: "ci",
      leg: "linux-x64",
      host: vitest5Host,
      env: { PATH: "/usr/bin" },
      now: FIXED_NOW,
      tools: { tsrs: "0.20.1-ts7.1.0-beta" },
      g11Delegations: [],
      gateDeclarations: [],
      sourceFiles: ["src/a.ts"],
      testFiles: ["test/a.test.ts"],
      ...DEFAULT_STAGE_G2_TYPECHECK,
      testArgv: ["pnpm", "exec", "vitest", "run", "--config", "vitest.config.ts"],
    });
    expect(g2.status, g2.reason).toBe("pass");

    const crit = await executeFreshCriticalCases({
      root,
      cases: [{ id: "c1", module: "src/a.ts", case: "test/a.test.ts", runner: "vitest" }],
      host: vitest5Host,
      env: { PATH: "/usr/bin" },
    });
    expect(crit.ok).toBe(true);
    expect(observedOutputFiles).toHaveLength(2);
    for (const file of observedOutputFiles) {
      expect(existsSync(file)).toBe(false);
    }
  });

  function createUnifiedCoverageFixture() {
    const root = makeDir();
    git(root, "init", "-b", "main");
    writeFile(root, "src/a.ts", "export const a = 1;\n");
    writeFile(root, "test/a.test.ts", "export const t = 1;\n");
    writeFile(root, ".superman/ci/helper.ts", "export const h = 1;\n");
    writeFile(root, ".superman/deno-bootstrap/mod.ts", "export const m = 1;\n");
    writeFile(
      root,
      ".superman/ci/coverage.json",
      JSON.stringify({
        version: 1,
        target: 100,
        minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
        node: [".superman/ci/**/*.ts"],
        product: ["src/**/*.ts"],
        deno: {
          root: ".superman/deno-bootstrap",
          patterns: [".superman/deno-bootstrap/**/*.ts"],
          members: [".superman/deno-bootstrap/mod.ts"],
          collector: ".superman/deno-bootstrap/mod.ts",
          receipt: ".superman-ci/coverage-deno-*/coverage-receipt.json",
        },
        exclude: ["**/*.test.ts", "test/**"],
        tests: [".superman/ci/*.test.ts"],
      }),
    );
    writeFile(
      root,
      ".superman/ci/tool-assets.json",
      JSON.stringify({
        deno: {
          version: "2.9.8",
          status: "accepted",
          approval: "gate1-preparation.md#64",
          "linux-x64": {
            url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
            sha256: "a".repeat(64),
            binarySha256: "b".repeat(64),
          },
        },
      }),
    );
    writeFile(
      root,
      ".superman/ci/bootstrap.json",
      JSON.stringify({
        version: 1,
        tools: { tsrs: "0.20.1-ts7.1.0-beta" },
        policyInputs: [".superman/ci/coverage.json"],
        stages: {
          "pre-commit": { feedback: "partial", scope: "staged", gates: ["G2"] },
          "pre-pr": {
            feedback: "full",
            scope: "full",
            gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
          },
          ci: {
            feedback: "full",
            scope: "full",
            gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
          },
          nightly: {
            feedback: "full",
            scope: "full",
            gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
          },
        },
        quality: {
          duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
          mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: [] },
        },
      }),
    );
    writeFile(root, ".gitignore", ".superman-ci/\n");
    git(root, "add", ".");
    git(root, "commit", "-m", "base");
    const sha = git(root, "rev-parse", "HEAD");

    const covDir = join(root, ".superman-ci", "coverage-deno-xyz123");
    const totals = {
      lines: { total: 10, covered: 10, skipped: 0, pct: 100 },
      statements: { total: 10, covered: 10, skipped: 0, pct: 100 },
      branches: { total: 4, covered: 4, skipped: 0, pct: 100 },
      functions: { total: 2, covered: 2, skipped: 0, pct: 100 },
    };
    const canonicalRoot = realpathSync(root);
    writeFile(
      root,
      ".superman-ci/coverage-deno-xyz123/product/coverage-final.json",
      JSON.stringify({ [join(canonicalRoot, "src/a.ts")]: {} }),
    );
    writeFile(
      root,
      ".superman-ci/coverage-deno-xyz123/node/coverage-final.json",
      JSON.stringify({ [join(canonicalRoot, ".superman/ci/helper.ts")]: {} }),
    );
    writeFile(
      root,
      ".superman-ci/coverage-deno-xyz123/deno/coverage-final.json",
      JSON.stringify({ [join(canonicalRoot, ".superman/deno-bootstrap/mod.ts")]: {} }),
    );
    const writeCoverageReceipt = (evaluatedSha: string) => {
      writeFile(
        root,
        ".superman-ci/coverage-deno-xyz123/coverage-receipt.json",
        JSON.stringify({
          schema: "superman.coverage/1",
          evaluatedSha,
          requestedMode: "incremental",
          execution: "full",
          cachedFiles: 0,
          inventories: {
            deno: { files: 1, total: totals },
            product: { files: 1, total: totals },
            node: { files: 1, total: totals },
          },
          total: totals,
          verdict: "pass",
        }),
      );
    };
    writeCoverageReceipt(sha);

    const rows: Row[] = [
      [
        ({ program }) => program === "git",
        ({ args }) => {
          const r = spawnGitSync(root, args);
          return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
        },
      ],
      [({ args }) => args.includes("tsrs"), { stdout: "" }],
      [
        ({ program, args }) => (program === "deno" || program.endsWith("/deno")) && args[0] === "--version",
        { stdout: "deno 2.9.8\n" },
      ],
      [({ program, args }) => (program === "deno" || program.endsWith("/deno")) && args[0] === "check", { stdout: "" }],
      [
        ({ args }) => args.includes("vitest"),
        {
          stdout: JSON.stringify({
            success: true,
            numTotalTests: 1,
            numPassedTests: 1,
            numFailedTests: 0,
            numPendingTests: 0,
            numTodoTests: 0,
          }),
        },
      ],
    ];
    const { host } = responderHost(rows, root);
    return { root, sha, covDir, host, writeCoverageReceipt };
  }

  test("evaluateFullStageQuality discovers and accepts valid unified superman.coverage/1 receipts under .superman-ci/coverage-deno-*", async () => {
    const { root, sha, covDir, host } = createUnifiedCoverageFixture();
    expect(existsSync(join(covDir, "coverage-receipt.json"))).toBe(true);
    const pass = await evaluateFullStageQuality({
      root,
      stage: "ci",
      gate: "G2",
      baseSha: sha,
      evaluatedSha: sha,
      branch: "spec/demo",
      leg: "linux-x64",
      host,
      env: { PATH: "/usr/bin", SUPERMAN_DENO_BIN: "/tools/deno" },
      now: FIXED_NOW,
    });
    expect(pass.code, pass.stderr).toBe(0);
    expect(pass.results[0]).toMatchObject({ gate: "G2", status: "pass" });
    expect(pass.coverage).toMatchObject({ schema: "superman.coverage/1", actualMode: "uncached-full" });
  });

  test("evaluateFullStageQuality fails closed when a unified coverage receipt names a mismatched evaluatedSha", async () => {
    const { root, sha, host, writeCoverageReceipt } = createUnifiedCoverageFixture();
    writeCoverageReceipt("0".repeat(40));
    const badSha = await evaluateFullStageQuality({
      root,
      stage: "ci",
      gate: "G2",
      baseSha: sha,
      evaluatedSha: sha,
      branch: "spec/demo",
      leg: "linux-x64",
      host,
      env: { PATH: "/usr/bin", SUPERMAN_DENO_BIN: "/tools/deno" },
      now: FIXED_NOW,
    });
    expect(badSha.code).toBe(1);
    expect(badSha.stderr).toContain("evaluatedSha");
  });

  test("writeReceipt accepts a partial-feedback verdict on a scoped CI receipt whose only result is a G6 n/a because the slow lane is not required", () => {
    const base = "1".repeat(40);
    const head = "2".repeat(40);
    const merge = "3".repeat(40);
    const dir = makeDir();
    const receiptPath = join(dir, "g6-slow.json");

    let written: ReturnType<typeof writeReceipt> | undefined;
    expect(() => {
      written = writeReceipt(receiptPath, {
        kind: "gate.ci",
        stage: "ci",
        scope: ["G6"],
        satisfiesFullBar: false,
        feedback: "scoped",
        repo: "r3dlex/demo",
        baseSha: base,
        headSha: head,
        testedMergeSha: merge,
        evaluatedSha: merge,
        branch: "ticket/demo-01",
        prKind: "ticket",
        results: [{ gate: "G6", status: "n/a", reason: "slow lane not required (12 <= 40)" }],
        verdict: "partial-feedback",
        startedAt: "2026-12-08T12:00:00.000Z",
        durationMs: 100,
      } as ReceiptInput);
    }).not.toThrow();
    expect(written?.stage).toBe("ci");
    expect(written?.feedback).toBe("scoped");
    expect(written?.verdict).toBe("partial-feedback");
  });

  test("createReceipt refuses a partial-feedback verdict when feedback is full", () => {
    const base = "1".repeat(40);
    const head = "2".repeat(40);
    const merge = "3".repeat(40);
    expect(() =>
      createReceipt({
        kind: "gate.ci",
        stage: "ci",
        feedback: "full",
        baseSha: base,
        headSha: head,
        testedMergeSha: merge,
        evaluatedSha: merge,
        results: [{ gate: "G6", status: "n/a", reason: "empty" }],
        verdict: "partial-feedback",
        startedAt: "2026-12-08T12:00:00.000Z",
        durationMs: 10,
      } as ReceiptInput),
    ).toThrow();
  });

  test("runMergeReady accepts bootstrap and scoped g6-slow partial-feedback receipts together", async () => {
    const base = "1".repeat(40);
    const head = "2".repeat(40);
    const merge = "3".repeat(40);
    const dir = makeDir();
    const receiptPath = join(dir, "g6-slow.json");
    writeReceipt(receiptPath, {
      kind: "gate.ci",
      stage: "ci",
      scope: ["G6"],
      satisfiesFullBar: false,
      feedback: "scoped",
      repo: "r3dlex/demo",
      baseSha: base,
      headSha: head,
      testedMergeSha: merge,
      evaluatedSha: merge,
      branch: "ticket/demo-01",
      prKind: "ticket",
      results: [{ gate: "G6", status: "n/a", reason: "slow lane not required (12 <= 40)" }],
      verdict: "partial-feedback",
      startedAt: "2026-12-08T12:00:00.000Z",
      durationMs: 100,
    } as ReceiptInput);
    const config = JSON.parse(
      configTemplate({
        repoKind: "ts",
        repo: "r3dlex/demo",
        approver: "alice",
        appId: 12345,
        appSlug: "demo-bot",
        requiredChecks: [
          { workflow: ".github/workflows/ci.yml", job: "bootstrap (ubuntu-24.04)", app: "github-actions" },
          { workflow: ".github/workflows/ci.yml", job: "g6-slow", app: "github-actions" },
        ],
      }),
    );
    writeFile(dir, "superman.config.json", `${JSON.stringify(config, null, 2)}\n`);
    const fullGates = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];
    const profileHashBoot = "e".repeat(64);
    const profileHashSlow = "f".repeat(64);
    const digestVal = "d".repeat(64);
    const denoBinSha = "b".repeat(64);
    const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
    const policyFiles: Record<string, string> = {
      ".scratch/demo/spec.md": "# Demo\n",
      ".scratch/demo/issues/01-task.md": "# 01\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
      "src/app.ts": "export const v = 1;\n",
      ".superman/ci/bootstrap.json": JSON.stringify({
        version: 1,
        policyInputs: [],
        tools: { node: "26", biome: "2.6.4", archgate: "0.61.0", trivy: "0.76.1" },
        stages: {
          "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G2", "G3", "G4", "G5", "G9", "G10"] },
          "pre-pr": { feedback: "full", scope: "full", gates: fullGates },
          ci: { feedback: "full", scope: "full", gates: fullGates },
          nightly: { feedback: "full", scope: "full", gates: fullGates },
        },
      }),
      ".superman/ci/tool-assets.json": JSON.stringify({
        deno: {
          version: "2.9.8",
          status: "accepted",
          approval: "gate1",
          entrypoint: "src/main.ts",
          "linux-x64": {
            url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
            sha256: "a".repeat(64),
            binarySha256: denoBinSha,
          },
          digests: [
            { name: "runtime-config", path: ".superman/deno-bootstrap/runtime-config.json", sha256: digestVal },
          ],
        },
        archgate: {
          version: "0.61.0",
          status: "accepted",
          approval: "gate1",
          "linux-x64": {
            url: "https://github.com/archgate/cli/releases/download/v0.61.0/archgate-linux-x64.tar.gz",
            sha256: "c".repeat(64),
          },
        },
        trivy: {
          version: "0.76.1",
          status: "accepted",
          approval: "gate1",
          "linux-x64": {
            url: "https://github.com/aquasecurity/trivy/releases/download/v0.76.1/trivy_0.76.1_Linux-64bit.tar.gz",
            sha256: "d".repeat(64),
          },
        },
      }),
      ".superman/ci/execution-profiles.json": JSON.stringify({
        version: 1,
        profiles: [
          {
            id: "linux-x64-boot",
            jobs: ["bootstrap (ubuntu-24.04)"],
            platform: "linux-x64",
            os: "linux",
            arch: "x64",
            runnerGroup: "demo-pr",
            runnerGroupId: 10,
            runsOn: ["self-hosted", "Linux", "X64"],
            trustProfile: "pr-read-only",
            available: true,
            environmentKind: "existing-native",
            nativeInventory: { recordedAt: "2026-12-01", host: "demo-x64", runnerVersion: "2.338.2" },
            access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
            approvedRunners: [{ id: 102, name: "demo-x64-1" }],
            profileHash: profileHashBoot,
          },
          {
            id: "linux-x64-slow",
            jobs: ["g6-slow"],
            platform: "linux-x64",
            os: "linux",
            arch: "x64",
            runnerGroup: "demo-pr",
            runnerGroupId: 10,
            runsOn: ["self-hosted", "Linux", "X64"],
            trustProfile: "pr-read-only",
            available: true,
            environmentKind: "existing-native",
            nativeInventory: { recordedAt: "2026-12-01", host: "demo-x64", runnerVersion: "2.338.2" },
            access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
            approvedRunners: [{ id: 102, name: "demo-x64-1" }],
            profileHash: profileHashSlow,
          },
        ],
      }),
    };
    const headFiles: Record<string, string> = { ...policyFiles, "src/app.ts": "export const v = 2;\n" };
    const makeTree = (files: Record<string, string>, shaHex: string) => ({
      sha: shaHex,
      truncated: false,
      tree: Object.keys(files).map((path, idx) => ({
        path,
        mode: "100644",
        type: "blob",
        sha: String(idx + 1).padStart(40, "0"),
      })),
    });
    const sharedRt = {
      host: "deno",
      version: "2.9.8",
      denoVersion: "2.9.8",
      channel: "stable",
      v8: "15.0",
      typescript: "6.0",
      executableSha256: denoBinSha,
      form: "source",
      standalone: false,
      mainModule: "file:///repo/src/main.ts",
      execPath: "/opt/deno/bin/deno",
      launchFlags: ["--no-prompt"],
      nodeHost: { version: "v26.0.0", nodeDenoGlobal: "undefined" },
      digests: { "runtime-config": digestVal },
    };
    const sharedExec = (job: "bootstrap (ubuntu-24.04)" | "g6-slow") => ({
      profileId: job === "g6-slow" ? "linux-x64-slow" : "linux-x64-boot",
      profileHash: job === "g6-slow" ? profileHashSlow : profileHashBoot,
      workflow: ".github/workflows/ci.yml",
      job,
      runId: 500,
      attempt: 1,
      leg: "linux-x64",
      platform: "linux-x64",
      os: "linux",
      arch: "x64",
      runsOn: ["self-hosted", "Linux", "X64"],
      runnerGroup: "demo-pr",
      runnerGroupId: 10,
      runnerId: 102,
      runnerName: "demo-x64-1",
      trustProfile: "pr-read-only",
      environmentKind: "existing-native",
      nativeInventory: { recordedAt: "2026-12-01", host: "demo-x64", runnerVersion: "2.338.2" },
      access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
    });
    const slowReceiptObj = {
      ...(JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, unknown>),
      tools: { node: "v26.0.0", biome: "2.6.4", archgate: "0.61.0" },
      executionIdentity: sharedExec("g6-slow"),
      runtimeIdentity: sharedRt,
    };
    const bootstrapReceiptPath = join(dir, "bootstrap.json");
    writeReceipt(bootstrapReceiptPath, {
      kind: "gate.ci",
      stage: "ci",
      scope: [...fullGates, "G13"],
      satisfiesFullBar: true,
      feedback: "full",
      repo: "r3dlex/demo",
      baseSha: base,
      headSha: head,
      testedMergeSha: merge,
      evaluatedSha: merge,
      branch: "ticket/demo-01",
      prKind: "ticket",
      tools: { node: "v26.0.0", biome: "2.6.4", archgate: "0.61.0", trivy: "0.76.1" },
      results: [...fullGates, "G13"].map((gate) => ({ gate, status: "pass" as const })),
      behaviorReplay: {
        baseSha: base,
        candidateSha: merge,
        tests: ["test/app.test.ts"],
        testInputsHash: "a".repeat(64),
        baseOutcome: { status: "feature-red" },
        candidateOutcome: { status: "pass" },
      },
      executionIdentity: sharedExec("bootstrap (ubuntu-24.04)"),
      runtimeIdentity: sharedRt,
      inputIntegrity: { status: "pass", scope: "whole-tree" },
      verdict: "pass",
      startedAt: "2026-12-08T12:00:00.000Z",
      durationMs: 100,
    });
    const slowJson = JSON.stringify(slowReceiptObj);
    const bootJson = readFileSync(bootstrapReceiptPath, "utf8");

    const { host } = responderHost(
      [
        [
          ({ program, args }) => program === "git" && args.includes("superman/receipts"),
          { stdout: ".git/superman/receipts\n" },
        ],
        [
          ({ program, args }) => program === "gh" && args[0] === "run" && args[1] === "download",
          ({ args }) => {
            const outDir = args[args.indexOf("--dir") + 1];
            const names = args.flatMap((arg, i) => (arg === "--name" ? [args[i + 1]] : []));
            for (const name of names) {
              const targetDir = names.length > 1 ? join(outDir, name) : outDir;
              mkdirSync(targetDir, { recursive: true });
              writeFileSync(
                join(targetDir, name === "g6-slow" ? "g6-slow.json" : "bootstrap.json"),
                name === "g6-slow" ? slowJson : bootJson,
              );
            }
            return { stdout: "" };
          },
        ],
        [
          ({ program, args }) =>
            program === "gh" &&
            args.some((a) => a.includes("repos/r3dlex/demo/pulls/7") && !a.includes("reviews") && !a.includes("files")),
          {
            stdout: JSON.stringify({
              number: 7,
              state: "open",
              draft: false,
              mergeable: true,
              mergeable_state: "clean",
              changed_files: 1,
              user: { login: "demo-bot[bot]" },
              head: { sha: head, ref: "ticket/demo-01", repo: { full_name: "r3dlex/demo" } },
              base: { ref: "main" },
            }),
          },
        ],
        [
          ({ program, args }) => program === "gh" && args.some((a) => a.includes("pulls/7/files")),
          { stdout: JSON.stringify([[{ filename: "src/app.ts", status: "modified" }]]) },
        ],
        [
          ({ program, args }) => program === "gh" && args.some((a) => a.includes("pulls/7/reviews")),
          {
            stdout: JSON.stringify([
              [
                {
                  id: 99,
                  state: "APPROVED",
                  commit_id: head,
                  submitted_at: "2026-12-08T12:05:00Z",
                  user: { login: "alice" },
                },
              ],
            ]),
          },
        ],
        [
          ({ program, args }) =>
            program === "gh" && args.some((a) => a.includes("branches/main") && !a.includes("rules")),
          { stdout: JSON.stringify({ commit: { sha: base } }) },
        ],
        [
          ({ program, args }) => program === "gh" && args.some((a) => a.includes(`actions/runs?head_sha=${head}`)),
          {
            stdout: JSON.stringify([
              {
                workflow_runs: [
                  {
                    id: 500,
                    path: ".github/workflows/ci.yml",
                    head_branch: "ticket/demo-01",
                    run_number: 1,
                    run_attempt: 1,
                  },
                ],
              },
            ]),
          },
        ],
        [
          ({ program, args }) => program === "gh" && args.some((a) => a.includes("actions/runs/500/jobs")),
          {
            stdout: JSON.stringify([
              {
                jobs: [
                  {
                    id: 1001,
                    name: "bootstrap (ubuntu-24.04)",
                    conclusion: "success",
                    run_attempt: 1,
                    started_at: "2026-12-08T12:00:00Z",
                    completed_at: "2026-12-08T12:05:00Z",
                    labels: ["self-hosted", "Linux", "X64"],
                    runner_id: 102,
                    runner_name: "demo-x64-1",
                    runner_group_id: 10,
                    runner_group_name: "demo-pr",
                  },
                  {
                    id: 1002,
                    name: "g6-slow",
                    conclusion: "success",
                    run_attempt: 1,
                    started_at: "2026-12-08T12:00:00Z",
                    completed_at: "2026-12-08T12:02:00Z",
                    labels: ["self-hosted", "Linux", "X64"],
                    runner_id: 102,
                    runner_name: "demo-x64-1",
                    runner_group_id: 10,
                    runner_group_name: "demo-pr",
                  },
                ],
              },
            ]),
          },
        ],
        [
          ({ program, args }) => program === "gh" && args.some((a) => a.includes("check-runs/")),
          { stdout: JSON.stringify({ app: { slug: "github-actions" } }) },
        ],
        [
          ({ program, args }) => program === "gh" && args.some((a) => a.includes("actions/runs/500/artifacts")),
          {
            stdout: JSON.stringify([
              {
                artifacts: [
                  { name: "bootstrap-linux-x64", created_at: "2026-12-08T12:04:00Z", expired: false },
                  { name: "g6-slow", created_at: "2026-12-08T12:01:00Z", expired: false },
                ],
              },
            ]),
          },
        ],
        [
          ({ program, args }) => program === "gh" && args.some((a) => a.includes(`git/commits/${merge}`)),
          { stdout: JSON.stringify({ parents: [{ sha: base }, { sha: head }] }) },
        ],
        [
          ({ program, args }) => program === "gh" && args.some((a) => a.includes(`git/trees/${base}`)),
          { stdout: JSON.stringify(makeTree(policyFiles, base)) },
        ],
        [
          ({ program, args }) => program === "gh" && args.some((a) => a.includes(`git/trees/${head}`)),
          { stdout: JSON.stringify(makeTree(headFiles, head)) },
        ],
        [
          ({ program, args }) => program === "gh" && args.some((a) => a.startsWith("repos/r3dlex/demo/contents/")),
          ({ args }) => {
            const target = args.find((a) => a.startsWith("repos/r3dlex/demo/contents/")) ?? "";
            const url = new URL(target, "https://api.github.com/");
            const rel = url.pathname
              .slice("/repos/r3dlex/demo/contents/".length)
              .split("/")
              .map((seg) => decodeURIComponent(seg))
              .join("/");
            const ref = url.searchParams.get("ref");
            const content = (ref === head ? headFiles : policyFiles)[rel];
            if (content === undefined) return { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)\n" };
            return { stdout: JSON.stringify({ type: "file", encoding: "base64", content: b64(content) }) };
          },
        ],
        [
          ({ program, args }) => program === "gh" && args.some((a) => a.includes("rules/branches/main")),
          { stdout: JSON.stringify([[]]) },
        ],
      ],
      dir,
    );
    const mr = await runMergeReady({ cwd: dir, host, pr: "7", now: () => Date.parse("2026-12-08T12:06:00Z") });
    expect(mr.code, mr.stderr).toBe(0);
  });

  function createChangedHunksG6Fixture(addedLineMutant: "Killed" | "Survived" = "Killed") {
    const dir = makeDir();
    const srcA = "export function add(a: number, b: number): number {\n  const x = a + b;\n  return x * 2;\n}\n";
    writeFile(dir, "src/a.ts", srcA);
    writeFile(dir, "src/b.ts", "export type OnlyType = { id: string };\n");
    writeFile(
      dir,
      "stryker.config.json",
      JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: ["StringLiteral"] } }),
    );
    const calls: Call[] = [];
    const { host } = responderHost(
      [
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          (c) => {
            calls.push(c);
            const ranged = c.args[c.args.indexOf("--mutate") + 1].includes(":");
            return { stdout: `Instrumented 1 source file(s) with ${ranged ? 1 : 2} mutant(s)\n` };
          },
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (c) => {
            calls.push(c);
            const sels = c.args[c.args.indexOf("--mutate") + 1].split(",");
            writeChangedLineStrykerReport(c.cwd ?? dir, sels, srcA, addedLineMutant);
            return { stdout: "" };
          },
        ],
      ],
      dir,
    );

    const baseCtx: StageMutationContext = {
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      testedMergeSha: "c".repeat(40),
      evaluatedSha: "c".repeat(40),
      baseFiles: ["src/a.ts", "src/b.ts", ".github/workflows/ci.yml", "test/a.test.ts"],
      candidateFiles: ["src/a.ts", "src/b.ts", ".github/workflows/ci.yml", "test/a.test.ts"],
      changedFiles: [".github/workflows/ci.yml", "test/a.test.ts"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1", typescript: "7.1.0-beta" },
      mutationPolicy: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestScope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestSelection: "changed-hunks",
        budget: 40,
        concurrency: 4,
        critical: [],
      } as StageMutationContext["mutationPolicy"],
      gateDeclarations: [
        { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "no changed product mutation scope" },
      ],
      host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async () => undefined,
      readUnifiedDiff: async (file) =>
        file === "src/a.ts"
          ? "@@ -3,1 +3,1 @@\n-  return x;\n+  return x * 2;\n"
          : "@@ -1,0 +1,1 @@\n+export type OnlyType = { id: string };\n",
    };
    return { dir, srcA, calls, baseCtx };
  }

  test("executeStageG6 returns declared n/a with zero Stryker spawns on non-src changed-hunks PRs", async () => {
    const { calls, baseCtx } = createChangedHunksG6Fixture();
    const nonSrc = await executeStageG6(baseCtx);
    expect(nonSrc.result).toMatchObject({ gate: "G6", status: "n/a", reason: "no changed product mutation scope" });
    expect(calls).toHaveLength(0);
  });

  test("executeStageG6 changed-hunks PR lane measures only the changed lines without a base snapshot, forwards concurrency, and passes when their mutant is killed", async () => {
    const { calls, baseCtx } = createChangedHunksG6Fixture();
    let baseSnapCalled = false;
    const nonBlocking = await executeStageG6({
      ...baseCtx,
      changedFiles: ["src/a.ts", "src/b.ts"],
      materializeBaseSnapshot: async () => {
        baseSnapCalled = true;
        return undefined;
      },
    });
    expect(baseSnapCalled).toBe(false);
    expect(nonBlocking.result.status, nonBlocking.result.reason).toBe("pass");
    expect(calls.filter((c) => !c.args.includes("--dryRunOnly"))).toHaveLength(1);
    const runArgs = calls.find((c) => !c.args.includes("--dryRunOnly"))?.args ?? [];
    expect(runArgs[runArgs.indexOf("--mutate") + 1]).toBe("src/a.ts:3-3,src/b.ts:1-1");
    expect(runArgs[runArgs.indexOf("--concurrency") + 1]).toBe("4");
    expect(nonBlocking.quality?.selection).toEqual({
      rule: "changed-line (D15)",
      files: [
        {
          path: "src/a.ts",
          mode: "changed-lines",
          ranges: [{ start: 3, end: 3 }],
          selectors: ["src/a.ts:3-3"],
        },
        {
          path: "src/b.ts",
          mode: "changed-lines",
          ranges: [{ start: 1, end: 1 }],
          selectors: ["src/b.ts:1-1"],
        },
      ],
      selectedMutants: 1,
      unselectedMutants: 1,
    });
  });

  test("executeStageG6 changed-hunks PR lane blocks as mutation-survivor when a mutant on an added line survives", async () => {
    const { baseCtx } = createChangedHunksG6Fixture("Survived");
    const blocking = await executeStageG6({ ...baseCtx, changedFiles: ["src/a.ts"] });
    expect(blocking.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
  });

  test("executeStageG6 passes a nightly run without broad-audit-state.json and records the deferral when broadAudit status is deferred", async () => {
    const { baseCtx } = createChangedHunksG6Fixture();
    const nightlyDeferred = await executeStageG6({
      ...baseCtx,
      stage: "nightly",
      baseFiles: ["src/a.ts"],
      candidateFiles: ["src/a.ts"],
      changedFiles: ["src/a.ts"],
      broadAuditPolicy: {
        status: "deferred",
        until: "spec/superman-v0-broad-audit",
        reason: "Deferred to spec/superman-v0-broad-audit",
      },
    } as StageMutationContext);
    expect(nightlyDeferred.result.status, nightlyDeferred.result.reason).toBe("pass");
    expect(nightlyDeferred.broadAudit).toMatchObject({ status: "deferred", until: "spec/superman-v0-broad-audit" });
  });

  test("validateStrykerReport accepts a report that omits a zero-mutant file when allowOmittedZeroMutantFiles is enabled", () => {
    const { dir, srcA } = createChangedHunksG6Fixture();
    writeChangedLineStrykerReport(dir, ["src/a.ts"], srcA, "Killed");
    const validated = validateStrykerReport({
      report: JSON.parse(readFileSync(join(dir, ".superman-ci/mutation.json"), "utf8")),
      projectRoot: realpathSync(dir),
      expectedFiles: ["src/a.ts", "src/b.ts"],
      originals: new Map([
        ["src/a.ts", srcA],
        ["src/b.ts", readFileSync(join(dir, "src/b.ts"), "utf8")],
      ]),
      expectedSelectors: ["src/a.ts"],
      pins: { stryker: "10.1.1", typescript: "7.1.0-beta" },
      excludedMutations: ["StringLiteral"],
      allowOmittedZeroMutantFiles: true,
    } as Parameters<typeof validateStrykerReport>[0]);
    expect(validated.ok).toBe(true);
  });

  test("validatePolicyInventories rejects stale disposition assumptions by default and allows them only when allowReopenedDispositions is enabled", () => {
    const srcText = "export const v = 2;\n";
    const files = new Map<string, Buffer>([
      ["tsconfig.json", Buffer.from("{}\n")],
      ["src/s.ts", Buffer.from(srcText)],
      [".superman/deno-bootstrap/g.ts", Buffer.from("return x > 0;\n")],
      [".superman/deno-bootstrap/c.ts", Buffer.from("export const ok = 1;\n")],
      [".superman/deno-bootstrap/critical/g.critical.test.ts", Buffer.from("export const t = 1;\n")],
      [
        ".superman/ci/bootstrap.json",
        Buffer.from(
          JSON.stringify({
            version: 1,
            policyInputs: ["tsconfig.json"],
            stages: {
              "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1"] },
              "pre-pr": {
                feedback: "full",
                scope: "full",
                gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
              },
              ci: {
                feedback: "full",
                scope: "full",
                gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
              },
              nightly: {
                feedback: "full",
                scope: "full",
                gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
              },
            },
            quality: {
              advisories: { cognitiveComplexity: 15, functionLines: 50, parameters: 4 },
              duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
              mutation: {
                scope: ["src/**/*.ts"],
                critical: [
                  {
                    id: "g",
                    module: ".superman/deno-bootstrap/g.ts",
                    case: ".superman/deno-bootstrap/critical/g.critical.test.ts",
                    runner: "vitest",
                  },
                ],
              },
            },
          }),
        ),
      ],
      [
        ".superman/ci/critical-campaign.json",
        Buffer.from(
          JSON.stringify({
            version: 1,
            root: ".superman/deno-bootstrap",
            groups: [
              {
                id: "g",
                case: ".superman/deno-bootstrap/critical/g.critical.test.ts",
                name: "g",
                platform: "all",
                spans: [
                  {
                    module: "g.ts",
                    anchor: "return x > 0;",
                    faults: [
                      { replaced: "x > 0", mutatorName: "ConditionalExpression", replacement: "true", case: "g" },
                    ],
                  },
                ],
              },
            ],
          }),
        ),
      ],
      [
        ".superman/ci/mutation-dispositions.json",
        Buffer.from(
          JSON.stringify({
            version: 1,
            dispositions: [
              {
                identity: "id1",
                file: "src/s.ts",
                kind: "equivalent",
                status: "Survived",
                behaviour: "b",
                domain: "d",
                argument: "a",
                evidence: "e",
                approved: "2026-12-01",
                assumptions: [{ path: "src/s.ts", sha256: sha256("export const v = 1;\n") }],
              },
            ],
          }),
        ),
      ],
      [
        ".superman/ci/coverage.json",
        Buffer.from(
          JSON.stringify({
            version: 1,
            minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
            target: 100,
            node: [".superman/ci/**/*.ts"],
            product: ["src/**/*.ts"],
            deno: {
              root: ".superman/deno-bootstrap",
              patterns: [".superman/deno-bootstrap/**/*.ts"],
              members: [".superman/deno-bootstrap/g.ts", ".superman/deno-bootstrap/c.ts"],
              collector: ".superman/deno-bootstrap/c.ts",
            },
            exclude: ["**/*.test.ts"],
            tests: [".superman/ci/*.test.ts"],
          }),
        ),
      ],
      [
        "biome.json",
        Buffer.from(
          JSON.stringify({
            linter: {
              enabled: true,
              rules: {
                suspicious: { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" },
                complexity: {
                  noExcessiveCognitiveComplexity: { level: "info", options: { maxAllowedComplexity: 15 } },
                  noExcessiveLinesPerFunction: {
                    level: "info",
                    options: { maxLines: 50, skipBlankLines: false, skipIifes: false },
                  },
                  useMaxParams: { level: "info", options: { max: 4 } },
                },
              },
            },
          }),
        ),
      ],
    ]);
    expect(validatePolicyInventories({ root: "/v", readFile: (p) => files.get(p) }).ok).toBe(false);
    expect(
      validatePolicyInventories({
        root: "/v",
        readFile: (p) => files.get(p),
        allowReopenedDispositions: true,
      } as Parameters<typeof validatePolicyInventories>[0]),
    ).toEqual({ ok: true, errors: [] });
  });

  test("runStageGate resolves CI BASE_SHA when origin/main has advanced past the PR base and records executionIdentity from GITHUB_WORKFLOW and GITHUB_JOB", async () => {
    const repo = makeDir();
    git(repo, "init", "-b", "main");
    const cfg = configTemplate({
      repoKind: "ts",
      repo: "r3dlex/demo",
      approver: "alice",
      appId: 12345,
      appSlug: "demo-bot",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
    });
    writeFile(repo, "superman.config.json", cfg);
    writeFile(repo, ".scratch/demo/spec.md", "# Spec\n");
    writeFile(repo, "WORKFLOW.md", "# Workflow\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "base1");
    const prBaseSha = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-b", "spec/demo-gate-ci");
    writeFile(repo, "WORKFLOW.md", "# Workflow updated\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "spec update");
    const headSha = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "main");
    writeFile(repo, "README.md", "advanced main\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "main moved");
    git(repo, "update-ref", "refs/remotes/origin/main", git(repo, "rev-parse", "HEAD"));
    git(repo, "checkout", "--detach", prBaseSha);
    git(repo, "merge", "--no-ff", "--no-edit", headSha);
    const mergeSha = git(repo, "rev-parse", "HEAD");
    const eventPath = join(repo, ".git", "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          head: { sha: headSha, ref: "spec/demo-gate-ci" },
          base: { sha: prBaseSha },
          merge_commit_sha: mergeSha,
          body: "## Summary\n\nA note.\n\n## Agent's choices for review\n\nnone\n\n## Evidence\n\nTests pass.\n\n## Merge Danger\n\nLow.\n\n## Rule conflict\n\nNone.\n",
        },
      }),
    );
    const preReceiptPath = join(repo, ".superman-ci", "pre.json");
    const ciPre = await runStageGate({
      cwd: repo,
      stage: "ci",
      gate: "G8",
      receipt: preReceiptPath,
      host: nodeHost(),
      now: FIXED_NOW,
      env: {
        ...process.env,
        ...CLEARED_SUPERMAN_WORKFLOW_ENV,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_SHA: mergeSha,
        GITHUB_REPOSITORY: "r3dlex/demo",
        GITHUB_WORKFLOW: "ci",
        GITHUB_JOB: "bootstrap",
        GITHUB_RUN_ID: "9001",
        GITHUB_RUN_ATTEMPT: "2",
        RUNNER_NAME: "r3dlex-runner-1",
        RUNNER_OS: "Linux",
        RUNNER_ARCH: "X64",
        HEAD_REF: "spec/demo-gate-ci",
        BASE_SHA: prBaseSha,
        HEAD_SHA: headSha,
        SUPERMAN_LEG: "linux-x64",
      },
    });
    expect(ciPre.code, ciPre.stderr).toBe(0);
    const preReceipt = JSON.parse(readFileSync(ciPre.receipt as string, "utf8"));
    expect(preReceipt.stage).toBe("ci");
    expect(preReceipt.feedback).toBe("scoped");
    expect(preReceipt.verdict).toBe("partial-feedback");
    expect(preReceipt.baseSha).toBe(prBaseSha);
    expect(preReceipt.executionIdentity).toMatchObject({
      repository: "r3dlex/demo",
      workflow: "ci",
      job: "bootstrap",
      runnerName: "r3dlex-runner-1",
      runnerOs: "Linux",
      runnerArch: "X64",
    });
  });

  async function withCapturedTimeouts<T>(fn: (delays: number[]) => Promise<T>): Promise<T> {
    const origSetTimeout = globalThis.setTimeout;
    const delays: number[] = [];
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: Parameters<typeof setTimeout>[0],
      ms?: number,
      ...rest: unknown[]
    ) => {
      if (typeof ms === "number") delays.push(ms);
      return origSetTimeout(callback, ms, ...rest);
    }) as typeof globalThis.setTimeout);
    try {
      return await fn(delays);
    } finally {
      spy.mockRestore();
    }
  }

  function createDecoupledTimeoutG6Fixture(initial?: {
    dryCount?: number;
    critStepMs?: number;
    startupStepMs?: number;
    dryStepMs?: number;
    runStepMs?: number;
  }) {
    const dir = makeDir();
    const srcA = "export function inc(x: number): number {\n  return x + 1;\n}\n";
    writeFile(dir, "src/a.ts", srcA);
    writeFile(dir, "test/crit.test.ts", "export const ok = true;\n");
    writeFile(
      dir,
      "stryker.config.json",
      JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: ["StringLiteral"] } }),
    );
    let clockMs = Date.parse("2026-12-08T12:00:00.000Z");
    const state = {
      dryCalls: 0,
      dryCount: initial?.dryCount ?? 85,
      critStepMs: initial?.critStepMs ?? 360_000,
      startupStepMs: initial?.startupStepMs ?? 0,
      dryStepMs: initial?.dryStepMs ?? 180_000,
      runStepMs: initial?.runStepMs ?? 10_000,
    };

    const writeReport = (cwd: string, selectors: string[]) => {
      writeFile(
        cwd,
        ".superman-ci/mutation.json",
        JSON.stringify({
          schemaVersion: "1.0",
          framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "7.1.0-beta" } },
          projectRoot: realpathSync(cwd),
          thresholds: { high: 80, low: 60, break: null },
          config: {
            inPlace: true,
            force: true,
            incremental: false,
            dryRunOnly: false,
            testRunner: "vitest",
            mutate: selectors,
            mutator: { excludedMutations: ["StringLiteral"] },
          },
          testFiles: { "test/crit.test.ts": { tests: [{ id: "t1", name: "kills" }] } },
          files: {
            "src/a.ts": {
              language: "typescript",
              source: srcA,
              mutants: [
                {
                  id: "m1",
                  mutatorName: "ArithmeticOperator",
                  replacement: "x - 1",
                  location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
                  status: "Killed",
                  killedBy: ["t1"],
                  testsCompleted: 1,
                },
              ],
            },
          },
        }),
      );
    };

    const { host } = responderHost(
      [
        [
          ({ args }) => args.includes("vitest"),
          ({ args }) => {
            clockMs += state.critStepMs;
            const outIdx = args.indexOf("--outputFile");
            if (outIdx >= 0) {
              const outFile = args[outIdx + 1];
              mkdirSync(dirname(outFile), { recursive: true });
              writeFileSync(
                outFile,
                JSON.stringify({
                  success: true,
                  numTotalTests: 1,
                  numPassedTests: 1,
                  numFailedTests: 0,
                  numPendingTests: 0,
                  numTodoTests: 0,
                }),
              );
            }
            return {
              stdout: JSON.stringify({
                success: true,
                numTotalTests: 1,
                numPassedTests: 1,
                numFailedTests: 0,
                numPendingTests: 0,
                numTodoTests: 0,
              }),
            };
          },
        ],
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          () => {
            state.dryCalls += 1;
            clockMs += state.dryStepMs;
            return { stdout: `Instrumented 1 source file(s) with ${state.dryCount} mutant(s)\n` };
          },
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (call) => {
            clockMs += state.runStepMs;
            const sels = call.args[call.args.indexOf("--mutate") + 1].split(",");
            writeReport(call.cwd ?? dir, sels);
            return { stdout: "" };
          },
        ],
      ],
      dir,
    );

    const makeCtx = (overrides: Partial<StageMutationContext> = {}): StageMutationContext => ({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "darwin-arm64",
      branch: "ticket/demo-01",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      testedMergeSha: "c".repeat(40),
      evaluatedSha: "c".repeat(40),
      baseFiles: ["src/a.ts", "test/crit.test.ts"],
      candidateFiles: ["src/a.ts", "test/crit.test.ts"],
      changedFiles: ["src/a.ts"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1", typescript: "7.1.0-beta" },
      mutationPolicy: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestScope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestSelection: "changed-hunks",
        budget: 40,
        concurrency: 4,
        critical: [{ id: "c1", module: "src/a.ts", case: "test/crit.test.ts", runner: "vitest" }],
      },
      gateDeclarations: [],
      host,
      env: {},
      now: () => new Date(clockMs),
      readGitBlob: async () => undefined,
      readUnifiedDiff: async () => {
        clockMs += state.startupStepMs;
        return "@@ -2,1 +2,1 @@\n-  return x;\n+  return x + 1;\n";
      },
      ...overrides,
    });

    return { state, makeCtx };
  }

  test("executeStageG6 runs fast-lane dry-run under the decoupled 1260s timeout and routes over-budget selections cleanly after long critical and dry-run steps", async () => {
    const { state, makeCtx } = createDecoupledTimeoutG6Fixture();
    await withCapturedTimeouts(async (delays) => {
      const deferred = await executeStageG6(makeCtx());
      expect(deferred.result).toMatchObject({ gate: "G6", status: "deferred", kind: "slow-lane-required" });
      expect(deferred.quality?.slowLane).toEqual({
        required: true,
        mutants: 85,
        budget: 40,
        dryRunMs: 360_000,
      });
      expect(state.dryCalls).toBe(2);
      expect(delays).toContain(1_260_000);
    });
  });

  test("executeStageG6 grants an in-budget fast-lane measurement a fresh 300s mutation cap plus the decoupled internal dry-run allowance after decoupled critical and dry-run steps", async () => {
    const { makeCtx } = createDecoupledTimeoutG6Fixture({ dryCount: 1 });
    await withCapturedTimeouts(async (delays) => {
      const fastPass = await executeStageG6(makeCtx());
      expect(fastPass.result.status, fastPass.result.reason).toBe("pass");
      expect(delays).toContain(1_260_000);
      expect(delays).toContain(1_560_000);
    });
  });

  test("executeStageG6 caps slow-lane dry-run at 1260s when remaining exceeds 1260s and records slowLane.dryRunMs on n/a", async () => {
    const { makeCtx } = createDecoupledTimeoutG6Fixture({ critStepMs: 1_000, dryStepMs: 2_500, dryCount: 12 });
    await withCapturedTimeouts(async (delays) => {
      const slowInBudget = await executeStageG6(
        makeCtx({
          mutationLane: "slow",
          gateDeclarations: [
            {
              gate: "G6",
              stage: "ci",
              leg: "darwin-arm64",
              status: "n/a",
              reason: "slow lane not required (12 <= 40)",
            },
          ],
        }),
      );
      expect(slowInBudget.result).toMatchObject({ gate: "G6", status: "n/a" });
      expect(slowInBudget.quality).toEqual({
        lane: "slow",
        slowLane: { required: false, mutants: 12, budget: 40, dryRunMs: 5_000 },
        selection: {
          rule: "changed-line (D15)",
          files: [
            {
              path: "src/a.ts",
              mode: "changed-lines",
              ranges: [{ start: 2, end: 2 }],
              selectors: ["src/a.ts:2-2"],
            },
          ],
          selectedMutants: 12,
        },
      });
      expect(delays).toContain(1_260_000);
      expect(delays).not.toContain(3_599_000);
    });
  });

  test("executeStageG6 caps slow-lane dry-run at remaining time when below 1260s and omits quality on refusal", async () => {
    const { makeCtx } = createDecoupledTimeoutG6Fixture({
      critStepMs: 0,
      startupStepMs: 3_400_000,
      dryStepMs: 1_000,
      dryCount: 85,
    });
    await withCapturedTimeouts(async (delays) => {
      const slowBadPrior = await executeStageG6(
        makeCtx({
          mutationLane: "slow",
          env: { SUPERMAN_PRIOR_FAILURES: "{bad-json" },
        }),
      );
      expect(slowBadPrior.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
      expect(slowBadPrior.quality).toBeUndefined();
      expect(delays).toContain(200_000);
      expect(delays).not.toContain(1_260_000);
    });
  });

  test("executeStageG6 deducts slow-lane startup from the 60m slow cap and fails before spawning dry-run once exhausted", async () => {
    const { state, makeCtx } = createDecoupledTimeoutG6Fixture({
      critStepMs: 0,
      startupStepMs: 3_660_000,
      dryStepMs: 1_000,
      dryCount: 85,
    });
    const beforeSlowCalls = state.dryCalls;
    const slowExhausted = await executeStageG6(makeCtx({ mutationLane: "slow" }));
    expect(slowExhausted.result.status).toBe("fail");
    expect(slowExhausted.result.reason).toContain("deadline");
    expect(state.dryCalls).toBe(beforeSlowCalls);
  });

  test("executeStageG6 enforces the 60m broad-lane cap, failing an 80m run and passing a 50m run", async () => {
    const { state, makeCtx } = createDecoupledTimeoutG6Fixture({
      startupStepMs: 0,
      critStepMs: 1_000,
      dryStepMs: 1_000,
      dryCount: 1,
      runStepMs: 3_000_000,
    });
    const broadOk = await executeStageG6(
      makeCtx({
        stage: "nightly",
        branch: "main",
        broadAuditPolicy: { status: "deferred", until: "spec/superman-v0-broad-audit", reason: "deferred" },
      }),
    );
    expect(broadOk.result.status, broadOk.result.reason).toBe("pass");
    state.runStepMs = 4_800_000;
    const broadFail = await executeStageG6(
      makeCtx({
        stage: "nightly",
        branch: "main",
        broadAuditPolicy: { status: "deferred", until: "spec/superman-v0-broad-audit", reason: "deferred" },
      }),
    );
    expect(broadFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(broadFail.result.reason).toContain("exceeded aggregate mutation deadline");
  });

  test("runRefactorReplay runnerEnv forwards trimmed non-empty ARCHGATE_BIN and SUPERMAN_DENO_BIN and omits blank values", async () => {
    const repo = makeDir("superman-replay-env-");
    const cfg = JSON.parse(
      configTemplate({
        repoKind: "ts",
        repo: "r3dlex/demo",
        approver: "alice",
        appId: 12345,
        appSlug: "demo-bot",
        requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
      }),
    );
    mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
    const baseSha = "a".repeat(40);
    const candSha = "b".repeat(40);
    const seenEnvs: (Record<string, string | undefined> | undefined)[] = [];
    const { host } = responderHost(
      [
        [({ program, args }) => program === "git" && args.includes("rev-list"), { stdout: `${candSha}\n` }],
        [
          ({ program, args }) => program === "git" && args.includes("clone"),
          ({ args }) => {
            mkdirSync(args[args.length - 1], { recursive: true });
            return { stdout: "" };
          },
        ],
        [({ program }) => program === "git", { stdout: "" }],
        [
          ({ args }) => args.includes("vitest"),
          (call) => {
            seenEnvs.push(call.env);
            return { status: 0, stdout: "ok\n" };
          },
        ],
      ],
      repo,
    );

    const forwarded = await runRefactorReplay({
      cwd: repo,
      baseSha,
      candidateSha: candSha,
      config: cfg,
      host,
      env: {
        PATH: "/usr/bin",
        ARCHGATE_BIN: "  /pinned/archgate  ",
        SUPERMAN_DENO_BIN: "  /pinned/deno  ",
      },
    });
    expect(forwarded.ok, forwarded.reason).toBe(true);
    expect(seenEnvs).toHaveLength(1);
    expect(seenEnvs[0]?.ARCHGATE_BIN).toBe("/pinned/archgate");
    expect(seenEnvs[0]?.SUPERMAN_DENO_BIN).toBe("/pinned/deno");

    const blank = await runRefactorReplay({
      cwd: repo,
      baseSha,
      candidateSha: candSha,
      config: cfg,
      host,
      env: {
        PATH: "/usr/bin",
        ARCHGATE_BIN: "   ",
        SUPERMAN_DENO_BIN: "",
      },
    });
    expect(blank.ok, blank.reason).toBe(true);
    expect(seenEnvs).toHaveLength(2);
    expect(Object.hasOwn(seenEnvs[1] ?? {}, "ARCHGATE_BIN")).toBe(false);
    expect(Object.hasOwn(seenEnvs[1] ?? {}, "SUPERMAN_DENO_BIN")).toBe(false);
  });

  function createWholeScopeRefreshFixture(initial?: {
    dryCount?: number;
    killed?: boolean;
    runStepMs?: number;
    baseRatchet?: string;
    candRatchet?: string;
  }) {
    const dir = makeDir();
    const srcA = "export function add(a: number, b: number): number {\n  return a + b;\n}\nexport const tail = 1;\n";
    writeFile(dir, "src/a.ts", srcA);
    writeFile(
      dir,
      "stryker.config.json",
      JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: ["StringLiteral"] } }),
    );
    let clockMs = Date.parse("2026-12-08T12:00:00.000Z");
    const mutatedCalls: string[][] = [];

    const strykerCfgText = JSON.stringify({
      testRunner: "vitest",
      incremental: false,
      mutator: { excludedMutations: ["StringLiteral"] },
    });
    const strykerBytes = Buffer.from(strykerCfgText, "utf8");
    const strykerOid = createHash("sha1").update(`blob ${strykerBytes.length}\0`).update(strykerBytes).digest("hex");
    const actualHash = createHash("sha256")
      .update(
        JSON.stringify({
          schema: "superman.bootstrap-quality/4",
          tools: { stryker: "10.1.1", typescript: "7.1.0-beta" },
          policies: [["stryker.config.json", `100644 blob ${strykerOid}\tstryker.config.json\0`]],
          scopes: {
            duplication: ["src/**/*.ts"],
            mutation: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequest: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequestSelection: "changed-hunks",
          },
          execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
          critical: [],
        }),
      )
      .digest("hex");

    const state = {
      dryCount: initial?.dryCount ?? 200,
      killed: initial?.killed ?? true,
      runStepMs: initial?.runStepMs ?? 4_000_000,
      baseRatchet:
        initial?.baseRatchet ?? JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: "1".repeat(64) }),
      candRatchet:
        initial?.candRatchet ??
        JSON.stringify({
          jscpdPct: 0,
          mutationScore: 100,
          qualityInputsHash: actualHash,
          decision: "gate1-preparation.md#66",
        }),
    };

    const writeReport = (cwd: string, selectors: string[]) => {
      writeFile(
        cwd,
        ".superman-ci/mutation.json",
        JSON.stringify({
          schemaVersion: "1.0",
          framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "7.1.0-beta" } },
          projectRoot: realpathSync(cwd),
          thresholds: { high: 80, low: 60, break: null },
          config: {
            inPlace: true,
            force: true,
            incremental: false,
            dryRunOnly: false,
            testRunner: "vitest",
            mutate: selectors,
            mutator: { excludedMutations: ["StringLiteral"] },
          },
          testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "kills" }] } },
          files: {
            "src/a.ts": {
              language: "typescript",
              source: srcA,
              mutants: [
                {
                  id: "m1",
                  mutatorName: "ArithmeticOperator",
                  replacement: "a - b",
                  location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
                  status: state.killed ? "Killed" : "Survived",
                  ...(state.killed ? { killedBy: ["t1"] } : {}),
                  testsCompleted: 1,
                },
                {
                  id: "m2",
                  mutatorName: "BlockStatement",
                  replacement: "{}",
                  location: { start: { line: 1, column: 50 }, end: { line: 3, column: 2 } },
                  status: state.killed ? "Killed" : "Survived",
                  ...(state.killed ? { killedBy: ["t1"] } : {}),
                  testsCompleted: 1,
                },
              ],
            },
          },
        }),
      );
    };

    const { host } = responderHost(
      [
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          () => ({ stdout: `Instrumented 1 source file(s) with ${state.dryCount} mutant(s)\n` }),
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (c) => {
            clockMs += state.runStepMs;
            const sels = c.args[c.args.indexOf("--mutate") + 1].split(",");
            mutatedCalls.push(sels);
            writeReport(c.cwd ?? dir, sels);
            return { stdout: "" };
          },
        ],
      ],
      dir,
    );

    const baseSha = "a".repeat(40);
    const candSha = "c".repeat(40);
    const makeCtx = (overrides: Partial<StageMutationContext> = {}): StageMutationContext => ({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "spec/superman-v0-decision-66",
      baseSha,
      headSha: "b".repeat(40),
      testedMergeSha: candSha,
      evaluatedSha: candSha,
      baseFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
      changedFiles: ["stryker.config.json", "superman.ratchet.json"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1", typescript: "7.1.0-beta" },
      mutationPolicy: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestScope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestSelection: "changed-hunks",
        budget: 40,
        concurrency: 4,
        critical: [],
      },
      gateDeclarations: [
        { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "no changed product mutation scope" },
      ],
      host,
      env: {},
      now: () => new Date(clockMs),
      readGitBlob: async (sha, path) => {
        if (path === "superman.ratchet.json") return sha === baseSha ? state.baseRatchet : state.candRatchet;
        if (path === "stryker.config.json") return strykerCfgText;
        return undefined;
      },
      readUnifiedDiff: async () => "",
      ...overrides,
    });
    return { state, mutatedCalls, actualHash, makeCtx };
  }

  test("executeStageG6 routes an over-budget spec baseline refresh with zero src edits to g6-slow instead of n/a", async () => {
    const { makeCtx } = createWholeScopeRefreshFixture();
    const routed = await executeStageG6(makeCtx());
    expect(routed.result).toMatchObject({ gate: "G6", status: "deferred", kind: "slow-lane-required" });
  });

  test("executeStageG6 completes a whole-scope spec baseline refresh on the slow lane under the slow-refresh cap", async () => {
    const { mutatedCalls, makeCtx } = createWholeScopeRefreshFixture({ dryCount: 2 });
    const slowRefresh = await executeStageG6(
      makeCtx({ mutationLane: "slow", mutationPolicy: { ...makeCtx().mutationPolicy, budget: 1 } }),
    );
    expect(slowRefresh.result.status, slowRefresh.result.reason).toBe("pass");
    expect(mutatedCalls).toContainEqual(["src/a.ts"]);
    expect(slowRefresh.quality).toMatchObject({
      floor: { from: 80, to: 100, decision: "gate1-preparation.md#66" },
    });
  });

  test("executeStageG6 passes a proposed baseline refresh whose recorded score lies below the measured score and above the approved one", async () => {
    const { state, actualHash, makeCtx } = createWholeScopeRefreshFixture({ dryCount: 2, runStepMs: 1_000 });
    state.candRatchet = JSON.stringify({
      jscpdPct: 0,
      mutationScore: 99,
      qualityInputsHash: actualHash,
      decision: "gate1-preparation.md#66",
    });
    const aboveRecorded = await executeStageG6(makeCtx());
    expect(aboveRecorded.result.status, aboveRecorded.result.reason).toBe("pass");
    expect(aboveRecorded.quality).toMatchObject({
      ratchetRefresh: { recorded: 99, approved: 80, measured: 100, gap: 1, Killed: 2, totalMutants: 2 },
    });
  });

  test("executeStageG6 refuses a baseline refresh on a non-spec branch", async () => {
    const { makeCtx } = createWholeScopeRefreshFixture({ dryCount: 2, runStepMs: 1_000 });
    const nonSpecRefresh = await executeStageG6(makeCtx({ branch: "ticket/demo-01" }));
    expect(nonSpecRefresh.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  });

  test("executeStageG6 passes a 66.7m whole-scope ratchet tightening with zero src edits on the slow lane, beyond the standard 60m cap", async () => {
    const { state, actualHash, makeCtx } = createWholeScopeRefreshFixture({ dryCount: 2, runStepMs: 4_000_000 });
    state.baseRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: actualHash });
    state.candRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: actualHash });
    const tightSlowOk = await executeStageG6(
      makeCtx({
        branch: "ticket/demo-01",
        mutationLane: "slow",
        mutationPolicy: { ...makeCtx().mutationPolicy, budget: 1 },
        changedFiles: ["superman.ratchet.json"],
      }),
    );
    expect(tightSlowOk.result.status, tightSlowOk.result.reason).toBe("pass");
    expect(tightSlowOk.quality).toMatchObject({ ratchetTightening: { mutationScore: 100 } });
  });

  test("executeStageG6 measures whole-scope ratchet tightening with zero src edits on the normal lane under a 25m deadline", async () => {
    const { state, actualHash, makeCtx } = createWholeScopeRefreshFixture({ dryCount: 2, runStepMs: 1_000 });
    state.baseRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: actualHash });
    state.candRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: actualHash });
    const tightOk = await executeStageG6(
      makeCtx({ branch: "ticket/demo-01", changedFiles: ["superman.ratchet.json"] }),
    );
    expect(tightOk.result.status, tightOk.result.reason).toBe("pass");
    expect(tightOk.quality).toMatchObject({ ratchetTightening: { mutationScore: 100 } });
    expect(tightOk.quality?.mutationBudget).toMatchObject({ targetMs: 120_000, deadlineMs: 1_500_000 });
  });

  test("executeStageG6 fails closed as policy-refusal when whole-scope ratchet tightening measures below the proposed score", async () => {
    const { state, actualHash, makeCtx } = createWholeScopeRefreshFixture({
      dryCount: 2,
      killed: false,
      runStepMs: 1_000,
    });
    state.baseRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: actualHash });
    state.candRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: actualHash });
    const tightFail = await executeStageG6(
      makeCtx({ branch: "ticket/demo-01", changedFiles: ["superman.ratchet.json"] }),
    );
    expect(tightFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(tightFail.result.reason).toContain("below proposed");
  });

  function createInstrumentedCountG6Ctx(dryCount: number): StageMutationContext {
    const dir = makeDir();
    const srcA = 'export function tag(x: number): string {\n  return x > 0 ? "ok" : "no";\n}\n';
    writeFile(dir, "src/a.ts", srcA);
    writeFile(
      dir,
      "stryker.config.json",
      JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: ["StringLiteral"] } }),
    );
    const { host } = responderHost(
      [
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          () => ({ stdout: `Instrumented 1 source file(s) with ${dryCount} mutant(s)\n` }),
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (c) => {
            const sels = c.args[c.args.indexOf("--mutate") + 1].split(",");
            writeFile(
              c.cwd ?? dir,
              ".superman-ci/mutation.json",
              JSON.stringify({
                schemaVersion: "1.0",
                framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "7.1.0-beta" } },
                projectRoot: realpathSync(c.cwd ?? dir),
                thresholds: { high: 80, low: 60, break: null },
                config: {
                  inPlace: true,
                  force: true,
                  incremental: false,
                  dryRunOnly: false,
                  testRunner: "vitest",
                  mutate: sels,
                  mutator: { excludedMutations: ["StringLiteral"] },
                },
                testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "kills" }] } },
                files: {
                  "src/a.ts": {
                    language: "typescript",
                    source: srcA,
                    mutants: [
                      {
                        id: "m1",
                        mutatorName: "EqualityOperator",
                        replacement: "x >= 0",
                        location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
                        status: "Killed",
                        killedBy: ["t1"],
                        testsCompleted: 1,
                      },
                      {
                        id: "m2",
                        mutatorName: "StringLiteral",
                        replacement: '""',
                        location: { start: { line: 2, column: 18 }, end: { line: 2, column: 22 } },
                        status: "Ignored",
                        statusReason: 'Ignored because of excluded mutation "StringLiteral"',
                      },
                    ],
                  },
                },
              }),
            );
            return { stdout: "" };
          },
        ],
      ],
      dir,
    );

    return {
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/demo-01",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      testedMergeSha: "c".repeat(40),
      evaluatedSha: "c".repeat(40),
      baseFiles: ["src/a.ts"],
      candidateFiles: ["src/a.ts"],
      changedFiles: ["src/a.ts"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1", typescript: "7.1.0-beta" },
      mutationPolicy: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestScope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestSelection: "changed-hunks",
        budget: 40,
        concurrency: 4,
        critical: [],
      },
      gateDeclarations: [],
      host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async () => undefined,
      readUnifiedDiff: async () => '@@ -2,1 +2,1 @@\n-  return "no";\n+  return x > 0 ? "ok" : "no";\n',
    };
  }

  test("executeStageG6 passes when measured mutants plus excluded mutants equal the dry-run count", async () => {
    const ok = await executeStageG6(createInstrumentedCountG6Ctx(2));
    expect(ok.result.status, ok.result.reason).toBe("pass");
  });

  test("executeStageG6 fails as incomplete-report when measured plus excluded mutants differ from the dry-run count", async () => {
    const mismatch = await executeStageG6(createInstrumentedCountG6Ctx(5));
    expect(mismatch.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(mismatch.result.reason).toContain("instrumented 2 mutant(s), not the 5");
  });

  function createLiveRepoRatchetHarness() {
    const repoRoot = process.env.SUPERMAN_REPO_ROOT?.trim() || process.cwd();
    const boot = JSON.parse(readFileSync(join(repoRoot, ".superman/ci/bootstrap.json"), "utf8")) as {
      tools: Record<string, string>;
      policyInputs: string[];
      quality: {
        duplication: { corpus: string };
        mutation: {
          scope: string[];
          pullRequestScope?: string[];
          pullRequestSelection?: "changed-hunks" | "risk-affected";
          budget?: number;
          concurrency?: number;
          critical: { id: string; module: string; case: string; runner: "vitest" | "node-test" }[];
        };
      };
    };
    const tracked = runGitSync(repoRoot, ["ls-tree", "-r", "--name-only", "-z", "HEAD"], {
      env: process.env,
    })
      .split("\0")
      .filter(Boolean);
    const { host: repoHost } = responderHost(
      [
        [
          ({ args }) => args.includes("vitest"),
          ({ args }) => {
            const outIdx = args.indexOf("--outputFile");
            if (outIdx >= 0) {
              writeFileSync(
                args[outIdx + 1],
                JSON.stringify({
                  success: true,
                  numTotalTests: 1,
                  numPassedTests: 1,
                  numFailedTests: 0,
                  numPendingTests: 0,
                }),
              );
            }
            return { stdout: "" };
          },
        ],
      ],
      repoRoot,
    );
    const repoSha = runGitSync(repoRoot, ["rev-parse", "HEAD"], { env: process.env }).trim();
    const liveScanDir = makeDir("superman-live-scan-");
    writeFile(
      liveScanDir,
      "stryker.config.json",
      runGitSync(repoRoot, ["show", "HEAD:stryker.config.json"], { env: process.env }),
    );
    for (const c of boot.quality.mutation.critical) {
      writeFile(liveScanDir, c.case, "export {};\n");
      writeFile(liveScanDir, c.module, "export {};\n");
    }
    const resolveLiveBaseSha = (): string => {
      const declared = process.env.BASE_SHA?.trim();
      if (declared) return declared;
      for (const args of [
        ["merge-base", "HEAD", "origin/main"],
        ["rev-parse", "HEAD^"],
      ]) {
        try {
          const sha = runGitSync(repoRoot, args, { env: process.env }).trim();
          if (sha) return sha;
        } catch {}
      }
      return repoSha;
    };
    const resolveLiveBranch = (): string => {
      const declared = process.env.HEAD_REF?.trim();
      if (declared) return declared;
      try {
        const branch = runGitSync(repoRoot, ["branch", "--show-current"], { env: process.env }).trim();
        if (branch) return branch;
      } catch {}
      return "ticket/superman-v0-45";
    };
    const runLiveRepoG6 = (
      overrideBlob?: (path: string, sha: string) => string | undefined,
      branch: string = resolveLiveBranch(),
      baseShaOverride?: string,
    ) => {
      const liveBaseSha = baseShaOverride ?? resolveLiveBaseSha();
      return executeStageG6({
        root: repoRoot,
        scanRoot: liveScanDir,
        stage: "ci",
        leg: "linux-x64",
        branch,
        baseSha: liveBaseSha,
        headSha: repoSha,
        testedMergeSha: repoSha,
        evaluatedSha: repoSha,
        baseFiles: tracked,
        candidateFiles: tracked,
        changedFiles: [],
        policyInputs: boot.policyInputs,
        hasDeclaredPolicyInputs: true,
        duplicationCorpus: boot.quality.duplication.corpus,
        tools: boot.tools,
        mutationPolicy: boot.quality.mutation,
        gateDeclarations: [
          { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "no changed product mutation scope" },
        ],
        host: repoHost,
        env: {},
        now: FIXED_NOW,
        readGitBlob: async (sha, path) => {
          const ov = overrideBlob?.(path, sha);
          if (ov !== undefined) return ov;
          try {
            return runGitSync(repoRoot, ["show", `${sha}:${path}`], { env: process.env });
          } catch {
            return undefined;
          }
        },
        readUnifiedDiff: async () => "",
      });
    };
    const readCandidateRatchet = (): string => {
      try {
        return runGitSync(repoRoot, ["show", `${repoSha}:superman.ratchet.json`], { env: process.env });
      } catch {
        return readFileSync(join(repoRoot, "superman.ratchet.json"), "utf8");
      }
    };
    const ratchetDiffersFromBase = (baseSha: string): boolean => {
      try {
        return (
          runGitSync(repoRoot, ["show", `${baseSha}:superman.ratchet.json`], { env: process.env }).trim() !==
          readCandidateRatchet().trim()
        );
      } catch {
        return true;
      }
    };
    const resolveParityBaseSha = (): string => {
      const liveBaseSha = resolveLiveBaseSha();
      return ratchetDiffersFromBase(liveBaseSha) ? repoSha : liveBaseSha;
    };
    return {
      repoRoot,
      repoSha,
      tracked,
      boot,
      resolveLiveBaseSha,
      resolveParityBaseSha,
      runLiveRepoG6,
      readCandidateRatchet,
      ratchetDiffersFromBase,
    };
  }

  function createSyntheticRatchetG6Harness() {
    const dir = makeDir();
    writeFile(dir, "src/a.ts", "export const a = 1;\n");
    const strykerText = JSON.stringify({
      testRunner: "vitest",
      incremental: false,
      mutator: { excludedMutations: [] },
    });
    writeFile(dir, "stryker.config.json", strykerText);
    const strykerBytes = Buffer.from(strykerText, "utf8");
    const strykerOid = createHash("sha1").update(`blob ${strykerBytes.length}\0`).update(strykerBytes).digest("hex");
    const baseHash = createHash("sha256")
      .update(
        JSON.stringify({
          schema: "superman.bootstrap-quality/3",
          tools: { stryker: "10.1.1" },
          policies: [["stryker.config.json", `100644 blob ${strykerOid}\tstryker.config.json\0`]],
          scopes: {
            duplication: ["src/**/*.ts"],
            mutation: ["src/**/*.ts"],
            pullRequest: ["src/**/*.ts"],
            pullRequestSelection: "changed-hunks",
          },
          execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
          critical: [],
          checker: "superman-cli",
          snapshotRunner: "superman-cli",
        }),
      )
      .digest("hex");
    const validBase = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: baseHash });
    const { host } = responderHost([], dir);
    const runG6 = (
      baseBlob: string | undefined,
      candBlob: string | undefined,
      overrides: Partial<StageMutationContext> = {},
    ) =>
      executeStageG6({
        root: dir,
        scanRoot: dir,
        stage: "ci",
        leg: "linux-x64",
        branch: "spec/demo-refresh",
        baseSha: "a".repeat(40),
        headSha: "b".repeat(40),
        testedMergeSha: "c".repeat(40),
        evaluatedSha: "c".repeat(40),
        baseFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
        candidateFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
        changedFiles: ["superman.ratchet.json"],
        policyInputs: ["stryker.config.json"],
        tools: { stryker: "10.1.1" },
        mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
        gateDeclarations: [],
        host,
        env: {},
        now: FIXED_NOW,
        readGitBlob: async (sha, p) => {
          if (p === "superman.ratchet.json") return sha === "a".repeat(40) ? baseBlob : candBlob;
          if (p === "stryker.config.json") return strykerText;
          return undefined;
        },
        readUnifiedDiff: async () => "",
        ...overrides,
      });
    return { dir, strykerText, baseHash, validBase, runG6 };
  }

  test("executeStageG6 matches the live repository superman.ratchet.json qualityInputsHash byte-for-byte", async () => {
    const { resolveParityBaseSha, runLiveRepoG6 } = createLiveRepoRatchetHarness();
    const liveOk = await runLiveRepoG6(undefined, undefined, resolveParityBaseSha());
    expect(liveOk.result, JSON.stringify(liveOk.result)).toMatchObject({
      gate: "G6",
      status: "n/a",
      reason: "no changed product mutation scope",
    });
  });

  test("executeStageG6 refuses a live ratchet refresh on a ticket branch and takes it to whole-scope measurement on a spec branch", async () => {
    const { repoRoot, repoSha, tracked, boot, resolveLiveBaseSha, runLiveRepoG6, readCandidateRatchet } =
      createLiveRepoRatchetHarness();
    const liveBaseSha = resolveLiveBaseSha();
    const mutateBaseRatchet = (baseSha: string) => {
      let mutated = false;
      return (path: string, sha: string) => {
        if (path !== "superman.ratchet.json" || sha !== baseSha || mutated) return undefined;
        mutated = true;
        const liveRatchet = JSON.parse(readCandidateRatchet()) as { qualityInputsHash: string };
        liveRatchet.qualityInputsHash =
          liveRatchet.qualityInputsHash === "f".repeat(64) ? "0".repeat(64) : "f".repeat(64);
        return JSON.stringify(liveRatchet);
      };
    };
    const liveTicketKindRefresh = await runLiveRepoG6(
      mutateBaseRatchet(liveBaseSha),
      "ticket/superman-v0-45",
      liveBaseSha,
    );
    expect(liveTicketKindRefresh.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(liveTicketKindRefresh.result.reason).toContain(
      "only a spec-kind PR can initialize or refresh a recorded baseline",
    );

    const liveHashV4Res = await computeQualityInputsHash(
      {
        root: repoRoot,
        scanRoot: repoRoot,
        evaluatedSha: repoSha,
        baseFiles: tracked,
        candidateFiles: tracked,
        policyInputs: boot.policyInputs,
        hasDeclaredPolicyInputs: true,
        duplicationCorpus: boot.quality.duplication.corpus,
        tools: boot.tools,
        mutationPolicy: boot.quality.mutation,
        readGitBlob: async (sha: string, path: string) => {
          try {
            return runGitSync(repoRoot, ["show", `${sha}:${path}`], { env: process.env });
          } catch {
            return undefined;
          }
        },
      },
      4,
    );
    expect(liveHashV4Res.ok).toBe(true);
    const liveHashV4 = liveHashV4Res.ok ? liveHashV4Res.hash : "";

    let specBaseMutated = false;
    const liveSpecKindRefresh = await runLiveRepoG6(
      (path, sha) => {
        if (path !== "superman.ratchet.json") return undefined;
        const liveRatchet = JSON.parse(readCandidateRatchet()) as { qualityInputsHash: string };
        if (sha === liveBaseSha && !specBaseMutated) {
          specBaseMutated = true;
          liveRatchet.qualityInputsHash =
            liveRatchet.qualityInputsHash === "f".repeat(64) ? "0".repeat(64) : "f".repeat(64);
          return JSON.stringify(liveRatchet);
        }
        liveRatchet.qualityInputsHash = liveHashV4;
        return JSON.stringify(liveRatchet);
      },
      "spec/superman-v0-ratchet-refresh",
      liveBaseSha,
    );
    expect(liveSpecKindRefresh.result.gate).toBe("G6");
    expect(liveSpecKindRefresh.result.kind).not.toBe("policy-refusal");
    expect(liveSpecKindRefresh.result.selectionRule).toBe("whole-scope");
    expect(liveSpecKindRefresh.result.reason ?? "").not.toContain(
      "only a spec-kind PR can initialize or refresh a recorded baseline",
    );
    expect(liveSpecKindRefresh.result.reason ?? "").not.toContain("qualityInputsHash mismatch");
    expect(liveSpecKindRefresh.result.reason ?? "").not.toContain("does not match measured");
  });

  test("executeStageG6 refuses a live change to .jscpd.json or the mutation budget without a ratchet refresh", async () => {
    const { repoRoot, resolveParityBaseSha, runLiveRepoG6 } = createLiveRepoRatchetHarness();
    const parityBaseSha = resolveParityBaseSha();

    const liveDrift = await runLiveRepoG6(
      (p) => (p === ".jscpd.json" ? '{"minTokens":50,"minLines":5,"extra":1}\n' : undefined),
      undefined,
      parityBaseSha,
    );
    expect(liveDrift.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(liveDrift.result.reason).toContain("qualityInputsHash mismatch");

    let budgetReads = 0;
    const liveSiblingKey = await runLiveRepoG6(
      (p) => {
        if (p !== ".superman/ci/bootstrap.json") return undefined;
        budgetReads += 1;
        return budgetReads === 1
          ? readFileSync(join(repoRoot, p), "utf8").replace(/("budget"\s*:\s*)\d+/u, "$141")
          : undefined;
      },
      undefined,
      parityBaseSha,
    );
    expect(liveSiblingKey.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(liveSiblingKey.result.reason).toContain("qualityInputsHash mismatch");
  });

  test("executeStageG6 keeps the live qualityInputsHash valid when only concurrency or timeoutFactor changes", async () => {
    const { repoRoot, resolveParityBaseSha, runLiveRepoG6 } = createLiveRepoRatchetHarness();
    const parityBaseSha = resolveParityBaseSha();
    let bootstrapReads = 0;
    const liveConcurrency = await runLiveRepoG6(
      (p) => {
        if (p !== ".superman/ci/bootstrap.json") return undefined;
        bootstrapReads += 1;
        return bootstrapReads === 1
          ? readFileSync(join(repoRoot, p), "utf8").replace(/("concurrency"\s*:\s*)\d+/u, "$112")
          : undefined;
      },
      undefined,
      parityBaseSha,
    );
    expect(liveConcurrency.result).toMatchObject({
      gate: "G6",
      status: "n/a",
      reason: "no changed product mutation scope",
    });

    let strykerReads = 0;
    const liveTimeoutFactor = await runLiveRepoG6(
      (p) => {
        if (p !== "stryker.config.json") return undefined;
        strykerReads += 1;
        return strykerReads === 1
          ? readFileSync(join(repoRoot, p), "utf8").replace(/("timeoutFactor"\s*:\s*)\d+/u, "$16")
          : undefined;
      },
      undefined,
      parityBaseSha,
    );
    expect(liveTimeoutFactor.result).toMatchObject({
      gate: "G6",
      status: "n/a",
      reason: "no changed product mutation scope",
    });
  });

  test("executeStageG6 reads the live base ratchet at BASE_SHA when set, at the derived merge base when unset, and stryker.config.json only at the evaluated commit", async () => {
    const { repoRoot, repoSha, runLiveRepoG6, ratchetDiffersFromBase } = createLiveRepoRatchetHarness();
    const baseForEnv = runGitSync(repoRoot, ["rev-parse", "HEAD~1"], { env: process.env }).trim();
    const savedBaseSha = process.env.BASE_SHA;
    try {
      process.env.BASE_SHA = repoSha;
      const liveSameBase = await runLiveRepoG6();
      expect(liveSameBase.result).toMatchObject({
        gate: "G6",
        status: "n/a",
        reason: "no changed product mutation scope",
      });
      process.env.BASE_SHA = baseForEnv;
      const seenWithBase: string[] = [];
      const strykerWithBase: string[] = [];
      await runLiveRepoG6((p, sha) => {
        if (p === "superman.ratchet.json") seenWithBase.push(sha);
        if (p === "stryker.config.json") strykerWithBase.push(sha);
        return undefined;
      });
      expect(seenWithBase).toContain(baseForEnv);
      expect(strykerWithBase).toEqual([repoSha]);
      delete process.env.BASE_SHA;
      const seenWithoutBase: string[] = [];
      const liveUnsetBase = await runLiveRepoG6((p, sha) => {
        if (p === "superman.ratchet.json") seenWithoutBase.push(sha);
        return undefined;
      });
      const derivedBase = (() => {
        for (const args of [
          ["merge-base", "HEAD", "origin/main"],
          ["rev-parse", "HEAD^"],
        ]) {
          try {
            const sha = runGitSync(repoRoot, args, { env: process.env }).trim();
            if (sha) return sha;
          } catch {}
        }
        return repoSha;
      })();
      expect(seenWithoutBase).toContain(repoSha);
      expect(seenWithoutBase).toContain(derivedBase);
      if (ratchetDiffersFromBase(derivedBase)) {
        expect(liveUnsetBase.result.gate).toBe("G6");
        expect(liveUnsetBase.result.reason ?? "").not.toContain("qualityInputsHash mismatch");
      } else {
        expect(liveUnsetBase.result).toMatchObject({
          gate: "G6",
          status: "n/a",
          reason: "no changed product mutation scope",
        });
      }
    } finally {
      if (savedBaseSha === undefined) delete process.env.BASE_SHA;
      else process.env.BASE_SHA = savedBaseSha;
    }
  });

  test("executeStageG6 refuses malformed candidate ratchet JSON", async () => {
    const { validBase, runG6 } = createSyntheticRatchetG6Harness();
    const badJson = await runG6(validBase, "{not-json");
    expect(badJson.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(badJson.result.reason).toContain("malformed candidate superman.ratchet.json");
  });

  test("executeStageG6 refuses non-object, extra-key, out-of-range, bad-hash, and bad-decision ratchet blobs", async () => {
    const { baseHash, validBase, runG6 } = createSyntheticRatchetG6Harness();
    for (const [label, blob] of [
      ["array", "[]"],
      ["extra key", JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: baseHash, bogus: 1 })],
      ["jscpd > 100", JSON.stringify({ jscpdPct: 101, mutationScore: 80, qualityInputsHash: baseHash })],
      ["score < 0", JSON.stringify({ jscpdPct: 0, mutationScore: -1, qualityInputsHash: baseHash })],
      ["bad hash", JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: "short" })],
      [
        "bad decision",
        JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: baseHash, decision: "nope" }),
      ],
    ] as const) {
      const r = await runG6(validBase, blob);
      expect(r.result.status, label).toBe("fail");
      expect(r.result.kind, label).toBe("policy-refusal");
    }
  });

  test("executeStageG6 refuses deletion of superman.ratchet.json when a base ratchet exists", async () => {
    const { validBase, runG6 } = createSyntheticRatchetG6Harness();
    const deleted = await runG6(validBase, undefined);
    expect(deleted.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(deleted.result.reason).toContain("cannot be deleted");
  });

  test("executeStageG6 refuses base-hash drift without a refresh", async () => {
    const { runG6 } = createSyntheticRatchetG6Harness();
    const drifted = await runG6(
      JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: "9".repeat(64) }),
      JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: "9".repeat(64) }),
    );
    expect(drifted.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(drifted.result.reason).toContain("qualityInputsHash mismatch");
  });

  test("executeStageG6 refuses a proposed refresh with a forged qualityInputsHash", async () => {
    const { runG6 } = createSyntheticRatchetG6Harness();
    const badProposedHash = await runG6(
      JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: "9".repeat(64) }),
      JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: "8".repeat(64), decision: "gate1#68" }),
    );
    expect(badProposedHash.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(badProposedHash.result.reason).toContain("qualityInputsHash");
  });

  test("executeStageG6 refuses a proposed refresh without a decision citation", async () => {
    const { baseHash, runG6 } = createSyntheticRatchetG6Harness();
    const noDecision = await runG6(
      JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: "9".repeat(64) }),
      JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: baseHash }),
    );
    expect(noDecision.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(noDecision.result.reason).toContain("cite the decision");
  });

  test("executeStageG6 refuses a symlinked policy input, an unlisted tsconfig extends, and a config module that reads a file or imports an unlisted module", async () => {
    const { dir, strykerText, validBase, runG6 } = createSyntheticRatchetG6Harness();
    writeFile(dir, "extra.json", "{}");
    symlinkSync(join(dir, "extra.json"), join(dir, "link.json"));
    const symRes = await runG6(validBase, validBase, {
      policyInputs: ["stryker.config.json", "link.json"],
      readGitBlob: async (_sha, p) =>
        p === "superman.ratchet.json" ? validBase : p === "link.json" ? "{}" : strykerText,
    });
    expect(symRes.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(symRes.result.reason).toContain("not a symlink");

    const unlistedExtends = await runG6(validBase, validBase, {
      policyInputs: ["stryker.config.json", "tsconfig.json"],
      readGitBlob: async (_sha, p) =>
        p === "superman.ratchet.json"
          ? validBase
          : p === "tsconfig.json"
            ? JSON.stringify({ extends: "./unlisted.json" })
            : strykerText,
    });
    expect(unlistedExtends.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(unlistedExtends.result.reason).toContain("unmodeled quality policy input");

    const dynamicJs = await runG6(validBase, validBase, {
      policyInputs: ["stryker.config.json", "vitest.config.ts"],
      readGitBlob: async (_sha, p) =>
        p === "superman.ratchet.json"
          ? validBase
          : p === "vitest.config.ts"
            ? "export default readFileSync('x');"
            : strykerText,
    });
    expect(dynamicJs.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(dynamicJs.result.reason).toContain("unmodeled quality policy input");

    const staticUnlistedJs = await runG6(validBase, validBase, {
      policyInputs: ["stryker.config.json", "vitest.config.ts"],
      readGitBlob: async (_sha, p) =>
        p === "superman.ratchet.json"
          ? validBase
          : p === "vitest.config.ts"
            ? 'import "./secret.ts"; export default {};'
            : strykerText,
    });
    expect(staticUnlistedJs.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(staticUnlistedJs.result.reason).toContain("unmodeled quality policy input");
  });

  function createCombinedTighteningFixture(initial?: {
    dryScopeCount?: number;
    dryFullCount?: number;
    tamperOnDryRun?: boolean;
    killByTest?: string;
    mutantStatus?: "Killed" | "Survived";
  }) {
    const dir = makeDir();
    const srcA = "export function add(a: number, b: number): number {\n  return a + b;\n}\nexport const tail = 1;\n";
    const srcB = "export function sub(a: number, b: number): number {\n  return a - b;\n}\n";
    writeFile(dir, "src/a.ts", srcA);
    writeFile(dir, "src/b.ts", srcB);
    const strykerCfg = JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: [] } });
    writeFile(dir, "stryker.config.json", strykerCfg);
    writeFile(
      dir,
      ".superman/ci/critical-campaign.json",
      JSON.stringify({
        version: 1,
        root: "src",
        groups: [
          {
            id: "grp-crit",
            name: "Critical",
            platform: "linux-x64",
            case: "test/a.test.ts",
            spans: [
              {
                module: "a.ts",
                anchor: "return a + b;",
                faults: [
                  {
                    replaced: "a + b",
                    mutatorName: "ArithmeticOperator",
                    replacement: "a - b",
                    case: "kills intended",
                  },
                ],
              },
            ],
          },
        ],
      }),
    );

    const strykerBytes = Buffer.from(strykerCfg, "utf8");
    const strykerOid = createHash("sha1").update(`blob ${strykerBytes.length}\0`).update(strykerBytes).digest("hex");
    const actualHash = createHash("sha256")
      .update(
        JSON.stringify({
          schema: "superman.bootstrap-quality/4",
          tools: { stryker: "10.1.1", typescript: "7.1.0-beta" },
          policies: [["stryker.config.json", `100644 blob ${strykerOid}\tstryker.config.json\0`]],
          scopes: {
            duplication: ["src/**/*.ts"],
            mutation: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequest: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequestSelection: "changed-hunks",
          },
          execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
          critical: [],
        }),
      )
      .digest("hex");

    const state = {
      dryScopeCount: initial?.dryScopeCount ?? 1,
      dryFullCount: initial?.dryFullCount ?? 1,
      dryWholeCount: 20,
      tamperOnDryRun: initial?.tamperOnDryRun ?? false,
      killByTest: initial?.killByTest ?? "t-intended",
      mutantStatus: (initial?.mutantStatus ?? "Killed") as "Killed" | "Survived",
      baseRatchet: JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: actualHash }),
      candRatchet: JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: actualHash }),
    };
    const dryArgsSeen: string[][] = [];

    const { host } = responderHost(
      [
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          (c) => {
            dryArgsSeen.push([...c.args]);
            if (state.tamperOnDryRun) writeFile(c.cwd ?? dir, "src/a.ts", "// left mutated\n");
            const mutate = c.args[c.args.indexOf("--mutate") + 1];
            const ranged = mutate.includes(":");
            const cnt = ranged
              ? state.dryScopeCount
              : mutate === "src/a.ts,src/b.ts"
                ? state.dryFullCount
                : state.dryWholeCount;
            return { stdout: `Instrumented ${mutate.split(",").length} source file(s) with ${cnt} mutant(s)\n` };
          },
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (c) => {
            const sels = c.args[c.args.indexOf("--mutate") + 1].split(",");
            const filesMap: Record<string, unknown> = {};
            for (const f of sels.map((sel) => sel.split(":")[0])) {
              filesMap[f] = {
                language: "typescript",
                source: readFileSync(join(c.cwd ?? dir, f), "utf8"),
                mutants: [
                  {
                    id: `m-${f}`,
                    mutatorName: f === "src/a.ts" ? "ArithmeticOperator" : "BlockStatement",
                    replacement: f === "src/a.ts" ? "a - b" : "{}",
                    location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
                    status: f === "src/a.ts" ? state.mutantStatus : "Killed",
                    ...(f === "src/a.ts" && state.mutantStatus === "Killed"
                      ? { killedBy: [state.killByTest], testsCompleted: 1 }
                      : f !== "src/a.ts"
                        ? { killedBy: ["t-b"], testsCompleted: 1 }
                        : { testsCompleted: 1 }),
                  },
                ],
              };
            }
            writeFile(
              c.cwd ?? dir,
              ".superman-ci/mutation.json",
              JSON.stringify({
                schemaVersion: "1.0",
                framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "7.1.0-beta" } },
                projectRoot: realpathSync(c.cwd ?? dir),
                thresholds: { high: 80, low: 60, break: null },
                config: {
                  inPlace: true,
                  force: true,
                  incremental: false,
                  dryRunOnly: false,
                  testRunner: "vitest",
                  mutate: sels,
                  mutator: { excludedMutations: [] },
                },
                testFiles: {
                  "test/a.test.ts": {
                    tests: [
                      { id: "t-intended", name: "kills intended" },
                      { id: "t-wrong", name: "kills wrong" },
                      { id: "t-b", name: "kills b" },
                    ],
                  },
                },
                files: filesMap,
              }),
            );
            return { stdout: "" };
          },
        ],
      ],
      dir,
    );

    const baseSha = "a".repeat(40);
    const candSha = "c".repeat(40);
    const makeCtx = (overrides: Partial<StageMutationContext> = {}): StageMutationContext => ({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/demo-01",
      baseSha,
      headSha: "b".repeat(40),
      testedMergeSha: candSha,
      evaluatedSha: candSha,
      baseFiles: ["src/a.ts", "src/b.ts", "stryker.config.json", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "src/b.ts", "stryker.config.json", "superman.ratchet.json"],
      changedFiles: ["src/a.ts", "superman.ratchet.json"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1", typescript: "7.1.0-beta" },
      mutationPolicy: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestScope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestSelection: "changed-hunks",
        budget: 40,
        concurrency: 3,
        critical: [],
      },
      gateDeclarations: [],
      host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async (sha, p) => {
        if (p === "superman.ratchet.json") return sha === baseSha ? state.baseRatchet : state.candRatchet;
        if (p === "stryker.config.json") return strykerCfg;
        return undefined;
      },
      readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
      ...overrides,
    });
    return { state, actualHash, dryArgsSeen, makeCtx };
  }

  test("executeStageG6 routes changed-hunks tightening to g6-slow when combined changed-line and full counts exceed budget and forwards concurrency to dry-run", async () => {
    const { dryArgsSeen, makeCtx } = createCombinedTighteningFixture({ dryScopeCount: 10, dryFullCount: 35 });
    const routedCombined = await executeStageG6(makeCtx());
    expect(routedCombined.result).toMatchObject({ gate: "G6", status: "deferred", kind: "slow-lane-required" });
    expect(dryArgsSeen[0]).toContain("--concurrency");
    expect(dryArgsSeen[0]).toContain("3");
  });

  test("executeStageG6 fails closed when a dry-run leaves a source file mutated", async () => {
    const { makeCtx } = createCombinedTighteningFixture({
      dryScopeCount: 10,
      dryFullCount: 35,
      tamperOnDryRun: true,
    });
    const tampered = await executeStageG6(makeCtx());
    expect(tampered.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(tampered.result.reason).toContain("did not restore src/a.ts");
  });

  test("executeStageG6 blocks as critical-survivor when a named fault is killed by an unintended test", async () => {
    const { makeCtx } = createCombinedTighteningFixture({
      dryScopeCount: 1,
      dryFullCount: 2,
      killByTest: "t-wrong",
    });
    const wrongKill = await executeStageG6(makeCtx());
    expect(wrongKill.result).toMatchObject({ gate: "G6", status: "fail", kind: "critical-survivor" });
  });

  test("executeStageG6 fails instrumented-count verification when whole-scope tightening dry-run and measured counts disagree", async () => {
    const { makeCtx } = createCombinedTighteningFixture({
      dryScopeCount: 1,
      dryFullCount: 9,
      killByTest: "t-intended",
    });
    const fullCountMismatch = await executeStageG6(makeCtx());
    expect(fullCountMismatch.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(fullCountMismatch.result.reason).toContain("instrumented 2 mutant(s), not the 9");
  });

  test("executeStageG6 blocks a whole-scope proposed refresh as critical-survivor when a named fault survives", async () => {
    const { state, actualHash, makeCtx } = createCombinedTighteningFixture({
      dryScopeCount: 1,
      dryFullCount: 2,
      mutantStatus: "Survived",
    });
    state.baseRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: "9".repeat(64) });
    state.candRatchet = JSON.stringify({
      jscpdPct: 0,
      mutationScore: 50,
      qualityInputsHash: actualHash,
      decision: "gate1-preparation.md#68",
    });
    const wholeCritFail = await executeStageG6(
      makeCtx({ branch: "spec/demo-refresh", changedFiles: ["superman.ratchet.json"] }),
    );
    expect(wholeCritFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "critical-survivor" });
  });

  function createScopedPolicyRepo() {
    const dir = makeDir();
    const runGit = (...args: string[]) => git(dir, ...args);
    runGit("init", "-b", "main");
    runGit("config", "user.name", "Test");
    runGit("config", "user.email", "test@example.test");
    writeFile(dir, "README.md", "hi\n");
    const cfgObj = JSON.parse(
      configTemplate({
        repoKind: "ts",
        repo: "owner/demo",
        approver: "alice",
        appId: 12345,
        appSlug: "demo-bot",
        requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
      }),
    ) as { gates: { test: string[] } };
    cfgObj.gates.test = ["echo", "unsupported-runner"];
    writeFile(dir, "superman.config.json", `${JSON.stringify(cfgObj, null, 2)}\n`);
    writeFile(dir, ".scratch/demo/spec.md", "# Demo\n");
    writeFile(
      dir,
      ".scratch/demo/issues/01-feat.md",
      "# 01: Feat\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
    );
    runGit("add", ".");
    runGit("commit", "-m", "base");
    const baseSha = runGit("rev-parse", "HEAD");
    runGit("checkout", "-b", "ticket/demo-01");
    writeFile(dir, "src/feat.ts", "export const x = 1;\n");
    writeFile(dir, "test/feat.test.ts", "export const t = 1;\n");
    runGit("add", ".");
    runGit("commit", "-m", "feat");
    const headSha = runGit("rev-parse", "HEAD");
    runGit("checkout", "main");
    return { dir, runGit, baseSha, headSha };
  }

  function createSymlinkCoverageFixture() {
    const covRepo = makeDir();
    const covGit = (...args: string[]) => git(covRepo, ...args);
    covGit("init", "-b", "main");
    covGit("config", "user.name", "Test");
    covGit("config", "user.email", "test@example.test");
    writeFile(covRepo, "src/a.ts", "export const a = 1;\n");
    writeFile(covRepo, "test/a.test.ts", "export const ok = true;\n");
    writeFile(covRepo, ".superman/ci/helper.ts", "export const h = 1;\n");
    writeFile(covRepo, ".superman/deno-bootstrap/mod.ts", "export const m = 1;\n");
    writeFile(covRepo, ".gitignore", ".superman-ci/\n");
    writeFile(
      covRepo,
      ".superman/ci/coverage.json",
      JSON.stringify({
        version: 1,
        target: 100,
        minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
        node: [".superman/ci/**/*.ts"],
        product: ["src/**/*.ts"],
        deno: {
          root: ".superman/deno-bootstrap",
          patterns: [".superman/deno-bootstrap/**/*.ts"],
          members: [".superman/deno-bootstrap/mod.ts"],
          collector: ".superman/deno-bootstrap/mod.ts",
          receipt: ".superman-ci/coverage-deno-*/coverage-receipt.json",
        },
        exclude: ["**/*.test.ts", "test/**"],
        tests: [".superman/ci/*.test.ts"],
      }),
    );
    writeFile(
      covRepo,
      ".superman/ci/tool-assets.json",
      JSON.stringify({
        deno: {
          version: "2.9.8",
          status: "accepted",
          approval: "gate1-preparation.md#64",
          "linux-x64": {
            url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
            sha256: "a".repeat(64),
            binarySha256: "b".repeat(64),
          },
        },
      }),
    );
    covGit("add", ".");
    covGit("commit", "-m", "base");
    const covSha = covGit("rev-parse", "HEAD");
    const covTracked = [
      ".gitignore",
      ".superman/ci/coverage.json",
      ".superman/ci/helper.ts",
      ".superman/ci/tool-assets.json",
      ".superman/deno-bootstrap/mod.ts",
      "src/a.ts",
      "test/a.test.ts",
    ];

    const outsideDir = makeDir("superman-outside-cov-");
    writeFile(outsideDir, "coverage-final.json", JSON.stringify({ [join(realpathSync(covRepo), "src/a.ts")]: {} }));
    const receiptDir = join(covRepo, ".superman-ci/coverage-deno-linux-x64");
    mkdirSync(receiptDir, { recursive: true });
    const fullTotals = {
      lines: { total: 10, covered: 10, skipped: 0, pct: 100 },
      statements: { total: 10, covered: 10, skipped: 0, pct: 100 },
      branches: { total: 4, covered: 4, skipped: 0, pct: 100 },
      functions: { total: 2, covered: 2, skipped: 0, pct: 100 },
    };
    writeFile(
      covRepo,
      ".superman-ci/coverage-deno-linux-x64/node/coverage-final.json",
      JSON.stringify({ [join(realpathSync(covRepo), ".superman/ci/helper.ts")]: {} }),
    );
    writeFile(
      covRepo,
      ".superman-ci/coverage-deno-linux-x64/deno/coverage-final.json",
      JSON.stringify({ [join(realpathSync(covRepo), ".superman/deno-bootstrap/mod.ts")]: {} }),
    );
    writeFile(
      covRepo,
      ".superman-ci/coverage-deno-linux-x64/coverage-receipt.json",
      JSON.stringify({
        schema: "superman.coverage/1",
        evaluatedSha: covSha,
        requestedMode: "incremental",
        execution: "full",
        cachedFiles: 0,
        total: fullTotals,
        verdict: "pass",
        inventories: {
          product: { files: 1, total: fullTotals },
          node: { files: 1, total: fullTotals },
          deno: { files: 1, total: fullTotals },
        },
      }),
    );

    const { host: covHost } = responderHost(
      [
        [({ program, args }) => program === "git" && args[0] === "status", { stdout: "" }],
        [({ program, args }) => program === "git" && args[0] === "ls-tree", { stdout: `${covTracked.join("\0")}\0` }],
        [
          ({ program, args }) => program === "git" && args[0] === "show",
          ({ args }) => ({ stdout: readFileSync(join(covRepo, args[1].split(":")[1]), "utf8") }),
        ],
        [({ args }) => args.includes("tsrs"), { stdout: "" }],
        [
          ({ program, args }) => (program === "deno" || program.endsWith("/deno")) && args[0] === "--version",
          { stdout: "deno 2.9.8\n" },
        ],
        [
          ({ program, args }) => (program === "deno" || program.endsWith("/deno")) && args[0] === "check",
          { stdout: "" },
        ],
        [
          ({ args }) => args.includes("vitest"),
          ({ args }) => {
            const outIdx = args.indexOf("--outputFile");
            if (outIdx >= 0) {
              writeFileSync(
                args[outIdx + 1],
                JSON.stringify({
                  success: true,
                  numTotalTests: 1,
                  numPassedTests: 1,
                  numFailedTests: 0,
                  numPendingTests: 0,
                  numTodoTests: 0,
                }),
              );
            }
            return { stdout: "" };
          },
        ],
      ],
      covRepo,
    );
    return { covRepo, covSha, outsideDir, receiptDir, covHost };
  }

  test("runStageGate scoped CI G4 on push-to-main fails closed instead of emitting partial-feedback", async () => {
    const { dir, baseSha } = createScopedPolicyRepo();
    const g4NaCi = await runStageGate({
      cwd: dir,
      stage: "ci",
      gate: "G4",
      base: baseSha,
      host: nodeHost(),
      env: {
        PATH: process.env.PATH,
        GITHUB_EVENT_NAME: "push",
        GITHUB_SHA: baseSha,
        BASE_SHA: baseSha,
        HEAD_REF: "main",
      },
      now: FIXED_NOW,
    });
    expect(g4NaCi.code, g4NaCi.stderr).toBe(1);
    expect(g4NaCi.receipt).toBeDefined();
    const g4NaReceipt = JSON.parse(readFileSync(g4NaCi.receipt ?? "", "utf8")) as {
      verdict: string;
      results: { gate: string; status: string; kind?: string }[];
    };
    expect(g4NaReceipt.verdict).toBe("fail");
    expect(g4NaReceipt.results[0]).toMatchObject({ gate: "G4", status: "n/a" });
  });

  test("runStageGate scoped CI G9 with an unsupported test runner records a fail verdict of kind unimplemented", async () => {
    const { dir, runGit, baseSha, headSha } = createScopedPolicyRepo();
    runGit("merge", "--no-ff", "--no-edit", "ticket/demo-01");
    const mergeSha = runGit("rev-parse", "HEAD");
    const eventPath = join(makeDir("superman-pr-evt-"), "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          base: { sha: baseSha },
          head: { sha: headSha, ref: "ticket/demo-01" },
          merge_commit_sha: mergeSha,
        },
      }),
    );
    const g9UnimplCi = await runStageGate({
      cwd: dir,
      stage: "ci",
      gate: "G9",
      base: baseSha,
      host: nodeHost(),
      env: {
        PATH: process.env.PATH,
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_SHA: mergeSha,
        GITHUB_HEAD_REF: "ticket/demo-01",
        BASE_SHA: baseSha,
      },
      now: FIXED_NOW,
    });
    expect(g9UnimplCi.code, g9UnimplCi.stderr).toBe(1);
    expect(g9UnimplCi.receipt).toBeDefined();
    const g9Receipt = JSON.parse(readFileSync(g9UnimplCi.receipt ?? "", "utf8")) as {
      verdict: string;
      results: { gate: string; status: string; kind?: string }[];
    };
    expect(g9Receipt.verdict).toBe("fail");
    const g9Res = g9Receipt.results.find((r) => r.gate === "G9");
    expect(g9Res).toMatchObject({ gate: "G9", status: "fail", kind: "unimplemented" });
  });

  test("evaluateFullStageQuality G2 unified coverage rejects a symlinked inventory directory", async () => {
    const { covRepo, covSha, outsideDir, receiptDir, covHost } = createSymlinkCoverageFixture();
    symlinkSync(outsideDir, join(receiptDir, "product"));
    const symCovRes = await evaluateFullStageQuality({
      root: covRepo,
      stage: "ci",
      baseSha: covSha,
      evaluatedSha: covSha,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      host: covHost,
      env: {},
      now: FIXED_NOW,
    });
    expect(symCovRes.code).toBe(1);
    expect(symCovRes.results[0]).toMatchObject({ gate: "G2", status: "fail", kind: "incomplete-report" });
    expect(symCovRes.results[0].reason).toContain("not a regular directory");
  });

  test("evaluateFullStageQuality G2 unified coverage rejects a coverage-final.json symlink pointing outside receiptDir", async () => {
    const { covRepo, covSha, outsideDir, receiptDir, covHost } = createSymlinkCoverageFixture();
    mkdirSync(join(receiptDir, "product"), { recursive: true });
    symlinkSync(join(outsideDir, "coverage-final.json"), join(receiptDir, "product", "coverage-final.json"));
    const symFileRes = await evaluateFullStageQuality({
      root: covRepo,
      stage: "ci",
      baseSha: covSha,
      evaluatedSha: covSha,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      host: covHost,
      env: {},
      now: FIXED_NOW,
    });
    expect(symFileRes.code).toBe(1);
    expect(symFileRes.results[0]).toMatchObject({ gate: "G2", status: "fail", kind: "incomplete-report" });
    expect(symFileRes.results[0].reason).toContain("missing or unsafe product/coverage-final.json");
  });

  const BASE_RECEIPT_BOUNDARY_INPUT = {
    kind: "gate.ci" as const,
    stage: "ci" as const,
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    testedMergeSha: "c".repeat(40),
    evaluatedSha: "c".repeat(40),
    startedAt: "2026-12-08T12:00:00.000Z",
    durationMs: 10,
  };

  test("hostRuntimeVersions returns the Deno, V8, and TypeScript versions under Deno and an empty object without Deno or without string fields", () => {
    const getVersions = (execMod as Record<string, unknown>).hostRuntimeVersions as
      | (() => { deno?: string; v8?: string; typescript?: string })
      | undefined;
    expect(typeof getVersions).toBe("function");

    const g = globalThis as unknown as { Deno?: unknown };
    const prevDeno = g.Deno;
    try {
      delete g.Deno;
      expect(getVersions?.()).toEqual({});
      g.Deno = { version: { deno: "2.9.8", v8: "13.0", typescript: "5.9.3" } };
      expect(getVersions?.()).toEqual({ deno: "2.9.8", v8: "13.0", typescript: "5.9.3" });
      g.Deno = { version: { deno: 123, v8: null, typescript: undefined } };
      expect(getVersions?.()).toEqual({});
    } finally {
      if (prevDeno === undefined) delete g.Deno;
      else g.Deno = prevDeno;
    }
  });

  test("createReceipt auto-derives partial-feedback for scoped non-failing non-deferred results", () => {
    const scopedOk = createReceipt({
      ...BASE_RECEIPT_BOUNDARY_INPUT,
      feedback: "scoped",
      results: [{ gate: "G6", status: "n/a", reason: "in budget" }],
    });
    expect(scopedOk.verdict).toBe("partial-feedback");
  });

  test("createReceipt auto-derives deferred when a deferred result has no failure", () => {
    const deferredOk = createReceipt({
      ...BASE_RECEIPT_BOUNDARY_INPUT,
      results: [{ gate: "G6", status: "deferred", reason: "slow lane" }],
    });
    expect(deferredOk.verdict).toBe("deferred");
  });

  test("createReceipt auto-derives fail when inputIntegrity fails even if gate results pass", () => {
    const integrityFail = createReceipt({
      ...BASE_RECEIPT_BOUNDARY_INPUT,
      results: [{ gate: "G1", status: "pass" }],
      inputIntegrity: { status: "fail", scope: "gate-inputs", reason: "dirty src/a.ts" },
    });
    expect(integrityFail.verdict).toBe("fail");
  });

  test("createReceipt rejects a pass, deferred, or partial-feedback verdict that its results or feedback contradict", () => {
    expect(() =>
      createReceipt({
        ...BASE_RECEIPT_BOUNDARY_INPUT,
        verdict: "pass",
        results: [{ gate: "G1", status: "fail", reason: "boom" }],
      }),
    ).toThrow("cannot contain a failing result");
    expect(() =>
      createReceipt({
        ...BASE_RECEIPT_BOUNDARY_INPUT,
        verdict: "pass",
        results: [{ gate: "G6", status: "deferred", reason: "slow" }],
      }),
    ).toThrow("cannot contain a deferred result");
    expect(() =>
      createReceipt({
        ...BASE_RECEIPT_BOUNDARY_INPUT,
        verdict: "pass",
        results: [{ gate: "G6", status: "n/a", reason: "none" }],
      }),
    ).toThrow("no passing result cannot pass");
    expect(() =>
      createReceipt({
        ...BASE_RECEIPT_BOUNDARY_INPUT,
        verdict: "deferred",
        results: [{ gate: "G1", status: "pass" }],
      }),
    ).toThrow("requires a deferred result");
    expect(() =>
      createReceipt({
        ...BASE_RECEIPT_BOUNDARY_INPUT,
        verdict: "deferred",
        results: [
          { gate: "G1", status: "fail", reason: "boom" },
          { gate: "G6", status: "deferred", reason: "slow" },
        ],
      }),
    ).toThrow("requires a deferred result and no failure");
    expect(() =>
      createReceipt({
        ...BASE_RECEIPT_BOUNDARY_INPUT,
        verdict: "partial-feedback",
        feedback: "full",
        results: [{ gate: "G1", status: "pass" }],
      }),
    ).toThrow("requires scoped feedback");
    expect(() =>
      createReceipt({
        ...BASE_RECEIPT_BOUNDARY_INPUT,
        verdict: "partial-feedback",
        feedback: "scoped",
        results: [],
      }),
    ).toThrow("requires scoped feedback");
    expect(() =>
      createReceipt({
        ...BASE_RECEIPT_BOUNDARY_INPUT,
        verdict: "partial-feedback",
        feedback: "scoped",
        results: [{ gate: "G1", status: "fail", reason: "boom" }],
      }),
    ).toThrow("requires scoped feedback");
    expect(() =>
      createReceipt({
        ...BASE_RECEIPT_BOUNDARY_INPUT,
        verdict: "partial-feedback",
        feedback: "scoped",
        results: [{ gate: "G6", status: "deferred", reason: "slow" }],
      }),
    ).toThrow("requires scoped feedback");
  });

  test("runG1Archgate parses multi-line NDJSON fallback output and rejects trailing invalid JSON fragments", async () => {
    const dir = makeDir("superman-b6-");
    const multiLineNdjson = [
      '{"type":"message","message":"agent"}',
      '{"pass":true,"failed":0,"errors":0,"ruleErrors":0,"items":[',
      '{"nested":1}',
      "]}",
    ].join("\n");
    const g1Multi = await runG1Archgate({
      root: dir,
      scanRoot: dir,
      baseSha: "1".repeat(40),
      stage: "ci",
      leg: "linux-x64",
      host: responderHost(
        [
          [({ args }) => args.includes("--version"), { stdout: "0.61.0\n" }],
          [({ args }) => args.includes("check"), { stdout: multiLineNdjson }],
        ],
        dir,
      ).host,
      env: { PATH: "/usr/bin", ARCHGATE_BIN: "/tools/archgate" },
      now: FIXED_NOW,
      tools: { archgate: "0.61.0" },
      g11Delegations: [],
      gateDeclarations: [],
    });
    expect(g1Multi).toMatchObject({ gate: "G1", status: "pass" });

    const g1Broken = await runG1Archgate({
      root: dir,
      scanRoot: dir,
      baseSha: "1".repeat(40),
      stage: "ci",
      leg: "linux-x64",
      host: responderHost(
        [
          [({ args }) => args.includes("--version"), { stdout: "0.61.0\n" }],
          [({ args }) => args.includes("check"), { stdout: '{"a":1}\n{not-json\n{still-broken}' }],
        ],
        dir,
      ).host,
      env: { PATH: "/usr/bin", ARCHGATE_BIN: "/tools/archgate" },
      now: FIXED_NOW,
      tools: { archgate: "0.61.0" },
      g11Delegations: [],
      gateDeclarations: [],
    });
    expect(g1Broken).toMatchObject({ gate: "G1", status: "fail", kind: "incomplete-report" });
  });

  test("runG2TypecheckAndTests preserves caller-supplied --outputFile without duplicating the flag", async () => {
    const dir = makeDir("superman-b6-");
    writeFile(dir, "src/a.ts", "export const a = 1;\n");
    writeFile(dir, "test/a.test.ts", "export const ok = true;\n");
    const seenVitestArgs: string[][] = [];
    const g2CustomOut = await runG2TypecheckAndTests({
      root: dir,
      scanRoot: dir,
      baseSha: "1".repeat(40),
      stage: "ci",
      leg: "linux-x64",
      host: responderHost(
        [
          [({ args }) => args.includes("tsrs"), { stdout: "" }],
          [
            ({ program, args }) => (program === "deno" || program.endsWith("/deno")) && args[0] === "--version",
            { stdout: "deno 2.9.8\n" },
          ],
          [
            ({ program, args }) => (program === "deno" || program.endsWith("/deno")) && args[0] === "check",
            { stdout: "" },
          ],
          [
            ({ args }) => args.includes("vitest"),
            ({ args }) => {
              seenVitestArgs.push([...args]);
              return {
                stdout: JSON.stringify({
                  success: true,
                  numTotalTests: 1,
                  numPassedTests: 1,
                  numFailedTests: 0,
                  numPendingTests: 0,
                  numTodoTests: 0,
                }),
              };
            },
          ],
        ],
        dir,
      ).host,
      env: { PATH: "/usr/bin" },
      now: FIXED_NOW,
      tools: { tsrs: "0.20.1-ts7.1.0-beta" },
      g11Delegations: [],
      gateDeclarations: [],
      sourceFiles: ["src/a.ts"],
      testFiles: ["test/a.test.ts"],
      testArgv: ["pnpm", "exec", "vitest", "run", "--outputFile=/tmp/custom.json"],
      ...DEFAULT_STAGE_G2_TYPECHECK,
    });
    expect(g2CustomOut).toMatchObject({ gate: "G2", status: "pass" });
    expect(seenVitestArgs[0]).toContain("--reporter=json");
    expect(seenVitestArgs[0].filter((a) => a.startsWith("--outputFile"))).toEqual(["--outputFile=/tmp/custom.json"]);
  });

  test("buildRuntimeIdentity hashes a regular Deno executable, omits the hash for a directory or missing path, and records the standalone flag as compiled or source form", () => {
    const dir = makeDir("superman-b6-");
    const buildRuntime = (stageQualityMod as Record<string, unknown>).buildRuntimeIdentity as
      | (() => Record<string, unknown>)
      | undefined;
    expect(typeof buildRuntime).toBe("function");
    const fakeBin = join(dir, "fake-deno");
    writeFileSync(fakeBin, "deno-binary-bytes", "utf8");
    const g = globalThis as unknown as { Deno?: unknown };
    const prevDeno = g.Deno;
    try {
      g.Deno = {
        version: { deno: "2.9.8", v8: "15.0", typescript: "6.0" },
        execPath: () => fakeBin,
        mainModule: "file:///repo/src/main.ts",
        build: { standalone: true },
      };
      expect(buildRuntime?.()).toEqual({
        host: "deno",
        version: "2.9.8",
        denoVersion: "2.9.8",
        channel: "stable",
        nodeCompat: process.versions.node,
        v8: "15.0",
        typescript: "6.0",
        standalone: true,
        form: "compiled",
        mainModule: "file:///repo/src/main.ts",
        execPath: fakeBin,
        executableSha256: sha256("deno-binary-bytes"),
      });

      g.Deno = {
        version: { deno: "2.9.8+canary.1" },
        execPath: () => dir,
        build: { standalone: false },
      };
      expect(buildRuntime?.()).toEqual({
        host: "deno",
        version: "2.9.8+canary.1",
        denoVersion: "2.9.8+canary.1",
        channel: "prerelease",
        nodeCompat: process.versions.node,
        standalone: false,
        form: "source",
        execPath: dir,
      });

      g.Deno = {
        version: { deno: "2.9.8" },
        execPath: () => join(dir, "does-not-exist"),
      };
      expect(buildRuntime?.()).toEqual({
        host: "deno",
        version: "2.9.8",
        denoVersion: "2.9.8",
        channel: "stable",
        nodeCompat: process.versions.node,
        execPath: join(dir, "does-not-exist"),
      });

      g.Deno = { version: { deno: "2.9.8" } };
      expect(buildRuntime?.()).toEqual({
        host: "deno",
        version: "2.9.8",
        denoVersion: "2.9.8",
        channel: "stable",
        nodeCompat: process.versions.node,
      });
    } finally {
      if (prevDeno === undefined) delete g.Deno;
      else g.Deno = prevDeno;
    }
  });

  const FULL_COVERAGE_TOTALS = {
    lines: { total: 10, covered: 10, skipped: 0, pct: 100 },
    statements: { total: 10, covered: 10, skipped: 0, pct: 100 },
    branches: { total: 4, covered: 4, skipped: 0, pct: 100 },
    functions: { total: 2, covered: 2, skipped: 0, pct: 100 },
  };
  const HALF_COVERAGE_TOTALS = {
    lines: { total: 10, covered: 5, skipped: 0, pct: 50 },
    statements: { total: 10, covered: 5, skipped: 0, pct: 50 },
    branches: { total: 4, covered: 2, skipped: 0, pct: 50 },
    functions: { total: 2, covered: 1, skipped: 0, pct: 50 },
  };
  const PASSING_COVERAGE_RECEIPT = {
    schema: "superman.coverage/1",
    evaluatedSha: "a".repeat(40),
    execution: "incremental",
    cachedFiles: 0,
    verdict: "pass",
    inventories: {
      product: { files: 1, total: FULL_COVERAGE_TOTALS },
      node: { files: 1, total: FULL_COVERAGE_TOTALS },
      deno: { files: 1, total: FULL_COVERAGE_TOTALS },
    },
  };
  const DEFERRED_AUDIT_RISK_AFFECTED_BOOTSTRAP = {
    version: 1,
    broadAudit: { status: "deferred", until: "spec/broad", reason: "deferred" },
    quality: {
      mutation: {
        scope: ["src/**/*.ts"],
        pullRequestScope: ["src/**/*.ts"],
        pullRequestSelection: "risk-affected",
        concurrency: 0,
        critical: [],
      },
    },
  };
  const OLDER_RECEIPT_MTIME = 1_700_000_000;
  const NEWER_RECEIPT_MTIME = 1_700_000_500;

  function createCoverageReceiptFixture(bootstrap: Record<string, unknown> = DEFERRED_AUDIT_RISK_AFFECTED_BOOTSTRAP) {
    const repo = makeDir("superman-coverage-receipt-");
    writeFile(repo, "src/a.ts", "export const a = 1;\n");
    writeFile(repo, "test/a.test.ts", "export const ok = true;\n");
    writeFile(repo, ".superman/ci/helper.ts", "export const h = 1;\n");
    writeFile(repo, ".superman/deno-bootstrap/mod.ts", "export const m = 1;\n");
    writeFile(repo, ".superman/ci/bootstrap.json", JSON.stringify(bootstrap));
    writeFile(repo, ".superman-ci/not-a-coverage-dir.txt", "ignore\n");
    writeFile(
      repo,
      ".superman/ci/coverage.json",
      JSON.stringify({
        version: 1,
        target: 100,
        minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
        node: [".superman/ci/**/*.ts"],
        product: ["src/**/*.ts"],
        deno: {
          root: ".superman/deno-bootstrap",
          patterns: [".superman/deno-bootstrap/**/*.ts"],
          members: [".superman/deno-bootstrap/mod.ts"],
          collector: ".superman/deno-bootstrap/mod.ts",
        },
        exclude: ["**/*.test.ts", "test/**"],
        tests: [".superman/ci/*.test.ts"],
      }),
    );
    writeFile(
      repo,
      ".superman/ci/tool-assets.json",
      JSON.stringify({
        deno: {
          version: "2.9.8",
          status: "accepted",
          approval: "gate1-preparation.md#64",
          "linux-x64": {
            url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
            sha256: "a".repeat(64),
            binarySha256: "b".repeat(64),
          },
        },
      }),
    );
    const tracked = [
      ".superman/ci/bootstrap.json",
      ".superman/ci/coverage.json",
      ".superman/ci/helper.ts",
      ".superman/ci/tool-assets.json",
      ".superman/deno-bootstrap/mod.ts",
      "src/a.ts",
      "test/a.test.ts",
    ];
    const { host } = responderHost(
      [
        [({ program, args }) => program === "git" && args[0] === "status", { stdout: "" }],
        [({ program, args }) => program === "git" && args[0] === "ls-tree", { stdout: `${tracked.join("\0")}\0` }],
        [
          ({ program, args }) => program === "git" && args[0] === "show",
          ({ args }) => ({ stdout: readFileSync(join(repo, args[1].split(":")[1]), "utf8") }),
        ],
        [({ args }) => args.includes("tsrs"), { stdout: "" }],
        [
          ({ program, args }) => (program === "deno" || program.endsWith("/deno")) && args[0] === "--version",
          { stdout: "deno 2.9.8\n" },
        ],
        [
          ({ program, args }) => (program === "deno" || program.endsWith("/deno")) && args[0] === "check",
          { stdout: "" },
        ],
        [
          ({ args }) => args.includes("vitest"),
          ({ args }) => {
            const idx = args.indexOf("--outputFile");
            const payload = JSON.stringify({
              success: true,
              numTotalTests: 1,
              numPassedTests: 1,
              numFailedTests: 0,
              numPendingTests: 0,
              numTodoTests: 0,
            });
            if (idx >= 0) writeFileSync(args[idx + 1], payload);
            return { stdout: payload };
          },
        ],
      ],
      repo,
    );
    const writeCoverageReceipt = (
      dirName: string,
      receipt: Record<string, unknown>,
      mtimeSec: number,
      productCoverage = JSON.stringify({ "src/a.ts": {} }),
    ) => {
      writeFile(repo, `.superman-ci/${dirName}/product/coverage-final.json`, productCoverage);
      writeFile(
        repo,
        `.superman-ci/${dirName}/node/coverage-final.json`,
        JSON.stringify({ ".superman/ci/helper.ts": {} }),
      );
      writeFile(
        repo,
        `.superman-ci/${dirName}/deno/coverage-final.json`,
        JSON.stringify({ ".superman/deno-bootstrap/mod.ts": {} }),
      );
      writeFile(repo, `.superman-ci/${dirName}/coverage-receipt.json`, JSON.stringify(receipt));
      utimesSync(join(repo, `.superman-ci/${dirName}/coverage-receipt.json`), mtimeSec, mtimeSec);
    };
    const runG2 = (stage: "ci" | "nightly") =>
      evaluateFullStageQuality({
        root: repo,
        stage,
        baseSha: PASSING_COVERAGE_RECEIPT.evaluatedSha,
        evaluatedSha: PASSING_COVERAGE_RECEIPT.evaluatedSha,
        branch: "main",
        leg: "linux-x64",
        gate: "G2",
        host,
        env: {},
        now: FIXED_NOW,
      });
    return { writeCoverageReceipt, runG2 };
  }

  test.each([
    { defect: "that is not an object", broadAudit: "deferred", refusal: "broadAudit must be an object" },
    {
      defect: "with an unknown status",
      broadAudit: { status: "active" },
      refusal: "unsupported broadAudit.status",
    },
    {
      defect: "without until",
      broadAudit: { status: "deferred", until: "", reason: "why" },
      refusal: "requires until and reason",
    },
    {
      defect: "without a reason",
      broadAudit: { status: "deferred", until: "spec/x", reason: "" },
      refusal: "requires until and reason",
    },
  ])("evaluateFullStageQuality refuses a broadAudit policy $defect", async ({ broadAudit, refusal }) => {
    const { runG2 } = createCoverageReceiptFixture({ version: 1, broadAudit });
    const refused = await runG2("ci");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(refusal);
  });

  test("evaluateFullStageQuality takes the coverage receipt whose directory sorts last when two receipts share an mtime", async () => {
    const { writeCoverageReceipt, runG2 } = createCoverageReceiptFixture();
    writeCoverageReceipt("coverage-deno-a", { ...PASSING_COVERAGE_RECEIPT, verdict: "fail" }, OLDER_RECEIPT_MTIME);
    writeCoverageReceipt("coverage-deno-z", PASSING_COVERAGE_RECEIPT, OLDER_RECEIPT_MTIME);
    const tied = await runG2("ci");
    expect(tied.results[0].status, tied.stderr).toBe("pass");
  });

  test("evaluateFullStageQuality refuses the newest coverage receipt for its fail verdict although an older one passes", async () => {
    const { writeCoverageReceipt, runG2 } = createCoverageReceiptFixture();
    writeCoverageReceipt("coverage-deno-z", PASSING_COVERAGE_RECEIPT, OLDER_RECEIPT_MTIME);
    writeCoverageReceipt("coverage-deno-a", { ...PASSING_COVERAGE_RECEIPT, verdict: "fail" }, NEWER_RECEIPT_MTIME);
    expect((await runG2("ci")).results[0].reason).toContain("verdict is fail");
  });

  test("evaluateFullStageQuality accepts an uncached full coverage receipt on nightly under a deferred broadAudit policy", async () => {
    const { writeCoverageReceipt, runG2 } = createCoverageReceiptFixture();
    writeCoverageReceipt("coverage-deno-a", { ...PASSING_COVERAGE_RECEIPT, verdict: "fail" }, OLDER_RECEIPT_MTIME);
    writeCoverageReceipt("coverage-deno-z", { ...PASSING_COVERAGE_RECEIPT, execution: "full" }, NEWER_RECEIPT_MTIME);
    expect((await runG2("nightly")).results[0].status).toBe("pass");
  });

  test.each<{
    defect: string;
    stage: "ci" | "nightly";
    changes: Record<string, unknown>;
    productCoverage?: string;
    refusal: string;
  }>([
    {
      defect: "with a negative cachedFiles",
      stage: "ci",
      changes: { cachedFiles: -1 },
      refusal: "missing cachedFiles",
    },
    {
      defect: "that reused cached files on nightly",
      stage: "nightly",
      changes: { execution: "full", cachedFiles: 2 },
      refusal: "nightly coverage must be uncached full",
    },
    {
      defect: "from an incremental nightly run",
      stage: "nightly",
      changes: { execution: "incremental", cachedFiles: 0 },
      refusal: "nightly coverage must be uncached full",
    },
    { defect: "without inventories", stage: "ci", changes: { inventories: null }, refusal: "missing inventories" },
    {
      defect: "without product totals",
      stage: "ci",
      changes: { inventories: { ...PASSING_COVERAGE_RECEIPT.inventories, product: { files: 1 } } },
      refusal: "missing product totals",
    },
    {
      defect: "with broken product/coverage-final.json",
      stage: "ci",
      changes: {},
      productCoverage: "{broken-json",
      refusal: "malformed product/coverage-final.json",
    },
    {
      defect: "with product totals below the 90% floor",
      stage: "ci",
      changes: {
        inventories: { ...PASSING_COVERAGE_RECEIPT.inventories, product: { files: 1, total: HALF_COVERAGE_TOTALS } },
      },
      refusal: "coverage (product): lines 5/10 below 90%",
    },
  ])(
    "evaluateFullStageQuality refuses a coverage receipt $defect",
    async ({ stage, changes, productCoverage, refusal }) => {
      const { writeCoverageReceipt, runG2 } = createCoverageReceiptFixture();
      writeCoverageReceipt("coverage-deno-a", { ...PASSING_COVERAGE_RECEIPT, verdict: "fail" }, OLDER_RECEIPT_MTIME);
      writeCoverageReceipt(
        "coverage-deno-z",
        { ...PASSING_COVERAGE_RECEIPT, ...changes },
        NEWER_RECEIPT_MTIME,
        productCoverage,
      );
      const [refused] = (await runG2(stage)).results;
      expect(refused.status).toBe("fail");
      expect(refused.reason).toContain(refusal);
    },
  );

  test("runStageGate ends a scoped CI G4 run with exit 1 instead of throwing when options.env is omitted", async () => {
    const gRepo = makeDir("superman-b6-runner-");
    git(gRepo, "init", "-b", "main");
    writeFile(
      gRepo,
      "superman.config.json",
      configTemplate({
        repoKind: "ts",
        repo: "owner/demo",
        approver: "alice",
        appId: 12345,
        appSlug: "demo-bot",
        requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
      }),
    );
    git(gRepo, "add", ".");
    git(gRepo, "commit", "-m", "init");
    const gSha = git(gRepo, "rev-parse", "HEAD");
    const noEnvRes = await runStageGate({
      cwd: gRepo,
      stage: "ci",
      gate: "G4",
      base: gSha,
      host: nodeHost(),
      now: FIXED_NOW,
    });
    expect(noEnvRes.code).toBe(1);
  });

  function createStageMutationRatchetHarness() {
    const dir = makeDir("superman-b7-");
    const srcA = "export function add(a: number, b: number): number {\n  return a + b;\n}\nexport const tail = 1;\n";
    const srcNew = "export function mul(a: number, b: number): number {\n  return a * b;\n}\n";
    writeFile(dir, "src/a.ts", srcA);
    writeFile(dir, "src/new.ts", srcNew);
    const strykerCfg = JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: [] } });
    writeFile(dir, "stryker.config.json", strykerCfg);
    const execPolicy = join(dir, "exec-policy.txt");
    writeFileSync(execPolicy, "exec\n", "utf8");
    chmodSync(execPolicy, 0o755);

    const hashFor = (
      policies: [string, string, string?][],
      opts?: { pullRequestSelection?: string; checker?: string; snapshotRunner?: string; recipe?: 3 | 4 },
    ) => {
      const recipe = opts?.recipe ?? (opts?.checker !== undefined || opts?.snapshotRunner !== undefined ? 3 : 4);
      return sha256(
        JSON.stringify({
          schema: recipe === 3 ? "superman.bootstrap-quality/3" : "superman.bootstrap-quality/4",
          tools: { stryker: "10.1.1", typescript: "7.1.0-beta" },
          policies: policies
            .slice()
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([p, text, mode = "100644"]) => {
              const b = Buffer.from(text, "utf8");
              const oid = createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
              return [p, `${mode} blob ${oid}\t${p}\0`];
            }),
          scopes: {
            duplication: ["src/**/*.ts"],
            mutation: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequest: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequestSelection: opts?.pullRequestSelection ?? "changed-hunks",
          },
          execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
          critical: [],
          ...(recipe === 3
            ? { checker: opts?.checker ?? "superman-cli", snapshotRunner: opts?.snapshotRunner ?? "superman-cli" }
            : {}),
        }),
      );
    };

    const baseHash = hashFor([["stryker.config.json", strykerCfg]]);
    const validBase = JSON.stringify({ jscpdPct: 2, mutationScore: 80, qualityInputsHash: baseHash });

    const state = {
      dryCallNum: 0,
      runCallNum: 0,
      failDryOnCall: 0,
      failRunOnCall: 0,
      dryCounts: [1, 2],
      secondRunScoreLow: false,
      secondRunCriticalFail: false,
    };

    const resetCounters = () => {
      state.dryCallNum = 0;
      state.runCallNum = 0;
      state.failDryOnCall = 0;
      state.failRunOnCall = 0;
      state.secondRunScoreLow = false;
      state.secondRunCriticalFail = false;
      state.dryCounts = [1, 2];
    };

    const makeStrykerReport = (cwd: string, sels: string[], callIdx: number) => {
      const filesMap: Record<string, unknown> = {};
      for (const f of sels.map((sel) => sel.split(":")[0])) {
        if (f === "src/empty.ts") continue;
        const isSecondLow = callIdx === 2 && state.secondRunScoreLow && f === "src/a.ts";
        const isSecondCrit = callIdx === 2 && state.secondRunCriticalFail && f === "src/a.ts";
        filesMap[f] = {
          language: "typescript",
          source: readFileSync(join(cwd, f), "utf8"),
          mutants: [
            {
              id: `m-${f}`,
              mutatorName: "ArithmeticOperator",
              replacement: f === "src/a.ts" ? "a - b" : "a / b",
              location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
              status: isSecondLow || isSecondCrit ? "Survived" : "Killed",
              ...(isSecondLow || isSecondCrit ? { testsCompleted: 1 } : { killedBy: ["t1"], testsCompleted: 1 }),
            },
          ],
        };
      }
      writeFile(
        cwd,
        ".superman-ci/mutation.json",
        JSON.stringify({
          schemaVersion: "1.0",
          framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "7.1.0-beta" } },
          projectRoot: realpathSync(cwd),
          thresholds: { high: 80, low: 60, break: null },
          config: {
            inPlace: true,
            force: true,
            incremental: false,
            dryRunOnly: false,
            testRunner: "vitest",
            mutate: sels,
            mutator: { excludedMutations: [] },
          },
          testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "kills" }] } },
          files: filesMap,
        }),
      );
    };

    const { host } = responderHost(
      [
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          ({ args }) => {
            state.dryCallNum += 1;
            if (state.dryCallNum === state.failDryOnCall) return { status: 1, stderr: "dry failed" };
            const sels = args[args.indexOf("--mutate") + 1].split(",");
            const cnt = state.dryCounts[Math.min(state.dryCallNum - 1, state.dryCounts.length - 1)];
            return { stdout: `Instrumented ${sels.length} source file(s) with ${cnt} mutant(s)\n` };
          },
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (c) => {
            state.runCallNum += 1;
            if (state.runCallNum === state.failRunOnCall) return { status: 1, stderr: "run failed" };
            const sels = c.args[c.args.indexOf("--mutate") + 1].split(",");
            makeStrykerReport(c.cwd ?? dir, sels, state.runCallNum);
            return { stdout: "" };
          },
        ],
      ],
      dir,
    );

    const baseSha = "a".repeat(40);
    const candSha = "c".repeat(40);
    const makeCtx = (
      blobs: { base?: string; cand?: string; extra?: Record<string, string | undefined> },
      overrides: Partial<StageMutationContext> = {},
    ): StageMutationContext => ({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "spec/demo",
      baseSha,
      headSha: "b".repeat(40),
      testedMergeSha: candSha,
      evaluatedSha: candSha,
      baseFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "src/new.ts", "stryker.config.json", "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1", typescript: "7.1.0-beta" },
      mutationPolicy: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestScope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestSelection: "changed-hunks",
        budget: 40,
        critical: [],
      },
      gateDeclarations: [{ gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "empty" }],
      host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async (sha, p) => {
        if (p === "superman.ratchet.json") return sha === baseSha ? blobs.base : blobs.cand;
        if (blobs.extra && Object.hasOwn(blobs.extra, p)) return blobs.extra[p];
        if (p === "stryker.config.json") return strykerCfg;
        return undefined;
      },
      readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
      ...overrides,
    });
    return { dir, srcA, strykerCfg, hashFor, baseHash, validBase, baseSha, candSha, state, resetCounters, makeCtx };
  }

  test("executeStageG6 rejects policy inputs with unlisted extends or references, a non-array references value, malformed JSON, an unlisted require, or a file: extends", async () => {
    const { validBase, makeCtx } = createStageMutationRatchetHarness();
    for (const [label, policyInputs, extra] of [
      [
        "extends array unlisted",
        ["stryker.config.json", "tsconfig.json"],
        { "tsconfig.json": JSON.stringify({ extends: ["./missing.json"] }) },
      ],
      [
        "non-array references",
        ["stryker.config.json", "tsconfig.json"],
        { "tsconfig.json": JSON.stringify({ references: "bad" }) },
      ],
      [
        "references non-dot & dot",
        ["stryker.config.json", "tsconfig.json"],
        { "tsconfig.json": JSON.stringify({ references: [{ path: "sub.json" }, { path: "./sub2.json" }] }) },
      ],
      ["malformed json policy", ["stryker.config.json", "tsconfig.json"], { "tsconfig.json": "{bad" }],
      [
        "require() unlisted js",
        ["stryker.config.json", "vitest.config.ts"],
        { "vitest.config.ts": 'const x = require("./secret.ts");' },
      ],
      [
        "colon scheme ref",
        ["stryker.config.json", "tsconfig.json"],
        { "tsconfig.json": JSON.stringify({ extends: "file:other.json" }) },
      ],
    ] as const) {
      const r = await executeStageG6(
        makeCtx({ base: validBase, cand: validBase, extra }, { policyInputs: [...policyInputs] }),
      );
      expect(r.result, label).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
      expect(r.result.reason, label).toContain("unmodeled quality policy input");
    }
  });

  test("executeStageG6 falls back to disk for executable policy inputs and bootstrap checker files", async () => {
    const { srcA, strykerCfg, hashFor, makeCtx } = createStageMutationRatchetHarness();
    const bootDir = makeDir("superman-b7-boot-");
    writeFile(bootDir, ".superman/deno-bootstrap/quality.ts", "// q\n");
    writeFile(bootDir, ".superman/deno-bootstrap/replay.ts", "// r\n");
    writeFile(bootDir, "src/a.ts", srcA);
    writeFile(bootDir, ".superman/ci/bootstrap.json", "{}");
    writeFile(bootDir, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    writeFile(bootDir, ".npmrc", "a=1\n");
    writeFile(bootDir, ".jscpd.json", "{}");
    writeFile(bootDir, "stryker.config.json", strykerCfg);
    writeFile(bootDir, "vitest.config.ts", "export default {};\n");
    writeFile(bootDir, "tsconfig.json", "{}");
    writeFile(bootDir, "exec-policy.txt", "exec\n");
    chmodSync(join(bootDir, "exec-policy.txt"), 0o755);
    const bootHash = hashFor(
      [
        [".superman/ci/bootstrap.json", "{}"],
        ["pnpm-lock.yaml", "lockfileVersion: '9.0'\n"],
        [".npmrc", "a=1\n"],
        [".jscpd.json", "{}"],
        ["stryker.config.json", strykerCfg],
        ["vitest.config.ts", "export default {};\n"],
        ["tsconfig.json", "{}"],
        ["exec-policy.txt", "exec\n", "100755"],
      ],
      { checker: sha256("// q\n"), snapshotRunner: sha256("// r\n") },
    );
    const bootRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: bootHash });
    const bootRes = await executeStageG6(
      makeCtx(
        { base: bootRatchet, cand: bootRatchet, extra: {} },
        {
          root: bootDir,
          scanRoot: bootDir,
          policyInputs: ["exec-policy.txt"],
          readGitBlob: async (_sha, p) => (p === "superman.ratchet.json" ? bootRatchet : undefined),
        },
      ),
    );
    expect(bootRes.result, bootRes.result.reason).toMatchObject({ gate: "G6", status: "n/a" });
  });

  test("executeStageG6 rejects malformed base or versioned ratchets, first-init hash mismatches, and same-hash score lowering", async () => {
    const { baseHash, validBase, makeCtx } = createStageMutationRatchetHarness();
    expect((await executeStageG6(makeCtx({ base: "{bad", cand: validBase }))).result.reason).toContain(
      "invalid base superman.ratchet.json",
    );
    expect(
      (await executeStageG6(makeCtx({ base: validBase, cand: JSON.stringify({ version: 1, profiles: "bad" }) }))).result
        .reason,
    ).toContain("malformed candidate superman.ratchet.json");
    expect(
      (
        await executeStageG6(
          makeCtx({
            base: undefined,
            cand: JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: "9".repeat(64) }),
          }),
        )
      ).result.reason,
    ).toContain("does not match measured");
    expect(
      (
        await executeStageG6(
          makeCtx({
            base: validBase,
            cand: JSON.stringify({ jscpdPct: 2, mutationScore: 70, qualityInputsHash: baseHash }),
          }),
        )
      ).result.reason,
    ).toContain("lowers approved floor");
  });

  test("evaluateFullStageQuality G5 refuses raising jscpdPct on an unchanged qualityInputsHash", async () => {
    const { srcA, strykerCfg, baseSha, candSha } = createStageMutationRatchetHarness();
    const g5Dir = makeDir("superman-b7-g5-");
    writeFile(g5Dir, "src/a.ts", srcA);
    writeFile(g5Dir, "stryker.config.json", strykerCfg);
    const g5Boot = JSON.stringify({
      version: 1,
      tools: { stryker: "10.1.1", typescript: "7.1.0-beta", jscpd: "5.4.2" },
      policyInputs: ["stryker.config.json"],
      quality: {
        duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
        mutation: {
          scope: ["src/**/*.ts", "!**/*.test.ts"],
          pullRequestScope: ["src/**/*.ts", "!**/*.test.ts"],
          pullRequestSelection: "changed-hunks",
          critical: [],
        },
      },
    });
    writeFile(g5Dir, ".superman/ci/bootstrap.json", g5Boot);
    writeFile(
      g5Dir,
      ".superman/ci/tool-assets.json",
      JSON.stringify({
        deno: {
          version: "2.9.8",
          status: "accepted",
          approval: "gate1-preparation.md#64",
          "linux-x64": {
            url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
            sha256: "a".repeat(64),
            binarySha256: "b".repeat(64),
          },
        },
      }),
    );
    const g5Hash = sha256(
      JSON.stringify({
        schema: "superman.bootstrap-quality/3",
        tools: { stryker: "10.1.1", typescript: "7.1.0-beta", jscpd: "5.4.2" },
        policies: [
          [".superman/ci/bootstrap.json", g5Boot],
          ["stryker.config.json", strykerCfg],
        ].map(([p, text]) => {
          const b = Buffer.from(text, "utf8");
          const oid = createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
          return [p, `100644 blob ${oid}\t${p}\0`];
        }),
        scopes: {
          duplication: ["src/**/*.ts"],
          mutation: ["src/**/*.ts", "!**/*.test.ts"],
          pullRequest: ["src/**/*.ts", "!**/*.test.ts"],
          pullRequestSelection: "changed-hunks",
        },
        execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
        critical: [],
        checker: "superman-cli",
        snapshotRunner: "superman-cli",
      }),
    );
    const g5BaseRatchet = JSON.stringify({ jscpdPct: 1, mutationScore: 80, qualityInputsHash: g5Hash });
    const g5CandRatchet = JSON.stringify({ jscpdPct: 5, mutationScore: 80, qualityInputsHash: g5Hash });
    const g5Host = responderHost(
      [
        [({ program, args }) => program === "git" && args[0] === "status", { stdout: "" }],
        [({ program, args }) => program === "git" && args[0] === "diff", { stdout: "superman.ratchet.json\0" }],
        [
          ({ program, args }) => program === "git" && args[0] === "ls-tree",
          {
            stdout:
              ".superman/ci/bootstrap.json\0.superman/ci/tool-assets.json\0src/a.ts\0stryker.config.json\0superman.ratchet.json\0",
          },
        ],
        [
          ({ program, args }) => program === "git" && args[0] === "show",
          ({ args }) => {
            if (args[1].endsWith(":superman.ratchet.json")) {
              return { stdout: args[1].startsWith(baseSha) ? g5BaseRatchet : g5CandRatchet };
            }
            if (args[1].endsWith(":.superman/ci/bootstrap.json")) return { stdout: g5Boot };
            if (args[1].endsWith(":stryker.config.json")) return { stdout: strykerCfg };
            return { status: 1, stderr: "missing" };
          },
        ],
      ],
      g5Dir,
    ).host;
    const g5Raise = await evaluateFullStageQuality({
      root: g5Dir,
      stage: "ci",
      baseSha,
      evaluatedSha: candSha,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G5",
      host: g5Host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g5Raise.results[0]).toMatchObject({ gate: "G5", status: "fail", kind: "policy-refusal" });
    expect(g5Raise.results[0].reason).toContain("raises approved floor");
  });

  test("executeStageG6 passes a first baseline initialization without a recorded floor and refuses an empty source scope, a failed Stryker run, or a dry-run count mismatch", async () => {
    const { baseHash, state, makeCtx } = createStageMutationRatchetHarness();
    const initRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: baseHash });
    expect(
      (
        await executeStageG6(
          makeCtx({ base: undefined, cand: initRatchet }, { candidateFiles: ["stryker.config.json"] }),
        )
      ).result.reason,
    ).toContain("empty source scope");
    state.dryCallNum = 0;
    state.runCallNum = 0;
    state.dryCounts = [2];
    const initPass = await executeStageG6(makeCtx({ base: undefined, cand: initRatchet }));
    expect(initPass.result.status, initPass.result.reason).toBe("pass");
    expect(initPass.quality).not.toHaveProperty("floor");

    state.dryCallNum = 0;
    state.runCallNum = 0;
    state.failRunOnCall = 1;
    expect((await executeStageG6(makeCtx({ base: undefined, cand: initRatchet }))).result.status).toBe("fail");
    state.failRunOnCall = 0;

    state.dryCallNum = 0;
    state.runCallNum = 0;
    state.dryCounts = [9];
    expect((await executeStageG6(makeCtx({ base: undefined, cand: initRatchet }))).result.reason).toContain(
      "not the 9",
    );
  });

  test("executeStageG6 passes changed-hunks tightening with a new file and fails it on an empty whole scope, a failed whole-scope dry run, a failed changed-line or whole-scope measurement, a score below the proposed one, or a critical survivor", async () => {
    const { dir, srcA, strykerCfg, baseHash, validBase, state, resetCounters, makeCtx } =
      createStageMutationRatchetHarness();
    const tightRatchet = JSON.stringify({ jscpdPct: 2, mutationScore: 90, qualityInputsHash: baseHash });

    writeFile(dir, "src/empty.ts", "export type OnlyType = { id: string };\n");
    resetCounters();
    const tightNewPass = await executeStageG6(
      makeCtx(
        { base: validBase, cand: tightRatchet },
        {
          branch: "ticket/demo-01",
          baseFiles: ["src/a.ts", "src/empty.ts", "stryker.config.json", "superman.ratchet.json"],
          candidateFiles: ["src/a.ts", "src/empty.ts", "src/new.ts", "stryker.config.json", "superman.ratchet.json"],
          changedFiles: ["src/a.ts", "src/new.ts", "superman.ratchet.json"],
          readUnifiedDiff: async (file) => (file === "src/a.ts" ? "@@ -2,1 +1,0 @@\n-  return a;\n" : undefined),
        },
      ),
    );
    expect(tightNewPass.result.status, tightNewPass.result.reason).toBe("pass");
    expect(tightNewPass.quality).toMatchObject({ ratchetTightening: { mutationScore: 100 } });
    expect(tightNewPass.quality?.mutationBudget).toMatchObject({ targetMs: 120_000, deadlineMs: 1_500_000 });
    expect(tightNewPass.result.evidence).toMatchObject({
      scope: {
        mode: "full",
        reason:
          "the reviewed pull-request lane measures the candidate's changed lines and new files, and ratchet tightening the whole declared mutation scope",
      },
    });

    writeFile(dir, "lib/x.ts", srcA);
    const emptyFullHash = sha256(
      JSON.stringify({
        schema: "superman.bootstrap-quality/3",
        tools: { stryker: "10.1.1", typescript: "7.1.0-beta" },
        policies: [
          [
            "stryker.config.json",
            `100644 blob ${createHash("sha1")
              .update(`blob ${Buffer.byteLength(strykerCfg)}\0`)
              .update(strykerCfg)
              .digest("hex")}\tstryker.config.json\0`,
          ],
        ],
        scopes: {
          duplication: ["src/**/*.ts"],
          mutation: ["src/**/*.ts"],
          pullRequest: ["lib/**/*.ts"],
          pullRequestSelection: "changed-hunks",
        },
        execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
        critical: [],
        checker: "superman-cli",
        snapshotRunner: "superman-cli",
      }),
    );
    resetCounters();
    const emptyFullTight = await executeStageG6(
      makeCtx(
        {
          base: JSON.stringify({ jscpdPct: 2, mutationScore: 80, qualityInputsHash: emptyFullHash }),
          cand: JSON.stringify({ jscpdPct: 2, mutationScore: 90, qualityInputsHash: emptyFullHash }),
        },
        {
          branch: "ticket/demo-01",
          baseFiles: ["stryker.config.json", "superman.ratchet.json"],
          candidateFiles: ["lib/x.ts", "stryker.config.json", "superman.ratchet.json"],
          changedFiles: ["lib/x.ts", "superman.ratchet.json"],
          mutationPolicy: {
            scope: ["src/**/*.ts"],
            pullRequestScope: ["lib/**/*.ts"],
            pullRequestSelection: "changed-hunks",
            budget: 40,
            critical: [],
          },
        },
      ),
    );
    expect(emptyFullTight.result.reason).toContain("empty source scope");

    resetCounters();
    state.failDryOnCall = 2;
    expect(
      (
        await executeStageG6(
          makeCtx(
            { base: validBase, cand: tightRatchet },
            { branch: "ticket/demo-01", changedFiles: ["src/a.ts", "superman.ratchet.json"] },
          ),
        )
      ).result.reason,
    ).toContain("dry run failed");

    resetCounters();
    state.failRunOnCall = 1;
    expect(
      (
        await executeStageG6(
          makeCtx(
            { base: validBase, cand: tightRatchet },
            { branch: "ticket/demo-01", changedFiles: ["src/a.ts", "superman.ratchet.json"] },
          ),
        )
      ).result.reason,
    ).toContain("Stryker run failed");

    resetCounters();
    state.failRunOnCall = 2;
    expect(
      (
        await executeStageG6(
          makeCtx(
            { base: validBase, cand: tightRatchet },
            { branch: "ticket/demo-01", changedFiles: ["src/a.ts", "superman.ratchet.json"] },
          ),
        )
      ).result.reason,
    ).toContain("Stryker run failed");

    resetCounters();
    state.secondRunScoreLow = true;
    expect(
      (
        await executeStageG6(
          makeCtx(
            { base: validBase, cand: tightRatchet },
            { branch: "ticket/demo-01", changedFiles: ["src/a.ts", "superman.ratchet.json"] },
          ),
        )
      ).result.reason,
    ).toContain("is below proposed 90");

    writeFile(
      dir,
      ".superman/ci/critical-campaign.json",
      JSON.stringify({
        version: 1,
        root: "src",
        groups: [
          {
            id: "grp-c",
            name: "Crit",
            platform: "linux-x64",
            case: "test/a.test.ts",
            spans: [{ module: "a.ts", anchor: "return a + b;" }],
          },
        ],
      }),
    );
    resetCounters();
    state.secondRunCriticalFail = true;
    expect(
      (
        await executeStageG6(
          makeCtx(
            { base: validBase, cand: tightRatchet },
            { branch: "ticket/demo-01", changedFiles: ["src/a.ts", "superman.ratchet.json"] },
          ),
        )
      ).result,
    ).toMatchObject({ gate: "G6", status: "fail", kind: "critical-survivor" });
    rmSync(join(dir, ".superman/ci/critical-campaign.json"), { force: true });
  });

  test("executeStageG6 runs whole-scope tightening in risk-affected mode with zero changed src files and refuses an empty whole scope", async () => {
    const { strykerCfg, hashFor, state, resetCounters, makeCtx } = createStageMutationRatchetHarness();
    const riskHash = hashFor([["stryker.config.json", strykerCfg]], { pullRequestSelection: "risk-affected" });
    const riskBase = JSON.stringify({ jscpdPct: 2, mutationScore: 80, qualityInputsHash: riskHash });
    const riskTight = JSON.stringify({ jscpdPct: 2, mutationScore: 90, qualityInputsHash: riskHash });
    resetCounters();
    state.dryCounts = [2];
    const riskRes = await executeStageG6(
      makeCtx(
        { base: riskBase, cand: riskTight },
        {
          branch: "ticket/demo-01",
          baseFiles: ["src/a.ts", "src/new.ts", "stryker.config.json", "superman.ratchet.json"],
          changedFiles: [],
          mutationPolicy: {
            scope: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequestSelection: "risk-affected",
            budget: 40,
            critical: [],
          },
        },
      ),
    );
    expect(riskRes.result.status, riskRes.result.reason).toBe("pass");
    expect(riskRes.quality).toMatchObject({ ratchetTightening: { mutationScore: 100 } });
    expect(riskRes.result.evidence).toMatchObject({
      scope: {
        mode: "full",
        reason: "the risk-affected selection broadened to the whole declared mutation scope: ratchet-tightening",
      },
    });

    const emptyRisk = await executeStageG6(
      makeCtx(
        { base: riskBase, cand: riskTight },
        {
          branch: "ticket/demo-01",
          baseFiles: ["stryker.config.json", "superman.ratchet.json"],
          candidateFiles: ["stryker.config.json", "superman.ratchet.json"],
          changedFiles: [],
          mutationPolicy: {
            scope: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequestSelection: "risk-affected",
            budget: 40,
            critical: [],
          },
        },
      ),
    );
    expect(emptyRisk.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(emptyRisk.result.reason).toBe("G6: empty source scope cannot verify baseline refresh or ratchet tightening");
  });

  test("hostRuntimeVersions returns an empty object without a Deno version and leaves out its non-string fields", () => {
    const getVersions = (execMod as Record<string, unknown>).hostRuntimeVersions as
      | typeof execMod.hostRuntimeVersions
      | undefined;
    expect(typeof getVersions).toBe("function");
    if (!getVersions) return;
    const globalObj = globalThis as unknown as { Deno?: unknown };
    const savedDeno = globalObj.Deno;
    try {
      globalObj.Deno = undefined;
      expect(getVersions()).toEqual({});
      globalObj.Deno = {};
      expect(getVersions()).toEqual({});
      globalObj.Deno = { version: { deno: 123, v8: "12.0", typescript: 456 } };
      expect(getVersions()).toEqual({ v8: "12.0" });
    } finally {
      if (savedDeno === undefined) delete globalObj.Deno;
      else globalObj.Deno = savedDeno;
    }
  });

  test("runG1Archgate accepts JSON on its own line or inside text, rejects non-object JSON and missing or negative counts, and fails on failed, errors, or ruleErrors violations", async () => {
    const dgRoot = makeDir();
    const runG1With = async (stdout: string) => {
      const { host } = responderHost([
        [({ args }) => args.includes("--version"), { status: 0, stdout: "0.61.0\n" }],
        [({ args }) => args.includes("check"), { status: 0, stdout }],
      ]);
      return runG1Archgate({
        root: dgRoot,
        scanRoot: dgRoot,
        baseSha: "a".repeat(40),
        stage: "ci",
        leg: "linux-x64",
        host,
        env: {},
        now: FIXED_NOW,
        tools: { archgate: "0.61.0" },
        g11Delegations: [],
        gateDeclarations: [],
        ruleDeclarations: [],
      });
    };
    const multiLine = await runG1With(
      'banner {junk\n{bad-json\n{"pass":true,"failed":0,"errors":0,"ruleErrors":0,"results":[]}\n',
    );
    expect(multiLine.status, multiLine.reason).toBe("pass");
    const singleLineWrapped = await runG1With(
      'banner {"pass":true,"failed":0,"errors":0,"ruleErrors":0,"results":[]} trailing',
    );
    expect(singleLineWrapped.status, singleLineWrapped.reason).toBe("pass");
    expect((await runG1With("[1, 2, 3]\n")).kind).toBe("incomplete-report");
    expect((await runG1With("plain output without braces\n")).kind).toBe("incomplete-report");
    expect((await runG1With("header {not-json}\n{still-bad}\n")).kind).toBe("incomplete-report");
    for (const payload of [
      { pass: true, failed: 1, errors: 0, ruleErrors: 0 },
      { pass: true, failed: 0, errors: 1, ruleErrors: 0 },
      { pass: true, failed: 0, errors: 0, ruleErrors: 1 },
    ]) {
      const res = await runG1With(JSON.stringify(payload));
      expect(res.status).toBe("fail");
      expect(res.kind).toBe("failed-command");
      expect(res.reason).toContain("totalViolations=1");
    }
    for (const payload of [
      { pass: true, errors: 0, ruleErrors: 0 },
      { pass: true, failed: 0, ruleErrors: 0 },
      { pass: true, failed: 0, errors: 0 },
      { pass: true, failed: -1, errors: 0, ruleErrors: 0 },
    ]) {
      const res = await runG1With(JSON.stringify(payload));
      expect(res.status).toBe("fail");
      expect(res.kind).toBe("incomplete-report");
    }
  });

  test("runG2TypecheckAndTests adds no second --outputFile when the caller passes it space-separated", async () => {
    const dgRoot = makeDir();
    const g2Calls: Call[] = [];
    const g2SpaceHost = responderHost([
      [({ args }) => args.includes("--noEmit"), { status: 0, stdout: "" }],
      [
        ({ args }) => args.includes("vitest"),
        (call) => {
          g2Calls.push(call);
          return {
            status: 0,
            stdout: JSON.stringify({
              success: true,
              numTotalTests: 1,
              numPassedTests: 1,
              numFailedTests: 0,
              numPendingTests: 0,
            }),
          };
        },
      ],
    ]);
    const g2Space = await runG2TypecheckAndTests({
      root: dgRoot,
      scanRoot: dgRoot,
      baseSha: "a".repeat(40),
      stage: "ci",
      leg: "linux-x64",
      host: g2SpaceHost.host,
      env: {},
      now: FIXED_NOW,
      tools: { tsrs: "0.20.1" },
      g11Delegations: [],
      gateDeclarations: [],
      ruleDeclarations: [],
      sourceFiles: ["src/a.ts"],
      testFiles: ["test/a.test.ts"],
      ...DEFAULT_STAGE_G2_TYPECHECK,
      testArgv: ["pnpm", "exec", "vitest", "run", "--outputFile", "existing.json"],
    });
    expect(g2Space.status, g2Space.reason).toBe("pass");
    expect(g2Calls[0]?.args.filter((a) => a === "--outputFile")).toHaveLength(1);
    expect(g2Calls[0]?.args).toContain("--reporter=json");
  });

  test("runStageGate allows unrelated spec PRs with pre-existing stale dispositions, fails when a spec PR edits mutation-dispositions.json, distinguishes scoped pre-pr, scoped CI G8, and unscoped CI, and ignores BASE_SHA on pre-pr", async () => {
    const specRepo = makeDir("superman-b4-spec-");
    git(specRepo, "init", "-b", "main");
    writeFile(
      specRepo,
      "superman.config.json",
      configTemplate({
        repoKind: "ts",
        repo: "r3dlex/demo",
        approver: "alice",
        appId: 12345,
        appSlug: "demo-bot",
        requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
      }),
    );
    writeFile(specRepo, "src/a.ts", "export const inc = (x: number) => x + 1;\n");
    writeFile(specRepo, "test/a.test.ts", "export const ok = true;\n");
    writeFile(specRepo, ".superman/deno-bootstrap/g.ts", "export const g = (x: number) => {\n  return x > 0;\n};\n");
    writeFile(specRepo, ".superman/deno-bootstrap/c.ts", "export const c = 1;\n");
    writeFile(specRepo, ".superman/deno-bootstrap/critical/g.critical.test.ts", "export const ok = true;\n");
    writeFile(specRepo, "biome.json", readBiomeConfigForFixture(process.cwd()));
    writeFile(
      specRepo,
      ".superman/ci/coverage.json",
      JSON.stringify({
        version: 1,
        minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
        target: 100,
        node: [".superman/ci/**/*.ts"],
        product: ["src/**/*.ts"],
        deno: {
          root: ".superman/deno-bootstrap",
          patterns: [".superman/deno-bootstrap/**/*.ts"],
          members: [".superman/deno-bootstrap/g.ts", ".superman/deno-bootstrap/c.ts"],
          collector: ".superman/deno-bootstrap/c.ts",
        },
        exclude: ["**/*.test.ts"],
        tests: [".superman/ci/*.test.ts"],
      }),
    );
    writeFile(
      specRepo,
      ".superman/ci/critical-campaign.json",
      JSON.stringify({
        version: 1,
        root: ".superman/deno-bootstrap",
        groups: [
          {
            id: "g",
            case: ".superman/deno-bootstrap/critical/g.critical.test.ts",
            name: "g",
            platform: "all",
            spans: [
              {
                module: "g.ts",
                anchor: "return x > 0;",
                faults: [{ replaced: "x > 0", mutatorName: "ConditionalExpression", replacement: "true", case: "g" }],
              },
            ],
          },
        ],
      }),
    );
    const staleDispDoc = {
      version: 1,
      dispositions: [
        {
          identity: "disp-stale-1",
          file: "src/a.ts",
          kind: "equivalent",
          status: "Survived",
          behaviour: "b",
          domain: "d",
          argument: "a",
          evidence: "e",
          approved: "2026-12-01",
          assumptions: [{ path: "src/a.ts", sha256: "0".repeat(64) }],
        },
      ],
    };
    writeFile(specRepo, ".superman/ci/mutation-dispositions.json", JSON.stringify(staleDispDoc));
    writeFile(
      specRepo,
      ".superman/ci/bootstrap.json",
      JSON.stringify({
        version: 1,
        tools: { deno: "2.9.8" },
        policyInputs: [
          ".superman/ci/critical-campaign.json",
          ".superman/ci/mutation-dispositions.json",
          ".superman/ci/coverage.json",
          "biome.json",
        ],
        stages: {
          "pre-commit": { feedback: "partial", scope: "staged", gates: ["G4", "G10"] },
          "pre-pr": {
            feedback: "full",
            scope: "full",
            gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
          },
          ci: {
            feedback: "full",
            scope: "full",
            gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
          },
          nightly: {
            feedback: "full",
            scope: "full",
            gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
          },
        },
        quality: {
          advisories: { cognitiveComplexity: 15, functionLines: 50, parameters: 4 },
          duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
          mutation: {
            scope: ["src/**/*.ts"],
            critical: [
              {
                id: "g",
                module: ".superman/deno-bootstrap/g.ts",
                case: ".superman/deno-bootstrap/critical/g.critical.test.ts",
                runner: "vitest",
              },
            ],
          },
        },
      }),
    );
    writeFile(specRepo, ".scratch/demo/spec.md", "# Demo spec\n");
    git(specRepo, "add", ".");
    git(specRepo, "commit", "-m", "base");
    const specBaseSha = git(specRepo, "rev-parse", "HEAD");
    git(specRepo, "update-ref", "refs/remotes/origin/main", specBaseSha);
    git(specRepo, "checkout", "-b", "spec/demo-unrelated");
    writeFile(specRepo, ".scratch/demo/spec.md", "# Demo spec updated\n");
    git(specRepo, "add", ".");
    git(specRepo, "commit", "-m", "unrelated spec edit");
    const unrelatedHead = git(specRepo, "rev-parse", "HEAD");
    const unrelatedMerge = git(
      specRepo,
      "commit-tree",
      git(specRepo, "rev-parse", "HEAD^{tree}"),
      "-p",
      specBaseSha,
      "-p",
      unrelatedHead,
      "-m",
      "merge unrelated",
    );
    git(specRepo, "checkout", "--detach", unrelatedMerge);
    const b4EvDir = makeDir("superman-b4-ev-");
    const unrelatedEv = join(b4EvDir, "b4-unrelated-ev.json");
    writeFileSync(
      unrelatedEv,
      JSON.stringify({
        pull_request: {
          base: { sha: specBaseSha, ref: "main" },
          head: { sha: unrelatedHead, ref: "spec/demo-unrelated" },
          body: [
            "## Summary",
            "",
            "Unrelated spec edit.",
            "",
            "## Agent's choices for review",
            "",
            "none",
            "",
            "## Evidence",
            "",
            "Spec edit only.",
            "",
            "## Merge Danger",
            "",
            "Low.",
            "",
            "## Rule conflict",
            "",
            "None.",
          ].join("\n"),
        },
      }),
    );
    const unrelatedG4 = await runStageGate({
      cwd: specRepo,
      stage: "ci",
      gate: "G4",
      base: specBaseSha,
      host: nodeHost(),
      env: {
        PATH: process.env.PATH,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: unrelatedEv,
        GITHUB_SHA: unrelatedMerge,
        HEAD_REF: "spec/demo-unrelated",
        SUPERMAN_LEG: "custom-leg-1",
      },
      now: FIXED_NOW,
    });
    expect(unrelatedG4.code, unrelatedG4.stderr).toBe(0);
    const unrelatedG4Receipt = JSON.parse(readFileSync(unrelatedG4.receipt as string, "utf8"));
    expect(unrelatedG4Receipt.satisfiesFullBar).toBe(false);
    expect(unrelatedG4Receipt.executionIdentity.leg).toBe("custom-leg-1");
    const prePrScopedG12 = await runStageGate({
      cwd: specRepo,
      stage: "pre-pr",
      gate: "G12",
      base: specBaseSha,
      host: nodeHost(),
      env: { PATH: process.env.PATH, HEAD_REF: "spec/demo-unrelated" },
      now: FIXED_NOW,
    });
    const prePrScopedRec = JSON.parse(readFileSync(prePrScopedG12.receipt as string, "utf8"));
    expect(prePrScopedRec.stage).toBe("scoped");
    expect(prePrScopedRec.feedback).toBe("partial");
    const unscopedCiRun = await runStageGate({
      cwd: specRepo,
      stage: "ci",
      base: specBaseSha,
      host: nodeHost(),
      env: {
        PATH: process.env.PATH,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: unrelatedEv,
        GITHUB_SHA: unrelatedMerge,
        HEAD_REF: "spec/demo-unrelated",
      },
      now: FIXED_NOW,
    });
    const unscopedCiRec = JSON.parse(readFileSync(unscopedCiRun.receipt as string, "utf8"));
    expect(unscopedCiRun.code, unscopedCiRun.stderr).toBe(1);
    expect(unscopedCiRun.stderr).toContain("GC05: missing .superman/ci/tool-assets.json");
    expect(unscopedCiRun.stderr).not.toContain("G8: PR body");
    expect(unscopedCiRec.stage).toBe("ci");
    expect(unscopedCiRec.feedback).toBe("full");
    const scopedG8 = await runStageGate({
      cwd: specRepo,
      stage: "ci",
      gate: "G8",
      base: specBaseSha,
      host: nodeHost(),
      env: {
        PATH: process.env.PATH,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: unrelatedEv,
        GITHUB_SHA: unrelatedMerge,
        HEAD_REF: "spec/demo-unrelated",
      },
      now: FIXED_NOW,
    });
    expect(scopedG8.code, scopedG8.stderr).toBe(0);
    const scopedG8Rec = JSON.parse(readFileSync(scopedG8.receipt as string, "utf8"));
    expect(scopedG8Rec.results).toEqual([
      { gate: "G4", status: "pass" },
      { gate: "G8", status: "n/a", reason: "spec-kind" },
    ]);
    git(specRepo, "checkout", "spec/demo-unrelated");
    writeFile(
      specRepo,
      ".superman/ci/mutation-dispositions.json",
      JSON.stringify({ ...staleDispDoc, dispositions: [{ ...staleDispDoc.dispositions[0], argument: "edited" }] }),
    );
    git(specRepo, "add", ".");
    git(specRepo, "commit", "-m", "touch dispositions");
    const touchedHead = git(specRepo, "rev-parse", "HEAD");
    const touchedMerge = git(
      specRepo,
      "commit-tree",
      git(specRepo, "rev-parse", "HEAD^{tree}"),
      "-p",
      specBaseSha,
      "-p",
      touchedHead,
      "-m",
      "merge touched",
    );
    git(specRepo, "checkout", "--detach", touchedMerge);
    const touchedEv = join(b4EvDir, "b4-touched-ev.json");
    writeFileSync(
      touchedEv,
      JSON.stringify({
        pull_request: {
          base: { sha: specBaseSha, ref: "main" },
          head: { sha: touchedHead, ref: "spec/demo-unrelated" },
        },
      }),
    );
    const touchedG4 = await runStageGate({
      cwd: specRepo,
      stage: "ci",
      gate: "G4",
      base: specBaseSha,
      host: nodeHost(),
      env: {
        PATH: process.env.PATH,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: touchedEv,
        GITHUB_SHA: touchedMerge,
        HEAD_REF: "spec/demo-unrelated",
        SUPERMAN_LEG: "linux-x64",
      },
      now: FIXED_NOW,
    });
    expect(touchedG4.code).toBe(1);
    expect(touchedG4.stderr).toContain("disp-stale-1");
    git(specRepo, "checkout", "spec/demo-unrelated");
    const prePrBaseIgnore = await runStageGate({
      cwd: specRepo,
      stage: "pre-pr",
      gate: "G4",
      host: nodeHost(),
      env: {
        PATH: process.env.PATH,
        HEAD_REF: "spec/demo-unrelated",
        BASE_SHA: "0".repeat(40),
      },
      now: FIXED_NOW,
    });
    expect(prePrBaseIgnore.code).toBe(1);
    expect(prePrBaseIgnore.stderr).not.toContain("cannot resolve base");
    expect(prePrBaseIgnore.stderr).toContain("disp-stale-1");
    expect(unrelatedHead).toMatch(/^[a-f0-9]{40}$/u);
  });

  test("buildExecutionIdentity trims workflow and job overrides, falls back when they are blank, and maps runId and platform", () => {
    const buildExecId = (stageQualityMod as Record<string, unknown>).buildExecutionIdentity as
      | typeof stageQualityMod.buildExecutionIdentity
      | undefined;
    expect(typeof buildExecId).toBe("function");
    if (!buildExecId) return;
    const sha40 = "a".repeat(40);
    const idPosInt = buildExecId("ci", sha40, "linux-x64", {
      GITHUB_RUN_ID: "9",
      GITHUB_WORKFLOW: "gh-wf",
      GITHUB_JOB: "gh-job",
      SUPERMAN_WORKFLOW: "  ci-override  ",
      SUPERMAN_JOB: "  job-override  ",
    });
    expect(idPosInt.runId).toBe(9);
    expect(idPosInt.workflow).toBe("ci-override");
    expect(idPosInt.job).toBe("job-override");
    const idWsFallback = buildExecId("ci", sha40, "linux-x64", {
      GITHUB_RUN_ID: "9001",
      GITHUB_WORKFLOW: "gh-wf",
      GITHUB_JOB: "gh-job",
      SUPERMAN_WORKFLOW: "   ",
      SUPERMAN_JOB: "\t",
    });
    expect(idWsFallback.runId).toBe(9001);
    expect(idWsFallback.workflow).toBe("gh-wf");
    expect(idWsFallback.job).toBe("gh-job");
    expect(buildExecId("ci", sha40, "linux-x64", {}).runId).toBe("local");
    expect(buildExecId("ci", sha40, "linux-x64", { GITHUB_RUN_ID: "a9" }).runId).toBe("a9");
    expect(buildExecId("ci", sha40, "linux-x64", { GITHUB_RUN_ID: "99999999999999999999" }).runId).toBe(
      "99999999999999999999",
    );
    const savedPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    try {
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      const macId = buildExecId("ci", sha40, "darwin-arm64", {});
      expect(macId.platform).toBe(`macos-${process.arch}`);
      expect(macId.leg).toBe("darwin-arm64");
      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      const linId = buildExecId("ci", sha40, "linux-x64", {});
      expect(linId.platform).toBe(`linux-${process.arch}`);
      expect(linId.leg).toBe("linux-x64");
    } finally {
      if (savedPlatform) Object.defineProperty(process, "platform", savedPlatform);
    }
  });

  test("buildRuntimeIdentity hashes the Deno executable only when its path is a regular file", () => {
    const dgRoot = makeDir();
    const globalObj = globalThis as unknown as { Deno?: unknown };
    const buildRuntimeId = (stageQualityMod as Record<string, unknown>).buildRuntimeIdentity as
      | typeof stageQualityMod.buildRuntimeIdentity
      | undefined;
    expect(typeof buildRuntimeId).toBe("function");
    if (!buildRuntimeId) return;
    const rtFile = join(dgRoot, "fake-deno-bin");
    writeFileSync(rtFile, "deno-bin-bytes", "utf8");
    const savedDeno2 = globalObj.Deno;
    try {
      globalObj.Deno = { version: { deno: "2.9.8" }, execPath: () => join(dgRoot, "does-not-exist") };
      expect(buildRuntimeId().executableSha256).toBeUndefined();
      globalObj.Deno = { version: { deno: "2.9.8" }, execPath: () => dgRoot };
      expect(buildRuntimeId().executableSha256).toBeUndefined();
      globalObj.Deno = { version: { deno: "2.9.8" }, execPath: () => rtFile };
      expect(buildRuntimeId().executableSha256).toBe(sha256("deno-bin-bytes"));
    } finally {
      if (savedDeno2 === undefined) delete globalObj.Deno;
      else globalObj.Deno = savedDeno2;
    }
  });

  function createStageQualityRepoFixture() {
    const sqRepo = makeDir("superman-stage-quality-");
    const sqBase = "b".repeat(40);
    const sqMergeBase = "d".repeat(40);
    const sqHead = "c".repeat(40);
    writeFile(sqRepo, "src/a.ts", "export const a = 1;\n");
    writeFile(sqRepo, "src/b.ts", "export const b = 2;\n");
    writeFile(sqRepo, "test/a.test.ts", "export const ok = true;\n");
    const sqBootstrap = {
      version: 1,
      tools: { tsrs: "0.20.1", stryker: "10.1.1" },
      quality: {
        mutation: {
          scope: ["src/**/*.ts"],
          pullRequestScope: ["src/a.ts"],
          pullRequestSelection: "changed-hunks",
          budget: 40,
          concurrency: 2,
          critical: [],
        },
      },
    };
    writeFile(sqRepo, ".superman/ci/bootstrap.json", JSON.stringify(sqBootstrap));
    writeFile(
      sqRepo,
      ".superman/ci/tool-assets.json",
      JSON.stringify({
        deno: {
          version: "2.9.8",
          status: "accepted",
          approval: "gate1-preparation.md#64",
          "linux-x64": {
            url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
            sha256: "a".repeat(64),
            binarySha256: "b".repeat(64),
          },
        },
      }),
    );
    writeFile(
      sqRepo,
      "stryker.config.json",
      JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: ["StringLiteral"] } }),
    );
    writeFile(
      sqRepo,
      ".superman/ci/coverage.json",
      JSON.stringify({
        version: 1,
        target: 100,
        minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
        inventories: { product: { patterns: ["src/**/*.ts"], floor: 90, target: 100 } },
        exclude: ["**/*.test.ts"],
      }),
    );
    const sqFiles = [
      ".superman/ci/bootstrap.json",
      ".superman/ci/tool-assets.json",
      ".superman/ci/coverage.json",
      "stryker.config.json",
      "src/a.ts",
      "src/b.ts",
      "test/a.test.ts",
    ];
    let mergeBaseMode: "diff" | "blank" | "fail" = "diff";
    const sqDiffBases: string[] = [];
    const sqStrykerCalls: Call[] = [];
    const sqHost = responderHost([
      [({ program, args }) => program === "git" && args[0] === "ls-tree", { stdout: `${sqFiles.join("\0")}\0` }],
      [
        ({ program, args }) => program === "git" && args[0] === "diff" && args.includes("--name-only"),
        { stdout: "src/a.ts\0" },
      ],
      [
        ({ program, args }) => program === "git" && args[0] === "merge-base",
        () =>
          mergeBaseMode === "diff"
            ? { status: 0, stdout: `${sqMergeBase}\n` }
            : mergeBaseMode === "blank"
              ? { status: 0, stdout: "   \n" }
              : { status: 1, stderr: "no mb" },
      ],
      [
        ({ program, args }) => program === "git" && args[0] === "diff" && args.includes("--unified=0"),
        ({ args }) => {
          sqDiffBases.push(args[3] ?? "");
          return { status: 0, stdout: "@@ -1,1 +1,1 @@\n-export const a = 0;\n+export const a = 1;\n" };
        },
      ],
      [({ program, args }) => program === "git" && args[0] === "status", { stdout: "" }],
      [
        ({ program, args }) => program === "git" && args[0] === "show",
        ({ args }) => {
          const spec = args[1] ?? "";
          const file = spec.slice(spec.indexOf(":") + 1);
          const full = join(sqRepo, file);
          return existsSync(full) ? { stdout: readFileSync(full, "utf8") } : { status: 128, stderr: "missing" };
        },
      ],
      [({ args }) => args.includes("--noEmit"), { stdout: "" }],
      [
        ({ program, args }) => (program === "deno" || program.endsWith("/deno")) && args[0] === "--version",
        { stdout: "deno 2.9.8\n" },
      ],
      [({ program, args }) => (program === "deno" || program.endsWith("/deno")) && args[0] === "check", { stdout: "" }],
      [
        ({ args }) => args.includes("vitest"),
        {
          stdout: JSON.stringify({
            success: true,
            numTotalTests: 1,
            numPassedTests: 1,
            numFailedTests: 0,
            numPendingTests: 0,
          }),
        },
      ],
      [
        ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
        (call) => {
          sqStrykerCalls.push(call);
          return { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" };
        },
      ],
      [
        ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
        (call) => {
          sqStrykerCalls.push(call);
          const cwd = call.cwd ?? sqRepo;
          const mutate = (call.args[call.args.indexOf("--mutate") + 1] ?? "src/a.ts").split(",");
          writeFile(
            cwd,
            ".superman-ci/mutation.json",
            JSON.stringify({
              schemaVersion: "1.0",
              framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
              projectRoot: realpathSync(cwd),
              thresholds: { high: 80, low: 60, break: null },
              config: {
                inPlace: true,
                force: true,
                incremental: false,
                dryRunOnly: false,
                testRunner: "vitest",
                mutate,
                mutator: { excludedMutations: ["StringLiteral"] },
              },
              testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "ok" }] } },
              files: {
                "src/a.ts": {
                  language: "typescript",
                  source: readFileSync(join(cwd, "src/a.ts"), "utf8"),
                  mutants: [
                    {
                      id: "1",
                      mutatorName: "ArithmeticOperator",
                      replacement: "2",
                      location: { start: { line: 1, column: 1 }, end: { line: 1, column: 20 } },
                      status: "Killed",
                      killedBy: ["t1"],
                      testsCompleted: 1,
                    },
                  ],
                },
              },
            }),
          );
          return { stdout: "ok\n" };
        },
      ],
    ]);
    return {
      sqRepo,
      sqBase,
      sqMergeBase,
      sqHead,
      sqBootstrap,
      sqFiles,
      sqDiffBases,
      sqStrykerCalls,
      sqHost,
      setMergeBaseMode: (mode: "diff" | "blank" | "fail") => {
        mergeBaseMode = mode;
      },
    };
  }

  test("evaluateFullStageQuality resolves merge-base fallbacks, ignores non-positive or non-integer concurrency, validates pullRequestSelection in qualityInputsHash, and fails closed on undefined gate status", async () => {
    const {
      sqRepo,
      sqBase,
      sqMergeBase,
      sqHead,
      sqBootstrap,
      sqFiles,
      sqDiffBases,
      sqStrykerCalls,
      sqHost,
      setMergeBaseMode,
    } = createStageQualityRepoFixture();
    const sqG6 = await evaluateFullStageQuality({
      root: sqRepo,
      stage: "ci",
      baseSha: sqBase,
      evaluatedSha: sqHead,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G6",
      host: sqHost.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(sqG6.code, sqG6.stderr).toBe(0);
    expect(sqDiffBases[0]).toBe(sqMergeBase);
    expect(sqStrykerCalls[0]?.args).toContain("2");
    setMergeBaseMode("blank");
    sqDiffBases.length = 0;
    const sqG6Blank = await evaluateFullStageQuality({
      root: sqRepo,
      stage: "ci",
      baseSha: sqBase,
      evaluatedSha: sqHead,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G6",
      host: sqHost.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(sqG6Blank.code, sqG6Blank.stderr).toBe(0);
    expect(sqDiffBases[0]).toBe(sqBase);
    setMergeBaseMode("fail");
    sqDiffBases.length = 0;
    const sqG6Fallback = await evaluateFullStageQuality({
      root: sqRepo,
      stage: "ci",
      baseSha: sqBase,
      evaluatedSha: sqHead,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G6",
      host: sqHost.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(sqG6Fallback.code, sqG6Fallback.stderr).toBe(0);
    expect(sqDiffBases[0]).toBe(sqBase);
    for (const badConc of [0, 1.5]) {
      writeFile(
        sqRepo,
        ".superman/ci/bootstrap.json",
        JSON.stringify({
          ...sqBootstrap,
          quality: { mutation: { ...sqBootstrap.quality.mutation, concurrency: badConc } },
        }),
      );
      sqStrykerCalls.length = 0;
      const concRes = await evaluateFullStageQuality({
        root: sqRepo,
        stage: "ci",
        baseSha: sqBase,
        evaluatedSha: sqHead,
        branch: "ticket/demo-01",
        leg: "linux-x64",
        gate: "G6",
        host: sqHost.host,
        env: {},
        now: FIXED_NOW,
      });
      expect(concRes.code, concRes.stderr).toBe(0);
      expect(sqStrykerCalls[0]?.args).toContain("3");
    }
    const sqBlobId = (p: string, txt: string): [string, string] => {
      const b = Buffer.from(txt, "utf8");
      const oid = createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
      return [p, `100644 blob ${oid}\t${p}\0`];
    };
    writeFile(sqRepo, ".jscpd.json", JSON.stringify({ minTokens: 50, minLines: 5 }));
    for (const [rawSel, expectedSel] of [
      ["risk-affected", "risk-affected"],
      ["bogus-selection", "changed-files"],
    ] as const) {
      const bootTxt = JSON.stringify({
        version: 1,
        tools: { jscpd: "5.4.2", stryker: "10.1.1" },
        policyInputs: ["stryker.config.json"],
        quality: {
          duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
          mutation: {
            scope: ["src/**/*.ts"],
            pullRequestScope: ["src/a.ts"],
            pullRequestSelection: rawSel,
            critical: [],
          },
        },
      });
      const strykerTxt = readFileSync(join(sqRepo, "stryker.config.json"), "utf8");
      const selHash = sha256(
        JSON.stringify({
          schema: "superman.bootstrap-quality/3",
          tools: { jscpd: "5.4.2", stryker: "10.1.1" },
          policies: [sqBlobId(".superman/ci/bootstrap.json", bootTxt), sqBlobId("stryker.config.json", strykerTxt)],
          scopes: {
            duplication: ["src/**/*.ts"],
            mutation: ["src/**/*.ts"],
            pullRequest: ["src/a.ts"],
            pullRequestSelection: expectedSel,
          },
          execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
          critical: [],
          checker: "superman-cli",
          snapshotRunner: "superman-cli",
        }),
      );
      const selRatchet = JSON.stringify({ jscpdPct: 10, mutationScore: 90, qualityInputsHash: selHash });
      const tightRatchet = JSON.stringify({ jscpdPct: 5, mutationScore: 90, qualityInputsHash: selHash });
      writeFile(sqRepo, ".superman/ci/bootstrap.json", bootTxt);
      writeFile(sqRepo, "superman.ratchet.json", selRatchet);
      const selFiles = [...sqFiles, "superman.ratchet.json"];
      const selHost = responderHost([
        [({ program, args }) => program === "git" && args[0] === "ls-tree", { stdout: `${selFiles.join("\0")}\0` }],
        [
          ({ program, args }) => program === "git" && args[0] === "diff" && args.includes("--name-only"),
          { stdout: "src/a.ts\0" },
        ],
        [({ program, args }) => program === "git" && args[0] === "status", { stdout: "" }],
        [
          ({ program, args }) => program === "git" && args[0] === "show",
          ({ args }) => {
            const spec = args[1] ?? "";
            const rev = spec.slice(0, spec.indexOf(":"));
            const file = spec.slice(spec.indexOf(":") + 1);
            if (file === "superman.ratchet.json") {
              return { stdout: rev === sqBase ? selRatchet : rawSel === "risk-affected" ? selRatchet : tightRatchet };
            }
            const full = join(sqRepo, file);
            return existsSync(full) ? { stdout: readFileSync(full, "utf8") } : { status: 128, stderr: "missing" };
          },
        ],
        [({ args }) => args.includes("jscpd") && args.includes("--version"), { stdout: "jscpd 5.4.2\n" }],
        [
          ({ args }) => args.includes("jscpd") && args.includes("--output"),
          ({ args }) => {
            const outDir = args[args.indexOf("--output") + 1];
            mkdirSync(outDir, { recursive: true });
            const stats = {
              lines: 100,
              tokens: 200,
              sources: 2,
              clones: 0,
              duplicatedLines: 0,
              duplicatedTokens: 0,
              percentage: 0,
              percentageTokens: 0,
              newClones: 0,
              newDuplicatedLines: 0,
            };
            writeFile(
              outDir,
              "jscpd-report.json",
              JSON.stringify({
                duplicates: [],
                statistics: {
                  detectionDate: "2026-12-08T12:00:00.000Z",
                  total: stats,
                  formats: { typescript: stats },
                },
              }),
            );
            return { stdout: "" };
          },
        ],
      ]);
      const selG5 = await evaluateFullStageQuality({
        root: sqRepo,
        stage: "ci",
        baseSha: sqBase,
        evaluatedSha: sqHead,
        branch: "ticket/demo-01",
        leg: "linux-x64",
        gate: "G5",
        host: selHost.host,
        env: {},
        now: FIXED_NOW,
      });
      if (rawSel === "risk-affected") {
        expect(selG5.code, selG5.stderr).toBe(0);
      } else {
        expect(selG5.code).toBe(1);
        expect(selG5.stderr).toContain("forged proposed jscpdPct");
      }
    }
    writeFile(sqRepo, ".superman/ci/bootstrap.json", JSON.stringify(sqBootstrap));
    rmSync(join(sqRepo, "superman.ratchet.json"), { force: true });
    const undefStatus = await evaluateFullStageQuality({
      root: sqRepo,
      stage: "ci",
      baseSha: sqBase,
      evaluatedSha: sqHead,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G4",
      host: sqHost.host,
      env: {},
      now: FIXED_NOW,
      evaluatePolicyGate: async () => ({ gate: "G4" }),
    });
    expect(undefStatus.code).toBe(1);
    expect(undefStatus.verdict).toBe("fail");
  });

  test("evaluateFullStageQuality unified coverage discovery skips non-directories, sorts file keys, selects newest mtime, and rejects missing inventories, missing files, invalid cachedFiles, and invalid execution values", async () => {
    const { sqRepo, sqBase, sqHead, sqHost } = createStageQualityRepoFixture();
    const fullTotals = {
      lines: { total: 10, covered: 10, skipped: 0, pct: 100 },
      statements: { total: 10, covered: 10, skipped: 0, pct: 100 },
      branches: { total: 10, covered: 10, skipped: 0, pct: 100 },
      functions: { total: 10, covered: 10, skipped: 0, pct: 100 },
    };
    const runSqG2 = () =>
      evaluateFullStageQuality({
        root: sqRepo,
        stage: "ci",
        baseSha: sqBase,
        evaluatedSha: sqHead,
        branch: "ticket/demo-01",
        leg: "linux-x64",
        gate: "G2",
        host: sqHost.host,
        env: {},
        now: FIXED_NOW,
      });
    writeFile(sqRepo, ".superman-ci/coverage-deno-file", "not a dir");
    mkdirSync(join(sqRepo, ".superman-ci/coverage-deno-empty"), { recursive: true });
    mkdirSync(join(sqRepo, ".superman-ci/coverage-deno-dirrec/coverage-receipt.json"), { recursive: true });
    expect((await runSqG2()).results[0].reason).toContain("missing coverage summary report");

    const baseUnified = {
      schema: "superman.coverage/1",
      evaluatedSha: sqHead,
      verdict: "pass",
      execution: "full",
      cachedFiles: 0,
      inventories: { product: { total: fullTotals } },
    };
    writeFile(
      sqRepo,
      ".superman-ci/coverage-deno-z/coverage-receipt.json",
      JSON.stringify({ ...baseUnified, inventories: {} }),
    );
    expect((await runSqG2()).results[0].reason).toContain("missing product totals");
    writeFile(sqRepo, ".superman-ci/coverage-deno-z/coverage-receipt.json", JSON.stringify(baseUnified));
    expect((await runSqG2()).results[0].reason).toContain("inventory directory product is missing");
    mkdirSync(join(sqRepo, ".superman-ci/coverage-deno-z/product"), { recursive: true });
    expect((await runSqG2()).results[0].reason).toContain("missing or unsafe product/coverage-final.json");
    const finalJson = JSON.stringify({ "src/b.ts": {}, "src/a.ts": {} });
    writeFile(sqRepo, ".superman-ci/coverage-deno-z/product/coverage-final.json", finalJson);
    utimesSync(join(sqRepo, ".superman-ci/coverage-deno-z/coverage-receipt.json"), 1_700_000_000, 1_700_000_000);
    const noTotalPass = await runSqG2();
    expect(noTotalPass.code, noTotalPass.stderr).toBe(0);
    expect(noTotalPass.coverage).toBeDefined();
    expect(Object.hasOwn(noTotalPass.coverage ?? {}, "total")).toBe(false);
    writeFile(sqRepo, ".superman-ci/coverage-deno-a/product/coverage-final.json", finalJson);
    writeFile(
      sqRepo,
      ".superman-ci/coverage-deno-a/coverage-receipt.json",
      JSON.stringify({ ...baseUnified, execution: "incremental", cachedFiles: 2, total: fullTotals }),
    );
    utimesSync(join(sqRepo, ".superman-ci/coverage-deno-a/coverage-receipt.json"), 1_700_001_000, 1_700_001_000);
    const incPass = await runSqG2();
    expect(incPass.code, incPass.stderr).toBe(0);
    expect(incPass.coverage).toMatchObject({
      schema: "superman.coverage/1",
      execution: "incremental",
      cachedFiles: 2,
      reusedFiles: 2,
      actualMode: "incremental",
      total: fullTotals,
      inventories: [
        {
          name: "product",
          expectedFiles: ["src/a.ts", "src/b.ts"],
          reportedFiles: ["src/a.ts", "src/b.ts"],
          totals: fullTotals,
        },
      ],
    });
    for (const badCached of [null, "", false, []]) {
      writeFile(
        sqRepo,
        ".superman-ci/coverage-deno-a/coverage-receipt.json",
        JSON.stringify({ ...baseUnified, cachedFiles: badCached }),
      );
      utimesSync(join(sqRepo, ".superman-ci/coverage-deno-a/coverage-receipt.json"), 1_700_002_000, 1_700_002_000);
      const res = await runSqG2();
      expect(res.results[0].kind).toBe("incomplete-report");
      expect(res.results[0].reason).toContain("missing cachedFiles");
    }
    writeFile(
      sqRepo,
      ".superman-ci/coverage-deno-a/coverage-receipt.json",
      JSON.stringify({ ...baseUnified, execution: "bogus" }),
    );
    utimesSync(join(sqRepo, ".superman-ci/coverage-deno-a/coverage-receipt.json"), 1_700_003_000, 1_700_003_000);
    const badExec = await runSqG2();
    expect(badExec.results[0].kind).toBe("incomplete-report");
    expect(badExec.results[0].reason).toContain("invalid execution bogus");
  });

  function buildPhaseTraceTicks(): number[] {
    const critBegan = 1000;
    const critEnd = 1100;
    const startupBegan = 1100;
    const startupRecorded = 1300;
    const dryBegan = 1500;
    const dryEnd = 1800;
    const budgetCreated = 1800;
    const faultControlsEvaluated = 1800;
    const candBegan = 1800;
    const candEnd = 2200;
    const finalized = 2200;
    return [
      critBegan,
      critEnd,
      startupBegan,
      startupRecorded,
      dryBegan,
      dryEnd,
      budgetCreated,
      faultControlsEvaluated,
      candBegan,
      candEnd,
      finalized,
    ];
  }

  function createRatchetedG6Fixture() {
    const dir = makeDir("superman-ratcheted-g6-");
    const BASE = "a".repeat(40);
    const HEAD = "b".repeat(40);
    const srcA = "export function add(a: number, b: number): number {\n  return a + b;\n}\nexport const tail = 1;\n";
    const strykerCfg = JSON.stringify({
      testRunner: "vitest",
      incremental: false,
      mutator: { excludedMutations: ["StringLiteral"] },
    });
    writeFile(dir, "src/a.ts", srcA);
    writeFile(dir, "stryker.config.json", strykerCfg);
    writeFile(dir, "test/a.test.ts", "export const ok = true;\n");

    const blobId = (path: string, text: string): [string, string] => {
      const bytes = Buffer.from(text, "utf8");
      const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      return [path, `100644 blob ${oid}\t${path}\0`];
    };
    const makeHash = (
      policies: [string, string][],
      opts?: {
        selection?: string;
        checker?: string;
        snapshotRunner?: string;
        tools?: Record<string, string>;
        recipe?: 3 | 4;
      },
    ) => {
      const recipe = opts?.recipe ?? (opts?.checker !== undefined || opts?.snapshotRunner !== undefined ? 3 : 4);
      return sha256(
        JSON.stringify({
          schema: recipe === 3 ? "superman.bootstrap-quality/3" : "superman.bootstrap-quality/4",
          tools: opts?.tools ?? { stryker: "10.1.1" },
          policies: [...policies].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
          scopes: {
            duplication: ["src/**/*.ts"],
            mutation: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequest: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequestSelection: opts?.selection ?? "changed-hunks",
          },
          execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
          critical: [],
          ...(recipe === 3
            ? { checker: opts?.checker ?? "superman-cli", snapshotRunner: opts?.snapshotRunner ?? "superman-cli" }
            : {}),
        }),
      );
    };

    const makeStrykerHost = (opts: {
      dryCount?: number;
      mutants?: Record<string, unknown>[];
      onDry?: () => void;
      onRun?: () => void;
    }) =>
      responderHost([
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          () => {
            opts.onDry?.();
            return { stdout: `Instrumented 1 source file(s) with ${opts.dryCount ?? 1} mutant(s)\n` };
          },
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (call) => {
            opts.onRun?.();
            const cwd = call.cwd ?? dir;
            const idx = call.args.indexOf("--mutate");
            const selectors = idx >= 0 ? call.args[idx + 1].split(",") : ["src/a.ts"];
            const files = [...new Set(selectors.map((s) => s.split(":")[0]))];
            const filesMap: Record<string, unknown> = {};
            for (const f of files) {
              filesMap[f] = {
                language: "typescript",
                source: readFileSync(join(cwd, f), "utf8"),
                mutants: opts.mutants ?? [
                  {
                    id: "1",
                    mutatorName: "ArithmeticOperator",
                    replacement: "-",
                    location: { start: { line: 2, column: 1 }, end: { line: 2, column: 15 } },
                    status: "Killed",
                    killedBy: ["t1"],
                    testsCompleted: 1,
                  },
                ],
              };
            }
            writeFile(
              cwd,
              ".superman-ci/mutation.json",
              JSON.stringify({
                schemaVersion: "1.0",
                framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
                projectRoot: realpathSync(cwd),
                thresholds: { high: 80, low: 60, break: null },
                config: {
                  inPlace: true,
                  force: true,
                  incremental: false,
                  dryRunOnly: false,
                  testRunner: "vitest",
                  mutate: selectors,
                  mutator: { excludedMutations: ["StringLiteral"] },
                },
                testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "ok" }] } },
                files: filesMap,
              }),
            );
            return { stdout: "ok\n" };
          },
        ],
      ]);

    const okHost = makeStrykerHost({ dryCount: 1 });
    const nightlyHash = makeHash([blobId("stryker.config.json", strykerCfg)], { selection: "changed-files" });
    const nightlyRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: nightlyHash });
    const makeNightlyCtx = (
      host: StageMutationContext["host"],
      blobs: { base?: string; cand?: string },
      overrides: Partial<StageMutationContext> = {},
    ): StageMutationContext => ({
      root: dir,
      scanRoot: dir,
      stage: "nightly",
      leg: "linux-x64",
      branch: "main",
      baseSha: BASE,
      headSha: HEAD,
      testedMergeSha: HEAD,
      evaluatedSha: HEAD,
      baseFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
      changedFiles: ["src/a.ts"],
      policyInputs: ["stryker.config.json"],
      duplicationCorpus: "src/**/*.ts",
      tools: { stryker: "10.1.1" },
      mutationPolicy: { scope: ["src/**/*.ts", "!**/*.test.ts"], budget: 40, critical: [] },
      broadAuditPolicy: { status: "deferred", until: "spec/broad", reason: "deferred" },
      gateDeclarations: [],
      host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async (sha, path) => {
        if (path === "stryker.config.json") return strykerCfg;
        if (path === "superman.ratchet.json") return sha === BASE ? blobs.base : blobs.cand;
        return undefined;
      },
      readUnifiedDiff: async () => undefined,
      materializeBaseSnapshot: async () => dir,
      ...overrides,
    });
    const runRatchetPolicy = async (
      blobs: Record<string, string | undefined>,
      opts: {
        policyInputs: string[];
        hasDeclaredPolicyInputs?: boolean;
        baseFiles?: string[];
        candidateFiles?: string[];
        branch?: string;
      },
    ) =>
      executeStageG6({
        root: dir,
        scanRoot: dir,
        stage: "ci",
        leg: "linux-x64",
        branch: opts.branch ?? "ticket/demo-01",
        baseSha: BASE,
        headSha: HEAD,
        testedMergeSha: HEAD,
        evaluatedSha: HEAD,
        baseFiles: opts.baseFiles ?? ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
        candidateFiles: opts.candidateFiles ?? ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
        changedFiles: ["src/a.ts"],
        policyInputs: opts.policyInputs,
        hasDeclaredPolicyInputs: opts.hasDeclaredPolicyInputs,
        duplicationCorpus: "src/**/*.ts",
        tools: { stryker: "10.1.1" },
        mutationPolicy: {
          scope: ["src/**/*.ts", "!**/*.test.ts"],
          pullRequestSelection: "changed-hunks",
          budget: 40,
          critical: [],
        },
        gateDeclarations: [],
        host: okHost.host,
        env: {},
        now: FIXED_NOW,
        readGitBlob: async (sha, path) =>
          path === "superman.ratchet.json" ? (sha === BASE ? blobs.baseRatchet : blobs.candRatchet) : blobs[path],
        readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
      });
    return {
      dir,
      BASE,
      HEAD,
      srcA,
      strykerCfg,
      blobId,
      makeHash,
      makeStrykerHost,
      okHost,
      nightlyHash,
      nightlyRatchet,
      makeNightlyCtx,
      runRatchetPolicy,
    };
  }

  test("executeStageG6 nightly accepts a ratchet with the canonical qualityInputsHash and refuses a drifted, malformed, or deleted ratchet or a missing policy input while broadAudit is deferred", async () => {
    const { okHost, nightlyHash, nightlyRatchet, makeNightlyCtx } = createRatchetedG6Fixture();
    const nightlyValid = await executeStageG6(
      makeNightlyCtx(okHost.host, { base: nightlyRatchet, cand: nightlyRatchet }),
    );
    expect(nightlyValid.result.status, nightlyValid.result.reason).toBe("pass");
    expect(nightlyValid.broadAudit).toMatchObject({ status: "deferred", qualityInputsHash: nightlyHash });
    const drifted = JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: "f".repeat(64) });
    expect((await executeStageG6(makeNightlyCtx(okHost.host, { base: drifted, cand: drifted }))).result.kind).toBe(
      "policy-refusal",
    );
    expect(
      (await executeStageG6(makeNightlyCtx(okHost.host, { base: nightlyRatchet, cand: "{bad" }))).result.kind,
    ).toBe("policy-refusal");
    expect(
      (
        await executeStageG6(
          makeNightlyCtx(
            okHost.host,
            { base: nightlyRatchet, cand: undefined },
            { candidateFiles: ["src/a.ts", "stryker.config.json"] },
          ),
        )
      ).result.reason,
    ).toContain("cannot be deleted");
    expect(
      (
        await executeStageG6(
          makeNightlyCtx(
            okHost.host,
            {},
            {
              baseFiles: ["src/a.ts"],
              candidateFiles: ["src/a.ts"],
              policyInputs: ["missing-policy.json"],
            },
          ),
        )
      ).result.reason,
    ).toContain("missing from the candidate: missing-policy.json");
  });

  test("executeStageG6 refuses a measured count that differs from the dry-run count on nightly broad and same-SHA runs", async () => {
    const { HEAD, makeStrykerHost, nightlyRatchet, makeNightlyCtx } = createRatchetedG6Fixture();
    const mismatchHost = makeStrykerHost({ dryCount: 2 });
    const nightlyMismatch = await executeStageG6(
      makeNightlyCtx(mismatchHost.host, { base: nightlyRatchet, cand: nightlyRatchet }),
    );
    expect(nightlyMismatch.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(nightlyMismatch.result.reason).toContain("instrumented 1 mutant(s), not the 2");
    const sameShaMismatch = await executeStageG6(
      makeNightlyCtx(
        mismatchHost.host,
        {},
        {
          stage: "ci",
          branch: "ticket/demo-01",
          baseSha: HEAD,
          evaluatedSha: HEAD,
          broadAuditPolicy: undefined,
          readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
        },
      ),
    );
    expect(sameShaMismatch.result.reason).toContain("instrumented 1 mutant(s), not the 2");
  });

  test("executeStageG6 refuses a ratchet missing from candidateFiles as deleted even when superman.ratchet.json is still on disk", async () => {
    const { dir, okHost, nightlyRatchet, makeNightlyCtx } = createRatchetedG6Fixture();
    writeFile(dir, "superman.ratchet.json", nightlyRatchet);
    const deletedMasked = await executeStageG6(
      makeNightlyCtx(
        okHost.host,
        { base: nightlyRatchet, cand: undefined },
        {
          stage: "ci",
          branch: "ticket/demo-01",
          broadAuditPolicy: undefined,
          candidateFiles: ["src/a.ts", "stryker.config.json"],
        },
      ),
    );
    expect(deletedMasked.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(deletedMasked.result.reason).toContain("cannot be deleted");
  });

  test("executeStageG6 changed-hunks lane blocks a survivor on a changed line, refuses a mutant that spans unchanged lines, and passes without mutants", async () => {
    const { dir, BASE, HEAD, makeStrykerHost } = createRatchetedG6Fixture();
    const runRangeCase = async (mutants: Record<string, unknown>[], dryCount: number) => {
      const mHost = makeStrykerHost({ dryCount, mutants });
      return executeStageG6({
        root: dir,
        scanRoot: dir,
        stage: "ci",
        leg: "linux-x64",
        branch: "ticket/demo-01",
        baseSha: BASE,
        headSha: HEAD,
        testedMergeSha: HEAD,
        evaluatedSha: HEAD,
        baseFiles: ["src/a.ts", "stryker.config.json"],
        candidateFiles: ["src/a.ts", "stryker.config.json"],
        changedFiles: ["src/a.ts"],
        policyInputs: ["stryker.config.json"],
        tools: { stryker: "10.1.1" },
        mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
        gateDeclarations: [],
        host: mHost.host,
        env: {},
        now: FIXED_NOW,
        readGitBlob: async () => undefined,
        readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
      });
    };
    const survivedAt = (start: { line: number; column: number }, end: { line: number; column: number }) => [
      {
        id: "1",
        mutatorName: "ArithmeticOperator",
        replacement: "-",
        location: { start, end },
        status: "Survived",
        testsCompleted: 1,
      },
    ];
    expect((await runRangeCase(survivedAt({ line: 2, column: 1 }, { line: 2, column: 15 }), 1)).result).toMatchObject({
      gate: "G6",
      status: "fail",
      kind: "mutation-survivor",
    });
    const spanned = await runRangeCase(survivedAt({ line: 1, column: 1 }, { line: 4, column: 1 }), 1);
    expect(spanned.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(spanned.result.reason).toContain("outside the changed-line selection");
    expect((await runRangeCase([], 0)).result.status).toBe("pass");
  });

  test("executeStageG6 validates policy-input includes, hashes .ignore contents, and reads bootstrap files from allTracked without disk copies", async () => {
    const { strykerCfg, blobId, makeHash, runRatchetPolicy } = createRatchetedG6Fixture();
    const dummyRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: "a".repeat(64) });
    for (const [file, content] of [
      ["tsconfig.json", JSON.stringify({ extends: "/abs/base.json" })],
      ["tsconfig.json", JSON.stringify({ extends: "#internal" })],
      ["tsconfig.json", JSON.stringify({ references: [123] })],
      ["vitest.config.ts", 'export { x } from "./unlisted.ts";\n'],
      ["vitest.config.ts", 'const m = import("./unlisted-dyn.ts");\n'],
      ["vitest.config.ts", 'const d = readdir(".");\n'],
      ["vitest.config.ts", 'const g = globSync("*.ts");\n'],
    ] as const) {
      const res = await runRatchetPolicy(
        { baseRatchet: dummyRatchet, candRatchet: dummyRatchet, "stryker.config.json": strykerCfg, [file]: content },
        { policyInputs: ["stryker.config.json", file] },
      );
      expect(res.result.reason, `${file}: ${content}`).toContain("unmodeled quality policy input");
    }
    const okTsCfg = JSON.stringify({ references: [{ path: "sub.json" }] });
    const okSubJson = JSON.stringify({ ok: true });
    const okVitest = 'import fs from "node:fs";\nimport "./listed.ts";\nexport default fs;\n';
    const okListed = "export const v = 1;\n";
    const okIgnore = "dist/\n";
    const incHash = makeHash([
      blobId(".ignore", okIgnore),
      blobId("listed.ts", okListed),
      blobId("stryker.config.json", strykerCfg),
      blobId("sub.json", okSubJson),
      blobId("tsconfig.json", okTsCfg),
      blobId("vitest.config.ts", okVitest),
    ]);
    const incRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: incHash });
    const incPass = await runRatchetPolicy(
      {
        baseRatchet: incRatchet,
        candRatchet: incRatchet,
        ".ignore": okIgnore,
        "listed.ts": okListed,
        "stryker.config.json": strykerCfg,
        "sub.json": okSubJson,
        "tsconfig.json": okTsCfg,
        "vitest.config.ts": okVitest,
      },
      {
        policyInputs: ["stryker.config.json", "tsconfig.json", "sub.json", "vitest.config.ts", "listed.ts"],
        baseFiles: ["src/a.ts", ".ignore", "stryker.config.json", "superman.ratchet.json"],
        candidateFiles: ["src/a.ts", ".ignore", "stryker.config.json", "superman.ratchet.json"],
      },
    );
    expect(incPass.result.status, incPass.result.reason).toBe("pass");
    const incIgnoreDrift = await runRatchetPolicy(
      {
        baseRatchet: incRatchet,
        candRatchet: incRatchet,
        ".ignore": "other/\n",
        "listed.ts": okListed,
        "stryker.config.json": strykerCfg,
        "sub.json": okSubJson,
        "tsconfig.json": okTsCfg,
        "vitest.config.ts": okVitest,
      },
      {
        policyInputs: ["stryker.config.json", "tsconfig.json", "sub.json", "vitest.config.ts", "listed.ts"],
        baseFiles: ["src/a.ts", ".ignore", "stryker.config.json", "superman.ratchet.json"],
        candidateFiles: ["src/a.ts", ".ignore", "stryker.config.json", "superman.ratchet.json"],
      },
    );
    expect(incIgnoreDrift.result.reason).toContain("qualityInputsHash mismatch");

    const qTs = "// quality checker\n";
    const rTs = "// replay runner\n";
    const bootBlobs: Record<string, string> = {
      ".superman/deno-bootstrap/quality.ts": qTs,
      ".superman/deno-bootstrap/replay.ts": rTs,
      ".superman/ci/bootstrap.json": "{}",
      "pnpm-lock.yaml": "lock: 1\n",
      ".npmrc": "x=1\n",
      ".jscpd.json": "{}",
      "stryker.config.json": strykerCfg,
      "vitest.config.ts": "export default {};\n",
      "tsconfig.json": "{}",
    };
    const bootHash = makeHash(
      [
        blobId(".superman/ci/bootstrap.json", bootBlobs[".superman/ci/bootstrap.json"]),
        blobId("pnpm-lock.yaml", bootBlobs["pnpm-lock.yaml"]),
        blobId(".npmrc", bootBlobs[".npmrc"]),
        blobId(".jscpd.json", bootBlobs[".jscpd.json"]),
        blobId("stryker.config.json", bootBlobs["stryker.config.json"]),
        blobId("vitest.config.ts", bootBlobs["vitest.config.ts"]),
        blobId("tsconfig.json", bootBlobs["tsconfig.json"]),
      ],
      { checker: sha256(qTs), snapshotRunner: sha256(rTs) },
    );
    const bootRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: bootHash });
    const bootPass = await runRatchetPolicy(
      { ...bootBlobs, baseRatchet: bootRatchet, candRatchet: bootRatchet },
      {
        policyInputs: ["untracked-default.json"],
        hasDeclaredPolicyInputs: false,
        baseFiles: [
          "src/a.ts",
          ".superman/deno-bootstrap/quality.ts",
          ".superman/deno-bootstrap/replay.ts",
          "superman.ratchet.json",
        ],
        candidateFiles: [
          "src/a.ts",
          ".superman/deno-bootstrap/quality.ts",
          ".superman/deno-bootstrap/replay.ts",
          "superman.ratchet.json",
        ],
      },
    );
    expect(bootPass.result.status, bootPass.result.reason).toBe("pass");
  });

  test("executeStageG6 accepts ratchet percentages of 0 and 100 and refuses values outside them, a ratchet without profiles, and the deletion of an empty-profiles ratchet", async () => {
    const { strykerCfg, blobId, makeHash, runRatchetPolicy } = createRatchetedG6Fixture();
    const minHash = makeHash([blobId("stryker.config.json", strykerCfg)]);
    for (const badCand of [
      JSON.stringify({ version: 1 }),
      JSON.stringify({ jscpdPct: -1, mutationScore: 90, qualityInputsHash: minHash }),
      JSON.stringify({ jscpdPct: 101, mutationScore: 90, qualityInputsHash: minHash }),
      JSON.stringify({ jscpdPct: 0, mutationScore: -1, qualityInputsHash: minHash }),
      JSON.stringify({ jscpdPct: 0, mutationScore: 101, qualityInputsHash: minHash }),
    ]) {
      const res = await runRatchetPolicy(
        { baseRatchet: undefined, candRatchet: badCand, "stryker.config.json": strykerCfg },
        { policyInputs: ["stryker.config.json"], branch: "spec/demo-init" },
      );
      expect(res.result.kind).toBe("policy-refusal");
      expect(res.result.reason).toContain("malformed candidate superman.ratchet.json");
    }
    const boundRatchet = JSON.stringify({ jscpdPct: 100, mutationScore: 0, qualityInputsHash: minHash });
    expect(
      (
        await runRatchetPolicy(
          { baseRatchet: boundRatchet, candRatchet: boundRatchet, "stryker.config.json": strykerCfg },
          { policyInputs: ["stryker.config.json"] },
        )
      ).result.status,
    ).toBe("pass");
    const emptyProfiles = JSON.stringify({ version: 1, profiles: {} });
    expect(
      (
        await runRatchetPolicy(
          { baseRatchet: emptyProfiles, candRatchet: undefined, "stryker.config.json": strykerCfg },
          { policyInputs: ["stryker.config.json"], candidateFiles: ["src/a.ts", "stryker.config.json"] },
        )
      ).result.reason,
    ).toContain("cannot be deleted");
  });

  test("executeStageG6 normal lane passes a 16.7m baseline refresh and fails a 26.7m one past the 25m cap", async () => {
    const { dir, BASE, HEAD, strykerCfg, blobId, makeHash, makeStrykerHost } = createRatchetedG6Fixture();
    const minHash = makeHash([blobId("stryker.config.json", strykerCfg)]);
    const oldHash = "e".repeat(64);
    const oldBaseRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: oldHash });
    const refreshRatchet = JSON.stringify({
      jscpdPct: 0,
      mutationScore: 100,
      qualityInputsHash: minHash,
      decision: "gate1-preparation.md#67",
    });
    const runNormalRefresh = async (elapsedMs: number) => {
      let clock = 1_000;
      const tHost = makeStrykerHost({
        dryCount: 1,
        onRun: () => {
          clock += elapsedMs;
        },
      });
      return executeStageG6({
        root: dir,
        scanRoot: dir,
        stage: "ci",
        leg: "linux-x64",
        branch: "spec/demo-refresh",
        baseSha: BASE,
        headSha: HEAD,
        testedMergeSha: HEAD,
        evaluatedSha: HEAD,
        baseFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
        candidateFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
        changedFiles: ["superman.ratchet.json"],
        policyInputs: ["stryker.config.json"],
        duplicationCorpus: "src/**/*.ts",
        tools: { stryker: "10.1.1" },
        mutationPolicy: {
          scope: ["src/**/*.ts", "!**/*.test.ts"],
          pullRequestSelection: "changed-hunks",
          budget: 40,
          critical: [],
        },
        gateDeclarations: [],
        host: tHost.host,
        env: {},
        now: () => new Date(clock),
        readGitBlob: async (sha, path) => {
          if (path === "stryker.config.json") return strykerCfg;
          if (path === "superman.ratchet.json") return sha === BASE ? oldBaseRatchet : refreshRatchet;
          return undefined;
        },
        readUnifiedDiff: async () => undefined,
      });
    };
    const refresh16m = await runNormalRefresh(1_000_000);
    expect(refresh16m.result.status, refresh16m.result.reason).toBe("pass");
    const refresh27m = await runNormalRefresh(1_600_000);
    expect(refresh27m.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(refresh27m.result.reason).toContain("1500000 ms");
  });

  test("executeStageG6 fails closed as incomplete-report when a changed source file is missing on disk", async () => {
    const { dir, BASE, HEAD, okHost } = createRatchetedG6Fixture();
    const missingDisk = await executeStageG6({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/demo-01",
      baseSha: BASE,
      headSha: HEAD,
      testedMergeSha: HEAD,
      evaluatedSha: HEAD,
      baseFiles: ["src/a.ts"],
      candidateFiles: ["src/a.ts", "src/missing.ts"],
      changedFiles: ["src/missing.ts"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1" },
      mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
      gateDeclarations: [],
      host: okHost.host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async () => undefined,
      readUnifiedDiff: async () => undefined,
    });
    expect(missingDisk.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  });

  test("executeStageG6 records controls, single-counted startup, and dryRun phases on a pass and on a slow-lane deferral", async () => {
    const { dir, BASE, HEAD, srcA, strykerCfg, blobId } = createRatchetedG6Fixture();
    const traceCritical = [{ id: "crit-a", module: "src/a.ts", case: "test/a.test.ts", runner: "vitest" as const }];
    const tightHash = sha256(
      JSON.stringify({
        schema: "superman.bootstrap-quality/3",
        tools: { stryker: "10.1.1" },
        policies: [blobId("stryker.config.json", strykerCfg)],
        scopes: {
          duplication: ["src/**/*.ts"],
          mutation: ["src/**/*.ts", "!**/*.test.ts"],
          pullRequest: ["src/**/*.ts", "!**/*.test.ts"],
          pullRequestSelection: "changed-hunks",
        },
        execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
        critical: traceCritical,
        checker: "superman-cli",
        snapshotRunner: "superman-cli",
      }),
    );
    const tightBase = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: tightHash });
    const tightCand = JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: tightHash });
    const runPhaseTrace = async (dryCount: number) => {
      let nowTick = 0;
      const ticks = buildPhaseTraceTicks();
      const traceHost = responderHost([
        [
          ({ args }) => args.includes("vitest"),
          {
            stdout: JSON.stringify({
              success: true,
              numTotalTests: 1,
              numPassedTests: 1,
              numFailedTests: 0,
              numPendingTests: 0,
            }),
          },
        ],
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          { stdout: `Instrumented 1 source file(s) with ${dryCount} mutant(s)\n` },
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (call) => {
            const cwd = call.cwd ?? dir;
            writeFile(
              cwd,
              ".superman-ci/mutation.json",
              JSON.stringify({
                schemaVersion: "1.0",
                framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
                projectRoot: realpathSync(cwd),
                thresholds: { high: 80, low: 60, break: null },
                config: {
                  inPlace: true,
                  force: true,
                  incremental: false,
                  dryRunOnly: false,
                  testRunner: "vitest",
                  mutate: ["src/a.ts"],
                  mutator: { excludedMutations: ["StringLiteral"] },
                },
                testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "ok" }] } },
                files: {
                  "src/a.ts": {
                    language: "typescript",
                    source: srcA,
                    mutants: [
                      {
                        id: "1",
                        mutatorName: "ArithmeticOperator",
                        replacement: "-",
                        location: { start: { line: 2, column: 1 }, end: { line: 2, column: 15 } },
                        status: "Killed",
                        killedBy: ["t1"],
                        testsCompleted: 1,
                      },
                    ],
                  },
                },
              }),
            );
            return { stdout: "ok\n" };
          },
        ],
      ]);
      return executeStageG6({
        root: dir,
        scanRoot: dir,
        stage: "ci",
        leg: "linux-x64",
        branch: "ticket/demo-01",
        baseSha: BASE,
        headSha: HEAD,
        testedMergeSha: HEAD,
        evaluatedSha: HEAD,
        baseFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
        candidateFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
        changedFiles: ["superman.ratchet.json"],
        policyInputs: ["stryker.config.json"],
        duplicationCorpus: "src/**/*.ts",
        tools: { stryker: "10.1.1" },
        mutationPolicy: {
          scope: ["src/**/*.ts", "!**/*.test.ts"],
          pullRequestSelection: "changed-hunks",
          budget: 40,
          critical: [{ id: "crit-a", module: "src/a.ts", case: "test/a.test.ts", runner: "vitest" }],
        },
        gateDeclarations: [],
        host: traceHost.host,
        env: {},
        now: () => new Date(ticks[Math.min(nowTick++, ticks.length - 1)]),
        readGitBlob: async (sha, path) => {
          if (path === "stryker.config.json") return strykerCfg;
          if (path === "superman.ratchet.json") return sha === BASE ? tightBase : tightCand;
          return undefined;
        },
        readUnifiedDiff: async () => undefined,
      });
    };
    const tracePass = await runPhaseTrace(1);
    expect(tracePass.result.status, tracePass.result.reason).toBe("pass");
    expect(tracePass.quality?.phases).toMatchObject({ controls: 100, startup: 200, dryRun: 300 });
    const traceDefer = await runPhaseTrace(99);
    expect(traceDefer.result).toMatchObject({ status: "deferred", kind: "slow-lane-required" });
    expect(traceDefer.quality).toMatchObject({
      wallMs: 600,
      phases: { controls: 100, startup: 200, dryRun: 300 },
      slowLane: { required: true, mutants: 99, budget: 40, dryRunMs: 300 },
    });
  });

  function writeStrykerMutationReport(
    cwd: string,
    selectors: string[],
    filesMap: Record<string, Record<string, unknown>[]>,
    testName = "ok",
  ): void {
    const files: Record<string, unknown> = {};
    for (const [f, mutants] of Object.entries(filesMap)) {
      files[f] = { language: "typescript", source: readFileSync(join(cwd, f), "utf8"), mutants };
    }
    writeFile(
      cwd,
      ".superman-ci/mutation.json",
      JSON.stringify({
        schemaVersion: "1.0",
        framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
        projectRoot: realpathSync(cwd),
        thresholds: { high: 80, low: 60, break: null },
        config: {
          inPlace: true,
          force: true,
          incremental: false,
          dryRunOnly: false,
          testRunner: "vitest",
          mutate: selectors,
          mutator: { excludedMutations: ["StringLiteral"] },
        },
        testFiles: {
          "test/a.test.ts": {
            tests: [
              { id: "t1", name: testName },
              { id: "t2", name: "other" },
            ],
          },
        },
        files,
      }),
    );
  }

  function createRatchetAndCampaignFixture() {
    const dir = makeDir("superman-ratchet-campaign-");
    const BASE = "a".repeat(40);
    const HEAD = "b".repeat(40);
    const srcA = "export function add(a: number, b: number): number {\n  return a + b;\n}\nexport const tail = 1;\n";
    const srcB = "export function sub(a: number, b: number): number {\n  return a - b;\n}\n";
    const srcZ = "export function mul(a: number, b: number): number {\n  return a * b;\n}\n";
    const strykerCfg = JSON.stringify({
      testRunner: "vitest",
      incremental: false,
      mutator: { excludedMutations: ["StringLiteral"] },
    });
    writeFile(dir, "src/a.ts", srcA);
    writeFile(dir, "src/b.ts", srcB);
    writeFile(dir, "src/z.ts", srcZ);
    writeFile(dir, "src/new.ts", srcB);
    writeFile(dir, "stryker.config.json", strykerCfg);
    writeFile(dir, "test/a.test.ts", "export const ok = true;\n");

    const blobId = (path: string, text: string): [string, string] => {
      const bytes = Buffer.from(text, "utf8");
      const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      return [path, `100644 blob ${oid}\t${path}\0`];
    };
    const makeHash = (
      policies: [string, string][],
      opts?: { selection?: string; scope?: string[]; critical?: unknown[] },
    ) =>
      sha256(
        JSON.stringify({
          schema: "superman.bootstrap-quality/4",
          tools: { stryker: "10.1.1" },
          policies: [...policies].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
          scopes: {
            duplication: ["src/**/*.ts"],
            mutation: opts?.scope ?? ["src/**/*.ts", "!**/*.test.ts"],
            pullRequest: opts?.scope ?? ["src/**/*.ts", "!**/*.test.ts"],
            pullRequestSelection: opts?.selection ?? "changed-hunks",
          },
          execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
          critical: opts?.critical ?? [],
        }),
      );
    const minHash = makeHash([blobId("stryker.config.json", strykerCfg)]);
    const inspectBase = (
      gate: "G5" | "G6",
      blobs: Record<string, string | undefined>,
      overrides: Partial<Parameters<typeof stageMutationMod.inspectQualityRatchet>[1]> = {},
    ) =>
      stageMutationMod.inspectQualityRatchet(gate, {
        root: dir,
        scanRoot: dir,
        baseSha: BASE,
        evaluatedSha: HEAD,
        branch: "ticket/demo-01",
        baseFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
        candidateFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
        policyInputs: ["stryker.config.json"],
        duplicationCorpus: "src/**/*.ts",
        tools: { stryker: "10.1.1" },
        mutationPolicy: {
          scope: ["src/**/*.ts", "!**/*.test.ts"],
          pullRequestSelection: "changed-hunks",
          critical: [],
        },
        readGitBlob: async (sha, path) =>
          path === "superman.ratchet.json" ? (sha === BASE ? blobs.base : blobs.cand) : blobs[path],
        ...overrides,
      });
    const mkKilled = (id: number, line = 2, killedBy = ["t1"]) => ({
      id: String(id),
      mutatorName: "ArithmeticOperator",
      replacement: "-",
      location: { start: { line, column: 10 }, end: { line, column: 15 } },
      status: "Killed",
      killedBy,
      testsCompleted: 1,
    });
    const mkSurvived = (id: number, line = 2) => ({
      id: String(id),
      mutatorName: "ArithmeticOperator",
      replacement: "-",
      location: { start: { line, column: 10 }, end: { line, column: 15 } },
      status: "Survived",
      coveredBy: ["t1"],
      testsCompleted: 1,
    });
    const mkIgnored = (id: number, line = 2) => ({
      id: String(id),
      mutatorName: "StringLiteral",
      replacement: '""',
      location: { start: { line, column: 1 }, end: { line, column: 15 } },
      status: "Ignored",
      statusReason: 'Ignored because of excluded mutation "StringLiteral"',
    });
    const nfCampaign = JSON.stringify({
      version: 1,
      root: "src",
      groups: [
        {
          id: "grp-nf",
          name: "NF",
          platform: "all",
          case: "test/a.test.ts",
          spans: [
            {
              module: "a.ts",
              anchor: "return a + b;",
              faults: [
                { replaced: "a + b", mutatorName: "ArithmeticOperator", replacement: "-", case: "intended-case" },
              ],
            },
          ],
        },
      ],
    });
    const critOnlyCampaign = JSON.stringify({
      version: 1,
      root: "src",
      groups: [
        {
          id: "grp-c",
          name: "Crit",
          platform: "all",
          case: "test/a.test.ts",
          spans: [{ module: "a.ts", anchor: "return a + b;" }],
        },
      ],
    });
    return {
      dir,
      BASE,
      HEAD,
      srcA,
      strykerCfg,
      blobId,
      makeHash,
      minHash,
      inspectBase,
      mkKilled,
      mkSurvived,
      mkIgnored,
      nfCampaign,
      critOnlyCampaign,
    };
  }

  test("inspectQualityRatchet validates malformed JSON, version/profiles schemas, hash/decision regexes, spec branch anchors, versioned product profiles with or without jscpdPct, disk fallback, empty-profile transitions, and G5/G6 monotonicity isolation", async () => {
    const { dir, srcA, strykerCfg, minHash, inspectBase } = createRatchetAndCampaignFixture();
    const inspectFn = (stageMutationMod as Record<string, unknown>).inspectQualityRatchet as
      | typeof stageMutationMod.inspectQualityRatchet
      | undefined;
    expect(typeof inspectFn).toBe("function");
    if (!inspectFn) return;

    const badJsonR = await inspectBase("G6", { cand: "{bad" });
    expect(badJsonR.ok).toBe(false);
    if (!badJsonR.ok) expect(badJsonR.result.reason).toContain("malformed JSON");
    const profOnly = await inspectBase("G6", { cand: JSON.stringify({ profiles: {} }) });
    expect(profOnly.ok).toBe(false);
    if (!profOnly.ok) expect(profOnly.result.reason).toContain("version");
    const nonObjR = await inspectBase("G6", { cand: "[]", "stryker.config.json": strykerCfg });
    expect(nonObjR.ok).toBe(false);
    if (!nonObjR.ok) expect(nonObjR.result.reason).toContain("JSON object");
    for (const [badObj, expectedFragment] of [
      [{ jscpdPct: 0, mutationScore: 90, qualityInputsHash: minHash, extra: 1 }, "unexpected key"],
      [{ jscpdPct: -1, mutationScore: 90, qualityInputsHash: minHash }, "jscpdPct"],
      [{ jscpdPct: 101, mutationScore: 90, qualityInputsHash: minHash }, "jscpdPct"],
      [{ jscpdPct: "0", mutationScore: 90, qualityInputsHash: minHash }, "jscpdPct"],
      [{ jscpdPct: 0, mutationScore: -1, qualityInputsHash: minHash }, "mutationScore"],
      [{ jscpdPct: 0, mutationScore: 101, qualityInputsHash: minHash }, "mutationScore"],
      [{ jscpdPct: 0, mutationScore: "90", qualityInputsHash: minHash }, "mutationScore"],
      [{ jscpdPct: 0, mutationScore: 90, qualityInputsHash: `X${minHash}` }, "64-char lowercase hex"],
      [{ jscpdPct: 0, mutationScore: 90, qualityInputsHash: `${minHash}X` }, "64-char lowercase hex"],
      [{ jscpdPct: 0, mutationScore: 90, qualityInputsHash: "not-hex" }, "64-char lowercase hex"],
      [{ jscpdPct: 0, mutationScore: 90 }, "64-char lowercase hex"],
      [{ jscpdPct: 0, mutationScore: 90, qualityInputsHash: minHash, decision: "" }, "decision"],
      [{ jscpdPct: 0, mutationScore: 90, qualityInputsHash: minHash, decision: "bad-decision" }, "decision"],
      [{ jscpdPct: 0, mutationScore: 90, qualityInputsHash: minHash, decision: "bad gate1.md#1" }, "decision"],
      [{ jscpdPct: 0, mutationScore: 90, qualityInputsHash: minHash, decision: "gate1.md#1bad" }, "decision"],
    ] as const) {
      const res = await inspectBase(
        "G6",
        { cand: JSON.stringify(badObj), "stryker.config.json": strykerCfg },
        { branch: "spec/init" },
      );
      expect(res.ok, JSON.stringify(badObj)).toBe(false);
      if (!res.ok) expect(res.result.reason, JSON.stringify(badObj)).toContain(expectedFragment);
    }
    const validInit = JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: minHash });
    for (const badBranch of ["x/spec/demo", "spec/demo_bad"]) {
      const res = await inspectBase(
        "G6",
        { cand: validInit, "stryker.config.json": strykerCfg },
        { branch: badBranch },
      );
      expect(res.ok, badBranch).toBe(false);
    }
    const productFiles = { "src/a.ts": sha256(srcA) };
    const versionedProductRatchet = (withJscpd: boolean) =>
      JSON.stringify({
        version: 1,
        profiles: {
          product: {
            profile: "product",
            engine: "stryker",
            scope: "src/**/*.ts",
            lane: "corpus",
            qualityInputsHash: minHash,
            sourceDigest: computeSourceDigest(productFiles),
            files: productFiles,
            mutationScore: 90,
            ...(withJscpd ? { jscpdPct: 5 } : {}),
            counts: {
              Killed: 9,
              Survived: 1,
              NoCoverage: 0,
              Timeout: 0,
              RuntimeError: 0,
              CompileError: 0,
              Ignored: 0,
              Pending: 0,
              totalMutants: 10,
            },
            receiptRef: {
              receiptDigest: "c".repeat(64),
              verdict: "pass",
              inputIntegrityStatus: "pass",
              gateStatus: "pass",
              reportPresent: true,
            },
            dispositions: [],
            decision: "gate1.md#1",
          },
        },
      });
    const versionedWithJscpd = await inspectBase("G5", {
      base: versionedProductRatchet(true),
      cand: versionedProductRatchet(true),
      "stryker.config.json": strykerCfg,
    });
    expect(versionedWithJscpd.ok).toBe(true);
    if (versionedWithJscpd.ok) {
      expect(versionedWithJscpd.ratchet.candidateHasJscpdPct).toBe(true);
      expect(versionedWithJscpd.ratchet.candidateRatchet?.jscpdPct).toBe(5);
    }
    const versionedWithoutJscpd = await inspectBase("G5", {
      base: versionedProductRatchet(false),
      cand: versionedProductRatchet(false),
      "stryker.config.json": strykerCfg,
    });
    expect(versionedWithoutJscpd.ok).toBe(true);
    if (versionedWithoutJscpd.ok) {
      expect(versionedWithoutJscpd.ratchet.candidateHasJscpdPct).toBe(false);
      expect(versionedWithoutJscpd.ratchet.candidateRatchet?.jscpdPct).toBe(0);
    }
    writeFile(dir, "superman.ratchet.json", validInit);
    const diskOk = await inspectBase("G6", { base: validInit, cand: undefined, "stryker.config.json": strykerCfg });
    expect(diskOk.ok).toBe(true);
    rmSync(join(dir, "superman.ratchet.json"));
    const empCand = await inspectBase("G6", {
      base: validInit,
      cand: JSON.stringify({ version: 1, profiles: {} }),
      "stryker.config.json": strykerCfg,
    });
    expect(empCand.ok).toBe(false);
    if (!empCand.ok) {
      expect(empCand.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
      expect(empCand.result.reason).toContain("removes recorded product baseline");
    }
    const initEmpCand = await inspectBase(
      "G6",
      {
        base: undefined,
        cand: JSON.stringify({ version: 1, profiles: {} }),
        "stryker.config.json": strykerCfg,
      },
      { branch: "spec/init-empty" },
    );
    expect(initEmpCand.ok).toBe(false);
    if (!initEmpCand.ok) {
      expect(initEmpCand.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
      expect(initEmpCand.result.reason).toContain("must record a product baseline on initialization");
    }
    const dropJscpdG5 = await inspectBase("G5", {
      base: validInit,
      cand: versionedProductRatchet(false),
      "stryker.config.json": strykerCfg,
    });
    expect(dropJscpdG5.ok).toBe(false);
    if (!dropJscpdG5.ok) {
      expect(dropJscpdG5.result).toMatchObject({ gate: "G5", status: "fail", kind: "policy-refusal" });
      expect(dropJscpdG5.result.reason).toContain("removes recorded jscpdPct baseline");
    }
    const dropJscpdG6 = await inspectBase("G6", {
      base: validInit,
      cand: versionedProductRatchet(false),
      "stryker.config.json": strykerCfg,
    });
    expect(dropJscpdG6.ok).toBe(true);
    const bothEmp = await inspectBase("G6", {
      base: JSON.stringify({ version: 1, profiles: {} }),
      cand: JSON.stringify({ version: 1, profiles: {} }),
      "stryker.config.json": strykerCfg,
    });
    expect(bothEmp.ok).toBe(true);
    if (bothEmp.ok) expect(bothEmp.ratchet).toEqual({ tightening: false });
    const lowerMut = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: minHash });
    const higherDup = JSON.stringify({ jscpdPct: 5, mutationScore: 90, qualityInputsHash: minHash });
    expect((await inspectBase("G5", { base: validInit, cand: lowerMut, "stryker.config.json": strykerCfg })).ok).toBe(
      true,
    );
    expect((await inspectBase("G6", { base: validInit, cand: lowerMut, "stryker.config.json": strykerCfg })).ok).toBe(
      false,
    );
    expect((await inspectBase("G6", { base: validInit, cand: higherDup, "stryker.config.json": strykerCfg })).ok).toBe(
      true,
    );
    expect((await inspectBase("G5", { base: validInit, cand: higherDup, "stryker.config.json": strykerCfg })).ok).toBe(
      false,
    );
  });

  test("inspectQualityRatchet validates policy-input static/dynamic import regexes, safe non-JS files, single bootstrap files, and superman.ratchet.json filtering", async () => {
    const { strykerCfg, blobId, makeHash, minHash, inspectBase } = createRatchetAndCampaignFixture();
    const validInit = JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: minHash });
    for (const [file, content] of [
      ["tsconfig.json", "[1, 2]"],
      ["tsconfig.json", JSON.stringify({ extends: [123] })],
      ["tsconfig.json", JSON.stringify({ references: "not-array" })],
      ["tsconfig.json", JSON.stringify({ references: [123] })],
      ["tsconfig.json", JSON.stringify({ references: [{ path: "/abs.json" }] })],
      ["tsconfig.json", JSON.stringify({ references: [{ path: "unlisted-sub.json" }] })],
      ["vitest.config.ts", 'const a = 1; import "./unlisted-semi.ts";\n'],
      ["vitest.config.ts", 'import  "./unlisted-two-sp.ts";\n'],
      ["vitest.config.ts", 'import x from  "./unlisted-from.ts";\n'],
      ["vitest.config.ts", 'export  { x } from"./unlisted-exp.ts";\n'],
      ["vitest.config.ts", 'const r = require ( "./unlisted-req.ts" );\n'],
      ["vitest.config.ts", "const d = import(dynVar);\n"],
      ["vitest.config.ts", 'const f = readFile("x");\n'],
      ["vitest.config.ts", 'const f2 = readFile ("x");\n'],
      ["helper.mjs", 'const f3 = readFile("x");\n'],
    ] as const) {
      const res = await inspectBase(
        "G6",
        { base: validInit, cand: validInit, "stryker.config.json": strykerCfg, [file]: content },
        { policyInputs: ["stryker.config.json", file] },
      );
      expect(res.ok, `${file}: ${content}`).toBe(false);
    }
    const okSafeJs = 'const ximport = "ok";\n// fooimport "./nope.ts"\nconst fs = import( "node:fs" );\n';
    const okSafeHash = makeHash([
      blobId(".npmrc", 'readFile("x")\n'),
      blobId("foo.json.txt", "not json\n"),
      blobId("foo.ts.txt", 'readFile("x")\n'),
      blobId("stryker.config.json", strykerCfg),
      blobId("vitest.config.ts", okSafeJs),
    ]);
    const okSafeRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: okSafeHash });
    for (const singleBoot of [
      { ".superman/deno-bootstrap/quality.ts": "// only quality" },
      { ".superman/deno-bootstrap/replay.ts": "// only replay" },
    ]) {
      const res = await inspectBase(
        "G6",
        {
          base: okSafeRatchet,
          cand: okSafeRatchet,
          ".npmrc": 'readFile("x")\n',
          "foo.json.txt": "not json\n",
          "foo.ts.txt": 'readFile("x")\n',
          "stryker.config.json": strykerCfg,
          "vitest.config.ts": okSafeJs,
          ...singleBoot,
        },
        {
          policyInputs: [
            ".npmrc",
            "foo.json.txt",
            "foo.ts.txt",
            "stryker.config.json",
            "vitest.config.ts",
            "superman.ratchet.json",
            "untracked.json",
          ],
          hasDeclaredPolicyInputs: false,
          baseFiles: [
            "src/a.ts",
            ".npmrc",
            "foo.json.txt",
            "foo.ts.txt",
            "stryker.config.json",
            "vitest.config.ts",
            "superman.ratchet.json",
          ],
          candidateFiles: [
            "src/a.ts",
            ".npmrc",
            "foo.json.txt",
            "foo.ts.txt",
            "stryker.config.json",
            "vitest.config.ts",
            "superman.ratchet.json",
          ],
        },
      );
      expect(res.ok).toBe(true);
    }
    const declNonRatchet = await inspectBase(
      "G6",
      {
        base: okSafeRatchet,
        cand: okSafeRatchet,
        ".npmrc": 'readFile("x")\n',
        "foo.json.txt": "not json\n",
        "foo.ts.txt": 'readFile("x")\n',
        "stryker.config.json": strykerCfg,
        "vitest.config.ts": okSafeJs,
      },
      {
        policyInputs: [
          ".npmrc",
          "foo.json.txt",
          "foo.ts.txt",
          "stryker.config.json",
          "vitest.config.ts",
          "superman.ratchet.json",
        ],
        hasDeclaredPolicyInputs: true,
      },
    );
    expect(declNonRatchet.ok).toBe(true);

    const expectUnmodeled = async (
      blobs: Record<string, string>,
      policyInputs: string[],
      label: string,
    ): Promise<void> => {
      const res = await inspectBase(
        "G6",
        { base: validInit, cand: validInit, "stryker.config.json": strykerCfg, ...blobs },
        { policyInputs, hasDeclaredPolicyInputs: true },
      );
      expect(res.ok, label).toBe(false);
      if (!res.ok) expect(res.result.reason, label).toContain("unmodeled quality policy input");
    };
    await expectUnmodeled(
      { "tsconfig.json": JSON.stringify({ references: "" }) },
      ["stryker.config.json", "tsconfig.json"],
      "references empty string",
    );
    await expectUnmodeled(
      {
        "tsconfig.json": JSON.stringify({ references: [{ path: "/tsconfig.base.json" }] }),
        "tsconfig.base.json": "{}",
      },
      ["stryker.config.json", "tsconfig.json", "tsconfig.base.json"],
      "reference leading slash even when basename listed",
    );
    await expectUnmodeled(
      { "vitest.config.mts": 'readFile("x");\n' },
      ["stryker.config.json", "vitest.config.mts"],
      ".mts matched as JS policy input",
    );
    for (const [label, js] of [
      ["indented import double space", '  import  "./missing.ts";\n'],
      ["import foo from", 'import foo from "./missing.ts";\n'],
      ["import foo from double space", 'import foo from  "./missing.ts";\n'],
      ["export from double space", 'export * from  "./missing.ts";\n'],
      ["require space after paren", 'const x = require( "./missing.ts" );\n'],
      ["require space before paren", 'const x = require ("./missing.ts");\n'],
      ["dynamic require no spaces", "const x = require(dyn);\n"],
      ["dynamic require with spaces", "const x = require ( dyn);\n"],
      ["readFile with space before paren", 'readFile ("x");\n'],
    ] as const) {
      await expectUnmodeled({ "vitest.config.ts": js }, ["stryker.config.json", "vitest.config.ts"], label);
    }
  });

  test("executeStageG6 combines existing and added excluded mutant counts and records slow-lane controls, startup, and dryRun phases without double-counting", async () => {
    const { dir, BASE, HEAD, mkKilled, mkIgnored } = createRatchetAndCampaignFixture();
    const exclHost = responderHost([
      [
        ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
        { stdout: "Instrumented 2 source file(s) with 4 mutant(s)\n" },
      ],
      [
        ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
        (call) => {
          const sels = call.args[call.args.indexOf("--mutate") + 1].split(",");
          const f = sels[0].split(":")[0];
          writeStrykerMutationReport(call.cwd ?? dir, sels, { [f]: [mkKilled(1), mkIgnored(2)] });
          return { stdout: "ok\n" };
        },
      ],
    ]);
    const exclRes = await executeStageG6({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/demo-01",
      baseSha: BASE,
      headSha: HEAD,
      testedMergeSha: HEAD,
      evaluatedSha: HEAD,
      baseFiles: ["src/a.ts"],
      candidateFiles: ["src/a.ts", "src/new.ts"],
      changedFiles: ["src/a.ts", "src/new.ts"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1" },
      mutationPolicy: { scope: ["src/**/*.ts"], budget: 40, critical: [] },
      gateDeclarations: [],
      host: exclHost.host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async () => undefined,
      readUnifiedDiff: async () => undefined,
      materializeBaseSnapshot: async () => dir,
    });
    expect(exclRes.result.status, exclRes.result.reason).toBe("pass");

    let slowClock = 1000;
    const slowPhaseHost = responderHost([
      [
        ({ args }) => args.includes("vitest"),
        () => {
          slowClock += 120;
          return {
            stdout: JSON.stringify({
              success: true,
              numTotalTests: 1,
              numPassedTests: 1,
              numFailedTests: 0,
              numPendingTests: 0,
            }),
          };
        },
      ],
      [
        ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
        () => {
          slowClock += 300;
          return { stdout: "Instrumented 1 source file(s) with 50 mutant(s)\n" };
        },
      ],
      [
        ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
        (call) => {
          const sels = call.args[call.args.indexOf("--mutate") + 1].split(",");
          writeStrykerMutationReport(call.cwd ?? dir, sels, {
            "src/a.ts": Array.from({ length: 50 }, (_, i) => mkKilled(i + 1)),
          });
          return { stdout: "ok\n" };
        },
      ],
    ]);
    const slowPhaseRes = await executeStageG6({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/demo-01",
      baseSha: BASE,
      headSha: HEAD,
      testedMergeSha: HEAD,
      evaluatedSha: HEAD,
      mutationLane: "slow",
      baseFiles: ["src/a.ts", "stryker.config.json"],
      candidateFiles: ["src/a.ts", "stryker.config.json"],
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
      host: slowPhaseHost.host,
      env: {},
      now: () => new Date(slowClock),
      readGitBlob: async () => undefined,
      readUnifiedDiff: async () => {
        slowClock += 250;
        return "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n";
      },
    });
    expect(slowPhaseRes.result.status, slowPhaseRes.result.reason).toBe("pass");
    expect(slowPhaseRes.quality?.phases).toMatchObject({ controls: 120, startup: 250, dryRun: 600 });
  });

  test("executeStageG6 changed-hunks lane honors valid vs reopened dispositions, blocks unintended namedFault killers, caps blocking failures at 20, and distinguishes critical from non-critical survivors", async () => {
    const { dir, BASE, HEAD, srcA, mkKilled, mkSurvived, nfCampaign, critOnlyCampaign } =
      createRatchetAndCampaignFixture();
    const survIdent = mutantIdentity(
      {
        mutatorName: "ArithmeticOperator",
        replacement: "-",
        location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
      },
      sourceShape(srcA),
    ).identity;
    const makeDisp = (sha: string) =>
      JSON.stringify({
        version: 1,
        dispositions: [
          {
            identity: survIdent,
            file: "src/a.ts",
            kind: "equivalent",
            status: "Survived",
            behaviour: "b",
            domain: "d",
            argument: "a",
            evidence: "e",
            approved: "2026-12-01",
            assumptions: [{ path: "src/a.ts", sha256: sha }],
          },
        ],
      });
    const runChangedHunksWith = async (opts: {
      filesMap: Record<string, Record<string, unknown>[]>;
      dryCount: number;
      candidateFiles?: string[];
      changedFiles?: string[];
      disposition?: string;
      campaign?: string;
      diffLine?: number;
      startupAdvanceMs?: number;
    }) => {
      if (opts.disposition) writeFile(dir, ".superman/ci/mutation-dispositions.json", opts.disposition);
      else rmSync(join(dir, ".superman/ci/mutation-dispositions.json"), { force: true });
      if (opts.campaign) writeFile(dir, ".superman/ci/critical-campaign.json", opts.campaign);
      else rmSync(join(dir, ".superman/ci/critical-campaign.json"), { force: true });
      let ck = 5000;
      const h = responderHost([
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          { stdout: `Instrumented 1 source file(s) with ${opts.dryCount} mutant(s)\n` },
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (call) => {
            const sels = call.args[call.args.indexOf("--mutate") + 1].split(",");
            writeStrykerMutationReport(call.cwd ?? dir, sels, opts.filesMap, "intended-case");
            return { stdout: "ok\n" };
          },
        ],
      ]);
      const line = opts.diffLine ?? 2;
      return executeStageG6({
        root: dir,
        scanRoot: dir,
        stage: "ci",
        leg: "linux-x64",
        branch: "ticket/demo-01",
        baseSha: BASE,
        headSha: HEAD,
        testedMergeSha: HEAD,
        evaluatedSha: HEAD,
        baseFiles: opts.candidateFiles ?? ["src/a.ts"],
        candidateFiles: opts.candidateFiles ?? ["src/a.ts"],
        changedFiles: opts.changedFiles ?? ["src/a.ts"],
        policyInputs: ["stryker.config.json"],
        tools: { stryker: "10.1.1" },
        mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
        gateDeclarations: [],
        host: h.host,
        env: {},
        now: () => new Date(ck),
        readGitBlob: async () => undefined,
        readUnifiedDiff: async () => {
          ck += opts.startupAdvanceMs ?? 0;
          return `@@ -${line},1 +${line},1 @@\n-old\n+new\n`;
        },
      });
    };
    const validDispRes = await runChangedHunksWith({
      filesMap: { "src/a.ts": [mkSurvived(1, 2)] },
      dryCount: 1,
      disposition: makeDisp(sha256(srcA)),
    });
    expect(validDispRes.result.status, validDispRes.result.reason).toBe("pass");
    const reopenedDispRes = await runChangedHunksWith({
      filesMap: { "src/a.ts": [mkSurvived(1, 2)] },
      dryCount: 1,
      disposition: makeDisp("0".repeat(64)),
    });
    expect(reopenedDispRes.result.status).toBe("fail");
    const recordedRes = await runChangedHunksWith({
      filesMap: { "src/a.ts": [mkKilled(1, 2)], "src/z.ts": [mkKilled(2, 2)] },
      dryCount: 2,
      candidateFiles: ["src/z.ts", "src/a.ts"],
      changedFiles: ["src/z.ts", "src/a.ts"],
      startupAdvanceMs: 125,
    });
    expect(recordedRes.result.status, recordedRes.result.reason).toBe("pass");
    expect(recordedRes.quality?.broadened).toBe(false);
    expect(recordedRes.quality?.existingFiles).toEqual(["src/a.ts", "src/z.ts"]);
    expect(recordedRes.quality?.existingSelectors).toEqual(["src/a.ts:2-2", "src/z.ts:2-2"]);
    expect(recordedRes.quality?.selection).toEqual({
      rule: "changed-line (D15)",
      files: [
        { path: "src/a.ts", mode: "changed-lines", ranges: [{ start: 2, end: 2 }], selectors: ["src/a.ts:2-2"] },
        { path: "src/z.ts", mode: "changed-lines", ranges: [{ start: 2, end: 2 }], selectors: ["src/z.ts:2-2"] },
      ],
      selectedMutants: 2,
      unselectedMutants: 0,
    });
    expect(recordedRes.quality?.phases).toMatchObject({ startup: 250 });

    const nfKilledWrong = await runChangedHunksWith({
      filesMap: { "src/a.ts": [mkKilled(1, 2, ["t2"])] },
      dryCount: 1,
      campaign: nfCampaign,
    });
    expect(nfKilledWrong.result).toMatchObject({ status: "fail", kind: "critical-survivor" });

    const twentyOneBlocking = await runChangedHunksWith({
      filesMap: {
        "src/a.ts": [
          mkSurvived(1, 2),
          ...Array.from({ length: 20 }, (_, i) => ({
            ...mkSurvived(i + 2, 2),
            location: { start: { line: 2, column: 1 }, end: { line: 2, column: 2 } },
          })),
        ],
      },
      dryCount: 21,
      campaign: critOnlyCampaign,
    });
    expect(twentyOneBlocking.result).toMatchObject({ status: "fail", kind: "critical-survivor" });
    expect(twentyOneBlocking.result.survivors).toHaveLength(20);
    expect(twentyOneBlocking.result.survivors?.[0]).toMatchObject({ id: "1", critical: "grp-c" });
    const critAlone = await runChangedHunksWith({
      filesMap: { "src/a.ts": [mkSurvived(1, 2)] },
      dryCount: 1,
      campaign: critOnlyCampaign,
    });
    expect(critAlone.result).toMatchObject({ status: "fail", kind: "critical-survivor" });
    const nonCritAlone = await runChangedHunksWith({
      filesMap: { "src/a.ts": [mkSurvived(1, 4)] },
      dryCount: 1,
      diffLine: 4,
    });
    expect(nonCritAlone.result).toMatchObject({ status: "fail", kind: "mutation-survivor" });
  });

  test("executeStageG6 whole-scope verification passes with unsorted files and omitted zero-mutant files, blocks wrong namedFault killers, caps critical failures at 20, and passes at exact floor equality", async () => {
    const { dir, BASE, HEAD, strykerCfg, minHash, mkKilled, mkSurvived, nfCampaign, critOnlyCampaign } =
      createRatchetAndCampaignFixture();
    const wholeBaseHash = "d".repeat(64);
    const wholeBaseRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: wholeBaseHash });
    const wholePropRatchet = JSON.stringify({
      jscpdPct: 0,
      mutationScore: 100,
      qualityInputsHash: minHash,
      decision: "gate1.md#67",
    });
    const runWholeWith = async (opts: {
      filesMap: Record<string, Record<string, unknown>[]>;
      dryCount: number;
      campaign?: string;
      mode: "proposed" | "tightening";
    }) => {
      if (opts.campaign) writeFile(dir, ".superman/ci/critical-campaign.json", opts.campaign);
      else rmSync(join(dir, ".superman/ci/critical-campaign.json"), { force: true });
      rmSync(join(dir, ".superman/ci/mutation-dispositions.json"), { force: true });
      let t = 0;
      const times = [1000, 1000, 1000, 1250, 1250, 1250, 1250, 1250, 1250, 1250];
      const h = responderHost([
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          { stdout: `Instrumented 2 source file(s) with ${opts.dryCount} mutant(s)\n` },
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (call) => {
            const sels = call.args[call.args.indexOf("--mutate") + 1].split(",");
            writeStrykerMutationReport(call.cwd ?? dir, sels, opts.filesMap, "intended-case");
            return { stdout: "ok\n" };
          },
        ],
      ]);
      const baseR =
        opts.mode === "proposed"
          ? wholeBaseRatchet
          : JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: minHash });
      const candR =
        opts.mode === "proposed"
          ? wholePropRatchet
          : JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: minHash });
      return executeStageG6({
        root: dir,
        scanRoot: dir,
        stage: "ci",
        leg: "linux-x64",
        branch: opts.mode === "proposed" ? "spec/refresh" : "ticket/demo-01",
        baseSha: BASE,
        headSha: HEAD,
        testedMergeSha: HEAD,
        evaluatedSha: HEAD,
        baseFiles: ["src/z.ts", "src/a.ts", "stryker.config.json", "superman.ratchet.json"],
        candidateFiles: ["src/z.ts", "src/a.ts", "stryker.config.json", "superman.ratchet.json"],
        changedFiles: ["superman.ratchet.json"],
        policyInputs: ["stryker.config.json"],
        duplicationCorpus: "src/**/*.ts",
        tools: { stryker: "10.1.1" },
        mutationPolicy: {
          scope: ["src/**/*.ts", "!**/*.test.ts"],
          pullRequestSelection: "changed-hunks",
          budget: 40,
          critical: [],
        },
        gateDeclarations: [],
        host: h.host,
        env: {},
        now: () => new Date(times[Math.min(t++, times.length - 1)]),
        readGitBlob: async (sha, path) => {
          if (path === "stryker.config.json") return strykerCfg;
          if (path === "superman.ratchet.json") return sha === BASE ? baseR : candR;
          return undefined;
        },
        readUnifiedDiff: async () => undefined,
      });
    };
    const wholePass = await runWholeWith({
      filesMap: { "src/a.ts": [mkKilled(1, 2)] },
      dryCount: 1,
      campaign: critOnlyCampaign,
      mode: "proposed",
    });
    expect(wholePass.result.status, wholePass.result.reason).toBe("pass");
    expect(wholePass.quality?.broadened).toBe(true);
    expect(wholePass.quality?.existingFiles).toEqual(["src/a.ts", "src/z.ts"]);
    expect(wholePass.quality?.phases).toMatchObject({ startup: 250 });
    const wholeNfFail = await runWholeWith({
      filesMap: { "src/a.ts": [mkKilled(1, 2, ["t2"])] },
      dryCount: 1,
      campaign: nfCampaign,
      mode: "proposed",
    });
    expect(wholeNfFail.result).toMatchObject({ status: "fail", kind: "critical-survivor" });
    const whole21 = await runWholeWith({
      filesMap: { "src/a.ts": Array.from({ length: 21 }, (_, i) => mkSurvived(i + 1, 2)) },
      dryCount: 21,
      campaign: critOnlyCampaign,
      mode: "proposed",
    });
    expect(whole21.result.survivors).toHaveLength(20);
    expect(whole21.result.evidence).toMatchObject({
      scope: { mode: "full", reason: "the corpus lane: a baseline refresh measures the whole declared mutation scope" },
    });
    const tightExact0 = await runWholeWith({
      filesMap: { "src/a.ts": [mkKilled(1, 2)] },
      dryCount: 1,
      mode: "tightening",
    });
    expect(tightExact0.result.status, tightExact0.result.reason).toBe("pass");
    expect(tightExact0.result.evidence).toMatchObject({
      scope: { mode: "full", reason: "ratchet tightening measures the whole declared mutation scope" },
    });
  });

  test("executeStageG6 adds every dry run of a ratchet tightening to the dryRun phase on the normal and the slow lane", async () => {
    const { dir, BASE, HEAD, strykerCfg, minHash, mkKilled } = createRatchetAndCampaignFixture();
    for (const laneMode of ["normal", "slow"] as const) {
      let ck = 1000;
      let dryCall = 0;
      const th = responderHost([
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          () => {
            dryCall += 1;
            ck += dryCall === 1 ? 150 : 250;
            const n = laneMode === "slow" ? 25 : 1;
            return { stdout: `Instrumented 1 source file(s) with ${n} mutant(s)\n` };
          },
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (call) => {
            const sels = call.args[call.args.indexOf("--mutate") + 1].split(",");
            const n = laneMode === "slow" ? 25 : 1;
            writeStrykerMutationReport(call.cwd ?? dir, sels, {
              "src/a.ts": Array.from({ length: n }, (_, i) => mkKilled(i + 1, 2)),
            });
            return { stdout: "ok\n" };
          },
        ],
      ]);
      const baseR = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: minHash });
      const candR = JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: minHash });
      const res = await executeStageG6({
        root: dir,
        scanRoot: dir,
        stage: "ci",
        leg: "linux-x64",
        branch: "ticket/demo-01",
        baseSha: BASE,
        headSha: HEAD,
        testedMergeSha: HEAD,
        evaluatedSha: HEAD,
        mutationLane: laneMode === "slow" ? "slow" : undefined,
        baseFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
        candidateFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
        changedFiles: ["src/a.ts", "superman.ratchet.json"],
        policyInputs: ["stryker.config.json"],
        duplicationCorpus: "src/**/*.ts",
        tools: { stryker: "10.1.1" },
        mutationPolicy: {
          scope: ["src/**/*.ts", "!**/*.test.ts"],
          pullRequestSelection: "changed-hunks",
          budget: 40,
          critical: [],
        },
        gateDeclarations: [],
        host: th.host,
        env: {},
        now: () => new Date(ck),
        readGitBlob: async (sha, path) => {
          if (path === "stryker.config.json") return strykerCfg;
          if (path === "superman.ratchet.json") return sha === BASE ? baseR : candR;
          return undefined;
        },
        readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-old\n+new\n",
      });
      expect(res.result.status, `${laneMode}: ${res.result.reason}`).toBe("pass");
      expect(res.quality?.phases).toMatchObject({ dryRun: 650 });
    }
  });

  test("executeStageG6 broad vs normal lane enforces omitted-file rules, empty-scope tightening refusal, whole-file dry-run count matching without narrowing proof, sorted file selectors, zero startup when no diff is read, and forged broad-lane proposed score rejection", async () => {
    const { dir, BASE, HEAD, strykerCfg, blobId, makeHash, mkKilled } = createRatchetAndCampaignFixture();
    const omitHost = responderHost([
      [
        ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
        { stdout: "Instrumented 2 source file(s) with 1 mutant(s)\n" },
      ],
      [
        ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
        (call) => {
          const sels = call.args[call.args.indexOf("--mutate") + 1].split(",");
          writeStrykerMutationReport(call.cwd ?? dir, sels, { "src/a.ts": [mkKilled(1, 2)] });
          return { stdout: "ok\n" };
        },
      ],
    ]);
    const broadPass = await executeStageG6({
      root: dir,
      scanRoot: dir,
      stage: "nightly",
      leg: "linux-x64",
      branch: "main",
      baseSha: BASE,
      headSha: HEAD,
      testedMergeSha: HEAD,
      evaluatedSha: HEAD,
      baseFiles: ["src/a.ts", "src/b.ts", "stryker.config.json"],
      candidateFiles: ["src/a.ts", "src/b.ts", "stryker.config.json"],
      changedFiles: [],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1" },
      mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
      broadAuditPolicy: { status: "deferred", until: "spec/broad", reason: "deferred" },
      gateDeclarations: [],
      host: omitHost.host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async (_s, p) => (p === "stryker.config.json" ? strykerCfg : undefined),
      readUnifiedDiff: async () => undefined,
      materializeBaseSnapshot: async () => dir,
    });
    expect(broadPass.result.status, broadPass.result.reason).toBe("pass");
    const normalOmitFail = await executeStageG6({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/demo-01",
      baseSha: BASE,
      headSha: HEAD,
      testedMergeSha: HEAD,
      evaluatedSha: HEAD,
      baseFiles: ["src/a.ts", "src/b.ts"],
      candidateFiles: ["src/a.ts", "src/b.ts"],
      changedFiles: ["src/a.ts", "src/b.ts"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1" },
      mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "risk-affected", budget: 40, critical: [] },
      gateDeclarations: [],
      host: omitHost.host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async () => undefined,
      readUnifiedDiff: async () => undefined,
      materializeBaseSnapshot: async () => dir,
    });
    expect(normalOmitFail.result).toMatchObject({ status: "fail", kind: "incomplete-report" });
    const nightlyEmptyHash = makeHash([blobId("stryker.config.json", strykerCfg)], { selection: "risk-affected" });
    const nightlyEmptyBase = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: nightlyEmptyHash });
    const nightlyEmptyCand = JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: nightlyEmptyHash });
    const nightlyEmpty = await executeStageG6({
      root: dir,
      scanRoot: dir,
      stage: "nightly",
      leg: "linux-x64",
      branch: "main",
      baseSha: BASE,
      headSha: HEAD,
      testedMergeSha: HEAD,
      evaluatedSha: HEAD,
      baseFiles: ["stryker.config.json", "superman.ratchet.json"],
      candidateFiles: ["stryker.config.json", "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      policyInputs: ["stryker.config.json"],
      duplicationCorpus: "src/**/*.ts",
      tools: { stryker: "10.1.1" },
      mutationPolicy: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestSelection: "risk-affected",
        budget: 40,
        critical: [],
      },
      broadAuditPolicy: { status: "deferred", until: "spec/broad", reason: "deferred" },
      gateDeclarations: [{ gate: "G6", stage: "nightly", leg: "linux-x64", status: "n/a", reason: "no scope" }],
      host: omitHost.host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async (sha, p) => {
        if (p === "stryker.config.json") return strykerCfg;
        if (p === "superman.ratchet.json") return sha === BASE ? nightlyEmptyBase : nightlyEmptyCand;
        return undefined;
      },
      readUnifiedDiff: async () => undefined,
    });
    expect(nightlyEmpty.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(nightlyEmpty.result.reason).toContain("empty source scope");
    const mixedRangeHost = responderHost([
      [
        ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
        { stdout: "Instrumented 2 source file(s) with 1 mutant(s)\n" },
      ],
      [
        ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
        (call) => {
          const sels = call.args[call.args.indexOf("--mutate") + 1].split(",");
          writeStrykerMutationReport(call.cwd ?? dir, sels, {
            "src/a.ts": [mkKilled(1, 2)],
            "src/b.ts": [mkKilled(2, 2)],
          });
          return { stdout: "ok\n" };
        },
      ],
    ]);
    const mixedRangeRes = await executeStageG6({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/demo-01",
      baseSha: BASE,
      headSha: HEAD,
      testedMergeSha: HEAD,
      evaluatedSha: HEAD,
      baseFiles: ["src/a.ts", "src/b.ts"],
      candidateFiles: ["src/a.ts", "src/b.ts"],
      changedFiles: ["src/a.ts", "src/b.ts"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1" },
      mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "risk-affected", budget: 40, critical: [] },
      gateDeclarations: [],
      host: mixedRangeHost.host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async () => undefined,
      readUnifiedDiff: async (f) =>
        f === "src/b.ts" ? "@@ -2,1 +2,1 @@\n-  return a;\n+  return a - b;\n" : undefined,
      materializeBaseSnapshot: async () => dir,
    });
    expect(mixedRangeRes.result).toMatchObject({
      gate: "G6",
      status: "fail",
      reason: "G6: the measurement instrumented 2 mutant(s), not the 1 the routing counted",
    });

    const sortedMutateArgs: string[] = [];
    const sortedChHost = responderHost([
      [
        ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
        (call) => {
          sortedMutateArgs.push(call.args[call.args.indexOf("--mutate") + 1]);
          return { stdout: "Instrumented 2 source file(s) with 2 mutant(s)\n" };
        },
      ],
      [
        ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
        (call) => {
          const sels = call.args[call.args.indexOf("--mutate") + 1].split(",");
          writeStrykerMutationReport(call.cwd ?? dir, sels, {
            "src/a.ts": [mkKilled(1, 2)],
            "src/z.ts": [mkKilled(2, 2)],
          });
          return { stdout: "ok\n" };
        },
      ],
    ]);
    const sortedChRes = await executeStageG6({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/demo-01",
      baseSha: BASE,
      headSha: HEAD,
      testedMergeSha: HEAD,
      evaluatedSha: HEAD,
      baseFiles: ["src/z.ts"],
      candidateFiles: ["src/z.ts", "src/a.ts"],
      changedFiles: ["src/z.ts", "src/a.ts"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1" },
      mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
      gateDeclarations: [],
      host: sortedChHost.host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async () => undefined,
      readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a * b;\n",
    });
    expect(sortedChRes.result.status, sortedChRes.result.reason).toBe("pass");
    expect(sortedMutateArgs).toEqual(["src/a.ts,src/z.ts:2-2", "src/a.ts,src/z.ts"]);

    let measuredSlowClock = 2000;
    const measuredSlowHost = responderHost([
      [
        ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
        () => {
          measuredSlowClock += 300;
          return { stdout: "Instrumented 1 source file(s) with 50 mutant(s)\n" };
        },
      ],
      [
        ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
        (call) => {
          const sels = call.args[call.args.indexOf("--mutate") + 1].split(",");
          writeStrykerMutationReport(call.cwd ?? dir, sels, {
            "src/a.ts": Array.from({ length: 50 }, (_, i) => mkKilled(i + 1)),
          });
          return { stdout: "ok\n" };
        },
      ],
    ]);
    const measuredSlowRes = await executeStageG6({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/demo-01",
      baseSha: BASE,
      headSha: HEAD,
      testedMergeSha: HEAD,
      evaluatedSha: HEAD,
      mutationLane: "slow",
      baseFiles: ["src/a.ts"],
      candidateFiles: ["src/a.ts"],
      changedFiles: ["src/a.ts"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1" },
      mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "risk-affected", budget: 40, critical: [] },
      gateDeclarations: [],
      host: measuredSlowHost.host,
      env: {},
      now: () => new Date(measuredSlowClock),
      readGitBlob: async () => undefined,
      readUnifiedDiff: async () => undefined,
      materializeBaseSnapshot: async () => dir,
    });
    expect(measuredSlowRes.result.status, measuredSlowRes.result.reason).toBe("pass");
    expect(measuredSlowRes.quality?.phases).toMatchObject({ startup: 0, dryRun: 300 });

    const broadPropHost = responderHost([
      [
        ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
        { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" },
      ],
      [
        ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
        (call) => {
          const sels = call.args[call.args.indexOf("--mutate") + 1].split(",");
          writeStrykerMutationReport(call.cwd ?? dir, sels, { "src/a.ts": [mkKilled(1, 2)] });
          return { stdout: "ok\n" };
        },
      ],
    ]);
    const broadPropHash = makeHash([blobId("stryker.config.json", strykerCfg)], {
      scope: ["src/**/*.ts"],
      selection: "changed-files",
    });
    const broadPropBase = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: "e".repeat(64) });
    const broadPropForgedCand = JSON.stringify({
      jscpdPct: 0,
      mutationScore: 50,
      qualityInputsHash: broadPropHash,
      decision: "gate1.md#1",
    });
    const broadPropMatchingCand = JSON.stringify({
      jscpdPct: 0,
      mutationScore: 100,
      qualityInputsHash: broadPropHash,
      decision: "gate1.md#1",
    });
    const makeBroadPropCtx = (
      candBlob: string,
      overrides: Partial<StageMutationContext> = {},
    ): StageMutationContext => ({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "spec/refresh",
      broadAudit: true,
      baseSha: BASE,
      headSha: HEAD,
      testedMergeSha: HEAD,
      evaluatedSha: HEAD,
      baseFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
      changedFiles: ["src/a.ts"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1" },
      mutationPolicy: { scope: ["src/**/*.ts"], critical: [] },
      gateDeclarations: [],
      host: broadPropHost.host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async (sha, p) => {
        if (p === "stryker.config.json") return strykerCfg;
        if (p === "superman.ratchet.json") return sha === BASE ? broadPropBase : candBlob;
        return undefined;
      },
      readUnifiedDiff: async () => undefined,
      materializeBaseSnapshot: async () => dir,
      ...overrides,
    });
    const broadPropForgedRes = await executeStageG6(makeBroadPropCtx(broadPropForgedCand));
    expect(broadPropForgedRes.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(broadPropForgedRes.result.reason).toContain("forged baseline metric");
    const broadPropMatchRes = await executeStageG6(makeBroadPropCtx(broadPropMatchingCand));
    expect(broadPropMatchRes.result.status, broadPropMatchRes.result.reason).toBe("pass");
    expect(broadPropMatchRes.quality?.score).toBe(100);
    expect(broadPropMatchRes.quality?.floor).toEqual({ from: 80, to: 100, decision: "gate1.md#1" });
  });

  const DIRTY_CHILD_TOOL_ENV: Record<string, string | undefined> = {
    PATH: "/usr/bin:/opt/bin",
    HOME: "/home/runner",
    TMPDIR: "/tmp",
    CI: "true",
    SUPERMAN_DENO_BIN: "/opt/deno",
    SUPERMAN_NODE_BIN: "/opt/node",
    DENO_BIN: "/opt/deno2",
    ARCHGATE_BIN: "/opt/archgate",
    TRIVY_BIN: "/opt/trivy",
    PNPM_HOME: "/opt/pnpm",
    MY_GITHUB_SAFE: "keep1",
    KEEP_GIT_VAL: "keep2",
    X_GH_SAFE: "keep3",
    X_SUPERMAN_APP_SAFE: "keep4",
    X_RUNNER_SAFE: "keep5",
    X_SUPERMAN_SAFE: "keep6",
    GIT_DIR: "/outer/.git",
    GIT_INDEX_FILE: "/outer/.git/index",
    GIT_CONFIG_GLOBAL: "/evil/gitconfig",
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: "/tmp/ev.json",
    GITHUB_SHA: "a".repeat(40),
    GITHUB_REF: "refs/pull/54/merge",
    GH_TOKEN: "ghs_secret",
    RUNNER_NAME: "r3dlex-linux-x64-3",
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    RUNNER_TEMP: "/tmp/runner-temp",
    SUPERMAN_APP_KEY_PATH: "/tmp/key.pem",
    SUPERMAN_WORKFLOW: ".github/workflows/ci.yml",
    SUPERMAN_JOB: "bootstrap (ubuntu-24.04)",
    SUPERMAN_LEG: "linux-x64",
    SUPERMAN_APPROVER: "glenn-the-frog",
    SUPERMAN_SLOW_REASON: "budget-exceeded",
    SUPERMAN_PRIOR_FAILURES: "[]",
    SUPERMAN_ORIGINATING_HEAD_SHA: "d".repeat(40),
    SUPERMAN_COVERAGE_REPORT: "/tmp/cov.json",
    SUPERMAN_ALLOW_CANDIDATE_ASSETS: "1",
    HEAD_SHA: "b".repeat(40),
    BASE_SHA: "c".repeat(40),
    HEAD_REF: "ticket/superman-v0-45",
    BASE_REF: "main",
  };

  const DECLARED_CHILD_TOOL_ENV = [
    "MY_GITHUB_SAFE",
    "KEEP_GIT_VAL",
    "X_GH_SAFE",
    "X_SUPERMAN_APP_SAFE",
    "X_RUNNER_SAFE",
    "X_SUPERMAN_SAFE",
  ];

  function assertChildToolEnvSanitized(env: Record<string, string | undefined> | undefined, label: string): void {
    expect(env, label).toBeDefined();
    for (const stripped of [
      "GIT_DIR",
      "GIT_INDEX_FILE",
      "GITHUB_ACTIONS",
      "GITHUB_EVENT_NAME",
      "GITHUB_EVENT_PATH",
      "GITHUB_SHA",
      "GITHUB_REF",
      "GH_TOKEN",
      "RUNNER_NAME",
      "RUNNER_OS",
      "RUNNER_ARCH",
      "RUNNER_TEMP",
      "SUPERMAN_APP_KEY_PATH",
      "SUPERMAN_WORKFLOW",
      "SUPERMAN_JOB",
      "SUPERMAN_LEG",
      "SUPERMAN_APPROVER",
      "SUPERMAN_SLOW_REASON",
      "SUPERMAN_PRIOR_FAILURES",
      "SUPERMAN_ORIGINATING_HEAD_SHA",
      "SUPERMAN_COVERAGE_REPORT",
      "SUPERMAN_ALLOW_CANDIDATE_ASSETS",
      "HEAD_SHA",
      "BASE_SHA",
      "HEAD_REF",
      "BASE_REF",
    ]) {
      expect(env?.[stripped], `${label}:${stripped}`).toBeUndefined();
    }
    expect(env?.PATH, `${label}:PATH`).toContain("/usr/bin:/opt/bin");
    expect(env?.HOME, `${label}:HOME`).toBe("/home/runner");
    expect(env?.TMPDIR, `${label}:TMPDIR`).toBe("/tmp");
    expect(env?.CI, `${label}:CI`).toBe("true");
    expect(env?.SUPERMAN_DENO_BIN, `${label}:SUPERMAN_DENO_BIN`).toBe("/opt/deno");
    expect(env?.SUPERMAN_NODE_BIN, `${label}:SUPERMAN_NODE_BIN`).toBe("/opt/node");
    expect(env?.DENO_BIN, `${label}:DENO_BIN`).toBe("/opt/deno2");
    expect(env?.ARCHGATE_BIN, `${label}:ARCHGATE_BIN`).toBe("/opt/archgate");
    expect(env?.TRIVY_BIN, `${label}:TRIVY_BIN`).toBe("/opt/trivy");
    expect(env?.PNPM_HOME, `${label}:PNPM_HOME`).toBe("/opt/pnpm");
    expect(env?.MY_GITHUB_SAFE, `${label}:MY_GITHUB_SAFE`).toBe("keep1");
    expect(env?.KEEP_GIT_VAL, `${label}:KEEP_GIT_VAL`).toBe("keep2");
    expect(env?.X_GH_SAFE, `${label}:X_GH_SAFE`).toBe("keep3");
    expect(env?.X_SUPERMAN_APP_SAFE, `${label}:X_SUPERMAN_APP_SAFE`).toBe("keep4");
    expect(env?.X_RUNNER_SAFE, `${label}:X_RUNNER_SAFE`).toBe("keep5");
    expect(env?.X_SUPERMAN_SAFE, `${label}:X_SUPERMAN_SAFE`).toBe("keep6");
    expect(env?.GIT_CONFIG_GLOBAL, `${label}:GIT_CONFIG_GLOBAL`).toBe("/dev/null");
    expect(env?.GIT_CONFIG_SYSTEM, `${label}:GIT_CONFIG_SYSTEM`).toBe("/dev/null");
    expect(env?.GIT_CONFIG_NOSYSTEM, `${label}:GIT_CONFIG_NOSYSTEM`).toBe("1");
    expect(env?.GIT_OPTIONAL_LOCKS, `${label}:GIT_OPTIONAL_LOCKS`).toBe("0");
  }

  function createSanitizedEnvFixtureRoot(): string {
    const root = makeDir("superman-env-san-");
    writeFile(root, "src/a.ts", "export function add(a: number, b: number): number {\n  return a + b;\n}\n");
    writeFile(root, "test/a.test.ts", "export const ok = true;\n");
    writeFile(
      root,
      "stryker.config.json",
      JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: ["StringLiteral"] } }),
    );
    return root;
  }

  test("sanitizeChildToolEnv strips CI and Git variables while preserving non-CI runtime variables", () => {
    const sanitizeEnv = (execMod as Record<string, unknown>).sanitizeChildToolEnv as
      | ((env: Record<string, string | undefined>) => Record<string, string | undefined>)
      | undefined;
    expect(typeof sanitizeEnv).toBe("function");
    if (!sanitizeEnv) return;
    assertChildToolEnvSanitized(sanitizeEnv(DIRTY_CHILD_TOOL_ENV), "sanitizeChildToolEnv");
  });

  test("runG2TypecheckAndTests passes sanitized child env to Vitest", async () => {
    const root = createSanitizedEnvFixtureRoot();
    let g2VitestEnv: Record<string, string | undefined> | undefined;
    const g2Host = responderHost([
      [({ args }) => args.includes("tsrs"), { status: 0, stdout: "" }],
      [({ args }) => args[0] === "--version", { status: 0, stdout: "deno 2.9.8\n" }],
      [({ args }) => args[0] === "check", { status: 0, stdout: "" }],
      [
        ({ args }) => args.includes("vitest"),
        (call) => {
          g2VitestEnv = call.env;
          const outArg = call.args.find((a) => a.startsWith("--outputFile="))?.slice("--outputFile=".length);
          const payload = JSON.stringify({
            success: true,
            numTotalTestSuites: 1,
            numPassedTestSuites: 1,
            numFailedTestSuites: 0,
            numTotalTests: 1,
            numPassedTests: 1,
            numFailedTests: 0,
            numPendingTests: 0,
          });
          if (outArg) writeFileSync(outArg, payload, "utf8");
          return { status: 0, stdout: payload };
        },
      ],
    ]);
    const g2Res = await runG2TypecheckAndTests({
      root,
      scanRoot: root,
      baseSha: "a".repeat(40),
      stage: "ci",
      leg: "linux-x64",
      host: g2Host.host,
      env: DIRTY_CHILD_TOOL_ENV,
      declaredEnv: DECLARED_CHILD_TOOL_ENV,
      now: FIXED_NOW,
      tools: { tsrs: "7.1.0", deno: "2.9.8", vitest: "5.0.5" },
      g11Delegations: [],
      gateDeclarations: [],
      ruleDeclarations: [],
      sourceFiles: ["src/a.ts"],
      testFiles: ["test/a.test.ts"],
      ...DEFAULT_STAGE_G2_TYPECHECK,
    });
    expect(g2Res.status, g2Res.reason).toBe("pass");
    assertChildToolEnvSanitized(g2VitestEnv, "G2 vitest");
  });

  test("executeStageG6 passes sanitized child env to Stryker dry-run and measured runs", async () => {
    const root = createSanitizedEnvFixtureRoot();
    let dryRunEnv: Record<string, string | undefined> | undefined;
    let measuredEnv: Record<string, string | undefined> | undefined;
    const g6Host = responderHost([
      [
        ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
        (call) => {
          dryRunEnv = call.env;
          return { status: 0, stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" };
        },
      ],
      [
        ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
        (call) => {
          measuredEnv = call.env;
          const cwd = call.cwd ?? root;
          const sels = call.args[call.args.indexOf("--mutate") + 1].split(",");
          writeFile(
            cwd,
            ".superman-ci/mutation.json",
            JSON.stringify({
              schemaVersion: "1.0",
              framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
              projectRoot: realpathSync(cwd),
              thresholds: { high: 80, low: 60, break: null },
              config: {
                inPlace: true,
                force: true,
                incremental: false,
                dryRunOnly: false,
                testRunner: "vitest",
                mutate: sels,
                mutator: { excludedMutations: ["StringLiteral"] },
              },
              testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "adds" }] } },
              files: {
                "src/a.ts": {
                  language: "typescript",
                  source: readFileSync(join(cwd, "src/a.ts"), "utf8"),
                  mutants: [
                    {
                      id: "1",
                      mutatorName: "ArithmeticOperator",
                      replacement: "-",
                      location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
                      status: "Killed",
                      killedBy: ["t1"],
                      testsCompleted: 1,
                    },
                  ],
                },
              },
            }),
          );
          return { status: 0, stdout: "ok\n" };
        },
      ],
    ]);
    const g6Res = await executeStageG6({
      root,
      scanRoot: root,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/demo-01",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      testedMergeSha: "b".repeat(40),
      evaluatedSha: "b".repeat(40),
      baseFiles: ["src/a.ts"],
      candidateFiles: ["src/a.ts"],
      changedFiles: ["src/a.ts"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1" },
      mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
      gateDeclarations: [],
      host: g6Host.host,
      env: DIRTY_CHILD_TOOL_ENV,
      declaredEnv: DECLARED_CHILD_TOOL_ENV,
      now: FIXED_NOW,
      readGitBlob: async () => undefined,
      readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
    });
    expect(g6Res.result.status, g6Res.result.reason).toBe("pass");
    assertChildToolEnvSanitized(dryRunEnv, "G6 stryker dryRun");
    assertChildToolEnvSanitized(measuredEnv, "G6 stryker measured");
  });

  test("executeFreshCriticalCases passes sanitized child env with SUPERMAN_CRITICAL_CASE_CHILD=1", async () => {
    const root = createSanitizedEnvFixtureRoot();
    let critEnv: Record<string, string | undefined> | undefined;
    const critHost = responderHost([
      [
        ({ args }) => args.includes("vitest"),
        (call) => {
          critEnv = call.env;
          const outArg = call.args.find((a) => a.startsWith("--outputFile="))?.slice("--outputFile=".length);
          const payload = JSON.stringify({
            success: true,
            numTotalTestSuites: 1,
            numPassedTestSuites: 1,
            numFailedTestSuites: 0,
            numTotalTests: 1,
            numPassedTests: 1,
            numFailedTests: 0,
            numPendingTests: 0,
          });
          if (outArg) writeFileSync(outArg, payload, "utf8");
          return { status: 0, stdout: payload };
        },
      ],
    ]);
    const critRes = await executeFreshCriticalCases({
      root,
      cases: [{ id: "c1", module: "src/a.ts", case: "test/a.test.ts", runner: "vitest" }],
      host: critHost.host,
      env: DIRTY_CHILD_TOOL_ENV,
      declaredEnv: DECLARED_CHILD_TOOL_ENV,
    });
    expect(critRes.ok).toBe(true);
    assertChildToolEnvSanitized(critEnv, "G6 critical case");
    expect(critEnv?.SUPERMAN_CRITICAL_CASE_CHILD).toBe("1");
  });

  test("evaluateFullStageQuality pre-pr G2 runs Vitest in repo root rather than a .git-less owned snapshot", async () => {
    const prePrRepo = makeDir("superman-prepr-g2-root-");
    git(prePrRepo, "init", "-b", "main");
    writeFile(prePrRepo, "src/a.ts", "export const a = 1;\n");
    writeFile(prePrRepo, "test/a.test.ts", "export const t = 1;\n");
    writeFile(prePrRepo, "package.json", JSON.stringify({ name: "demo", private: true }));
    writeFile(prePrRepo, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    writeFile(prePrRepo, "vitest.config.ts", "export default {};\n");
    writeFile(prePrRepo, "tsconfig.json", "{}\n");
    writeFile(
      prePrRepo,
      ".superman/ci/bootstrap.json",
      JSON.stringify({
        version: 1,
        tools: { tsrs: "7.1.0", vitest: "5.0.5", typescript: "5.9.3" },
        policyInputs: ["vitest.config.ts", "tsconfig.json"],
        stages: {
          "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G10"] },
          "pre-pr": {
            feedback: "full",
            scope: "full",
            gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
          },
          ci: {
            feedback: "full",
            scope: "full",
            gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
          },
          nightly: {
            feedback: "full",
            scope: "full",
            gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
          },
        },
        quality: { duplication: { corpus: "src/**/*.ts" }, mutation: { scope: ["src/**/*.ts"], critical: [] } },
      }),
    );
    git(prePrRepo, "add", ".");
    git(prePrRepo, "commit", "-m", "base");
    const prePrSha = git(prePrRepo, "rev-parse", "HEAD");
    let prePrVitestCwd: string | undefined;
    const prePrHost = responderHost([
      [
        ({ program }) => program === "git",
        ({ args }) => {
          try {
            const out = runGitSync(prePrRepo, args, { env: process.env });
            return { status: 0, stdout: out, stderr: "" };
          } catch (err) {
            const e = err as { status?: number; stderr?: string };
            return { status: e.status ?? 1, stdout: "", stderr: String(e.stderr ?? "") };
          }
        },
      ],
      [({ args }) => args.includes("tsrs"), { status: 0, stdout: "" }],
      [({ args }) => args[0] === "--version", { status: 0, stdout: "deno 2.9.8\n" }],
      [({ args }) => args[0] === "check", { status: 0, stdout: "" }],
      [
        ({ args }) => args.includes("vitest"),
        (call) => {
          prePrVitestCwd = call.cwd;
          const outArg = call.args.find((a) => a.startsWith("--outputFile="))?.slice("--outputFile=".length);
          const payload = JSON.stringify({
            success: true,
            numTotalTestSuites: 1,
            numPassedTestSuites: 1,
            numFailedTestSuites: 0,
            numTotalTests: 1,
            numPassedTests: 1,
            numFailedTests: 0,
            numPendingTests: 0,
          });
          if (outArg) writeFileSync(outArg, payload, "utf8");
          return { status: 0, stdout: payload };
        },
      ],
    ]);
    const prePrG2 = await evaluateFullStageQuality({
      root: prePrRepo,
      stage: "pre-pr",
      baseSha: prePrSha,
      evaluatedSha: prePrSha,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G2",
      host: prePrHost.host,
      env: DIRTY_CHILD_TOOL_ENV,
      now: FIXED_NOW,
    });
    expect(prePrG2.code, prePrG2.stderr).toBe(0);
    expect(prePrVitestCwd).toBe(prePrRepo);
  });

  function createTwoFileTighteningFixture(initialBStatus: "Killed" | "Survived" = "Survived") {
    const dir = makeDir();
    const srcA = "export function a(x: number): number {\n  return x + 1;\n}\n";
    const srcB = "export function b(x: number): number {\n  return x + 2;\n}\n";
    const srcEmpty = "export type OnlyType = string;\n";
    writeFile(dir, "src/a.ts", srcA);
    writeFile(dir, "src/b.ts", srcB);
    writeFile(dir, "src/empty.ts", srcEmpty);
    const strykerCfg = JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: [] } });
    writeFile(dir, "stryker.config.json", strykerCfg);
    const BASE = "1".repeat(40);
    const HEAD = "2".repeat(40);
    const blobId = (path: string, text: string): [string, string] => {
      const b = Buffer.from(text, "utf8");
      const oid = createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
      return [path, `100644 blob ${oid}\t${path}\0`];
    };
    const computeHash = (selection: string) =>
      createHash("sha256")
        .update(
          JSON.stringify({
            schema: "superman.bootstrap-quality/4",
            tools: { stryker: "10.1.1" },
            policies: [blobId("stryker.config.json", strykerCfg)],
            scopes: {
              duplication: ["src/**/*.ts"],
              mutation: ["src/**/*.ts"],
              pullRequest: ["src/**/*.ts"],
              pullRequestSelection: selection,
            },
            execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
            critical: [],
          }),
        )
        .digest("hex");
    const riskHash = computeHash("risk-affected");
    const changedHash = computeHash("changed-files");
    const mkMutant = (id: string, status: "Killed" | "Survived") => ({
      id,
      mutatorName: "ArithmeticOperator",
      replacement: "x - 1",
      location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
      status,
      ...(status === "Killed" ? { killedBy: ["t1"] } : {}),
      testsCompleted: 1,
    });
    const writeReport = (
      cwd: string,
      sels: string[],
      files: Record<string, { source: string; mutants: Record<string, unknown>[] }>,
    ) => {
      writeFile(
        cwd,
        ".superman-ci/mutation.json",
        JSON.stringify({
          schemaVersion: "1.0",
          framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
          projectRoot: realpathSync(cwd),
          thresholds: { high: 80, low: 60, break: null },
          config: {
            inPlace: true,
            force: true,
            incremental: false,
            dryRunOnly: false,
            testRunner: "vitest",
            mutate: sels,
            mutator: { excludedMutations: [] },
          },
          testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "kills" }] } },
          files: Object.fromEntries(Object.entries(files).map(([f, data]) => [f, { language: "typescript", ...data }])),
        }),
      );
    };
    const recordedBase = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: riskHash });
    const tight95 = JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: riskHash });
    const tight100 = JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: riskHash });
    let strykerSpawned = false;
    const guardHost = responderHost([
      [
        ({ args }) => args.includes("stryker"),
        () => {
          strykerSpawned = true;
          return { stdout: "" };
        },
      ],
    ]);
    const twoFileHost = responderHost([
      [
        ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
        (call) => {
          const sels = call.args[call.args.indexOf("--mutate") + 1].split(",");
          const count = sels.filter((s) => s !== "src/empty.ts").length;
          return { stdout: `Instrumented ${count} source file(s) with ${count} mutant(s)\n` };
        },
      ],
      [
        ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
        (call) => {
          const sels = call.args[call.args.indexOf("--mutate") + 1].split(",");
          const files: Record<string, { source: string; mutants: Record<string, unknown>[] }> = {};
          if (sels.includes("src/a.ts")) files["src/a.ts"] = { source: srcA, mutants: [mkMutant("m1", "Killed")] };
          if (sels.includes("src/b.ts"))
            files["src/b.ts"] = { source: srcB, mutants: [mkMutant("m2", initialBStatus)] };
          writeReport(call.cwd ?? dir, sels, files);
          return { stdout: "ok\n" };
        },
      ],
    ]);
    return {
      dir,
      srcA,
      strykerCfg,
      BASE,
      HEAD,
      riskHash,
      changedHash,
      recordedBase,
      tight95,
      tight100,
      guardHost,
      twoFileHost,
      wasStrykerSpawned: () => strykerSpawned,
    };
  }

  test("executeStageG6 refuses an empty or broad-only profiles ratchet that drops the recorded product baseline without spawning Stryker", async () => {
    const { dir, srcA, strykerCfg, BASE, HEAD, riskHash, recordedBase, guardHost, wasStrykerSpawned } =
      createTwoFileTighteningFixture();
    const broadProfileObj = {
      profile: "broad",
      engine: "stryker",
      scope: "src/**/*.ts",
      lane: "broad",
      qualityInputsHash: riskHash,
      sourceDigest: createHash("sha256")
        .update(JSON.stringify({ "src/a.ts": createHash("sha256").update(srcA).digest("hex") }))
        .digest("hex"),
      files: { "src/a.ts": createHash("sha256").update(srcA).digest("hex") },
      mutationScore: 100,
      jscpdPct: 0,
      counts: {
        Killed: 1,
        Survived: 0,
        NoCoverage: 0,
        Timeout: 0,
        RuntimeError: 0,
        CompileError: 0,
        Ignored: 0,
        Pending: 0,
        totalMutants: 1,
      },
      receiptRef: {
        receiptDigest: "a".repeat(64),
        verdict: "pass",
        inputIntegrityStatus: "pass",
        gateStatus: "pass",
        reportPresent: true,
      },
      dispositions: [],
    };
    for (const [label, branch, candBlob] of [
      ["ticket empty profiles", "ticket/demo-01", JSON.stringify({ version: 1, profiles: {} })],
      ["spec empty profiles", "spec/drop-baseline", JSON.stringify({ version: 1, profiles: {} })],
      [
        "spec broad-only without product",
        "spec/drop-product",
        JSON.stringify({ version: 1, profiles: { broad: broadProfileObj } }),
      ],
    ] as const) {
      const res = await executeStageG6({
        root: dir,
        scanRoot: dir,
        stage: "ci",
        leg: "linux-x64",
        branch,
        baseSha: BASE,
        headSha: HEAD,
        testedMergeSha: HEAD,
        evaluatedSha: HEAD,
        baseFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
        candidateFiles: ["src/a.ts", "stryker.config.json", "superman.ratchet.json"],
        changedFiles: ["superman.ratchet.json"],
        policyInputs: ["stryker.config.json"],
        tools: { stryker: "10.1.1" },
        mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "risk-affected", budget: 40, critical: [] },
        gateDeclarations: [],
        host: guardHost.host,
        env: {},
        now: FIXED_NOW,
        readGitBlob: async (sha, p) => {
          if (p === "stryker.config.json") return strykerCfg;
          if (p === "superman.ratchet.json") return sha === BASE ? recordedBase : candBlob;
          return undefined;
        },
        readUnifiedDiff: async () => undefined,
      });
      expect(res.result, label).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
      expect(res.result.reason, label).toContain("removes recorded product baseline");
    }
    expect(wasStrykerSpawned()).toBe(false);
  });

  test("executeStageG6 fails closed on a broad-lane spec proposed baseline with empty source scope", async () => {
    const { dir, strykerCfg, BASE, HEAD, changedHash, guardHost } = createTwoFileTighteningFixture();
    const proposedInit = JSON.stringify({
      jscpdPct: 0,
      mutationScore: 100,
      qualityInputsHash: changedHash,
      decision: "gate1.md#1",
    });
    const broadEmptyProposed = await executeStageG6({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "spec/init-empty-scope",
      broadAudit: true,
      baseSha: BASE,
      headSha: HEAD,
      testedMergeSha: HEAD,
      evaluatedSha: HEAD,
      baseFiles: ["stryker.config.json"],
      candidateFiles: ["stryker.config.json", "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1" },
      mutationPolicy: { scope: ["src/**/*.ts"], critical: [] },
      gateDeclarations: [],
      host: guardHost.host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async (sha, p) => {
        if (p === "stryker.config.json") return strykerCfg;
        if (p === "superman.ratchet.json") return sha === BASE ? undefined : proposedInit;
        return undefined;
      },
      readUnifiedDiff: async () => undefined,
    });
    expect(broadEmptyProposed.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(broadEmptyProposed.result.reason).toContain("empty source scope");
  });

  test("executeStageG6 broad lane refuses a tightened ratchet whose measured score is below the proposed one", async () => {
    const { dir, strykerCfg, BASE, HEAD, recordedBase, tight95, twoFileHost } =
      createTwoFileTighteningFixture("Survived");
    const broadTightFail = await executeStageG6({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/demo-01",
      broadAudit: true,
      baseSha: BASE,
      headSha: HEAD,
      testedMergeSha: HEAD,
      evaluatedSha: HEAD,
      baseFiles: ["src/a.ts", "src/b.ts", "stryker.config.json", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "src/b.ts", "stryker.config.json", "superman.ratchet.json"],
      changedFiles: ["src/a.ts", "superman.ratchet.json"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1" },
      mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "risk-affected", budget: 40, critical: [] },
      gateDeclarations: [],
      host: twoFileHost.host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async (sha, p) => {
        if (p === "stryker.config.json") return strykerCfg;
        if (p === "superman.ratchet.json") return sha === BASE ? recordedBase : tight95;
        return undefined;
      },
      readUnifiedDiff: async () => undefined,
      materializeBaseSnapshot: async () => dir,
    });
    expect(broadTightFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(broadTightFail.result.reason).toContain("is below proposed 95");
  });

  test("executeStageG6 normal risk-affected lane broadens to whole scope for tightened ratchets even when superman.ratchet.json is omitted from changedFiles", async () => {
    const { dir, strykerCfg, BASE, HEAD, recordedBase, tight95, twoFileHost } =
      createTwoFileTighteningFixture("Survived");
    const riskTightFail = await executeStageG6({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/demo-01",
      baseSha: BASE,
      headSha: HEAD,
      testedMergeSha: HEAD,
      evaluatedSha: HEAD,
      baseFiles: ["src/a.ts", "src/b.ts", "stryker.config.json", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "src/b.ts", "stryker.config.json", "superman.ratchet.json"],
      changedFiles: ["src/a.ts"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1" },
      mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "risk-affected", budget: 40, critical: [] },
      gateDeclarations: [],
      host: twoFileHost.host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async (sha, p) => {
        if (p === "stryker.config.json") return strykerCfg;
        if (p === "superman.ratchet.json") return sha === BASE ? recordedBase : tight95;
        return undefined;
      },
      readUnifiedDiff: async () => undefined,
      materializeBaseSnapshot: async () => dir,
    });
    expect(riskTightFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(riskTightFail.result.reason).toContain("is below proposed 95");
  });

  test("executeStageG6 normal risk-affected tightening passes exact boundary with an omitted zero-mutant file", async () => {
    const { dir, strykerCfg, BASE, HEAD, recordedBase, tight100, twoFileHost } =
      createTwoFileTighteningFixture("Killed");
    const riskTightPass = await executeStageG6({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/demo-01",
      baseSha: BASE,
      headSha: HEAD,
      testedMergeSha: HEAD,
      evaluatedSha: HEAD,
      baseFiles: ["src/a.ts", "src/b.ts", "src/empty.ts", "stryker.config.json", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "src/b.ts", "src/empty.ts", "stryker.config.json", "superman.ratchet.json"],
      changedFiles: ["src/a.ts", "superman.ratchet.json"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1" },
      mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "risk-affected", budget: 40, critical: [] },
      gateDeclarations: [],
      host: twoFileHost.host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async (sha, p) => {
        if (p === "stryker.config.json") return strykerCfg;
        if (p === "superman.ratchet.json") return sha === BASE ? recordedBase : tight100;
        return undefined;
      },
      readUnifiedDiff: async () => undefined,
      materializeBaseSnapshot: async () => dir,
    });
    expect(riskTightPass.result.status, riskTightPass.result.reason).toBe("pass");
    expect(riskTightPass.quality?.ratchetTightening).toEqual({ mutationScore: 100, totalMutants: 2 });
  });
});

describe("G6 worker TMPDIR isolation, slow-refresh headroom, nightly single-corpus measurement, and replay cap", () => {
  function createWorkerTmpRepo() {
    const dir = makeDir("superman-worker-tmp-");
    const srcA = "export function inc(x: number): number {\n  const y = x + 1;\n  return y;\n}\n";
    writeFile(dir, "src/a.ts", srcA);
    writeFile(
      dir,
      "stryker.config.json",
      JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: ["StringLiteral"] } }),
    );
    return { dir, srcA };
  }

  test("executeStageG6 injects the worker TMPDIR preload into Stryker dry-run, measure, and replay, isolates valid worker IDs, preserves nested explicit TMPDIR, rejects traversal worker IDs, and removes the temp root after the run", async () => {
    const { dir, srcA } = createWorkerTmpRepo();
    const observedEnvs: { kind: string; nodeOptions?: string; tmpRoot?: string; githubActions?: string }[] = [];
    const seenTempRoots = new Set<string>();
    let preloadChecked = false;
    let measureRuns = 0;

    const writeReport = (cwd: string, selectors: string[], status: "Timeout", statusReason: string) => {
      writeFile(
        cwd,
        ".superman-ci/mutation.json",
        JSON.stringify({
          schemaVersion: "1.0",
          framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
          projectRoot: realpathSync(cwd),
          thresholds: { high: 80, low: 60, break: null },
          config: {
            inPlace: true,
            force: true,
            incremental: false,
            dryRunOnly: false,
            testRunner: "vitest",
            mutate: selectors,
            mutator: { excludedMutations: ["StringLiteral"] },
          },
          testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "ok" }] } },
          files: {
            "src/a.ts": {
              language: "typescript",
              source: srcA,
              mutants: [
                {
                  id: "m1",
                  mutatorName: "ArithmeticOperator",
                  replacement: "x - 1",
                  location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
                  status,
                  statusReason,
                  testsCompleted: 1,
                },
              ],
            },
          },
        }),
      );
    };

    const inspectEnv = (kind: string, env: Record<string, string | undefined> | undefined) => {
      const nodeOptions = env?.NODE_OPTIONS;
      const tmpRoot = env?.SUPERMAN_STRYKER_WORKER_TMP_ROOT;
      observedEnvs.push({ kind, nodeOptions, tmpRoot, githubActions: env?.GITHUB_ACTIONS });
      expect(typeof nodeOptions, `${kind} NODE_OPTIONS`).toBe("string");
      expect(typeof tmpRoot, `${kind} SUPERMAN_STRYKER_WORKER_TMP_ROOT`).toBe("string");
      expect(nodeOptions, `${kind} NODE_OPTIONS`).toMatch(/^--import=file:\/\/.*\/stryker-worker-tmp\.mjs$/u);
      expect(tmpRoot, `${kind} SUPERMAN_STRYKER_WORKER_TMP_ROOT`).toMatch(/\/stryker-workers$/u);
      expect(existsSync(tmpRoot as string), `${kind} stryker-workers exists`).toBe(true);
      const preloadUrl = (nodeOptions as string).slice("--import=".length);
      const preloadPath = new URL(preloadUrl).pathname;
      expect(existsSync(preloadPath), `${kind} preload exists`).toBe(true);
      seenTempRoots.add(dirname(tmpRoot as string));

      if (!preloadChecked) {
        preloadChecked = true;
        const probe =
          "console.log(JSON.stringify({TMPDIR:process.env.TMPDIR,TEMP:process.env.TEMP,TMP:process.env.TMP,ISO:process.env.SUPERMAN_STRYKER_WORKER_ISOLATED}))";
        const isolated = JSON.parse(
          execFileSync(process.execPath, [nodeOptions as string, "-e", probe], {
            encoding: "utf8",
            env: {
              PATH: process.env.PATH,
              STRYKER_MUTATOR_WORKER: "2",
              SUPERMAN_STRYKER_WORKER_TMP_ROOT: tmpRoot,
              TMPDIR: "/outer-tmp",
            },
          }),
        );
        const expectedWorkerDir = join(tmpRoot as string, "worker-2");
        expect(isolated).toEqual({
          TMPDIR: expectedWorkerDir,
          TEMP: expectedWorkerDir,
          TMP: expectedWorkerDir,
          ISO: "2",
        });
        expect(existsSync(expectedWorkerDir)).toBe(true);

        const nested = JSON.parse(
          execFileSync(process.execPath, [nodeOptions as string, "-e", probe], {
            encoding: "utf8",
            env: {
              PATH: process.env.PATH,
              STRYKER_MUTATOR_WORKER: "2",
              SUPERMAN_STRYKER_WORKER_TMP_ROOT: tmpRoot,
              SUPERMAN_STRYKER_WORKER_ISOLATED: "2",
              TMPDIR: "/child-explicit-tmp",
            },
          }),
        );
        expect(nested.TMPDIR).toBe("/child-explicit-tmp");

        const traversal = JSON.parse(
          execFileSync(process.execPath, [nodeOptions as string, "-e", probe], {
            encoding: "utf8",
            env: {
              PATH: process.env.PATH,
              STRYKER_MUTATOR_WORKER: "../escape",
              SUPERMAN_STRYKER_WORKER_TMP_ROOT: tmpRoot,
              TMPDIR: "/safe-tmp",
            },
          }),
        );
        expect(traversal.TMPDIR).toBe("/safe-tmp");
        expect(traversal.ISO).toBeUndefined();
      }
    };

    const { host } = responderHost(
      [
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          (c) => {
            inspectEnv("dryRun", c.env);
            return { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" };
          },
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (c) => {
            measureRuns += 1;
            inspectEnv(measureRuns === 1 ? "measure" : "replay", c.env);
            const sels = c.args[c.args.indexOf("--mutate") + 1].split(",");
            writeReport(c.cwd ?? dir, sels, "Timeout", measureRuns > 1 ? "Hit limit reached (500/500)" : "Timed out");
            return { stdout: "" };
          },
        ],
      ],
      dir,
    );

    const pass = await executeStageG6({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/demo-48",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      testedMergeSha: "c".repeat(40),
      evaluatedSha: "c".repeat(40),
      baseFiles: ["src/a.ts", "stryker.config.json"],
      candidateFiles: ["src/a.ts", "stryker.config.json"],
      changedFiles: ["src/a.ts"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1", typescript: "5.9.3" },
      mutationPolicy: {
        scope: ["src/**/*.ts"],
        pullRequestSelection: "changed-hunks",
        budget: 40,
        concurrency: 4,
        critical: [],
      },
      gateDeclarations: [],
      host,
      env: { PATH: process.env.PATH, GITHUB_ACTIONS: "true", GIT_DIR: "/outer/.git" },
      now: FIXED_NOW,
      readGitBlob: async () => undefined,
      readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return x;\n+  return y;\n",
    });
    expect(pass.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
    expect(observedEnvs.map((e) => e.kind)).toEqual(["dryRun", "dryRun", "measure", "replay"]);
    expect(observedEnvs.every((e) => e.githubActions === undefined)).toBe(true);
    expect(seenTempRoots.size).toBe(1);
    for (const rootTmp of seenTempRoots) {
      expect(existsSync(rootTmp)).toBe(false);
    }
  });

  test("executeStageG6 cleans up the per-run worker TMPDIR root in finally when Stryker fails", async () => {
    const { dir } = createWorkerTmpRepo();
    let failTempRoot: string | undefined;
    const failHost = responderHost(
      [
        [
          ({ args }) => args.includes("stryker"),
          (c) => {
            if (c.env?.SUPERMAN_STRYKER_WORKER_TMP_ROOT) {
              failTempRoot = dirname(c.env.SUPERMAN_STRYKER_WORKER_TMP_ROOT);
              expect(existsSync(failTempRoot)).toBe(true);
            }
            return { status: 1, stderr: "boom" };
          },
        ],
      ],
      dir,
    ).host;
    const failed = await executeStageG6({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/demo-48",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      testedMergeSha: "c".repeat(40),
      evaluatedSha: "c".repeat(40),
      baseFiles: ["src/a.ts", "stryker.config.json"],
      candidateFiles: ["src/a.ts", "stryker.config.json"],
      changedFiles: ["src/a.ts"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1", typescript: "5.9.3" },
      mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
      gateDeclarations: [],
      host: failHost,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async () => undefined,
      readUnifiedDiff: async () => "@@ -3,1 +3,1 @@\n-  return x;\n+  return y;\n",
    });
    expect(failed.result.status).toBe("fail");
    expect(failTempRoot).toBeDefined();
    expect(existsSync(failTempRoot as string)).toBe(false);
  });

  function createSlowHeadroomFixture() {
    const dir = makeDir("superman-t48-headroom-");
    const srcA = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    writeFile(dir, "src/a.ts", srcA);
    writeFile(dir, "test/crit.test.ts", "export const ok = true;\n");
    const strykerCfg = JSON.stringify({
      testRunner: "vitest",
      incremental: false,
      mutator: { excludedMutations: ["StringLiteral"] },
    });
    writeFile(dir, "stryker.config.json", strykerCfg);

    const critCases = [{ id: "c1", module: "src/a.ts", case: "test/crit.test.ts", runner: "vitest" as const }];
    const blobBytes = Buffer.from(strykerCfg, "utf8");
    const blobOid = createHash("sha1").update(`blob ${blobBytes.length}\0`).update(blobBytes).digest("hex");
    const actualHash = createHash("sha256")
      .update(
        JSON.stringify({
          schema: "superman.bootstrap-quality/4",
          tools: { stryker: "10.1.1", typescript: "5.9.3" },
          policies: [["stryker.config.json", `100644 blob ${blobOid}\tstryker.config.json\0`]],
          scopes: {
            duplication: ["src/**/*.ts"],
            mutation: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequest: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequestSelection: "changed-hunks",
          },
          execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
          critical: critCases,
        }),
      )
      .digest("hex");
    const baseRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: "1".repeat(64) });
    const candRatchet = JSON.stringify({
      jscpdPct: 0,
      mutationScore: 100,
      qualityInputsHash: actualHash,
      decision: "gate1-preparation.md#68",
    });

    let clockMs = Date.parse("2026-12-10T12:00:00.000Z");
    const state = { critStepMs: 0, runStepMs: 0 };
    const { host } = responderHost(
      [
        [
          ({ args }) => args.includes("vitest"),
          () => {
            clockMs += state.critStepMs;
            return {
              stdout: JSON.stringify({
                success: true,
                numTotalTests: 1,
                numPassedTests: 1,
                numFailedTests: 0,
                numPendingTests: 0,
                numTodoTests: 0,
              }),
            };
          },
        ],
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          ({ args }) => {
            const ranged = args[args.indexOf("--mutate") + 1].includes(":");
            return { stdout: `Instrumented 1 source file(s) with ${ranged ? 2 : 3} mutant(s)\n` };
          },
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (c) => {
            clockMs += state.runStepMs;
            const sels = c.args[c.args.indexOf("--mutate") + 1].split(",");
            const ranged = sels.some((sel) => sel.includes(":"));
            writeFile(
              c.cwd ?? dir,
              ".superman-ci/mutation.json",
              JSON.stringify({
                schemaVersion: "1.0",
                framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
                projectRoot: realpathSync(c.cwd ?? dir),
                thresholds: { high: 80, low: 60, break: null },
                config: {
                  inPlace: true,
                  force: true,
                  incremental: false,
                  dryRunOnly: false,
                  testRunner: "vitest",
                  mutate: sels,
                  mutator: { excludedMutations: ["StringLiteral"] },
                },
                testFiles: { "test/crit.test.ts": { tests: [{ id: "t1", name: "kills" }] } },
                files: {
                  "src/a.ts": {
                    language: "typescript",
                    source: srcA,
                    mutants: [
                      {
                        id: "m1",
                        mutatorName: "ArithmeticOperator",
                        replacement: "a - b",
                        location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
                        status: "Killed",
                        killedBy: ["t1"],
                        testsCompleted: 1,
                      },
                      ...(ranged
                        ? [
                            {
                              id: "m3",
                              mutatorName: "ArithmeticOperator",
                              replacement: "a / b",
                              location: { start: { line: 2, column: 10 }, end: { line: 2, column: 11 } },
                              status: "Killed",
                              killedBy: ["t1"],
                              testsCompleted: 1,
                            },
                          ]
                        : [
                            {
                              id: "m2",
                              mutatorName: "BlockStatement",
                              replacement: "{}",
                              location: { start: { line: 1, column: 50 }, end: { line: 3, column: 2 } },
                              status: "Killed",
                              killedBy: ["t1"],
                              testsCompleted: 1,
                            },
                            {
                              id: "m3",
                              mutatorName: "ArithmeticOperator",
                              replacement: "a / b",
                              location: { start: { line: 2, column: 10 }, end: { line: 2, column: 11 } },
                              status: "Killed",
                              killedBy: ["t1"],
                              testsCompleted: 1,
                            },
                          ]),
                    ],
                  },
                },
              }),
            );
            return { stdout: "" };
          },
        ],
      ],
      dir,
    );

    const BASE = "a".repeat(40);
    const HEAD = "b".repeat(40);
    const makeSlowRefreshCtx = (overrides: Partial<StageMutationContext> = {}): StageMutationContext => ({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "spec/demo-refresh",
      mutationLane: "slow",
      baseSha: BASE,
      headSha: HEAD,
      testedMergeSha: HEAD,
      evaluatedSha: HEAD,
      baseFiles: ["src/a.ts", "test/crit.test.ts", "stryker.config.json", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "test/crit.test.ts", "stryker.config.json", "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1", typescript: "5.9.3" },
      mutationPolicy: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestScope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestSelection: "changed-hunks",
        budget: 1,
        concurrency: 4,
        critical: critCases,
      },
      gateDeclarations: [],
      host,
      env: {},
      now: () => new Date(clockMs),
      readGitBlob: async (sha, path) => {
        if (path === "stryker.config.json") return strykerCfg;
        if (path === "superman.ratchet.json") return sha === BASE ? baseRatchet : candRatchet;
        return undefined;
      },
      readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
      ...overrides,
    });
    return { strykerCfg, state, makeSlowRefreshCtx };
  }

  test("executeStageG6 slow-refresh passes a 250m run with 15m critical cases while recording controls duration", async () => {
    const { state, makeSlowRefreshCtx } = createSlowHeadroomFixture();
    state.critStepMs = 900_000;
    state.runStepMs = 15_000_000;
    const slowRefresh250mWith15mCriticals = await executeStageG6(makeSlowRefreshCtx());
    expect(slowRefresh250mWith15mCriticals.result.status, slowRefresh250mWith15mCriticals.result.reason).toBe("pass");
    expect(slowRefresh250mWith15mCriticals.quality?.phases).toMatchObject({
      controls: 900_000,
      candidateRun: 15_000_000,
    });
    expect(slowRefresh250mWith15mCriticals.quality?.wallMs).toBe(15_000_000);
  });

  test("executeStageG6 slow-refresh fails the aggregate deadline past 270m and the job cap past 300m", async () => {
    const { state, makeSlowRefreshCtx } = createSlowHeadroomFixture();
    state.critStepMs = 0;
    state.runStepMs = 16_320_000;
    const slowRefresh272mExceedsAggregateDeadline = await executeStageG6(makeSlowRefreshCtx());
    expect(slowRefresh272mExceedsAggregateDeadline.result).toMatchObject({
      gate: "G6",
      status: "fail",
      kind: "incomplete-report",
    });
    expect(slowRefresh272mExceedsAggregateDeadline.result.reason).toContain("aggregate mutation deadline");
    expect(slowRefresh272mExceedsAggregateDeadline.result.reason).toContain("16200000 ms");

    state.runStepMs = 18_060_000;
    const slowRefresh301mExceedsJobCap = await executeStageG6(makeSlowRefreshCtx());
    expect(slowRefresh301mExceedsJobCap.result).toMatchObject({
      gate: "G6",
      status: "fail",
      kind: "incomplete-report",
    });
    expect(slowRefresh301mExceedsJobCap.result.reason).toContain("exceeded job cap");
    expect(slowRefresh301mExceedsJobCap.result.reason).toContain("18000000 ms");
  });

  test("executeStageG6 standard slow lane excludes 65m of critical cases from its 60m cap and passes a 50m Stryker run", async () => {
    const { strykerCfg, state, makeSlowRefreshCtx } = createSlowHeadroomFixture();
    state.critStepMs = 3_900_000;
    state.runStepMs = 3_000_000;
    const slowCritExcluded = await executeStageG6(
      makeSlowRefreshCtx({
        branch: "ticket/demo-48",
        changedFiles: ["src/a.ts"],
        readGitBlob: async (_sha, path) => (path === "stryker.config.json" ? strykerCfg : undefined),
      }),
    );
    expect(slowCritExcluded.result.status, slowCritExcluded.result.reason).toBe("pass");
    expect(slowCritExcluded.quality?.phases).toMatchObject({ controls: 3_900_000, candidateRun: 3_000_000 });
  });

  test("executeStageG6 nightly broad lane enforces the 60m corpus deadline and 150m job cap while excluding critical-case duration", async () => {
    const { strykerCfg, state, makeSlowRefreshCtx } = createSlowHeadroomFixture();
    const makeNightlyCtx = (): StageMutationContext =>
      makeSlowRefreshCtx({
        stage: "nightly",
        branch: "main",
        mutationLane: undefined,
        broadAuditPolicy: { status: "deferred", until: "spec/superman-v0-broad-audit", reason: "deferred" },
        readGitBlob: async (_sha, path) => (path === "stryker.config.json" ? strykerCfg : undefined),
      });
    state.critStepMs = 900_000;
    state.runStepMs = 3_000_000;
    const broad50m = await executeStageG6(makeNightlyCtx());
    expect(broad50m.result.status, broad50m.result.reason).toBe("pass");
    expect(broad50m.quality?.phases).toMatchObject({ controls: 900_000, candidateRun: 3_000_000 });

    state.critStepMs = 0;
    state.runStepMs = 3_900_000;
    const broad65m = await executeStageG6(makeNightlyCtx());
    expect(broad65m.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(broad65m.result.reason).toContain("3600000 ms");

    state.runStepMs = 9_060_000;
    const broad151m = await executeStageG6(makeNightlyCtx());
    expect(broad151m.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(broad151m.result.reason).toContain("9000000 ms");
  });

  function createNightlySingleCorpusFixture(initialSecondStatus: "Killed" | "Survived" = "Killed") {
    const dir = makeDir("superman-t48-nightly-");
    const srcA = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    const srcNew = "export function sub(a: number, b: number): number {\n  return a - b;\n}\n";
    writeFile(dir, "src/a.ts", srcA);
    writeFile(dir, "src/added.ts", srcNew);
    const strykerCfg = JSON.stringify({
      testRunner: "vitest",
      incremental: false,
      mutator: { excludedMutations: ["StringLiteral"] },
    });
    writeFile(dir, "stryker.config.json", strykerCfg);

    const blobBytes = Buffer.from(strykerCfg, "utf8");
    const blobOid = createHash("sha1").update(`blob ${blobBytes.length}\0`).update(blobBytes).digest("hex");
    const nightlyHash = createHash("sha256")
      .update(
        JSON.stringify({
          schema: "superman.bootstrap-quality/3",
          tools: { stryker: "10.1.1", typescript: "5.9.3" },
          policies: [["stryker.config.json", `100644 blob ${blobOid}\tstryker.config.json\0`]],
          scopes: {
            duplication: ["src/**/*.ts"],
            mutation: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequest: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequestSelection: "changed-hunks",
          },
          execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
          critical: [],
          checker: "superman-cli",
          snapshotRunner: "superman-cli",
        }),
      )
      .digest("hex");

    const BASE = "1".repeat(40);
    const HEAD = "2".repeat(40);
    const state = {
      secondStatus: initialSecondStatus as "Killed" | "Survived",
      dryRuns: 0,
      baseSnapCalls: 0,
    };
    const measuredSelectors: string[][] = [];
    const { host } = responderHost(
      [
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          (c) => {
            state.dryRuns += 1;
            const sels = c.args[c.args.indexOf("--mutate") + 1].split(",");
            return { stdout: `Instrumented ${sels.length} source file(s) with ${sels.length} mutant(s)\n` };
          },
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (c) => {
            const sels = c.args[c.args.indexOf("--mutate") + 1].split(",");
            measuredSelectors.push(sels);
            const filesMap: Record<string, unknown> = {};
            if (sels.includes("src/a.ts")) {
              filesMap["src/a.ts"] = {
                language: "typescript",
                source: srcA,
                mutants: [
                  {
                    id: "m1",
                    mutatorName: "ArithmeticOperator",
                    replacement: "a - b",
                    location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
                    status: "Killed",
                    killedBy: ["t1"],
                    testsCompleted: 1,
                  },
                ],
              };
            }
            if (sels.includes("src/added.ts")) {
              filesMap["src/added.ts"] = {
                language: "typescript",
                source: srcNew,
                mutants: [
                  {
                    id: "m2",
                    mutatorName: "ArithmeticOperator",
                    replacement: "a + b",
                    location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
                    status: state.secondStatus,
                    ...(state.secondStatus === "Killed" ? { killedBy: ["t1"] } : {}),
                    testsCompleted: 1,
                  },
                ],
              };
            }
            writeFile(
              c.cwd ?? dir,
              ".superman-ci/mutation.json",
              JSON.stringify({
                schemaVersion: "1.0",
                framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
                projectRoot: realpathSync(c.cwd ?? dir),
                thresholds: { high: 80, low: 60, break: null },
                config: {
                  inPlace: true,
                  force: true,
                  incremental: false,
                  dryRunOnly: false,
                  testRunner: "vitest",
                  mutate: sels,
                  mutator: { excludedMutations: ["StringLiteral"] },
                },
                testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "ok" }] } },
                files: filesMap,
              }),
            );
            return { stdout: "" };
          },
        ],
      ],
      dir,
    );

    const makeNightly = (
      ratchetFloor?: number,
      overrides: Partial<StageMutationContext> = {},
    ): StageMutationContext => {
      const ratchetBlob =
        ratchetFloor === undefined
          ? undefined
          : JSON.stringify({ jscpdPct: 0, mutationScore: ratchetFloor, qualityInputsHash: nightlyHash });
      return {
        root: dir,
        scanRoot: dir,
        stage: "nightly",
        leg: "linux-x64",
        branch: "main",
        baseSha: BASE,
        headSha: HEAD,
        testedMergeSha: HEAD,
        evaluatedSha: HEAD,
        baseFiles: ["src/a.ts", "stryker.config.json", ...(ratchetBlob ? ["superman.ratchet.json"] : [])],
        candidateFiles: [
          "src/a.ts",
          "src/added.ts",
          "stryker.config.json",
          ...(ratchetBlob ? ["superman.ratchet.json"] : []),
        ],
        changedFiles: ["src/added.ts"],
        policyInputs: ["stryker.config.json"],
        tools: { stryker: "10.1.1", typescript: "5.9.3" },
        mutationPolicy: {
          scope: ["src/**/*.ts", "!**/*.test.ts"],
          pullRequestSelection: "changed-hunks",
          budget: 40,
          concurrency: 4,
          critical: [],
        },
        broadAuditPolicy: { status: "deferred", until: "spec/superman-v0-broad-audit", reason: "deferred" },
        gateDeclarations: [{ gate: "G6", stage: "nightly", leg: "linux-x64", status: "n/a", reason: "empty scope" }],
        host,
        env: {},
        now: FIXED_NOW,
        readGitBlob: async (_sha, path) => {
          if (path === "stryker.config.json") return strykerCfg;
          if (path === "superman.ratchet.json") return ratchetBlob;
          return undefined;
        },
        readUnifiedDiff: async () => undefined,
        materializeBaseSnapshot: async () => {
          state.baseSnapCalls += 1;
          return dir;
        },
        ...overrides,
      };
    };
    return { dir, srcA, srcNew, strykerCfg, nightlyHash, BASE, state, measuredSelectors, makeNightly };
  }

  test("executeStageG6 nightly deferred runs a single whole-corpus HEAD measurement covering new files without materializing a base snapshot", async () => {
    const { state, measuredSelectors, makeNightly } = createNightlySingleCorpusFixture("Killed");
    const pass100 = await executeStageG6(makeNightly(80));
    expect(pass100.result.status, pass100.result.reason).toBe("pass");
    expect(state.baseSnapCalls).toBe(0);
    expect(state.dryRuns).toBe(1);
    expect(measuredSelectors).toEqual([["src/a.ts", "src/added.ts"]]);
  });

  test("executeStageG6 nightly deferred fails closed when measured score falls below the approved ratchet and passes at exact floor equality", async () => {
    const { state, measuredSelectors, makeNightly } = createNightlySingleCorpusFixture("Survived");
    const belowFloor = await executeStageG6(makeNightly(80));
    expect(belowFloor.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(belowFloor.result.reason).toContain("is below approved 80");
    expect(state.baseSnapCalls).toBe(0);
    expect(measuredSelectors).toEqual([["src/a.ts", "src/added.ts"]]);

    const exactFloor = await executeStageG6(makeNightly(50));
    expect(exactFloor.result.status, exactFloor.result.reason).toBe("pass");
    expect(state.baseSnapCalls).toBe(0);
  });

  test("executeStageG6 nightly deferred fails closed on an unresolved mandatory critical survivor even at the approved floor", async () => {
    const { dir, makeNightly } = createNightlySingleCorpusFixture("Survived");
    writeFile(
      dir,
      ".superman/ci/critical-campaign.json",
      JSON.stringify({
        version: 1,
        root: "src",
        groups: [
          {
            id: "crit-added",
            case: "test/a.test.ts",
            name: "sub",
            platform: "all",
            spans: [{ module: "added.ts", anchor: "return a - b;" }],
          },
        ],
      }),
    );
    const critFail = await executeStageG6(makeNightly(50));
    expect(critFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "critical-survivor" });
  });

  test("executeStageG6 nightly empty src scope fails closed when an approved ratchet exists and returns declared n/a when none exists", async () => {
    const { makeNightly } = createNightlySingleCorpusFixture("Killed");
    const emptyWithRatchet = await executeStageG6(
      makeNightly(50, {
        baseFiles: ["stryker.config.json", "superman.ratchet.json"],
        candidateFiles: ["stryker.config.json", "superman.ratchet.json"],
        changedFiles: [],
      }),
    );
    expect(emptyWithRatchet.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(emptyWithRatchet.result.reason).toContain("empty source scope");

    const emptyNoRatchet = await executeStageG6(
      makeNightly(undefined, {
        baseFiles: ["stryker.config.json"],
        candidateFiles: ["stryker.config.json"],
        changedFiles: [],
      }),
    );
    expect(emptyNoRatchet.result).toMatchObject({
      gate: "G6",
      status: "n/a",
      reason: "no product mutation scope; critical cases executed fresh",
    });
  });

  test("executeStageG6 nightly first-audit runs a single HEAD corpus without base snapshot materialization", async () => {
    const { state, measuredSelectors, makeNightly } = createNightlySingleCorpusFixture("Killed");
    const firstAudit = await executeStageG6(makeNightly(80, { broadAudit: true, broadAuditPolicy: undefined }));
    expect(firstAudit.result.status, firstAudit.result.reason).toBe("pass");
    expect(state.baseSnapCalls).toBe(0);
    expect(measuredSelectors).toEqual([["src/a.ts", "src/added.ts"]]);
  });

  test("executeStageG6 nightly deferred records ratchetTightening for a met tightened ratchet and omits it for an unchanged one", async () => {
    const { strykerCfg, nightlyHash, BASE, state, makeNightly } = createNightlySingleCorpusFixture("Killed");
    const baseRatchet80 = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: nightlyHash });
    const candRatchet100 = JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: nightlyHash });
    const tightNightlyPass = await executeStageG6(
      makeNightly(undefined, {
        baseFiles: ["src/a.ts", "src/added.ts", "stryker.config.json", "superman.ratchet.json"],
        candidateFiles: ["src/a.ts", "src/added.ts", "stryker.config.json", "superman.ratchet.json"],
        changedFiles: ["superman.ratchet.json"],
        readGitBlob: async (sha, path) => {
          if (path === "stryker.config.json") return strykerCfg;
          if (path === "superman.ratchet.json") return sha === BASE ? baseRatchet80 : candRatchet100;
          return undefined;
        },
      }),
    );
    expect(tightNightlyPass.result.status, tightNightlyPass.result.reason).toBe("pass");
    expect(tightNightlyPass.quality?.ratchetTightening).toMatchObject({ mutationScore: 100, totalMutants: 2 });
    expect(state.baseSnapCalls).toBe(0);

    const untightenedPass = await executeStageG6(makeNightly(80));
    expect(untightenedPass.result.status, untightenedPass.result.reason).toBe("pass");
    expect(untightenedPass.quality?.ratchetTightening).toBeUndefined();
  });

  test("executeStageG6 nightly deferred fails below the baseBroadProfile floor and records startup and reporting phases when the floor holds", async () => {
    const { srcA, srcNew, strykerCfg, nightlyHash, BASE, state, makeNightly } =
      createNightlySingleCorpusFixture("Killed");
    let reportClock = Date.parse("2026-12-10T12:00:00.000Z");
    const broadFiles = { "src/a.ts": sha256(srcA), "src/added.ts": sha256(srcNew) };
    const broadProfile100 = {
      profile: "broad" as const,
      engine: "stryker@10.1.1",
      scope: "src/**/*.ts",
      lane: "broad" as const,
      qualityInputsHash: nightlyHash,
      sourceDigest: computeSourceDigest(broadFiles),
      files: broadFiles,
      mutationScore: 100,
      counts: {
        Killed: 2,
        Survived: 0,
        NoCoverage: 0,
        Timeout: 0,
        CompileError: 0,
        RuntimeError: 0,
        Ignored: 0,
        Pending: 0,
        totalMutants: 2,
      },
      receiptRef: {
        receiptDigest: "2".repeat(64),
        verdict: "pass" as const,
        inputIntegrityStatus: "pass" as const,
        gateStatus: "pass" as const,
        reportPresent: true,
      },
      dispositions: [],
      evaluatedSha: BASE,
    };
    state.secondStatus = "Survived";
    const broadFloorFail = await executeStageG6(
      makeNightly(undefined, {
        baseBroadProfile: broadProfile100,
        readGitBlob: async (sha, path) => {
          if (path === "stryker.config.json") return strykerCfg;
          if (sha === BASE && path === "src/a.ts") return srcA;
          if (sha === BASE && path === "src/added.ts") return srcNew;
          return undefined;
        },
      }),
    );
    expect(broadFloorFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(broadFloorFail.result.reason).toContain("broad floor regression");
    expect(broadFloorFail.broadAudit).toMatchObject({ status: "deferred" });

    state.secondStatus = "Killed";
    const broadFloorPass = await executeStageG6(
      makeNightly(undefined, {
        baseBroadProfile: broadProfile100,
        now: () => new Date(reportClock),
        readGitBlob: async (sha, path) => {
          if (path === "stryker.config.json") {
            reportClock += 150;
            return strykerCfg;
          }
          if (sha === BASE && path === "src/a.ts") {
            reportClock += 75;
            return srcA;
          }
          if (sha === BASE && path === "src/added.ts") return srcNew;
          return undefined;
        },
      }),
    );
    expect(broadFloorPass.result.status, broadFloorPass.result.reason).toBe("pass");
    expect(broadFloorPass.quality?.phases).toMatchObject({ startup: 150, reporting: 75 });
    expect(broadFloorPass.result.evidence).toMatchObject({
      scope: { mode: "full", reason: "the corpus lane: the nightly run measures the whole declared mutation scope" },
    });
    expect(state.baseSnapCalls).toBe(0);
  });

  test("executeStageG6 CI broadAudit runs the broad lane even when pullRequestSelection is changed-hunks with empty changedFiles", async () => {
    const { makeNightly } = createNightlySingleCorpusFixture("Killed");
    const ciBroadChangedHunks = await executeStageG6(
      makeNightly(undefined, {
        stage: "ci",
        branch: "ticket/demo-48",
        broadAudit: true,
        broadAuditPolicy: undefined,
        baseFiles: ["src/a.ts", "stryker.config.json"],
        candidateFiles: ["src/a.ts", "stryker.config.json"],
        changedFiles: [],
        mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
      }),
    );
    expect(ciBroadChangedHunks.result.status, ciBroadChangedHunks.result.reason).toBe("pass");
    expect(ciBroadChangedHunks.quality).toMatchObject({ lane: "broad" });
    expect(ciBroadChangedHunks.result.evidence).toMatchObject({
      scope: {
        mode: "full",
        reason: "the broad audit measures the whole approved operational mutation inventory G6 declares",
      },
    });
  });

  test("executeStageG6 PR risk-affected lane materializes the base snapshot and fails closed when a base source file is missing", async () => {
    const { state, makeNightly } = createNightlySingleCorpusFixture("Killed");
    const prRisk = await executeStageG6(
      makeNightly(undefined, {
        stage: "ci",
        branch: "ticket/demo-48",
        baseFiles: ["src/a.ts", "stryker.config.json"],
        candidateFiles: ["src/a.ts", "stryker.config.json"],
        changedFiles: ["src/a.ts"],
        mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "risk-affected", budget: 40, critical: [] },
        broadAuditPolicy: undefined,
      }),
    );
    expect(prRisk.result.status, prRisk.result.reason).toBe("pass");
    expect(state.baseSnapCalls).toBe(1);

    const emptyBaseDir = makeDir("superman-t48-missing-base-");
    const prRiskMissingBaseSrc = await executeStageG6(
      makeNightly(undefined, {
        stage: "ci",
        branch: "ticket/demo-48",
        baseFiles: ["src/a.ts", "stryker.config.json"],
        candidateFiles: ["src/a.ts", "stryker.config.json"],
        changedFiles: ["src/a.ts"],
        mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "risk-affected", budget: 40, critical: [] },
        broadAuditPolicy: undefined,
        materializeBaseSnapshot: async () => emptyBaseDir,
      }),
    );
    expect(prRiskMissingBaseSrc.result).toMatchObject({
      gate: "G6",
      status: "fail",
      kind: "incomplete-report",
      reason: "G6: missing source src/a.ts",
    });
  });

  test("executeStageG6 fails closed as policy-refusal when a critical campaign file produces zero mutants and is omitted from the Stryker report", async () => {
    const dir = makeDir("superman-t48-zero-crit-");
    const srcCrit = "export function guard(x: boolean): boolean {\n  return x;\n}\n";
    const srcOk = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    writeFile(dir, "src/crit.ts", srcCrit);
    writeFile(dir, "src/ok.ts", srcOk);
    writeFile(
      dir,
      "stryker.config.json",
      JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: ["StringLiteral"] } }),
    );
    writeFile(
      dir,
      ".superman/ci/critical-campaign.json",
      JSON.stringify({
        version: 1,
        root: "src",
        groups: [
          {
            id: "crit-guard",
            case: "test/crit.test.ts",
            name: "guard",
            platform: "all",
            spans: [{ module: "crit.ts", anchor: "return x;" }],
          },
        ],
      }),
    );
    const { host } = responderHost(
      [
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          { stdout: "Instrumented 2 source file(s) with 1 mutant(s)\n" },
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (c) => {
            const sels = c.args[c.args.indexOf("--mutate") + 1].split(",");
            writeFile(
              c.cwd ?? dir,
              ".superman-ci/mutation.json",
              JSON.stringify({
                schemaVersion: "1.0",
                framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
                projectRoot: realpathSync(c.cwd ?? dir),
                thresholds: { high: 80, low: 60, break: null },
                config: {
                  inPlace: true,
                  force: true,
                  incremental: false,
                  dryRunOnly: false,
                  testRunner: "vitest",
                  mutate: sels,
                  mutator: { excludedMutations: ["StringLiteral"] },
                },
                testFiles: { "test/crit.test.ts": { tests: [{ id: "t1", name: "ok" }] } },
                files: {
                  "src/ok.ts": {
                    language: "typescript",
                    source: srcOk,
                    mutants: [
                      {
                        id: "m1",
                        mutatorName: "ArithmeticOperator",
                        replacement: "a - b",
                        location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
                        status: "Killed",
                        killedBy: ["t1"],
                        testsCompleted: 1,
                      },
                    ],
                  },
                },
              }),
            );
            return { stdout: "" };
          },
        ],
      ],
      dir,
    );

    const res = await executeStageG6({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/demo-48",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      testedMergeSha: "c".repeat(40),
      evaluatedSha: "c".repeat(40),
      baseFiles: ["src/crit.ts", "src/ok.ts", "stryker.config.json"],
      candidateFiles: ["src/crit.ts", "src/ok.ts", "stryker.config.json"],
      changedFiles: ["src/crit.ts", "src/ok.ts"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1", typescript: "5.9.3" },
      mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
      gateDeclarations: [],
      host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async () => undefined,
      readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return 0;\n+  return x;\n",
    });
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain("critical campaign file src/crit.ts produced zero mutants");
  });

  test("G6 accepts a changed critical campaign file whose only added line is an import without mutants", async () => {
    const dir = makeDir("superman-anchored-import-");
    const anchored =
      'import { log } from "./log.ts";\nexport function guard(x: boolean): boolean {\n  return log(x);\n}\n';
    const changed = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    writeFile(dir, "src/crit.ts", anchored);
    writeFile(dir, "src/ok.ts", changed);
    writeFile(
      dir,
      "stryker.config.json",
      JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: ["StringLiteral"] } }),
    );
    writeFile(
      dir,
      ".superman/ci/critical-campaign.json",
      JSON.stringify({
        version: 1,
        root: "src",
        groups: [
          {
            id: "crit-guard",
            case: "test/crit.test.ts",
            name: "guard",
            platform: "all",
            spans: [{ module: "crit.ts", anchor: "return log(x);" }],
          },
        ],
      }),
    );
    const { host } = responderHost(
      [
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          { stdout: "Instrumented 2 source file(s) with 1 mutant(s)\n" },
        ],
        [
          ({ args }) => args.includes("stryker"),
          (c) => {
            writeFile(
              c.cwd ?? dir,
              ".superman-ci/mutation.json",
              JSON.stringify({
                schemaVersion: "1.0",
                framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
                projectRoot: realpathSync(c.cwd ?? dir),
                thresholds: { high: 80, low: 60, break: null },
                config: {
                  inPlace: true,
                  force: true,
                  incremental: false,
                  dryRunOnly: false,
                  testRunner: "vitest",
                  mutate: c.args[c.args.indexOf("--mutate") + 1].split(","),
                  mutator: { excludedMutations: ["StringLiteral"] },
                },
                testFiles: { "test/ok.test.ts": { tests: [{ id: "t1", name: "ok" }] } },
                files: {
                  "src/ok.ts": {
                    language: "typescript",
                    source: changed,
                    mutants: [
                      {
                        id: "m1",
                        mutatorName: "ArithmeticOperator",
                        replacement: "a - b",
                        location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
                        status: "Killed",
                        killedBy: ["t1"],
                        testsCompleted: 1,
                      },
                    ],
                  },
                },
              }),
            );
            return { stdout: "" };
          },
        ],
      ],
      dir,
    );
    const files = ["src/crit.ts", "src/ok.ts", "stryker.config.json"];
    const res = await executeStageG6({
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/demo-48",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      testedMergeSha: "c".repeat(40),
      evaluatedSha: "c".repeat(40),
      baseFiles: files,
      candidateFiles: files,
      changedFiles: ["src/crit.ts", "src/ok.ts"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1", typescript: "5.9.3" },
      mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
      gateDeclarations: [],
      host,
      env: {},
      now: FIXED_NOW,
      readGitBlob: async () => undefined,
      readUnifiedDiff: async (file) =>
        file === "src/crit.ts"
          ? '@@ -0,0 +1,1 @@\n+import { log } from "./log.ts";\n'
          : "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
    });
    expect(res.result, JSON.stringify(res.result)).toMatchObject({ gate: "G6", status: "pass" });
  });

  test("buildExecutionIdentity emits os, arch, and optional runnerEnvironment", () => {
    const sha40 = "a".repeat(40);
    const savedPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    const savedArch = Object.getOwnPropertyDescriptor(process, "arch");
    try {
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      Object.defineProperty(process, "arch", { value: "arm64", configurable: true });
      const macExec = stageQualityMod.buildExecutionIdentity("ci", sha40, "darwin-arm64", {
        RUNNER_ENVIRONMENT: "self-hosted",
      });
      expect(macExec).toMatchObject({
        platform: "macos-arm64",
        os: "macos",
        arch: "arm64",
        runnerEnvironment: "self-hosted",
      });
      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      Object.defineProperty(process, "arch", { value: "x64", configurable: true });
      const linExec = stageQualityMod.buildExecutionIdentity("ci", sha40, "linux-x64", {});
      expect(linExec).toMatchObject({ platform: "linux-x64", os: "linux", arch: "x64" });
      expect(Object.hasOwn(linExec, "runnerEnvironment")).toBe(false);
    } finally {
      if (savedPlatform) Object.defineProperty(process, "platform", savedPlatform);
      if (savedArch) Object.defineProperty(process, "arch", savedArch);
    }
  });

  test("buildRuntimeIdentity records channel, allowAll, custom runtime-config digests, launchFlags, symlink rejections, and malformed-config fallbacks", () => {
    const dir = makeDir("superman-t38-align-");
    const outsideDir = makeDir("superman-t38-out-");
    writeFile(outsideDir, "secret.json", JSON.stringify({ launchFlags: ["--no-prompt"] }));

    const g = globalThis as unknown as { Deno?: unknown };
    const prevDeno = g.Deno;
    try {
      g.Deno = {
        version: { deno: "2.9.8" },
        permissions: { querySync: () => ({ state: "granted" }) },
      };
      const absentScan = stageQualityMod.buildRuntimeIdentity({ scanRoot: join(dir, "does-not-exist") });
      expect(absentScan.allowAll).toBe(true);
      expect(absentScan.digests).toBeUndefined();
      expect(absentScan.launchFlags).toBeUndefined();

      const customCfg = JSON.stringify({ launchFlags: ["--no-prompt", "--no-config"] });
      writeFile(dir, "custom/rt.json", customCfg);
      writeFile(dir, "caps.json", '{"ok":true}\n');
      symlinkSync(join(outsideDir, "secret.json"), join(dir, "escaped.json"));
      symlinkSync(outsideDir, join(dir, "escape-dir"));
      writeFile(
        dir,
        ".superman/ci/tool-assets.json",
        JSON.stringify({
          deno: {
            version: "2.9.8",
            digests: [
              null,
              { name: "", path: "caps.json" },
              { name: "no-path" },
              { name: "runtime-config", path: "custom/rt.json" },
              { name: "caps", path: "caps.json" },
              { name: "escaped", path: "escaped.json" },
              { name: "escaped-dir", path: "escape-dir/secret.json" },
              { name: "traversal", path: "../outside.json" },
              { name: "missing", path: "missing.json" },
            ],
          },
        }),
      );
      g.Deno = {
        version: { deno: "2.9.8-rc.1" },
        permissions: {
          querySync: ({ name }: { name: string }) => ({ state: name === "net" ? "prompt" : "granted" }),
        },
      };
      const rich = stageQualityMod.buildRuntimeIdentity({
        scanRoot: dir,
        nodeHost: { version: "v26.0.0", nodeDenoGlobal: "undefined" },
      });
      expect(rich.channel).toBe("prerelease");
      for (const stableVer of ["2.9.8", "12.34.56"]) {
        g.Deno = { version: { deno: stableVer } };
        expect(stageQualityMod.buildRuntimeIdentity().channel, stableVer).toBe("stable");
      }
      for (const nonStable of ["v2.9.8", "a.b.c", "2.9.8-beta.1"]) {
        g.Deno = { version: { deno: nonStable } };
        expect(stageQualityMod.buildRuntimeIdentity().channel, nonStable).toBe("prerelease");
      }
      g.Deno = {
        version: { deno: "2.9.8-rc.1" },
        permissions: {
          querySync: ({ name }: { name: string }) => ({ state: name === "net" ? "prompt" : "granted" }),
        },
      };
      expect(Object.hasOwn(rich, "allowAll")).toBe(false);
      expect(rich.digests).toEqual({
        "runtime-config": sha256(customCfg),
        caps: sha256('{"ok":true}\n'),
      });
      expect(rich.launchFlags).toEqual(["--no-prompt", "--no-config"]);
      expect(rich.nodeHost).toEqual({ version: "v26.0.0", nodeDenoGlobal: "undefined" });

      for (const badCfg of [
        "{bad json",
        "[]",
        JSON.stringify({ launchFlags: [] }),
        JSON.stringify({ launchFlags: ["--no-prompt", ""] }),
      ]) {
        writeFile(dir, "custom/rt.json", badCfg);
        expect(stageQualityMod.buildRuntimeIdentity({ scanRoot: dir }).launchFlags).toBeUndefined();
      }
      writeFile(dir, ".superman/ci/tool-assets.json", "{invalid");
      writeFile(dir, ".superman/deno-bootstrap/runtime-config.json", JSON.stringify({ launchFlags: ["--no-prompt"] }));
      const fallbackCfg = stageQualityMod.buildRuntimeIdentity({ scanRoot: dir });
      expect(fallbackCfg.digests).toBeUndefined();
      expect(fallbackCfg.launchFlags).toEqual(["--no-prompt"]);
    } finally {
      if (prevDeno === undefined) delete g.Deno;
      else g.Deno = prevDeno;
    }
  });

  test("probeNodeToolHost reads the version and Deno global of SUPERMAN_NODE_BIN or node and returns undefined without a host, after a failed or oversized command, or on blank output", async () => {
    const dir = makeDir("superman-t38-align-");
    const g = globalThis as unknown as { Deno?: unknown };
    const prevDeno = g.Deno;
    try {
      g.Deno = { version: { deno: "2.9.8-rc.1" } };
      expect(typeof stageQualityMod.probeNodeToolHost).toBe("function");
      expect(await stageQualityMod.probeNodeToolHost(dir, {}, undefined)).toBeUndefined();
      const customNodeHost = responderHost(
        [
          [
            ({ program, args }) => program === "/opt/node/bin/node" && args[0] === "--version",
            { stdout: "\n  v26.1.0\nextra\n" },
          ],
          [
            ({ program, args }) => program === "/opt/node/bin/node" && args[0] === "-p" && args[1] === "typeof Deno",
            { stdout: "undefined\n" },
          ],
        ],
        dir,
      ).host;
      expect(
        await stageQualityMod.probeNodeToolHost(dir, { SUPERMAN_NODE_BIN: "/opt/node/bin/node" }, customNodeHost),
      ).toEqual({
        version: "v26.1.0",
        nodeDenoGlobal: "undefined",
      });

      const shimHost = responderHost(
        [
          [({ program, args }) => program === "node" && args[0] === "--version", { stdout: "v26.1.0\n" }],
          [({ program, args }) => program === "node" && args[0] === "-p", { stdout: "object\n" }],
        ],
        dir,
      ).host;
      expect(await stageQualityMod.probeNodeToolHost(dir, {}, shimHost)).toEqual({
        version: "v26.1.0",
        nodeDenoGlobal: "object",
      });

      for (const badRows of [
        [
          [({ args }) => args[0] === "--version", { throwNotFound: true }],
          [({ args }) => args[0] === "-p", { stdout: "undefined\n" }],
        ] as Row[],
        [
          [({ args }) => args[0] === "--version", { status: 0, stdout: `v26.0.0\n${"x".repeat(1_050_000)}` }],
          [({ args }) => args[0] === "-p", { stdout: "undefined\n" }],
        ] as Row[],
        [
          [({ args }) => args[0] === "--version", { status: 1, stdout: "v26.0.0\n" }],
          [({ args }) => args[0] === "-p", { stdout: "undefined\n" }],
        ] as Row[],
        [
          [({ args }) => args[0] === "--version", { stdout: "   \n" }],
          [({ args }) => args[0] === "-p", { stdout: "undefined\n" }],
        ] as Row[],
        [
          [({ args }) => args[0] === "--version", { stdout: "v26.0.0\n" }],
          [({ args }) => args[0] === "-p", { throwNotFound: true }],
        ] as Row[],
        [
          [({ args }) => args[0] === "--version", { stdout: "v26.0.0\n" }],
          [({ args }) => args[0] === "-p", { status: 0, stdout: `undefined\n${"x".repeat(1_050_000)}` }],
        ] as Row[],
        [
          [({ args }) => args[0] === "--version", { stdout: "v26.0.0\n" }],
          [({ args }) => args[0] === "-p", { status: 1, stdout: "undefined\n" }],
        ] as Row[],
        [
          [({ args }) => args[0] === "--version", { stdout: "v26.0.0\n" }],
          [({ args }) => args[0] === "-p", { stdout: "  \n" }],
        ] as Row[],
      ]) {
        const h = responderHost(badRows, dir).host;
        expect(await stageQualityMod.probeNodeToolHost(dir, {}, h)).toBeUndefined();
      }
    } finally {
      if (prevDeno === undefined) delete g.Deno;
      else g.Deno = prevDeno;
    }
  });

  test("evaluateFullStageQuality merges gate-observed and node_modules tool versions, omits missing or unmapped keys, handles failing or errored pnpm probes, and probeNodeToolHost returns undefined without Deno", async () => {
    const dir = makeDir("superman-t38-align-");
    const g = globalThis as unknown as { Deno?: unknown };
    const prevDeno = g.Deno;
    try {
      g.Deno = { version: { deno: "2.9.8-rc.1" } };
      const repo = makeDir("superman-t38-tools-");
      const sha = "c".repeat(40);
      writeFile(
        repo,
        ".superman/ci/tool-assets.json",
        JSON.stringify({
          deno: {
            version: "2.9.8",
            status: "accepted",
            approval: "gate1",
            "linux-x64": {
              url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
              sha256: "a".repeat(64),
              binarySha256: "b".repeat(64),
            },
          },
        }),
      );
      writeFile(
        repo,
        ".superman/ci/bootstrap.json",
        JSON.stringify({
          tools: {
            node: "26",
            pnpm: "12.16.1",
            biome: "2.6.4",
            vitest: "5.0.5",
            c8: "12.0.0",
            knip: "6.43.0",
            customTool: "1.0.0",
          },
        }),
      );
      writeFile(
        repo,
        "biome.json",
        JSON.stringify({
          linter: {
            enabled: true,
            rules: {
              suspicious: { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" },
              complexity: {
                noExcessiveCognitiveComplexity: { level: "info", options: { maxAllowedComplexity: 15 } },
                noExcessiveLinesPerFunction: {
                  level: "info",
                  options: { maxLines: 50, skipBlankLines: false, skipIifes: false },
                },
                useMaxParams: { level: "info", options: { max: 4 } },
              },
            },
          },
        }),
      );
      writeFile(repo, "node_modules/vitest/package.json", JSON.stringify({ name: "vitest", version: "5.0.5" }));
      writeFile(
        repo,
        "node_modules/@biomejs/biome/package.json",
        JSON.stringify({ name: "@biomejs/biome", version: "9.9.9" }),
      );
      mkdirSync(join(repo, "node_modules/c8/package.json"), { recursive: true });
      writeFile(repo, "node_modules/knip/package.json", "{malformed");

      const mkStageHost = (
        pnpmOut: { status?: number; stdout?: string; throwNotFound?: boolean },
        nodeGlobal: string,
      ) =>
        responderHost(
          [
            [({ program, args }) => program === "git" && args[0] === "ls-tree", { stdout: "biome.json\0" }],
            [({ program, args }) => program === "git" && args[0] === "diff", { stdout: "" }],
            [({ program, args }) => program === "git" && args[0] === "status", { stdout: "" }],
            [({ program, args }) => program === "git" && args[0] === "show", { status: 1, stderr: "missing" }],
            [({ program, args }) => program === "node" && args[0] === "--version", { stdout: "v26.0.0\n" }],
            [({ program, args }) => program === "node" && args[0] === "-p", { stdout: `${nodeGlobal}\n` }],
            [({ program, args }) => program === "pnpm" && args[0] === "--version", pnpmOut],
            [({ args }) => args.includes("biome") && args.includes("--version"), { stdout: "Version: 2.6.4\n" }],
            [
              ({ args }) => args.includes("biome") && args.includes("ci"),
              { stdout: JSON.stringify({ diagnostics: [] }) },
            ],
          ],
          repo,
        ).host;

      const okStage = await evaluateFullStageQuality({
        root: repo,
        stage: "ci",
        gate: "G10",
        baseSha: sha,
        evaluatedSha: sha,
        branch: "main",
        leg: "linux-x64",
        host: mkStageHost({ stdout: "\n  12.16.1\nextra\n" }, "undefined"),
        env: {},
        now: FIXED_NOW,
      });
      expect(okStage.code, okStage.stderr).toBe(0);
      expect(okStage.tools).toStrictEqual({
        biome: "2.6.4",
        node: "v26.0.0",
        pnpm: "12.16.1",
        vitest: "5.0.5",
      });

      const g4Only = await evaluateFullStageQuality({
        root: repo,
        stage: "ci",
        gate: "G4",
        baseSha: sha,
        evaluatedSha: sha,
        branch: "main",
        leg: "linux-x64",
        host: mkStageHost({ status: 1, stdout: "" }, "object"),
        env: {},
        now: FIXED_NOW,
        evaluatePolicyGate: async () => ({ gate: "G4", status: "pass", toolVersion: "1.0.0" }),
      });
      expect(g4Only.tools).toStrictEqual({ biome: "9.9.9", vitest: "5.0.5" });

      const noToolVerRepo = makeDir("superman-t38-notool-");
      writeFile(
        noToolVerRepo,
        ".superman/ci/tool-assets.json",
        readFileSync(join(repo, ".superman/ci/tool-assets.json"), "utf8"),
      );
      writeFile(noToolVerRepo, ".superman/ci/bootstrap.json", JSON.stringify({ tools: {} }));
      const noToolVer = await evaluateFullStageQuality({
        root: noToolVerRepo,
        stage: "ci",
        gate: "G10",
        baseSha: sha,
        evaluatedSha: sha,
        branch: "main",
        leg: "linux-x64",
        host: mkStageHost({ stdout: "12.16.1\n" }, "object"),
        env: {},
        now: FIXED_NOW,
      });
      expect(noToolVer.code).toBe(1);
      expect(noToolVer.tools).toStrictEqual({});

      const shimStage = await evaluateFullStageQuality({
        root: repo,
        stage: "ci",
        gate: "G10",
        baseSha: sha,
        evaluatedSha: sha,
        branch: "main",
        leg: "linux-x64",
        host: mkStageHost({ status: 1, stdout: "12.16.1\n" }, "object"),
        env: {},
        now: FIXED_NOW,
      });
      expect(shimStage.code, shimStage.stderr).toBe(0);
      expect(shimStage.tools).toStrictEqual({ biome: "2.6.4", vitest: "5.0.5" });
      expect(shimStage.runtimeIdentity.nodeHost).toEqual({ version: "v26.0.0", nodeDenoGlobal: "object" });

      const pnpmErrStage = await evaluateFullStageQuality({
        root: repo,
        stage: "ci",
        gate: "G10",
        baseSha: sha,
        evaluatedSha: sha,
        branch: "main",
        leg: "linux-x64",
        host: mkStageHost({ throwNotFound: true }, "undefined"),
        env: {},
        now: FIXED_NOW,
      });
      expect(pnpmErrStage.tools).toStrictEqual({ biome: "2.6.4", node: "v26.0.0", vitest: "5.0.5" });

      const pnpmEnobufsStage = await evaluateFullStageQuality({
        root: repo,
        stage: "ci",
        gate: "G10",
        baseSha: sha,
        evaluatedSha: sha,
        branch: "main",
        leg: "linux-x64",
        host: mkStageHost({ status: 0, stdout: `12.16.1\n${"x".repeat(1_050_000)}` }, "undefined"),
        env: {},
        now: FIXED_NOW,
      });
      expect(pnpmEnobufsStage.tools).toStrictEqual({ biome: "2.6.4", node: "v26.0.0", vitest: "5.0.5" });

      const shimHost = responderHost(
        [
          [({ program, args }) => program === "node" && args[0] === "--version", { stdout: "v26.1.0\n" }],
          [({ program, args }) => program === "node" && args[0] === "-p", { stdout: "object\n" }],
        ],
        dir,
      ).host;
      delete g.Deno;
      expect(await stageQualityMod.probeNodeToolHost(dir, {}, shimHost)).toBeUndefined();
    } finally {
      if (prevDeno === undefined) delete g.Deno;
      else g.Deno = prevDeno;
    }
  });
});

describe("pre-pr owned snapshot TMPDIR and Stryker SUPERMAN_REPO_ROOT", () => {
  test("executeStageG6 exposes SUPERMAN_REPO_ROOT bound to ctx.root in Stryker child env", async () => {
    const repoRoot = makeDir("superman-repo-root-");
    const snapRoot = makeDir("superman-snap-root-");
    const src = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    writeFile(snapRoot, "src/a.ts", src);
    writeFile(
      snapRoot,
      "stryker.config.json",
      JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: ["StringLiteral"] } }),
    );
    const { host, calls } = responderHost([
      [
        ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
        { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" },
      ],
      [
        ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
        (c) => {
          writeKilledStrykerReport(c.cwd ?? snapRoot, c.args[c.args.indexOf("--mutate") + 1].split(","), src);
          return { stdout: "" };
        },
      ],
    ]);
    const shaB = "b".repeat(40);
    const res = await executeStageG6({
      root: repoRoot,
      scanRoot: snapRoot,
      stage: "pre-pr",
      leg: "linux-x64",
      branch: "ticket/demo-60",
      baseSha: "a".repeat(40),
      headSha: shaB,
      testedMergeSha: shaB,
      evaluatedSha: shaB,
      baseFiles: ["src/a.ts"],
      candidateFiles: ["src/a.ts"],
      changedFiles: ["src/a.ts"],
      policyInputs: ["stryker.config.json"],
      tools: { stryker: "10.1.1" },
      mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
      gateDeclarations: [],
      host,
      env: { SUPERMAN_REPO_ROOT: "/stale/outer", GITHUB_ACTIONS: "true" },
      now: FIXED_NOW,
      readGitBlob: async () => undefined,
      readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
    });
    expect(res.result.status, res.result.reason).toBe("pass");
    const strykerCalls = calls.filter((c) => c.args.includes("stryker"));
    expect(strykerCalls.map((c) => [c.env?.SUPERMAN_REPO_ROOT, c.env?.GITHUB_ACTIONS])).toEqual([
      [repoRoot, undefined],
      [repoRoot, undefined],
      [repoRoot, undefined],
    ]);
  });
});

describe("throughput knobs are excluded from the measurement identity", () => {
  const project = stageMutationMod.normalizedPolicyText;
  const requireProjection = () => {
    expect(typeof project).toBe("function");
    return project;
  };
  const bootstrapPath = ".superman/ci/bootstrap.json";
  const strykerPath = "stryker.config.json";
  const baseBootstrap = '{"quality":{"mutation":{"concurrency":4,"budget":40}}}';
  test("normalizes concurrency to canonical 4 through every spacing", () => {
    const project = requireProjection();
    expect(project(bootstrapPath, '{"quality":{"mutation":{"concurrency":12,"budget":40}}}', baseBootstrap)).toBe(
      '{"quality":{"mutation":{"concurrency":4,"budget":40}}}',
    );
    expect(project(bootstrapPath, '{"quality":{"mutation":{"concurrency": 12,"budget":40}}}', baseBootstrap)).toBe(
      '{"quality":{"mutation":{"concurrency": 4,"budget":40}}}',
    );
    expect(project(bootstrapPath, '{"quality":{"mutation":{"concurrency" :12,"budget":40}}}', baseBootstrap)).toBe(
      '{"quality":{"mutation":{"concurrency" :4,"budget":40}}}',
    );
    expect(project(bootstrapPath, '{"quality":{"mutation":{"concurrency"\t:\n12,"budget":40}}}', baseBootstrap)).toBe(
      '{"quality":{"mutation":{"concurrency"\t:\n4,"budget":40}}}',
    );
  });
  test("normalizes timeoutFactor to canonical 2 for integers and fractions", () => {
    const project = requireProjection();
    expect(project(strykerPath, '{"timeoutFactor":12}', '{"timeoutFactor":2}')).toBe('{"timeoutFactor":2}');
    expect(project(strykerPath, '{"timeoutFactor": 2.5}', '{"timeoutFactor": 2}')).toBe('{"timeoutFactor": 2}');
    expect(project(strykerPath, '{"timeoutFactor":2.75}', '{"timeoutFactor":2}')).toBe('{"timeoutFactor":2}');
    expect(project(strykerPath, '{"timeoutFactor":2}', '{"timeoutFactor":2}')).toBe('{"timeoutFactor":2}');
    expect(project(strykerPath, '{"timeoutFactor" : 2.5}', '{"timeoutFactor": 2}')).toBe('{"timeoutFactor" : 2}');
  });
  test("normalizes concurrency to canonical 4 regardless of baseText", () => {
    const project = requireProjection();
    const candidate = '{"quality":{"mutation":{"concurrency":8}}}';
    const canonical = '{"quality":{"mutation":{"concurrency":4}}}';
    expect(project(bootstrapPath, candidate, undefined)).toBe(canonical);
    expect(project(bootstrapPath, candidate, '{"quality":{}}')).toBe(canonical);
    expect(project(bootstrapPath, candidate, "{broken")).toBe(canonical);
    expect(project(bootstrapPath, candidate, '{"quality":{"mutation":{"concurrency":"4"}}}')).toBe(canonical);
  });
  test("leaves the text untouched when the field is absent, unreadable, non-numeric or ambiguous", () => {
    const project = requireProjection();
    const candidate = '{"quality":{"mutation":{"concurrency":8}}}';
    expect(project("other.json", candidate, '{"quality":{"mutation":{"concurrency":4}}}')).toBe(candidate);
    expect(project(bootstrapPath, '{"quality":{"mutation":{}}}', '{"quality":{"mutation":{"concurrency":4}}}')).toBe(
      '{"quality":{"mutation":{}}}',
    );
    expect(
      project(
        bootstrapPath,
        '{"quality":{"mutation":{"concurrency":1e3}}}',
        '{"quality":{"mutation":{"concurrency":4}}}',
      ),
    ).toBe('{"quality":{"mutation":{"concurrency":1e3}}}');
    const twice = '{"quality":{"mutation":{"concurrency":8}},"concurrency":9}';
    expect(project(bootstrapPath, twice, '{"quality":{"mutation":{"concurrency":4}}}')).toBe(twice);
    expect(project(bootstrapPath, '{"quality":{"mutation":{"other":8}}}', baseBootstrap)).toBe(
      '{"quality":{"mutation":{"other":8}}}',
    );
  });
});

describe("deterministic delayed-child synchronous Git timeouts", () => {
  test("parity git and spawnGitSync fail with ETIMEDOUT before suite timeout and leave zero surviving child", () => {
    const dir = makeDir("superman-parity-git-delay-");
    const binDir = join(dir, "bin");
    const repoDir = join(dir, "repo");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    const pidFile = join(dir, "git.pid");
    createDelayedExecutable(binDir, "git", pidFile);
    const delayedEnv = cleanAffectedEnv({ PATH: `${binDir}:${process.env.PATH ?? ""}` });

    expect(() => git(repoDir, { timeoutMs: 1_500, killSignal: "SIGKILL", env: delayedEnv }, "status")).toThrow(
      /ETIMEDOUT/u,
    );
    readRecordedPidDead(pidFile);

    const spawned = spawnGitSync(repoDir, ["status"], { timeoutMs: 1_500, killSignal: "SIGKILL", env: delayedEnv });
    expect((spawned.error as NodeJS.ErrnoException | undefined)?.code).toBe("ETIMEDOUT");
    expect(spawned.signal).toBe("SIGKILL");
    readRecordedPidDead(pidFile);
  });
});

describe("ticket 153: G5/G6 fail-deferred-pass ordering and delegated CI parity", () => {
  test("all-delegated per-engine and wrapper aggregate accounting preserves declared vs undeclared CI verdicts and fail/deferred/pass ordering", async () => {
    const root = makeDir("superman-ci-parity-153-");
    git(root, "init", "-q");
    git(root, "config", "user.email", "test@example.com");
    git(root, "config", "user.name", "Test");
    writeFile(root, "mix.exs", "defmodule Demo.MixProject do end\n");
    writeFile(root, "lib/a.ex", "defmodule A do def f, do: 1 end\n");
    writeFile(
      root,
      "superman.config.json",
      JSON.stringify({
        $schema: "file:///release/schema/config.v1.json",
        version: 1,
        forge: {
          kind: "github",
          repo: "acme/poly",
          baseBranch: "main",
          requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "gates", app: "github-actions" }],
        },
        identity: {
          approvers: ["alice"],
          agent: { mode: "machine-user", login: "acme-bot" },
        },
        paths: {
          whyAdrs: "docs/adr",
          glossary: "GLOSSARY.md",
          rules: ".archgate/adrs",
          tests: ["test/**/*.test.ts"],
          testSupport: ["test/**"],
          protected: [".superman/**"],
          protectedFields: [],
        },
        gates: {
          typecheck: ["true"],
          lint: ["true"],
          test: ["true"],
          mutation: {
            enabled: true,
            engines: [
              {
                language: "elixir",
                tool: "eng-arm",
                scope: ["lib/**/*.ex"],
                options: [],
                leg: "linux-arm64",
                normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
              },
            ],
          },
        },
      }),
    );
    writeFile(
      root,
      ".superman/ci/tool-assets.json",
      JSON.stringify({
        deno: {
          version: "2.9.8",
          "darwin-arm64": {
            url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-aarch64-apple-darwin.zip",
            sha256: "a".repeat(64),
            status: "accepted",
            approval: "gate1.md#1",
          },
        },
      }),
    );
    writeFile(
      root,
      ".superman/ci/bootstrap.json",
      JSON.stringify({
        version: 1,
        tools: {},
        declarations: [
          {
            gate: "G6",
            engine: "eng-arm",
            stage: "ci",
            leg: "macos-arm64",
            status: "n/a",
            delegatedTo: "linux-arm64",
            reason: "eng-arm runs on linux-arm64",
          },
        ],
      }),
    );
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    const baseSha = git(root, "rev-parse", "HEAD");
    writeFile(root, "lib/a.ex", "defmodule A do def f, do: 2 end\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "head");
    const headSha = git(root, "rev-parse", "HEAD");

    const cfg = JSON.parse(readFileSync(join(root, "superman.config.json"), "utf8"));
    const undecl = await evaluateFullStageQuality({
      root,
      stage: "ci",
      gate: "G6",
      baseSha,
      evaluatedSha: headSha,
      branch: "ticket/sample-01",
      leg: "macos-arm64",
      config: cfg,
      host: nodeHost(),
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
    });
    expect(undecl.code).toBe(1);
    expect(undecl.verdict).toBe("fail");
    expect(undecl.results[0]).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });

    writeFile(
      root,
      ".superman/ci/bootstrap.json",
      JSON.stringify({
        version: 1,
        tools: {},
        declarations: [
          {
            gate: "G6",
            engine: "eng-arm",
            stage: "ci",
            leg: "macos-arm64",
            status: "n/a",
            delegatedTo: "linux-arm64",
            reason: "eng-arm runs on linux-arm64",
          },
          {
            gate: "G6",
            stage: "ci",
            leg: "macos-arm64",
            status: "n/a",
            reason: "all engines delegated from macos-arm64",
          },
        ],
      }),
    );
    git(root, "add", "-A");
    git(root, "commit", "-qm", "declare-gate");
    const head2 = git(root, "rev-parse", "HEAD");
    let g6Lookups = 0;
    const origFind = Array.prototype.find;
    Array.prototype.find = function (
      this: unknown[],
      predicate: (value: unknown, index: number, obj: unknown[]) => unknown,
      thisArg?: unknown,
    ) {
      if (
        this.length > 0 &&
        typeof this[0] === "object" &&
        this[0] !== null &&
        (this[0] as { gate?: unknown }).gate === "G6"
      ) {
        g6Lookups += 1;
      }
      return origFind.call(this, predicate, thisArg);
    };
    let decl: Awaited<ReturnType<typeof evaluateFullStageQuality>>;
    try {
      decl = await evaluateFullStageQuality({
        root,
        stage: "ci",
        gate: "G6",
        baseSha,
        evaluatedSha: head2,
        branch: "ticket/sample-01",
        leg: "macos-arm64",
        config: cfg,
        host: nodeHost(),
        env: {},
        now: () => new Date("2026-12-16T00:00:00Z"),
      });
    } finally {
      Array.prototype.find = origFind;
    }
    expect(decl.code, decl.stderr).toBe(0);
    expect(decl.results[0]).toMatchObject({
      gate: "G6",
      status: "n/a",
      reason: "all engines delegated from macos-arm64",
    });
    expect(g6Lookups).toBe(2);
  });
});
