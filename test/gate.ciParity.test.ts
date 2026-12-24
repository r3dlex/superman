import { execFileSync, spawnSync } from "node:child_process";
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
import { executeStageG6, type StageMutationContext } from "../src/gates/stageMutation.ts";
import * as stageQualityMod from "../src/gates/stageQuality.ts";
import { evaluateFullStageQuality } from "../src/gates/stageQuality.ts";
import { runMergeReady } from "../src/merge-ready.ts";
import { createReceipt, type ReceiptInput, writeReceipt } from "../src/receipt.ts";
import { configTemplate } from "../src/templates/config.ts";
import { readBiomeConfigForFixture } from "./support/biomeConfig.ts";
import { type Call, nodeHost, type Row, responderHost } from "./support/execHost.ts";

const dirs: string[] = [];
const FIXED_NOW = () => new Date("2026-12-08T12:00:00.000Z");
/** G2's typecheck as the stage resolves it from the default config. */
const DEFAULT_TYPECHECK = { typecheckCommands: [["pnpm", "exec", "tsrs", "--noEmit"]] } as const;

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

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      GIT_AUTHOR_NAME: "tester",
      GIT_AUTHOR_EMAIL: "tester@example.com",
      GIT_COMMITTER_NAME: "tester",
      GIT_COMMITTER_EMAIL: "tester@example.com",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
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

describe("ticket 45 — live CI/nightly/g6-slow parity", () => {
  test("buildExecutionIdentity normalizes runId, workflow/job overrides, optional env fields, and platform", () => {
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
    // Anchored regex boundaries: leading zero "09" and trailing space "9 " must NOT coerce to positive integer!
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

  test("G1 accepts real Archgate 0.61.0 JSON schema (failed/errors/ruleErrors) with NDJSON prefix and fails on violations", async () => {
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
      ...DEFAULT_TYPECHECK,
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

  test("G2 discovers and validates unified superman.coverage/1 receipts under .superman-ci/coverage-deno-*", async () => {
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
    writeFile(
      root,
      ".superman-ci/coverage-deno-xyz123/coverage-receipt.json",
      JSON.stringify({
        schema: "superman.coverage/1",
        evaluatedSha: sha,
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
    expect(existsSync(join(covDir, "coverage-receipt.json"))).toBe(true);

    const rows: Row[] = [
      [
        ({ program }) => program === "git",
        ({ args }) => {
          const r = spawnSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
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

    // Wrong evaluatedSha fails closed!
    writeFile(
      root,
      ".superman-ci/coverage-deno-xyz123/coverage-receipt.json",
      JSON.stringify({
        schema: "superman.coverage/1",
        evaluatedSha: "0".repeat(40),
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

  test("scoped CI receipt (g6-slow n/a) writes schema-valid stage=ci feedback=scoped verdict=partial-feedback and passes merge-ready", async () => {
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

    // Partial-feedback without feedback: "scoped" or with a failure is still refused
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

    // End-to-end: merge-ready accepts bootstrap + g6-slow (partial-feedback, n/a) receipts under full Ticket 38 admission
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

  test("G6 changed-hunks PR selection does not broaden on non-src edits, runs candidate-only overlap blocking, honors concurrency, allows omitted 0-mutant files, and supports deferred broad-audit nightly", async () => {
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
    // Stryker instruments only the nodes wholly inside the changed-line selection, so the
    // report holds the added line's mutant and never the unchanged line's mutant.
    const writeReport = (cwd: string, selectors: string[], survivedLine: number) => {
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
              status: survivedLine === 3 ? "Survived" : "Killed",
              ...(survivedLine === 3 ? {} : { killedBy: ["t1"] }),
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
    };

    let survivedLine = 2; // line 2 is NOT added (only line 3 is added!)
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
            writeReport(c.cwd ?? dir, sels, survivedLine);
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

    // 1. Non-src PR (ci.yml + test/a.test.ts): NO broadening, returns declared n/a, 0 Stryker spawns!
    const nonSrc = await executeStageG6(baseCtx);
    expect(nonSrc.result).toMatchObject({ gate: "G6", status: "n/a", reason: "no changed product mutation scope" });
    expect(calls).toHaveLength(0);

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

    survivedLine = 3;
    const blocking = await executeStageG6({ ...baseCtx, changedFiles: ["src/a.ts"] });
    expect(blocking.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });

    // 4. Nightly with broadAudit.status === "deferred" runs full corpus without broad-audit-state.json!
    survivedLine = 0; // all killed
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

    // 5. validateStrykerReport allows omitted 0-mutant files only when allowOmittedZeroMutantFiles: true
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

  test("G4 allows pre-existing reopened disposition assumptions on unrelated spec PRs, resolves CI BASE_SHA, and records rich executionIdentity/runtimeIdentity", async () => {
    // 1. validatePolicyInventories allowReopenedDispositions flag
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
    // Strict default rejects stale assumption
    expect(validatePolicyInventories({ root: "/v", readFile: (p) => files.get(p) }).ok).toBe(false);
    // Unrelated spec PR mode allows reopened assumptions while still checking existence/schema
    expect(
      validatePolicyInventories({
        root: "/v",
        readFile: (p) => files.get(p),
        allowReopenedDispositions: true,
      } as Parameters<typeof validatePolicyInventories>[0]),
    ).toEqual({ ok: true, errors: [] });

    // 2. CI BASE_SHA fallback when origin/main has moved ahead of PR base!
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
    // Advance origin/main beyond prBaseSha!
    git(repo, "checkout", "main");
    writeFile(repo, "README.md", "advanced main\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "main moved");
    git(repo, "update-ref", "refs/remotes/origin/main", git(repo, "rev-parse", "HEAD"));
    // Build tested merge commit M = [prBaseSha, headSha]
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
        // Clear ambient SUPERMAN_WORKFLOW/SUPERMAN_JOB so this fixture deterministically
        // exercises GITHUB_WORKFLOW/GITHUB_JOB fallback even under coverage.ts or CI shells.
        SUPERMAN_WORKFLOW: undefined,
        SUPERMAN_JOB: undefined,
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

  test("G6 decouples fast-lane critical/dryRun time under DRY_RUN_COUNT_MS (660s), caps slow-lane dryRun at Math.min(660s, remaining), records slowLane.dryRunMs, and honors 75m slow-refresh / 60m broad caps", async () => {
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
    let dryCalls = 0;
    let dryCount = 85;
    let critStepMs = 360_000; // 6 min > 5 min normal cap!
    let startupStepMs = 0;
    let dryStepMs = 180_000; // 3 min (total pre-routing = 9 min!)
    let runStepMs = 10_000;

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
            clockMs += critStepMs;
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
            dryCalls += 1;
            clockMs += dryStepMs;
            return { stdout: `Instrumented 1 source file(s) with ${dryCount} mutant(s)\n` };
          },
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (call) => {
            clockMs += runStepMs;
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
        clockMs += startupStepMs;
        return "@@ -2,1 +2,1 @@\n-  return x;\n+  return x + 1;\n";
      },
      ...overrides,
    });

    // 1. Decision 62/66 caps match quality.ts: fast-lane --dryRunOnly runs under decoupled 660s timeout
    // and fast lane with 6m critical + 3m dryRun still routes over-budget cleanly instead of timing out!
    const origSetTimeout = globalThis.setTimeout;
    const delays: number[] = [];
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: Parameters<typeof setTimeout>[0],
      ms?: number,
      ...rest: unknown[]
    ) => {
      if (typeof ms === "number") delays.push(ms);
      return origSetTimeout(fn, ms, ...rest);
    }) as typeof globalThis.setTimeout);
    try {
      const deferred = await executeStageG6(makeCtx());
      expect(deferred.result).toMatchObject({ gate: "G6", status: "deferred", kind: "slow-lane-required" });
      expect(deferred.quality?.slowLane).toEqual({
        required: true,
        mutants: 85,
        budget: 40,
        dryRunMs: 360_000,
      });
      expect(dryCalls).toBe(2);
      expect(delays).toContain(660_000);

      // 2. Fast lane in-budget after 6m critical + 3m dryRun: measurement starts with fresh normal cap (300s) and passes!
      delays.length = 0;
      dryCount = 1;
      const fastPass = await executeStageG6(makeCtx());
      expect(fastPass.result.status, fastPass.result.reason).toBe("pass");
      expect(delays).toContain(660_000);
      expect(delays).toContain(300_000);

      // 3a. Slow lane Decision 67: --dryRunOnly timeout is capped at Math.min(660_000, remaining) and records slowLane.dryRunMs on n/a!
      delays.length = 0;
      critStepMs = 1_000;
      dryStepMs = 2_500;
      dryCount = 12;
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
      expect(delays).toContain(660_000);
      expect(delays).not.toContain(3_599_000);

      // 3b. Slow lane with remaining < 660_000 caps --dryRunOnly at remaining, and refusal leaves quality undefined!
      delays.length = 0;
      critStepMs = 0;
      startupStepMs = 3_400_000; // remaining = 200_000 < 660_000
      dryStepMs = 1_000;
      dryCount = 85;
      const slowBadPrior = await executeStageG6(
        makeCtx({
          mutationLane: "slow",
          env: { SUPERMAN_PRIOR_FAILURES: "{bad-json" },
        }),
      );
      expect(slowBadPrior.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
      expect(slowBadPrior.quality).toBeUndefined();
      expect(delays).toContain(200_000);
      expect(delays).not.toContain(660_000);

      // 3c. Slow lane: startup + dryRun ARE deducted from slow cap (if startup eats 61m > 60m slow cap, dryRun fails before spawn!)
      startupStepMs = 3_660_000;
      const beforeSlowCalls = dryCalls;
      const slowExhausted = await executeStageG6(makeCtx({ mutationLane: "slow" }));
      expect(slowExhausted.result.status).toBe("fail");
      expect(slowExhausted.result.reason).toContain("deadline");
      expect(dryCalls).toBe(beforeSlowCalls);

      // 4. Broad/nightly whole-scope cap = 60 min (3_600_000 ms, D19): an 80-minute broad run fails on the deadline, a 50-minute one passes
      startupStepMs = 0;
      critStepMs = 1_000;
      dryStepMs = 1_000;
      dryCount = 1;
      runStepMs = 3_000_000;
      const broadOk = await executeStageG6(
        makeCtx({
          stage: "nightly",
          branch: "main",
          broadAuditPolicy: { status: "deferred", until: "spec/superman-v0-broad-audit", reason: "deferred" },
        }),
      );
      expect(broadOk.result.status, broadOk.result.reason).toBe("pass");
      runStepMs = 4_800_000;
      const broadFail = await executeStageG6(
        makeCtx({
          stage: "nightly",
          branch: "main",
          broadAuditPolicy: { status: "deferred", until: "spec/superman-v0-broad-audit", reason: "deferred" },
        }),
      );
      expect(broadFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
      expect(broadFail.result.reason).toContain("exceeded aggregate mutation deadline");
    } finally {
      spy.mockRestore();
    }
  });

  test("Decision 67: G9 replay runnerEnv forwards trimmed non-empty ARCHGATE_BIN and SUPERMAN_DENO_BIN and omits blank values", async () => {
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

  test("G6 runs whole-scope proposed baseline refreshes (with 75m slow cap) and ratchetTightening even with zero src/ edits", async () => {
    const dir = makeDir();
    const srcA = "export function add(a: number, b: number): number {\n  return a + b;\n}\nexport const tail = 1;\n";
    writeFile(dir, "src/a.ts", srcA);
    writeFile(
      dir,
      "stryker.config.json",
      JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: ["StringLiteral"] } }),
    );
    let clockMs = Date.parse("2026-12-08T12:00:00.000Z");
    let dryCount = 200;
    let killed = true;
    let runStepMs = 4_000_000; // 66.7 min (>60m standard slow cap, <75m slow-refresh cap!)
    const mutatedCalls: string[][] = [];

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
                  status: killed ? "Killed" : "Survived",
                  ...(killed ? { killedBy: ["t1"] } : {}),
                  testsCompleted: 1,
                },
                {
                  id: "m2",
                  mutatorName: "BlockStatement",
                  replacement: "{}",
                  location: { start: { line: 1, column: 50 }, end: { line: 3, column: 2 } },
                  status: killed ? "Killed" : "Survived",
                  ...(killed ? { killedBy: ["t1"] } : {}),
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
          () => ({ stdout: `Instrumented 1 source file(s) with ${dryCount} mutant(s)\n` }),
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (c) => {
            clockMs += runStepMs;
            const sels = c.args[c.args.indexOf("--mutate") + 1].split(",");
            mutatedCalls.push(sels);
            writeReport(c.cwd ?? dir, sels);
            return { stdout: "" };
          },
        ],
      ],
      dir,
    );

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
          schema: "superman.bootstrap-quality/3",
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
          checker: "superman-cli",
          snapshotRunner: "superman-cli",
        }),
      )
      .digest("hex");

    const baseSha = "a".repeat(40);
    const candSha = "c".repeat(40);
    let baseRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: "1".repeat(64) });
    let candRatchet = JSON.stringify({
      jscpdPct: 0,
      mutationScore: 100,
      qualityInputsHash: actualHash,
      decision: "gate1-preparation.md#66",
    });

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
        if (path === "superman.ratchet.json") return sha === baseSha ? baseRatchet : candRatchet;
        if (path === "stryker.config.json") return strykerCfgText;
        return undefined;
      },
      readUnifiedDiff: async () => "",
      ...overrides,
    });

    // 1. Pure spec baseline refresh (0 src/ edits) over budget routes to g6-slow (deferred), NOT n/a!
    const routed = await executeStageG6(makeCtx());
    expect(routed.result).toMatchObject({ gate: "G6", status: "deferred", kind: "slow-lane-required" });

    // 2. Slow lane runs whole-scope refresh under 75m cap (66.7m passes!), checks exact score & instrumented count & startup phase!
    dryCount = 2;
    const slowRefresh = await executeStageG6(
      makeCtx({ mutationLane: "slow", mutationPolicy: { ...makeCtx().mutationPolicy, budget: 1 } }),
    );
    expect(slowRefresh.result.status, slowRefresh.result.reason).toBe("pass");
    expect(mutatedCalls).toContainEqual(["src/a.ts"]);
    expect(slowRefresh.quality).toMatchObject({
      floor: { from: 80, to: 100, decision: "gate1-preparation.md#66" },
    });

    // 3. Forged proposed.mutationScore (99 !== measured 100) fails policy-refusal!
    runStepMs = 1_000;
    candRatchet = JSON.stringify({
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

    // 4. Non-spec branch attempting baseline refresh is refused!
    candRatchet = JSON.stringify({
      jscpdPct: 0,
      mutationScore: 100,
      qualityInputsHash: actualHash,
      decision: "gate1-preparation.md#66",
    });
    const nonSpecRefresh = await executeStageG6(makeCtx({ branch: "ticket/demo-01" }));
    expect(nonSpecRefresh.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });

    // 5. Pure ratchet tightening (same matching hash, raised mutationScore 80 -> 90, 0 src/ edits) measures whole scope under 25m/75m refresh cap!
    baseRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: actualHash });
    candRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: actualHash });
    runStepMs = 4_000_000; // 66.7m passes under 75m slow-refresh cap for tightening too!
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

    runStepMs = 1_000;
    const tightOk = await executeStageG6(
      makeCtx({ branch: "ticket/demo-01", changedFiles: ["superman.ratchet.json"] }),
    );
    expect(tightOk.result.status, tightOk.result.reason).toBe("pass");
    expect(tightOk.quality).toMatchObject({ ratchetTightening: { mutationScore: 100 } });
    expect(tightOk.quality?.mutationBudget).toMatchObject({ targetMs: 120_000, deadlineMs: 1_500_000 });

    // 6. Ratchet tightening where measured (0) < proposed (90) fails policy-refusal!
    killed = false;
    const tightFail = await executeStageG6(
      makeCtx({ branch: "ticket/demo-01", changedFiles: ["superman.ratchet.json"] }),
    );
    expect(tightFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(tightFail.result.reason).toContain("below proposed");
  });

  test("G6 assertInstrumentedCount verifies measured.totalMutants + measured.excluded === dryRunMutants", async () => {
    const dir = makeDir();
    const srcA = 'export function tag(x: number): string {\n  return x > 0 ? "ok" : "no";\n}\n';
    writeFile(dir, "src/a.ts", srcA);
    writeFile(
      dir,
      "stryker.config.json",
      JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: ["StringLiteral"] } }),
    );
    let dryCount = 2; // 1 Killed + 1 Excluded = 2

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

    const ctx: StageMutationContext = {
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

    // 1. 1 measured + 1 excluded === 2 dryRun -> PASS!
    const ok = await executeStageG6(ctx);
    expect(ok.result.status, ok.result.reason).toBe("pass");

    // 2. Mismatch (2 instrumented !== 5 dryRun) -> FAIL incomplete-report!
    dryCount = 5;
    const mismatch = await executeStageG6(ctx);
    expect(mismatch.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(mismatch.result.reason).toContain("instrumented 2 mutant(s), not the 5");
  });

  test("B1: canonical qualityInputsHash matches main superman.ratchet.json byte-for-byte and refuses drift, malformed, deleted, symlink, or unmodeled inputs in G5 & G6", async () => {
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
    const tracked = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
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
    const repoSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const liveScanDir = makeDir("superman-live-scan-");
    writeFile(
      liveScanDir,
      "stryker.config.json",
      execFileSync("git", ["show", "HEAD:stryker.config.json"], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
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
          const sha = execFileSync("git", args, {
            cwd: repoRoot,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          }).trim();
          if (sha) return sha;
        } catch {}
      }
      return repoSha;
    };
    const resolveLiveBranch = (): string => {
      const declared = process.env.HEAD_REF?.trim();
      if (declared) return declared;
      try {
        const branch = execFileSync("git", ["branch", "--show-current"], {
          cwd: repoRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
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
            return execFileSync("git", ["show", `${sha}:${path}`], {
              cwd: repoRoot,
              encoding: "utf8",
              stdio: ["ignore", "pipe", "pipe"],
            });
          } catch {
            return undefined;
          }
        },
        readUnifiedDiff: async () => "",
      });
    };

    // 1. Live repository parity check: main's real superman.ratchet.json qualityInputsHash validates byte-for-byte!
    const readCandidateRatchet = (): string => {
      try {
        return execFileSync("git", ["show", `${repoSha}:superman.ratchet.json`], {
          cwd: repoRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch {
        return readFileSync(join(repoRoot, "superman.ratchet.json"), "utf8");
      }
    };
    const ratchetDiffersFromBase = (baseSha: string): boolean => {
      try {
        return (
          execFileSync("git", ["show", `${baseSha}:superman.ratchet.json`], {
            cwd: repoRoot,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          }).trim() !== readCandidateRatchet().trim()
        );
      } catch {
        return true;
      }
    };
    const liveBaseSha = resolveLiveBaseSha();
    const liveRatchetChanged = ratchetDiffersFromBase(liveBaseSha);
    const parityBaseSha = liveRatchetChanged ? repoSha : liveBaseSha;
    const liveOk = await runLiveRepoG6(undefined, undefined, parityBaseSha);
    expect(liveOk.result, JSON.stringify(liveOk.result)).toMatchObject({
      gate: "G6",
      status: "n/a",
      reason: "no changed product mutation scope",
    });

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

    const liveSpecKindRefresh = await runLiveRepoG6(
      mutateBaseRatchet(liveBaseSha),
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

    // Editing a single measurement input without Gate-1 refresh fails closed with qualityInputsHash mismatch!
    const liveDrift = await runLiveRepoG6(
      (p) => (p === ".jscpd.json" ? '{"minTokens":50,"minLines":5,"extra":1}\n' : undefined),
      undefined,
      parityBaseSha,
    );
    expect(liveDrift.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(liveDrift.result.reason).toContain("qualityInputsHash mismatch");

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

    const baseForEnv = execFileSync("git", ["rev-parse", "HEAD~1"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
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
            const sha = execFileSync("git", args, {
              cwd: repoRoot,
              encoding: "utf8",
              stdio: ["ignore", "pipe", "pipe"],
            }).trim();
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

    // 2. Malformed candidate, bad decision, out-of-range score, extra key, deletion, hash drift, symlink, and unmodeled includes all fail closed!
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

    // Malformed candidate JSON
    const badJson = await runG6(validBase, "{not-json");
    expect(badJson.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(badJson.result.reason).toContain("malformed candidate superman.ratchet.json");

    // Non-object root, unexpected key, out-of-range jscpdPct/mutationScore, bad hash, bad decision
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

    // Deleted superman.ratchet.json when base exists
    const deleted = await runG6(validBase, undefined);
    expect(deleted.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(deleted.result.reason).toContain("cannot be deleted");

    // Measurement-input drift without refresh (base hash != actual hash)
    const drifted = await runG6(
      JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: "9".repeat(64) }),
      JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: "9".repeat(64) }),
    );
    expect(drifted.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(drifted.result.reason).toContain("qualityInputsHash mismatch");

    // Proposed refresh with forged hash != actual hash
    const badProposedHash = await runG6(
      JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: "9".repeat(64) }),
      JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: "8".repeat(64), decision: "gate1#68" }),
    );
    expect(badProposedHash.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(badProposedHash.result.reason).toContain("qualityInputsHash");

    // Refresh missing decision citation
    const noDecision = await runG6(
      JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: "9".repeat(64) }),
      JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: baseHash }),
    );
    expect(noDecision.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(noDecision.result.reason).toContain("cite the decision");

    // Symlinked policy input & unlisted local extends / dynamic JS import / static unlisted JS import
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

  test("B2: changed-hunks tightening pre-counts combined scope, enforces namedFault before Killed/disposition, checks whole-scope criticals, passes concurrency & restores originals in dryRun", async () => {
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
          schema: "superman.bootstrap-quality/3",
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
          checker: "superman-cli",
          snapshotRunner: "superman-cli",
        }),
      )
      .digest("hex");

    let dryScopeCount = 1;
    let dryFullCount = 1;
    const dryWholeCount = 20;
    let tamperOnDryRun = false;
    let killByTest = "t-intended";
    let mutantStatus: "Killed" | "Survived" = "Killed";
    const dryArgsSeen: string[][] = [];

    const { host } = responderHost(
      [
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          (c) => {
            dryArgsSeen.push([...c.args]);
            if (tamperOnDryRun) writeFile(c.cwd ?? dir, "src/a.ts", "// left mutated\n");
            const mutate = c.args[c.args.indexOf("--mutate") + 1];
            const ranged = mutate.includes(":");
            const cnt = ranged ? dryScopeCount : mutate === "src/a.ts,src/b.ts" ? dryFullCount : dryWholeCount;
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
                    status: f === "src/a.ts" ? mutantStatus : "Killed",
                    ...(f === "src/a.ts" && mutantStatus === "Killed"
                      ? { killedBy: [killByTest], testsCompleted: 1 }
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
    let baseRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: actualHash });
    let candRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: actualHash });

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
        if (p === "superman.ratchet.json") return sha === baseSha ? baseRatchet : candRatchet;
        if (p === "stryker.config.json") return strykerCfg;
        return undefined;
      },
      readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
      ...overrides,
    });

    // 1. Combined count (scope 10 + full 35 = 45 > budget 40) routes to g6-slow BEFORE measurement!
    dryScopeCount = 10;
    dryFullCount = 35;
    const routedCombined = await executeStageG6(makeCtx());
    expect(routedCombined.result).toMatchObject({ gate: "G6", status: "deferred", kind: "slow-lane-required" });
    // Concurrency flag was forwarded to --dryRunOnly!
    expect(dryArgsSeen[0]).toContain("--concurrency");
    expect(dryArgsSeen[0]).toContain("3");

    // 2. Dry-run leaving source file mutated fails closed via checkOriginalsRestored!
    tamperOnDryRun = true;
    const tampered = await executeStageG6(makeCtx());
    expect(tampered.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(tampered.result.reason).toContain("did not restore src/a.ts");
    tamperOnDryRun = false;
    writeFile(dir, "src/a.ts", srcA);

    // 3. namedFault killed by WRONG test (intendedKill === false) STILL blocks as critical-survivor even though status === "Killed"!
    dryScopeCount = 1;
    dryFullCount = 2;
    killByTest = "t-wrong";
    const wrongKill = await executeStageG6(makeCtx());
    expect(wrongKill.result).toMatchObject({ gate: "G6", status: "fail", kind: "critical-survivor" });

    // 4. Whole-scope tightening with full dryCount mismatch fails assertInstrumentedCount!
    killByTest = "t-intended";
    dryFullCount = 9; // actual full mutants = 2 != 9
    const fullCountMismatch = await executeStageG6(makeCtx());
    expect(fullCountMismatch.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(fullCountMismatch.result.reason).toContain("instrumented 2 mutant(s), not the 9");

    // 5. Whole-scope proposed refresh rejects unresolved critical survivor / namedFault failure!
    baseRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: "9".repeat(64) });
    candRatchet = JSON.stringify({
      jscpdPct: 0,
      mutationScore: 50,
      qualityInputsHash: actualHash,
      decision: "gate1-preparation.md#68",
    });
    dryFullCount = 2;
    mutantStatus = "Survived";
    const wholeCritFail = await executeStageG6(
      makeCtx({ branch: "spec/demo-refresh", changedFiles: ["superman.ratchet.json"] }),
    );
    expect(wholeCritFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "critical-survivor" });
  });

  test("B3 & B4: scoped CI policy gates (G4 n/a, G9 unimplemented) fail closed AND G2 unified coverage rejects symlinked inventory directories", async () => {
    // B3: Scoped CI G4 n/a (e.g. main-to-main zero diff) and G9 unimplemented must return code=1 & verdict=fail!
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

    // G4 on push-to-main yields G4: n/a (code 1) -> CI scoped MUST fail (not partial-feedback/code 0)!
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

    // G9 on a real pull_request merge commit with unsupported runner returns status="fail", kind="unimplemented", code=1, verdict="fail"!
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

    // B4: G2 unified coverage rejects symlinked intermediate inventory directory & outside coverage-final.json!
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
    symlinkSync(outsideDir, join(receiptDir, "product"));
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

    // Also reject a regular directory whose coverage-final.json is a symlink pointing outside receiptDir!
    rmSync(join(receiptDir, "product"), { force: true });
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

  test("B5: hostRuntimeVersions and receipt verdict boundary matrix (assertVerdictAllowed / resolveVerdict)", () => {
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

    const baseReceipt = {
      kind: "gate.ci" as const,
      stage: "ci" as const,
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      testedMergeSha: "c".repeat(40),
      evaluatedSha: "c".repeat(40),
      startedAt: "2026-12-08T12:00:00.000Z",
      durationMs: 10,
    };
    // Auto-derived partial-feedback on scoped non-failing non-deferred results
    const scopedOk = createReceipt({
      ...baseReceipt,
      feedback: "scoped",
      results: [{ gate: "G6", status: "n/a", reason: "in budget" }],
    });
    expect(scopedOk.verdict).toBe("partial-feedback");

    // Auto-derived deferred when deferred result present with no failure
    const deferredOk = createReceipt({
      ...baseReceipt,
      results: [{ gate: "G6", status: "deferred", reason: "slow lane" }],
    });
    expect(deferredOk.verdict).toBe("deferred");

    // Auto-derived fail when inputIntegrity fails even if gate results pass
    const integrityFail = createReceipt({
      ...baseReceipt,
      results: [{ gate: "G1", status: "pass" }],
      inputIntegrity: { status: "fail", scope: "gate-inputs", reason: "dirty src/a.ts" },
    });
    expect(integrityFail.verdict).toBe("fail");

    // Invalid verdict rejections
    expect(() =>
      createReceipt({
        ...baseReceipt,
        verdict: "pass",
        results: [{ gate: "G1", status: "fail", reason: "boom" }],
      }),
    ).toThrow("cannot contain a failing result");
    expect(() =>
      createReceipt({
        ...baseReceipt,
        verdict: "pass",
        results: [{ gate: "G6", status: "deferred", reason: "slow" }],
      }),
    ).toThrow("cannot contain a deferred result");
    expect(() =>
      createReceipt({
        ...baseReceipt,
        verdict: "pass",
        results: [{ gate: "G6", status: "n/a", reason: "none" }],
      }),
    ).toThrow("no passing result cannot pass");
    expect(() =>
      createReceipt({
        ...baseReceipt,
        verdict: "deferred",
        results: [{ gate: "G1", status: "pass" }],
      }),
    ).toThrow("requires a deferred result");
    expect(() =>
      createReceipt({
        ...baseReceipt,
        verdict: "deferred",
        results: [
          { gate: "G1", status: "fail", reason: "boom" },
          { gate: "G6", status: "deferred", reason: "slow" },
        ],
      }),
    ).toThrow("requires a deferred result and no failure");
    expect(() =>
      createReceipt({
        ...baseReceipt,
        verdict: "partial-feedback",
        feedback: "full",
        results: [{ gate: "G1", status: "pass" }],
      }),
    ).toThrow("requires scoped feedback");
    expect(() =>
      createReceipt({
        ...baseReceipt,
        verdict: "partial-feedback",
        feedback: "scoped",
        results: [],
      }),
    ).toThrow("requires scoped feedback");
    expect(() =>
      createReceipt({
        ...baseReceipt,
        verdict: "partial-feedback",
        feedback: "scoped",
        results: [{ gate: "G1", status: "fail", reason: "boom" }],
      }),
    ).toThrow("requires scoped feedback");
    expect(() =>
      createReceipt({
        ...baseReceipt,
        verdict: "partial-feedback",
        feedback: "scoped",
        results: [{ gate: "G6", status: "deferred", reason: "slow" }],
      }),
    ).toThrow("requires scoped feedback");
  });

  test("B6: directGates JSON fallback/custom outputFile, stageQuality broadAudit/coverage error matrix, and buildRuntimeIdentity branches", async () => {
    // 1. directGates parseJsonObject multi-line NDJSON scan (hits cursor = start) & failing trailing fragment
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

    // 2. directGates withVitestJsonReporter preserves caller-supplied --outputFile without adding a second one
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
      ...DEFAULT_TYPECHECK,
    });
    expect(g2CustomOut).toMatchObject({ gate: "G2", status: "pass" });
    expect(seenVitestArgs[0]).toContain("--reporter=json");
    expect(seenVitestArgs[0].filter((a) => a.startsWith("--outputFile"))).toEqual(["--outputFile=/tmp/custom.json"]);

    // 3. stageQuality buildRuntimeIdentity with mocked Deno (regular file sha256, dir/missing catch, standalone true/false, omitted fields)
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

    // 4. stageQuality parseBroadAuditPolicy & parsePullRequestSelection & unified coverage receipt failure/mode matrix
    const repo = makeDir("superman-b6-cov-");
    writeFile(repo, "src/a.ts", "export const a = 1;\n");
    writeFile(repo, "test/a.test.ts", "export const ok = true;\n");
    writeFile(repo, ".superman/ci/helper.ts", "export const h = 1;\n");
    writeFile(repo, ".superman/deno-bootstrap/mod.ts", "export const m = 1;\n");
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
    const sha = "a".repeat(40);
    const tracked = [
      ".superman/ci/bootstrap.json",
      ".superman/ci/coverage.json",
      ".superman/ci/helper.ts",
      ".superman/ci/tool-assets.json",
      ".superman/deno-bootstrap/mod.ts",
      "src/a.ts",
      "test/a.test.ts",
    ];
    const makeStageHost = (bootstrapObj: Record<string, unknown>) =>
      responderHost(
        [
          [({ program, args }) => program === "git" && args[0] === "status", { stdout: "" }],
          [({ program, args }) => program === "git" && args[0] === "ls-tree", { stdout: `${tracked.join("\0")}\0` }],
          [
            ({ program, args }) => program === "git" && args[0] === "show",
            ({ args }) => {
              const p = args[1].split(":")[1];
              if (p === ".superman/ci/bootstrap.json") return { stdout: JSON.stringify(bootstrapObj) };
              return { stdout: readFileSync(join(repo, p), "utf8") };
            },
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
      ).host;

    for (const [label, badBroad, expected] of [
      ["non-object broadAudit", "deferred", "broadAudit must be an object"],
      ["bad broadAudit.status", { status: "active" }, "unsupported broadAudit.status"],
      ["missing broadAudit.until", { status: "deferred", until: "", reason: "why" }, "requires until and reason"],
      ["missing broadAudit.reason", { status: "deferred", until: "spec/x", reason: "" }, "requires until and reason"],
    ] as const) {
      writeFile(repo, ".superman/ci/bootstrap.json", JSON.stringify({ version: 1, broadAudit: badBroad }));
      const r = await evaluateFullStageQuality({
        root: repo,
        stage: "ci",
        baseSha: sha,
        evaluatedSha: sha,
        branch: "main",
        leg: "linux-x64",
        gate: "G2",
        host: makeStageHost({ version: 1, broadAudit: badBroad }),
        env: {},
        now: FIXED_NOW,
      });
      expect(r.code, label).toBe(1);
      expect(r.stderr, label).toContain(expected);
    }

    // Valid broadAudit + pullRequestSelection: "risk-affected" + concurrency: 0 (ignored) + unified coverage discovery & errors
    const validBoot = {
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
    writeFile(repo, ".superman/ci/bootstrap.json", JSON.stringify(validBoot));
    writeFile(repo, ".superman-ci/not-a-coverage-dir.txt", "ignore\n");
    const fullTotals = {
      lines: { total: 10, covered: 10, skipped: 0, pct: 100 },
      statements: { total: 10, covered: 10, skipped: 0, pct: 100 },
      branches: { total: 4, covered: 4, skipped: 0, pct: 100 },
      functions: { total: 2, covered: 2, skipped: 0, pct: 100 },
    };
    const writeUnified = (
      dirName: string,
      receiptObj: Record<string, unknown>,
      productFinalText = JSON.stringify({ "src/a.ts": {} }),
      mtimeSec?: number,
    ) => {
      writeFile(repo, `.superman-ci/${dirName}/product/coverage-final.json`, productFinalText);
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
      writeFile(repo, `.superman-ci/${dirName}/coverage-receipt.json`, JSON.stringify(receiptObj));
      if (mtimeSec !== undefined) {
        utimesSync(join(repo, `.superman-ci/${dirName}/coverage-receipt.json`), mtimeSec, mtimeSec);
      }
    };
    const runG2 = (stage: "ci" | "nightly" = "ci") =>
      evaluateFullStageQuality({
        root: repo,
        stage,
        baseSha: sha,
        evaluatedSha: sha,
        branch: "main",
        leg: "linux-x64",
        gate: "G2",
        host: makeStageHost(validBoot),
        env: {},
        now: FIXED_NOW,
      });

    // Two coverage-deno-* dirs with same mtime (exercises sort tie-break b.path.localeCompare(a.path)) and relative key
    const baseRec = {
      schema: "superman.coverage/1",
      evaluatedSha: sha,
      execution: "incremental",
      cachedFiles: 0,
      verdict: "pass",
      inventories: {
        product: { files: 1, total: fullTotals },
        node: { files: 1, total: fullTotals },
        deno: { files: 1, total: fullTotals },
      },
    };
    writeUnified("coverage-deno-a", { ...baseRec, verdict: "fail" }, JSON.stringify({ "src/a.ts": {} }), 1_700_000_000);
    writeUnified("coverage-deno-z", baseRec, JSON.stringify({ "src/a.ts": {} }), 1_700_000_000);
    const incPass = await runG2("ci");
    expect(incPass.results[0].status, incPass.stderr).toBe("pass");

    // Newer mtime wins (exercises b.mtimeMs - a.mtimeMs) + verdict !== pass
    writeUnified("coverage-deno-z", { ...baseRec, verdict: "fail" }, JSON.stringify({ "src/a.ts": {} }), 1_700_000_500);
    expect((await runG2("ci")).results[0].reason).toContain("verdict is fail");

    // Missing/negative cachedFiles
    writeUnified("coverage-deno-z", { ...baseRec, cachedFiles: -1 }, JSON.stringify({ "src/a.ts": {} }), 1_700_000_600);
    expect((await runG2("ci")).results[0].reason).toContain("missing cachedFiles");

    // Nightly with cachedFiles > 0 and with execution: "incremental"
    writeUnified(
      "coverage-deno-z",
      { ...baseRec, execution: "full", cachedFiles: 2 },
      JSON.stringify({ "src/a.ts": {} }),
      1_700_000_700,
    );
    expect((await runG2("nightly")).results[0].reason).toContain("nightly coverage must be uncached full");
    writeUnified(
      "coverage-deno-z",
      { ...baseRec, execution: "incremental", cachedFiles: 0 },
      JSON.stringify({ "src/a.ts": {} }),
      1_700_000_800,
    );
    expect((await runG2("nightly")).results[0].reason).toContain("nightly coverage must be uncached full");

    // Nightly valid uncached full passes
    writeUnified(
      "coverage-deno-z",
      { ...baseRec, execution: "full", cachedFiles: 0 },
      JSON.stringify({ "src/a.ts": {} }),
      1_700_000_900,
    );
    expect((await runG2("nightly")).results[0].status).toBe("pass");

    // Missing inventories object
    writeUnified(
      "coverage-deno-z",
      { ...baseRec, inventories: null },
      JSON.stringify({ "src/a.ts": {} }),
      1_700_001_000,
    );
    expect((await runG2("ci")).results[0].reason).toContain("missing inventories");

    // Missing inventory totals
    writeUnified(
      "coverage-deno-z",
      {
        ...baseRec,
        inventories: {
          node: { files: 1, total: fullTotals },
          product: { files: 1 },
          deno: { files: 1, total: fullTotals },
        },
      },
      JSON.stringify({ "src/a.ts": {} }),
      1_700_001_100,
    );
    expect((await runG2("ci")).results[0].reason).toContain("missing product totals");

    // Malformed coverage-final.json
    writeUnified("coverage-deno-z", baseRec, "{broken-json", 1_700_001_200);
    expect((await runG2("ci")).results[0].reason).toContain("malformed product/coverage-final.json");

    // Below 90% floor triggers evaluateCoverageReport failure
    const lowTotals = {
      lines: { total: 10, covered: 5, skipped: 0, pct: 50 },
      statements: { total: 10, covered: 5, skipped: 0, pct: 50 },
      branches: { total: 4, covered: 2, skipped: 0, pct: 50 },
      functions: { total: 2, covered: 1, skipped: 0, pct: 50 },
    };
    writeUnified(
      "coverage-deno-z",
      {
        ...baseRec,
        inventories: {
          node: { files: 1, total: fullTotals },
          product: { files: 1, total: lowTotals },
          deno: { files: 1, total: fullTotals },
        },
      },
      JSON.stringify({ "src/a.ts": {} }),
      1_700_001_300,
    );
    expect((await runG2("ci")).results[0].status).toBe("fail");

    // 5. gateRunner scoped CI without explicit options.env falls back to process.env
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

  test("B7: stageMutation policy-include edge cases, ratchet validation matrix, changed-hunks new files, and tightening failure/pass paths", async () => {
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
      opts?: { pullRequestSelection?: string; checker?: string; snapshotRunner?: string },
    ) =>
      sha256(
        JSON.stringify({
          schema: "superman.bootstrap-quality/3",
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
          checker: opts?.checker ?? "superman-cli",
          snapshotRunner: opts?.snapshotRunner ?? "superman-cli",
        }),
      );

    const baseHash = hashFor([["stryker.config.json", strykerCfg]]);
    const validBase = JSON.stringify({ jscpdPct: 2, mutationScore: 80, qualityInputsHash: baseHash });

    let dryCallNum = 0;
    let runCallNum = 0;
    let failDryOnCall = 0;
    let failRunOnCall = 0;
    let dryCounts: number[] = [1, 2];
    let secondRunScoreLow = false;
    let secondRunCriticalFail = false;

    const makeStrykerReport = (cwd: string, sels: string[], callIdx: number) => {
      const filesMap: Record<string, unknown> = {};
      for (const f of sels.map((sel) => sel.split(":")[0])) {
        if (f === "src/empty.ts") continue;
        const isSecondLow = callIdx === 2 && secondRunScoreLow && f === "src/a.ts";
        const isSecondCrit = callIdx === 2 && secondRunCriticalFail && f === "src/a.ts";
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
            dryCallNum += 1;
            if (dryCallNum === failDryOnCall) return { status: 1, stderr: "dry failed" };
            const sels = args[args.indexOf("--mutate") + 1].split(",");
            const cnt = dryCounts[Math.min(dryCallNum - 1, dryCounts.length - 1)];
            return { stdout: `Instrumented ${sels.length} source file(s) with ${cnt} mutant(s)\n` };
          },
        ],
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          (c) => {
            runCallNum += 1;
            if (runCallNum === failRunOnCall) return { status: 1, stderr: "run failed" };
            const sels = c.args[c.args.indexOf("--mutate") + 1].split(",");
            makeStrykerReport(c.cwd ?? dir, sels, runCallNum);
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

    // 1. validatePolicyInputIncludes: extends array, non-array references, references with/without dot, malformed JSON, require(), colon scheme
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

    // 2. Disk fallback for executable policy input (mode 100755) + bootstrap quality.ts/replay.ts on disk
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

    // 3. Invalid base ratchet, malformed M05 ratchet, first-init hash mismatch, and same-hash lowering (G6) / raising (G5)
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

    // G5 raising jscpdPct on same hash fails closed via inspectQualityRatchet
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

    // 4. First-baseline init (mode.base === undefined), empty whole-scope refusal, routeAndMeasureSelected run failure & count mismatch
    const initRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: baseHash });
    expect(
      (
        await executeStageG6(
          makeCtx({ base: undefined, cand: initRatchet }, { candidateFiles: ["stryker.config.json"] }),
        )
      ).result.reason,
    ).toContain("empty source scope");
    dryCallNum = 0;
    runCallNum = 0;
    dryCounts = [2];
    const initPass = await executeStageG6(makeCtx({ base: undefined, cand: initRatchet }));
    expect(initPass.result.status, initPass.result.reason).toBe("pass");
    expect(initPass.quality).not.toHaveProperty("floor");

    dryCallNum = 0;
    runCallNum = 0;
    failRunOnCall = 1;
    expect((await executeStageG6(makeCtx({ base: undefined, cand: initRatchet }))).result.status).toBe("fail");
    failRunOnCall = 0;

    dryCallNum = 0;
    runCallNum = 0;
    dryCounts = [9];
    expect((await executeStageG6(makeCtx({ base: undefined, cand: initRatchet }))).result.reason).toContain(
      "not the 9",
    );

    // 5. Changed-hunks new file + tightening failure paths (empty whole-scope, fullDry fail, measured fail, fullMeasured fail, crit fail, below floor, pass) + risk-affected empty tightening
    const tightRatchet = JSON.stringify({ jscpdPct: 2, mutationScore: 90, qualityInputsHash: baseHash });
    const resetCounters = () => {
      dryCallNum = 0;
      runCallNum = 0;
      failDryOnCall = 0;
      failRunOnCall = 0;
      secondRunScoreLow = false;
      secondRunCriticalFail = false;
      dryCounts = [1, 2];
    };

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

    // Empty whole-scope when pullRequestScope matches lib/x.ts but mutationPolicy.scope is src/**/*.ts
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

    // fullDry failure on 2nd dry-run call
    resetCounters();
    failDryOnCall = 2;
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

    // measured failure on 1st Stryker run
    resetCounters();
    failRunOnCall = 1;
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

    // fullMeasured failure on 2nd Stryker run
    resetCounters();
    failRunOnCall = 2;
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

    // fullMeasured below tightening floor (50 < 90)
    resetCounters();
    secondRunScoreLow = true;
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

    // fullMeasured non-namedFault critical survivor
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
    secondRunCriticalFail = true;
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

    // risk-affected mode with 0 changed src/ files and ratchet tightening runs whole-scope tightening
    const riskHash = hashFor([["stryker.config.json", strykerCfg]], { pullRequestSelection: "risk-affected" });
    const riskBase = JSON.stringify({ jscpdPct: 2, mutationScore: 80, qualityInputsHash: riskHash });
    const riskTight = JSON.stringify({ jscpdPct: 2, mutationScore: 90, qualityInputsHash: riskHash });
    resetCounters();
    dryCounts = [2];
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

    // risk-affected tightening with no product files at all: an empty whole scope cannot verify the raised
    // floor, so G6 refuses instead of degrading to the declared n/a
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

  test("Review B1–B4, producer alignments, and exec/directGates/gateRunner/stageQuality mutant hotspots", async () => {
    // 1. Hotspot #1 (src/exec.ts:85-87): hostRuntimeVersions with Deno={}, Deno=undefined, and non-string fields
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

    // 2. B1 + Hotspot #2 (directGates.ts: parseJsonObject + archgateViolationCount)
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
    // Multi-line fallback: banner with invalid \n{bad} before valid \n{...}
    const multiLine = await runG1With(
      'banner {junk\n{bad-json\n{"pass":true,"failed":0,"errors":0,"ruleErrors":0,"results":[]}\n',
    );
    expect(multiLine.status, multiLine.reason).toBe("pass");
    // Single-line wrapped JSON (no newline before `{`) proves clean.slice(first, last + 1)
    const singleLineWrapped = await runG1With(
      'banner {"pass":true,"failed":0,"errors":0,"ruleErrors":0,"results":[]} trailing',
    );
    expect(singleLineWrapped.status, singleLineWrapped.reason).toBe("pass");
    // Non-object JSON ([1,2]), no braces, bad-only JSON -> incomplete-report
    expect((await runG1With("[1, 2, 3]\n")).kind).toBe("incomplete-report");
    expect((await runG1With("plain output without braces\n")).kind).toBe("incomplete-report");
    expect((await runG1With("header {not-json}\n{still-bad}\n")).kind).toBe("incomplete-report");
    // Individual failed / errors / ruleErrors violations and missing/negative fields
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

    // 3. Hotspot #3 (directGates.ts:700): space-separated ["--outputFile", "existing.json"]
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
      ...DEFAULT_TYPECHECK,
      testArgv: ["pnpm", "exec", "vitest", "run", "--outputFile", "existing.json"],
    });
    expect(g2Space.status, g2Space.reason).toBe("pass");
    expect(g2Calls[0]?.args.filter((a) => a === "--outputFile")).toHaveLength(1);
    expect(g2Calls[0]?.args).toContain("--reporter=json");

    // 4. B4 + Hotspot #4 (gateRunner.ts:578 & 689): real runStageGate spec/* stale disposition + pre-pr ignores BASE_SHA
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
    // (a) Unrelated spec/* PR passes G4 despite pre-existing stale assumption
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
    // Scoped pre-pr quality gate (G12 n/a) records stage="scoped" & feedback="partial" (kills scopedCi mutants!)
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
    // Unscoped CI run (gate omitted) records feedback="full", stage="ci" (kills options.stage === "ci" || Boolean(options.gate)!)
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
    // (b) spec/* PR touching .superman/ci/mutation-dispositions.json fails G4 on the stale assumption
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
    // Hotspot #4 (gateRunner.ts:689): pre-pr ignores BASE_SHA env (uses origin/main, not BASE_SHA)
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
    // Fails because origin/main -> HEAD touched stale disposition (NOT "cannot resolve base 000...")
    expect(prePrBaseIgnore.code).toBe(1);
    expect(prePrBaseIgnore.stderr).not.toContain("cannot resolve base");
    expect(prePrBaseIgnore.stderr).toContain("disp-stale-1");
    expect(unrelatedHead).toMatch(/^[a-f0-9]{40}$/u);

    // 5. Producer Alignments #1, #2, #3 (stageQuality.ts: buildExecutionIdentity) + B2 (hashIfRegularFile)
    const buildExecId = (stageQualityMod as Record<string, unknown>).buildExecutionIdentity as
      | typeof stageQualityMod.buildExecutionIdentity
      | undefined;
    const buildRuntimeId = (stageQualityMod as Record<string, unknown>).buildRuntimeIdentity as
      | typeof stageQualityMod.buildRuntimeIdentity
      | undefined;
    expect(typeof buildExecId).toBe("function");
    expect(typeof buildRuntimeId).toBe("function");
    if (!buildExecId || !buildRuntimeId) return;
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
    // Non-positive / unsafe / non-numeric runId fallbacks
    expect(buildExecId("ci", sha40, "linux-x64", {}).runId).toBe("local");
    expect(buildExecId("ci", sha40, "linux-x64", { GITHUB_RUN_ID: "a9" }).runId).toBe("a9");
    expect(buildExecId("ci", sha40, "linux-x64", { GITHUB_RUN_ID: "99999999999999999999" }).runId).toBe(
      "99999999999999999999",
    );
    // Platform normalization darwin -> macos AND linux -> linux (kills mutants on both macOS and Linux CI!)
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
    // B2: hashIfRegularFile on missing path, directory, and regular file via buildRuntimeIdentity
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

    // 6. B3 + Producer Alignment #4 + Hotspots #5 & #6 (stageQuality.ts)
    const sqRepo = makeDir("superman-sq-hot-");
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
    // Hotspot #5 + #6 (merge-base diff + concurrency=2 + pullRequestSelection=changed-hunks + pullRequestScope)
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
    // merge-base blank stdout and failure both fall back to baseSha
    mergeBaseMode = "blank";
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
    mergeBaseMode = "fail";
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
    // Kill stageQuality.ts:410 (concurrency <= 0 & non-integer ignored -> falls back to 3 instead of throwing)
    // and stageQuality.ts:358 (parsePullRequestSelection: "risk-affected" vs invalid "bogus" -> "changed-files" in hash)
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
        // Matching hash with selection="risk-affected" + measured 8% <= base 10% -> passes
        expect(selG5.code, selG5.stderr).toBe(0);
      } else {
        // Matching hash with bogus->changed-files, NOT in changedFiles, candPct (5) !== baselinePct (10), measured 8% -> forged proposedPct!
        expect(selG5.code).toBe(1);
        expect(selG5.stderr).toContain("forged proposed jscpdPct");
      }
    }
    writeFile(sqRepo, ".superman/ci/bootstrap.json", JSON.stringify(sqBootstrap));
    rmSync(join(sqRepo, "superman.ratchet.json"), { force: true });
    // Hotspot #6 (stageQuality.ts:1237): r.status === undefined in computeVerdict fails closed!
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

    // B3 + Producer Alignment #4 + Hotspot #6 coverage discovery & validation matrix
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
    // Regular file named coverage-deno-file + empty dir coverage-deno-empty + dir named coverage-receipt.json -> all skipped cleanly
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
    // Missing inventory key (inventories: {}) kills invObj?.total -> invObj.total!
    writeFile(
      sqRepo,
      ".superman-ci/coverage-deno-z/coverage-receipt.json",
      JSON.stringify({ ...baseUnified, inventories: {} }),
    );
    expect((await runSqG2()).results[0].reason).toContain("missing product totals");
    // Missing product/ dir
    writeFile(sqRepo, ".superman-ci/coverage-deno-z/coverage-receipt.json", JSON.stringify(baseUnified));
    expect((await runSqG2()).results[0].reason).toContain("inventory directory product is missing");
    // Missing product/coverage-final.json
    mkdirSync(join(sqRepo, ".superman-ci/coverage-deno-z/product"), { recursive: true });
    expect((await runSqG2()).results[0].reason).toContain("missing or unsafe product/coverage-final.json");
    // Valid product/coverage-final.json with UNSORTED keys (kills .sort() removal!) without total -> passes without coverage.total
    const finalJson = JSON.stringify({ "src/b.ts": {}, "src/a.ts": {} });
    writeFile(sqRepo, ".superman-ci/coverage-deno-z/product/coverage-final.json", finalJson);
    utimesSync(join(sqRepo, ".superman-ci/coverage-deno-z/coverage-receipt.json"), 1_700_000_000, 1_700_000_000);
    const noTotalPass = await runSqG2();
    expect(noTotalPass.code, noTotalPass.stderr).toBe(0);
    expect(noTotalPass.coverage).toBeDefined();
    expect(Object.hasOwn(noTotalPass.coverage ?? {}, "total")).toBe(false);
    // coverage-deno-a NEWER mtime than coverage-deno-z -> picks coverage-deno-a AND emits total, reusedFiles, structured inventories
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
    // B3: cachedFiles rejects null, "", false, [] and execution rejects "bogus"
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

  test("Review B5–B6 and stageMutation policy/ratchet/budget/phase mutant hotspots", async () => {
    const dir = makeDir("superman-sm-hot-");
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
      },
    ) =>
      sha256(
        JSON.stringify({
          schema: "superman.bootstrap-quality/3",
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
          checker: opts?.checker ?? "superman-cli",
          snapshotRunner: opts?.snapshotRunner ?? "superman-cli",
        }),
      );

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

    // 1. B5: nightly validates superman.ratchet.json + computeCanonicalQualityInputsHash (even when broadAudit is deferred)
    //        AND runMeasuredLane enforces assertInstrumentedCount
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
    const okHost = makeStrykerHost({ dryCount: 1 });
    const nightlyValid = await executeStageG6(
      makeNightlyCtx(okHost.host, { base: nightlyRatchet, cand: nightlyRatchet }),
    );
    expect(nightlyValid.result.status, nightlyValid.result.reason).toBe("pass");
    expect(nightlyValid.broadAudit).toMatchObject({ status: "deferred", qualityInputsHash: nightlyHash });
    // Nightly drifted ratchet -> fail
    const drifted = JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: "f".repeat(64) });
    expect((await executeStageG6(makeNightlyCtx(okHost.host, { base: drifted, cand: drifted }))).result.kind).toBe(
      "policy-refusal",
    );
    // Nightly malformed ratchet -> fail
    expect(
      (await executeStageG6(makeNightlyCtx(okHost.host, { base: nightlyRatchet, cand: "{bad" }))).result.kind,
    ).toBe("policy-refusal");
    // Nightly deleted ratchet -> fail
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
    // Nightly deferred broadAudit with NO ratchet but missing policy input -> fails closed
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
    // B5: runMeasuredLane enforces assertInstrumentedCount on nightly/broad AND same-SHA, skips on range-narrowed PR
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

    // 2. B6: diskCand gated on candidateFiles.includes("superman.ratchet.json")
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
    rmSync(join(dir, "superman.ratchet.json"));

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

    // 4. Hotspots #7, #8, #9: validatePolicyInputIncludes, maybeBootstrap/.ignore/hasDeclaredPolicyInputs, parseRatchetBlob boundaries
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
    const dummyRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: "a".repeat(64) });
    // Hotspot #7: validatePolicyInputIncludes rejections & acceptances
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
    // Allowed node:fs + listed relative ref + listed tsconfig reference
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
    // Changing .ignore content causes hash mismatch (proves .ignore is hashed!)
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

    // Hotspot #8: maybeBootstrap from allTracked (no disk files) + hasDeclaredPolicyInputs === false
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

    // Hotspot #9: parseRatchetBlob boundaries ({ version: 1 } without profiles, jscpdPct -1/0/100/101, mutationScore -1/0/100/101, deleting empty-profiles)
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
    // Valid boundary jscpdPct=100, mutationScore=0 on matching base/cand passes
    const boundRatchet = JSON.stringify({ jscpdPct: 100, mutationScore: 0, qualityInputsHash: minHash });
    expect(
      (
        await runRatchetPolicy(
          { baseRatchet: boundRatchet, candRatchet: boundRatchet, "stryker.config.json": strykerCfg },
          { policyInputs: ["stryker.config.json"] },
        )
      ).result.status,
    ).toBe("pass");
    // Deleting empty-profiles base ratchet fails closed
    const emptyProfiles = JSON.stringify({ version: 1, profiles: {} });
    expect(
      (
        await runRatchetPolicy(
          { baseRatchet: emptyProfiles, candRatchet: undefined, "stryker.config.json": strykerCfg },
          { policyInputs: ["stryker.config.json"], candidateFiles: ["src/a.ts", "stryker.config.json"] },
        )
      ).result.reason,
    ).toContain("cannot be deleted");

    // 5. Hotspot #10 (stageMutation.ts:524-529): normal-lane whole-scope refresh 1_000_000 ms passes (< 25m cap), 1_600_000 ms fails (> 25m cap)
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

    // 6. Hotspot #11 (stageMutation.ts:933, 1440, 1495-1497, 1581, 2011):
    //    - Missing file on disk in runDryRunCount
    //    - recordStartupOnce duplicate guard on changed-hunks + 0 changed files + tightening
    //    - Exact phases.controls / startup / dryRun / wallMs on normal-lane pass and normal-lane deferral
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

    // Exact pre-phases accounting (controls=100, startup=200, dryRun=300) on normal-lane pass & deferral + recordStartupOnce guard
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
      const ticks = [
        1000, // critBegan
        1100, // critEnd -> controls = 100
        1100, // startupBegan
        1300, // recordStartupOnce #1 -> startup = 200 (recordStartupOnce #2 must NOT add more!)
        1500, // dryBegan
        1800, // dryEnd -> dryRun = 300
        1800, // budget created
        1800, // evaluateFaultControls
        1800, // candBegan
        2200, // candEnd -> candidateRun = 400
        2200, // finalize
      ];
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

  test("Stryker 4a+4b: 100% mutant kill coverage for stageMutation", async () => {
    const dir = makeDir("superman-sm-100-");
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
          schema: "superman.bootstrap-quality/3",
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
          checker: "superman-cli",
          snapshotRunner: "superman-cli",
        }),
      );
    const inspectFn = (stageMutationMod as Record<string, unknown>).inspectQualityRatchet as
      | typeof stageMutationMod.inspectQualityRatchet
      | undefined;
    expect(typeof inspectFn).toBe("function");
    if (!inspectFn) return;
    const minHash = makeHash([blobId("stryker.config.json", strykerCfg)]);
    const inspectBase = (
      gate: "G5" | "G6",
      blobs: Record<string, string | undefined>,
      overrides: Partial<Parameters<typeof stageMutationMod.inspectQualityRatchet>[1]> = {},
    ) =>
      inspectFn(gate, {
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

    // 1. 4a Regexes (138, 139, 140) & parseRatchetBlob (329, 334, 339, 342, 344, 364, 367)
    // Malformed JSON asserts "malformed JSON" (kills catch {})
    const badJsonR = await inspectBase("G6", { cand: "{bad" });
    expect(badJsonR.ok).toBe(false);
    if (!badJsonR.ok) expect(badJsonR.result.reason).toContain("malformed JSON");
    // { profiles: {} } without version hits readQualityRecord ("version", NOT "unexpected key")
    const profOnly = await inspectBase("G6", { cand: JSON.stringify({ profiles: {} }) });
    expect(profOnly.ok).toBe(false);
    if (!profOnly.ok) expect(profOnly.result.reason).toContain("version");
    // Invalid hashes (140, 345), bad keys (334), bad jscpdPct/mutationScore (339, 342), non-object root (316), & decisions (138)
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
    // SPEC_BRANCH anchors (139): "x/spec/demo" and "spec/demo_bad" rejected for init
    const validInit = JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: minHash });
    for (const badBranch of ["x/spec/demo", "spec/demo_bad"]) {
      const res = await inspectBase(
        "G6",
        { cand: validInit, "stryker.config.json": strykerCfg },
        { branch: badBranch },
      );
      expect(res.ok, badBranch).toBe(false);
    }
    // M05 product profile WITH and WITHOUT jscpdPct (kills 339, 342, 344!)
    const m05Files = { "src/a.ts": sha256(srcA) };
    const m05Base = (withJscpd: boolean) =>
      JSON.stringify({
        version: 1,
        profiles: {
          product: {
            profile: "product",
            engine: "stryker",
            scope: "src/**/*.ts",
            lane: "corpus",
            qualityInputsHash: minHash,
            sourceDigest: computeSourceDigest(m05Files),
            files: m05Files,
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
    const m05With = await inspectBase("G5", {
      base: m05Base(true),
      cand: m05Base(true),
      "stryker.config.json": strykerCfg,
    });
    expect(m05With.ok).toBe(true);
    if (m05With.ok) {
      expect(m05With.ratchet.candidateHasJscpdPct).toBe(true);
      expect(m05With.ratchet.candidateRatchet?.jscpdPct).toBe(5);
    }
    const m05Without = await inspectBase("G5", {
      base: m05Base(false),
      cand: m05Base(false),
      "stryker.config.json": strykerCfg,
    });
    expect(m05Without.ok).toBe(true);
    if (m05Without.ok) {
      expect(m05Without.ratchet.candidateHasJscpdPct).toBe(false);
      expect(m05Without.ratchet.candidateRatchet?.jscpdPct).toBe(0);
    }
    // Positive disk fallback (406): superman.ratchet.json in candidateFiles + on disk, readGitBlob=undefined
    writeFile(dir, "superman.ratchet.json", validInit);
    const diskOk = await inspectBase("G6", { base: validInit, cand: undefined, "stryker.config.json": strykerCfg });
    expect(diskOk.ok).toBe(true);
    rmSync(join(dir, "superman.ratchet.json"));
    // Base ok + cand empty-profiles MUST fail closed (never drop a recorded product baseline!)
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
    // Base missing + cand empty-profiles MUST fail closed (never accept empty profiles on initialization!)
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
    // Base ok (with jscpdPct) + cand M05 product profile dropping jscpdPct: G5 fails closed, G6 isolated
    const dropJscpdG5 = await inspectBase("G5", {
      base: validInit,
      cand: m05Base(false),
      "stryker.config.json": strykerCfg,
    });
    expect(dropJscpdG5.ok).toBe(false);
    if (!dropJscpdG5.ok) {
      expect(dropJscpdG5.result).toMatchObject({ gate: "G5", status: "fail", kind: "policy-refusal" });
      expect(dropJscpdG5.result.reason).toContain("removes recorded jscpdPct baseline");
    }
    const dropJscpdG6 = await inspectBase("G6", {
      base: validInit,
      cand: m05Base(false),
      "stryker.config.json": strykerCfg,
    });
    expect(dropJscpdG6.ok).toBe(true);
    // Base empty-profiles + cand empty-profiles stays valid (uninitialized M05 file unchanged)
    const bothEmp = await inspectBase("G6", {
      base: JSON.stringify({ version: 1, profiles: {} }),
      cand: JSON.stringify({ version: 1, profiles: {} }),
      "stryker.config.json": strykerCfg,
    });
    expect(bothEmp.ok).toBe(true);
    if (bothEmp.ok) expect(bothEmp.ratchet).toEqual({ tightening: false });
    // G5 vs G6 monotonicity isolation (469, 476)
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

    // 2. 4a validatePolicyInputIncludes & JS_STATIC_IMPORT_RE / JS_DYNAMIC_POLICY_RE (152, 154, 196, 202, 204, 205, 208, 216)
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
    // Allowed: non-json .json.txt, non-js .npmrc & .ts.txt containing readFile, comment fooimport, spaced import( "node:fs" ), only-one bootstrap file, and superman.ratchet.json filtered from policyInputs
    const okSafeJs = 'const ximport = "ok";\n// fooimport "./nope.ts"\nconst fs = import( "node:fs" );\n';
    const okSafeHash = makeHash([
      blobId(".npmrc", 'readFile("x")\n'),
      blobId("foo.json.txt", "not json\n"),
      blobId("foo.ts.txt", 'readFile("x")\n'),
      blobId("stryker.config.json", strykerCfg),
      blobId("vitest.config.ts", okSafeJs),
    ]);
    const okSafeRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: okSafeHash });
    // Single bootstrap file only (quality.ts alone, then replay.ts alone -> hasBootstrapChecker=false!) + superman.ratchet.json in policyInputs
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
    // Same with hasDeclaredPolicyInputs: true + superman.ratchet.json in policyInputs (kills line 270 filter!)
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

    // Policy include edge cases killing 152, 154, 208, 211, 215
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
      "references empty string (208)",
    );
    await expectUnmodeled(
      {
        "tsconfig.json": JSON.stringify({ references: [{ path: "/tsconfig.base.json" }] }),
        "tsconfig.base.json": "{}",
      },
      ["stryker.config.json", "tsconfig.json", "tsconfig.base.json"],
      "reference leading slash even when basename listed (211)",
    );
    await expectUnmodeled(
      { "vitest.config.mts": 'readFile("x");\n' },
      ["stryker.config.json", "vitest.config.mts"],
      ".mts matched as JS policy input (215)",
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

    // 3. 4b Helper to build Stryker reports cleanly
    const writeRep = (
      cwd: string,
      selectors: string[],
      filesMap: Record<string, Record<string, unknown>[]>,
      testName = "ok",
    ) => {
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
    };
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

    // 4b: 1273 (existing.excluded + added.excluded)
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
          writeRep(call.cwd ?? dir, sels, { [f]: [mkKilled(1), mkIgnored(2)] });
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

    // 4b: 1448, 1613, 2012 (slow lane phases: controls=120, startup=250, dryRun=300 — no double-count!)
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
          writeRep(call.cwd ?? dir, sels, { "src/a.ts": Array.from({ length: 50 }, (_, i) => mkKilled(i + 1)) });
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

    // 4b: 1627-1628 (valid vs reopened disposition), 1631/1671/1705 (exact recorded shape & broadened=false), 1662-1663 (killed namedFault unintended killer), 1670/1896/1904 (21 blocking + critical non-overlapping survivor), 1682/1698 (sorted files), 1863 (startup > 0)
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
            writeRep(call.cwd ?? dir, sels, opts.filesMap, "intended-case");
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
    // Valid disposition resolves Survived mutant on added line 2 -> passes; reopened disposition -> fails!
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

    // Killed namedFault by WRONG test ("t2", not "intended-case") blocks in changed-hunks (1662, 1663)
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
    const nfKilledWrong = await runChangedHunksWith({
      filesMap: { "src/a.ts": [mkKilled(1, 2, ["t2"])] },
      dryCount: 1,
      campaign: nfCampaign,
    });
    expect(nfKilledWrong.result).toMatchObject({ status: "fail", kind: "critical-survivor" });

    // Critical survivor on non-overlapping line 2 (diff on line 4) + 20 non-critical overlapping survivors -> slice(0, 20) + kind="critical-survivor" (1670, 1896, 1904)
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
    // Single non-overlapping critical survivor alone (kills mutant.critical !== undefined -> false)
    const critAlone = await runChangedHunksWith({
      filesMap: { "src/a.ts": [mkSurvived(1, 2)] },
      dryCount: 1,
      campaign: critOnlyCampaign,
    });
    expect(critAlone.result).toMatchObject({ status: "fail", kind: "critical-survivor" });
    // Single non-critical overlapping survivor alone (kills m.critical || m.namedFault -> true)
    const nonCritAlone = await runChangedHunksWith({
      filesMap: { "src/a.ts": [mkSurvived(1, 4)] },
      dryCount: 1,
      diffLine: 4,
    });
    expect(nonCritAlone.result).toMatchObject({ status: "fail", kind: "mutation-survivor" });

    // 4b: Whole-scope verification: 1648 (killed namedFault wrong killer), 1650 (killed critical passes), 1713/1719/1744 (unsorted + omitted 0-mutant file + broadened=true), 1766 (21 critical failures sliced to 20), 1811 (startup > 0), 1844 (score === floor passes)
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
            writeRep(call.cwd ?? dir, sels, opts.filesMap, "intended-case");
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
    // Proposed refresh with unsorted files, omitted src/z.ts (0 mutants), killed critical mutant, startup=250, broadened=true!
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
    // Whole-scope killed namedFault by wrong killer fails (1648)
    const wholeNfFail = await runWholeWith({
      filesMap: { "src/a.ts": [mkKilled(1, 2, ["t2"])] },
      dryCount: 1,
      campaign: nfCampaign,
      mode: "proposed",
    });
    expect(wholeNfFail.result).toMatchObject({ status: "fail", kind: "critical-survivor" });
    // Whole-scope 21 critical failures sliced to 20 (1766)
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
    // Exact score === floor === 100 tightening passes (1844)
    const tightExact0 = await runWholeWith({
      filesMap: { "src/a.ts": [mkKilled(1, 2)] },
      dryCount: 1,
      mode: "tightening",
    });
    expect(tightExact0.result.status, tightExact0.result.reason).toBe("pass");
    expect(tightExact0.result.evidence).toMatchObject({
      scope: { mode: "full", reason: "ratchet tightening measures the whole declared mutation scope" },
    });
    rmSync(join(dir, ".superman/ci/critical-campaign.json"), { force: true });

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
            writeRep(call.cwd ?? dir, sels, { "src/a.ts": Array.from({ length: n }, (_, i) => mkKilled(i + 1, 2)) });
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

    // 4b: 1949, 1956, 1977, 1981-1983 (runMeasuredLane broad vs normal + omitted files + mixed whole/range selectors)
    const omitHost = responderHost([
      [
        ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
        { stdout: "Instrumented 2 source file(s) with 1 mutant(s)\n" },
      ],
      [
        ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
        (call) => {
          const sels = call.args[call.args.indexOf("--mutate") + 1].split(",");
          writeRep(call.cwd ?? dir, sels, { "src/a.ts": [mkKilled(1, 2)] });
          return { stdout: "ok\n" };
        },
      ],
    ]);
    // Nightly broad with pullRequestSelection="changed-hunks", changedFiles=[], omitted src/b.ts -> PASSES (kills 1949 & 1977 false!)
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
    // Normal risk-affected with omitted src/b.ts -> FAILS (kills 1977 true!)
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
    // Nightly broad with EMPTY src/ scope + tightened ratchet MUST fail closed (never n/a!)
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
    // Without a narrowing proof the risk-affected lane measures whole files, so a dry-run count of 1 against
    // 2 measured mutants fails closed even when the base snapshot is compared (ticket 13 AC 3)
    const mixedRangeHost = responderHost([
      [
        ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
        { stdout: "Instrumented 2 source file(s) with 1 mutant(s)\n" },
      ],
      [
        ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
        (call) => {
          const sels = call.args[call.args.indexOf("--mutate") + 1].split(",");
          writeRep(call.cwd ?? dir, sels, { "src/a.ts": [mkKilled(1, 2)], "src/b.ts": [mkKilled(2, 2)] });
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

    // 4b: 1688 allFiles sorted when newFile ("src/a.ts") sorts before existingFile ("src/z.ts")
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
          writeRep(call.cwd ?? dir, sels, { "src/a.ts": [mkKilled(1, 2)], "src/z.ts": [mkKilled(2, 2)] });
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

    // CI g6-slow #1 (L1944 recordStartupOnce in runMeasuredLane) & #2 (L1604 !prep.budget in runDryRunAndRoute)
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
          writeRep(call.cwd ?? dir, sels, { "src/a.ts": Array.from({ length: 50 }, (_, i) => mkKilled(i + 1)) });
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
    // The risk-affected lane reads no diff since ticket 13 (whole files without a narrowing proof): startup is 0
    expect(measuredSlowRes.quality?.phases).toMatchObject({ startup: 0, dryRun: 300 });

    // Broad lane on spec/* with proposed baseline MUST verify forged score (never skip proposed verification!)
    const broadPropHost = responderHost([
      [
        ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
        { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" },
      ],
      [
        ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
        (call) => {
          const sels = call.args[call.args.indexOf("--mutate") + 1].split(",");
          writeRep(call.cwd ?? dir, sels, { "src/a.ts": [mkKilled(1, 2)] });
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

  test("Blocker #1 & Bug #2: sanitizes CI/Git env vars for child Vitest/Stryker/critical cases and runs pre-pr G2 in repo root", async () => {
    const sanitizeEnv = (execMod as Record<string, unknown>).sanitizeChildToolEnv as
      | ((env: Record<string, string | undefined>) => Record<string, string | undefined>)
      | undefined;
    expect(typeof sanitizeEnv).toBe("function");
    if (!sanitizeEnv) return;

    const dirtyEnv: Record<string, string | undefined> = {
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
    const declaredEnv = [
      "MY_GITHUB_SAFE",
      "KEEP_GIT_VAL",
      "X_GH_SAFE",
      "X_SUPERMAN_APP_SAFE",
      "X_RUNNER_SAFE",
      "X_SUPERMAN_SAFE",
    ];

    const assertSanitized = (env: Record<string, string | undefined> | undefined, label: string) => {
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
    };

    // 1. Direct sanitizeChildToolEnv unit check
    assertSanitized(sanitizeEnv(dirtyEnv), "sanitizeChildToolEnv");

    // 2. G2 Vitest child receives sanitized env
    const root = makeDir("superman-env-san-");
    writeFile(root, "src/a.ts", "export function add(a: number, b: number): number {\n  return a + b;\n}\n");
    writeFile(root, "test/a.test.ts", "export const ok = true;\n");
    writeFile(
      root,
      "stryker.config.json",
      JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: ["StringLiteral"] } }),
    );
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
      env: dirtyEnv,
      declaredEnv,
      now: FIXED_NOW,
      tools: { tsrs: "7.1.0", deno: "2.9.8", vitest: "5.0.5" },
      g11Delegations: [],
      gateDeclarations: [],
      ruleDeclarations: [],
      sourceFiles: ["src/a.ts"],
      testFiles: ["test/a.test.ts"],
      ...DEFAULT_TYPECHECK,
    });
    expect(g2Res.status, g2Res.reason).toBe("pass");
    assertSanitized(g2VitestEnv, "G2 vitest");

    // 3. G6 Stryker --dryRunOnly AND measured run receive sanitized env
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
      env: dirtyEnv,
      declaredEnv,
      now: FIXED_NOW,
      readGitBlob: async () => undefined,
      readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
    });
    expect(g6Res.result.status, g6Res.result.reason).toBe("pass");
    assertSanitized(dryRunEnv, "G6 stryker dryRun");
    assertSanitized(measuredEnv, "G6 stryker measured");

    // 4. executeFreshCriticalCases receives sanitized env + SUPERMAN_CRITICAL_CASE_CHILD=1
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
      env: dirtyEnv,
      declaredEnv,
    });
    expect(critRes.ok).toBe(true);
    assertSanitized(critEnv, "G6 critical case");
    expect(critEnv?.SUPERMAN_CRITICAL_CASE_CHILD).toBe("1");

    // 5. Bug #2: local pre-pr --gate G2 runs Vitest in repo root (with .git), not .git-less ownedSnap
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
            const out = execFileSync("git", args, {
              cwd: prePrRepo,
              encoding: "utf8",
              stdio: ["ignore", "pipe", "pipe"],
            });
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
      env: dirtyEnv,
      now: FIXED_NOW,
    });
    expect(prePrG2.code, prePrG2.stderr).toBe(0);
    expect(prePrVitestCwd).toBe(prePrRepo);
  });

  test("Fail-closed parity regressions: empty-profiles candidate bypass, broadAudit forged proposed/tightening, and risk-affected whole-scope tightening", async () => {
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
            schema: "superman.bootstrap-quality/3",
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
            checker: "superman-cli",
            snapshotRunner: "superman-cli",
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

    // 1. Empty-profiles candidate bypass fails closed end-to-end in executeStageG6 without running Stryker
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
    const recordedBase = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: riskHash });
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
    expect(strykerSpawned).toBe(false);

    // 2. Broad lane + spec/* proposed baseline with EMPTY source scope fails closed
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

    // 3. Broad lane (broadAudit: true) + tightened ratchet (80 -> 95) rejects forged score (50 < 95) and passes exact boundary (100 >= 100)
    let bStatus: "Killed" | "Survived" = "Survived";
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
          if (sels.includes("src/b.ts")) files["src/b.ts"] = { source: srcB, mutants: [mkMutant("m2", bStatus)] };
          writeReport(call.cwd ?? dir, sels, files);
          return { stdout: "ok\n" };
        },
      ],
    ]);
    const tight95 = JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: riskHash });
    const tight100 = JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: riskHash });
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

    // 4. Normal risk-affected lane with tightened ratchet (80 -> 95) broadens to whole scope even when superman.ratchet.json is omitted from changedFiles, catching 50% < 95%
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

    // 5. Normal risk-affected tightening passes exact boundary (100 === 100) even with an omitted 0-mutant file (src/empty.ts)
    bStatus = "Killed";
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

describe("ticket 48 — G6 cutover parity (worker TMPDIR, headroom, nightly single-corpus, zero-mutant critical, replay cap)", () => {
  test("Fix 1: injects strykerWorkerTmpEnv preload + stryker-workers root into Stryker dryRun/measure/replay, isolates worker TMPDIR safely, and cleans up in finally", async () => {
    const dir = makeDir("superman-t48-worker-tmp-");
    const srcA = "export function inc(x: number): number {\n  const y = x + 1;\n  return y;\n}\n";
    writeFile(dir, "src/a.ts", srcA);
    writeFile(
      dir,
      "stryker.config.json",
      JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: ["StringLiteral"] } }),
    );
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
        // 1. Valid worker id isolates TMPDIR/TEMP/TMP into worker-2 and sets SUPERMAN_STRYKER_WORKER_ISOLATED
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

        // 2. Nested child with SUPERMAN_STRYKER_WORKER_ISOLATED already matching worker does NOT clobber explicit TMPDIR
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

        // 3. Invalid worker id (path traversal) is rejected and does NOT touch TMPDIR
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

    // Failure path also cleans up per-run temp dir in finally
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

  test("Fix 2: raises slow-refresh headroom to 270m/300m, keeps the broad lane at its 60m corpus cap, and excludes executeFreshCriticalCases from Stryker deadlines", async () => {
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
          critical: critCases,
          checker: "superman-cli",
          snapshotRunner: "superman-cli",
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
    let critStepMs = 0;
    let runStepMs = 0;
    const { host } = responderHost(
      [
        [
          ({ args }) => args.includes("vitest"),
          () => {
            clockMs += critStepMs;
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
            clockMs += runStepMs;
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

    // 1. Slow-refresh 250m (15_000_000 ms > old 135m/150m caps) + 15m critical cases (900_000 ms) PASSES, recording controls=900_000!
    critStepMs = 900_000;
    runStepMs = 15_000_000;
    const slowRefresh250mWith15mCriticals = await executeStageG6(makeSlowRefreshCtx());
    expect(slowRefresh250mWith15mCriticals.result.status, slowRefresh250mWith15mCriticals.result.reason).toBe("pass");
    expect(slowRefresh250mWith15mCriticals.quality?.phases).toMatchObject({
      controls: 900_000,
      candidateRun: 15_000_000,
    });
    expect(slowRefresh250mWith15mCriticals.quality?.wallMs).toBe(15_000_000);

    // 2. Slow-refresh 272m (> 270m = 16_200_000) fails aggregate deadline; 301m (> 300m = 18_000_000) fails job cap!
    critStepMs = 0;
    runStepMs = 16_320_000;
    const slowRefresh272mExceedsAggregateDeadline = await executeStageG6(makeSlowRefreshCtx());
    expect(slowRefresh272mExceedsAggregateDeadline.result).toMatchObject({
      gate: "G6",
      status: "fail",
      kind: "incomplete-report",
    });
    expect(slowRefresh272mExceedsAggregateDeadline.result.reason).toContain("aggregate mutation deadline");
    expect(slowRefresh272mExceedsAggregateDeadline.result.reason).toContain("16200000 ms");

    runStepMs = 18_060_000;
    const slowRefresh301mExceedsJobCap = await executeStageG6(makeSlowRefreshCtx());
    expect(slowRefresh301mExceedsJobCap.result).toMatchObject({
      gate: "G6",
      status: "fail",
      kind: "incomplete-report",
    });
    expect(slowRefresh301mExceedsJobCap.result.reason).toContain("exceeded job cap");
    expect(slowRefresh301mExceedsJobCap.result.reason).toContain("18000000 ms");

    // 3. Standard slow lane (60m cap) with 65m spent in executeFreshCriticalCases STILL PASSES with full 60m Stryker headroom!
    critStepMs = 3_900_000; // 65 min > 60 min standard slow cap!
    runStepMs = 3_000_000; // 50 min < 60 min standard slow cap!
    const slowCritExcluded = await executeStageG6(
      makeSlowRefreshCtx({
        branch: "ticket/demo-48",
        changedFiles: ["src/a.ts"],
        readGitBlob: async (_sha, path) => (path === "stryker.config.json" ? strykerCfg : undefined),
      }),
    );
    expect(slowCritExcluded.result.status, slowCritExcluded.result.reason).toBe("pass");
    expect(slowCritExcluded.quality?.phases).toMatchObject({ controls: 3_900_000, candidateRun: 3_000_000 });

    // 4. Nightly broad lane (D19, 60m cap): 50m run + 15m criticals PASSES; 65m fails deadline (3600000); 151m fails job cap (9000000)!
    const makeNightlyCtx = (): StageMutationContext =>
      makeSlowRefreshCtx({
        stage: "nightly",
        branch: "main",
        mutationLane: undefined,
        broadAuditPolicy: { status: "deferred", until: "spec/superman-v0-broad-audit", reason: "deferred" },
        readGitBlob: async (_sha, path) => (path === "stryker.config.json" ? strykerCfg : undefined),
      });
    critStepMs = 900_000;
    runStepMs = 3_000_000;
    const broad50m = await executeStageG6(makeNightlyCtx());
    expect(broad50m.result.status, broad50m.result.reason).toBe("pass");
    expect(broad50m.quality?.phases).toMatchObject({ controls: 900_000, candidateRun: 3_000_000 });

    critStepMs = 0;
    runStepMs = 3_900_000;
    const broad65m = await executeStageG6(makeNightlyCtx());
    expect(broad65m.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(broad65m.result.reason).toContain("3600000 ms");

    runStepMs = 9_060_000;
    const broad151m = await executeStageG6(makeNightlyCtx());
    expect(broad151m.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(broad151m.result.reason).toContain("9000000 ms");
  });

  test("Fix 3: nightly deferred/first-audit runs single whole-corpus HEAD measurement (never HEAD^1), enforces approved ratchet floor, criticals, and broad floor", async () => {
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
    let secondStatus: "Killed" | "Survived" = "Killed";
    let dryRuns = 0;
    const measuredSelectors: string[][] = [];
    const { host } = responderHost(
      [
        [
          ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
          (c) => {
            dryRuns += 1;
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
                    status: secondStatus,
                    ...(secondStatus === "Killed" ? { killedBy: ["t1"] } : {}),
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

    let baseSnapCalls = 0;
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
          baseSnapCalls += 1;
          return dir;
        },
        ...overrides,
      };
    };

    // 1. Nightly deferred with HEAD^1 !== HEAD + new file in HEAD: 0 materializeBaseSnapshot calls, 1 dryRun, 1 Stryker run covering BOTH files!
    const pass100 = await executeStageG6(makeNightly(80));
    expect(pass100.result.status, pass100.result.reason).toBe("pass");
    expect(baseSnapCalls).toBe(0);
    expect(dryRuns).toBe(1);
    expect(measuredSelectors).toEqual([["src/a.ts", "src/added.ts"]]);

    // 2. Score 50 < approved ratchet 80 (unchanged ratchet between HEAD^1 and HEAD) MUST fail closed!
    secondStatus = "Survived";
    measuredSelectors.length = 0;
    const belowFloor = await executeStageG6(makeNightly(80));
    expect(belowFloor.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(belowFloor.result.reason).toContain("is below approved 80");
    expect(baseSnapCalls).toBe(0);
    expect(measuredSelectors).toEqual([["src/a.ts", "src/added.ts"]]);

    // 3. Exact boundary: score 50 === approved ratchet 50 PASSES (kills < vs <=)!
    const exactFloor = await executeStageG6(makeNightly(50));
    expect(exactFloor.result.status, exactFloor.result.reason).toBe("pass");
    expect(baseSnapCalls).toBe(0);

    // 4. Unresolved mandatory critical mutant on nightly deferred MUST fail closed even if score >= floor!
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
    rmSync(join(dir, ".superman/ci/critical-campaign.json"));

    // 5. Nightly with empty src/ scope: fails closed when approved ratchet exists, declared n/a when no ratchet!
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
    expect(emptyNoRatchet.result).toMatchObject({ gate: "G6", status: "n/a", reason: "empty scope" });

    // 6. Nightly first-audit (`broadAudit: true`) ALSO runs single HEAD corpus (0 baseSnapCalls)!
    secondStatus = "Killed";
    measuredSelectors.length = 0;
    const firstAudit = await executeStageG6(makeNightly(80, { broadAudit: true, broadAuditPolicy: undefined }));
    expect(firstAudit.result.status, firstAudit.result.reason).toBe("pass");
    expect(baseSnapCalls).toBe(0);
    expect(measuredSelectors).toEqual([["src/a.ts", "src/added.ts"]]);

    // 7. Nightly deferred with tightened ratchet records ratchetTightening & checks proposed floor!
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
    expect(baseSnapCalls).toBe(0);

    // 7b. Nightly deferred enforces baseBroadProfile (checkBroadFloor) and records reporting phase!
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
    secondStatus = "Survived";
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

    secondStatus = "Killed";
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
    expect(baseSnapCalls).toBe(0);

    // 7c. Nightly deferred without tightening does NOT emit quality.ratchetTightening
    expect(pass100.quality?.ratchetTightening).toBeUndefined();

    // 7d. CI broadAudit with pullRequestSelection="changed-hunks" and changedFiles=[] still runs broad lane (not changed-hunks n/a)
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

    // 8. PR risk-affected STILL calls materializeBaseSnapshot for base vs candidate comparison, and fails closed if base snapshot misses a source file!
    baseSnapCalls = 0;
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
    expect(baseSnapCalls).toBe(1);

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

  test("Fix 4: executeStageG6 fails closed as policy-refusal when a critical campaign file produces zero mutants (omitted from Stryker report)", async () => {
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
                // src/crit.ts omitted (0 mutants)!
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

  test("Ticket 38 producer alignment: authentic runtimeIdentity disk/permission/nodeHost probes, executionIdentity os/arch/runnerEnvironment, and canonical tool-name inventory", async () => {
    const dir = makeDir("superman-t38-align-");
    const outsideDir = makeDir("superman-t38-out-");
    writeFile(outsideDir, "secret.json", JSON.stringify({ launchFlags: ["--no-prompt"] }));

    // The approved base takes no options and has no probeNodeToolHost export. The aliases keep
    // G9's base compile to missing modules rather than arity/property errors, and the guard below
    // keeps the base replay's failure a completed assertion (test/config.test.ts precedent).
    type BuildRuntimeIdentityFn = (options?: {
      scanRoot?: string;
      nodeHost?: { version: string; nodeDenoGlobal: string };
    }) => Record<string, unknown>;
    type ProbeNodeToolHostFn = (
      cwd: string,
      env: Record<string, string | undefined>,
      host?: unknown,
    ) => Promise<unknown>;
    const buildRuntimeIdentity = stageQualityMod.buildRuntimeIdentity as unknown as BuildRuntimeIdentityFn;
    const probeNodeToolHost = (stageQualityMod as unknown as { probeNodeToolHost?: ProbeNodeToolHostFn })
      .probeNodeToolHost;

    // 1. buildExecutionIdentity emits os, arch, and optional runnerEnvironment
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

    // 2. buildRuntimeIdentity: channel stable vs prerelease, allowAll true vs false, scanRoot disk digests + launchFlags + symlink escape + malformed JSON
    const g = globalThis as unknown as { Deno?: unknown };
    const prevDeno = g.Deno;
    try {
      g.Deno = {
        version: { deno: "2.9.8" },
        permissions: { querySync: () => ({ state: "granted" }) },
      };
      // Non-existent scanRoot returns no digests/launchFlags, but allowAll=true is recorded
      const absentScan = buildRuntimeIdentity({ scanRoot: join(dir, "does-not-exist") });
      expect(absentScan.allowAll).toBe(true);
      expect(absentScan.digests).toBeUndefined();
      expect(absentScan.launchFlags).toBeUndefined();

      // Custom runtime-config path in tool-assets.json + symlink escape + invalid digest entries + valid digest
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
      const rich = buildRuntimeIdentity({
        scanRoot: dir,
        nodeHost: { version: "v26.0.0", nodeDenoGlobal: "undefined" },
      });
      expect(rich.channel).toBe("prerelease");
      for (const stableVer of ["2.9.8", "12.34.56"]) {
        g.Deno = { version: { deno: stableVer } };
        expect(buildRuntimeIdentity().channel, stableVer).toBe("stable");
      }
      for (const nonStable of ["v2.9.8", "a.b.c", "2.9.8-beta.1"]) {
        g.Deno = { version: { deno: nonStable } };
        expect(buildRuntimeIdentity().channel, nonStable).toBe("prerelease");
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

      // Invalid/malformed runtime-config.json or empty/non-string launchFlags omits launchFlags
      for (const badCfg of [
        "{bad json",
        "[]",
        JSON.stringify({ launchFlags: [] }),
        JSON.stringify({ launchFlags: ["--no-prompt", ""] }),
      ]) {
        writeFile(dir, "custom/rt.json", badCfg);
        expect(buildRuntimeIdentity({ scanRoot: dir }).launchFlags).toBeUndefined();
      }
      // Malformed tool-assets.json falls back cleanly to default .superman/deno-bootstrap/runtime-config.json
      writeFile(dir, ".superman/ci/tool-assets.json", "{invalid");
      writeFile(dir, ".superman/deno-bootstrap/runtime-config.json", JSON.stringify({ launchFlags: ["--no-prompt"] }));
      const fallbackCfg = buildRuntimeIdentity({ scanRoot: dir });
      expect(fallbackCfg.digests).toBeUndefined();
      expect(fallbackCfg.launchFlags).toEqual(["--no-prompt"]);

      // 3. probeNodeToolHost: no host, no Deno, custom SUPERMAN_NODE_BIN, error/non-zero/empty stdout, real Node, Deno shim
      // On the approved base the export does not exist: assert it (G9's base red) and return
      // instead of letting the call throw a TypeError the replay cannot classify.
      expect(typeof probeNodeToolHost).toBe("function");
      if (typeof probeNodeToolHost !== "function") return;
      expect(await probeNodeToolHost(dir, {}, undefined)).toBeUndefined();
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
      expect(await probeNodeToolHost(dir, { SUPERMAN_NODE_BIN: "/opt/node/bin/node" }, customNodeHost)).toEqual({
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
      expect(await probeNodeToolHost(dir, {}, shimHost)).toEqual({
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
        expect(await probeNodeToolHost(dir, {}, h)).toBeUndefined();
      }

      // 4. evaluateFullStageQuality: pnpm probe (success & fail), node_modules installed package lookup (valid, dir, malformed, custom unmapped tool, shim nodeHost does NOT populate tools.node), and gateRunner scoped CI G8 nodeHost probing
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
      // Gate-observed biome ("2.6.4") wins over node_modules ("9.9.9"); pnpm & vitest populated; dir/malformed/unmapped omitted strictly (no undefined values).
      expect(okStage.tools).toStrictEqual({
        biome: "2.6.4",
        node: "v26.0.0",
        pnpm: "12.16.1",
        vitest: "5.0.5",
      });

      // Policy gate not in GATE_TOOL_NAME (G4 even if toolVersion set) does not pollute tools with undefined key.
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

      // Mapped gate returning no toolVersion (G10 failing before --version, e.g. missing biome.json) does not assign undefined to tools.biome,
      // and when bootstrap.json omits `pnpm` from `tools`, pnpm --version is NOT probed even if the host has pnpm.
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

      // Deno shim nodeHost ("object") does NOT populate tools.node, and failing pnpm omits tools.pnpm strictly.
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

      // pnpm spawn error & ENOBUFS omit tools.pnpm strictly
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

      // Non-Deno host skips probeNodeToolHost
      delete g.Deno;
      expect(await probeNodeToolHost(dir, {}, shimHost)).toBeUndefined();
    } finally {
      if (prevDeno === undefined) delete g.Deno;
      else g.Deno = prevDeno;
    }
  });
});

describe("ticket 60 — pre-pr owned snapshot TMPDIR and Stryker SUPERMAN_REPO_ROOT", () => {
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

describe("ticket 65 - throughput knobs are outside the measurement identity", () => {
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
