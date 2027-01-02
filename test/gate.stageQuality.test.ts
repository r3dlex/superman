import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { run as cliRun } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";
import { canonicalProfileHash, type ExecutionProfile } from "../src/gates/executionProfiles.ts";
import { runStageGate } from "../src/gates/gateRunner.ts";
import { computeSourceDigest } from "../src/gates/qualityRecord.ts";
import { evaluateFullStageQuality } from "../src/gates/stageQuality.ts";
import { configTemplate } from "../src/templates/config.ts";
import { type Call, nodeHost, type Reply, type Row, responderHost } from "./support/execHost.ts";

const fsFault = vi.hoisted(() => ({ mode: "" as "" | "write" | "close", suffix: "" }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    appendFileSync: (
      path: Parameters<typeof actual.appendFileSync>[0],
      data: Parameters<typeof actual.appendFileSync>[1],
      options?: Parameters<typeof actual.appendFileSync>[2],
    ) => {
      const target = String(path);
      const size = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
      if (target.endsWith(fsFault.suffix) && size > 0) {
        if (fsFault.mode === "write") throw new Error("EIO: simulated destination write failure");
        if (fsFault.mode === "close") {
          actual.appendFileSync(path, data, options);
          throw new Error("EIO: simulated destination close failure");
        }
      }
      return actual.appendFileSync(path, data, options);
    },
  };
});

vi.setConfig({ testTimeout: 3_660_000, hookTimeout: 3_660_000 });

const directories: string[] = [];
const FIXED_NOW = () => new Date("2026-12-07T12:00:00.000Z");
const NIGHTLY_STAGE = "nightly" as const;
const KNIP_DISABLED_NA_REASON = "knip is disabled in superman.config.json; the repository has no npm dependency graph";

afterAll(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function computeDailyNightlyQualityInputsHash(cwd: string, tools: Record<string, string>): string {
  const bootstrapFixed = [
    ".superman/ci/bootstrap.json",
    "pnpm-lock.yaml",
    ".jscpd.json",
    "stryker.config.json",
    "biome.json",
    "knip.json",
  ].filter((p) => existsSync(join(cwd, p)));
  return computeCanonicalTestHash(
    Object.fromEntries(bootstrapFixed.map((p) => [p, readFileSync(join(cwd, p), "utf8")])),
    tools,
    4,
  );
}

function isBinary(program: string, name: string, envVar?: string): boolean {
  const override = envVar ? process.env[envVar] : undefined;
  return (
    program === name ||
    program.endsWith(`/${name}`) ||
    (override !== undefined && override !== "" && program === override)
  );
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

function fixtureExecutionProfile(): ExecutionProfile {
  const base: Omit<ExecutionProfile, "profileHash"> = {
    id: "linux-x64-precision5570",
    platform: "linux-x64",
    runnerGroup: "default",
    runsOn: ["self-hosted", "Linux", "X64", "r3dlex-org"],
    trustProfile: "linux-x64",
    available: true,
    environmentKind: "existing-native",
    jobs: ["ci"],
    os: "linux",
    arch: "x64",
    runnerGroupId: 1,
    approvedRunners: [{ id: 200, name: "r3dlex-linux-x64-1" }],
    nativeInventory: { recordedAt: "2026-12-12T12:00:00Z", host: "fixture-host", runnerVersion: "2.334.0" },
    access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
  };
  return { ...base, profileHash: canonicalProfileHash(base) };
}

function writeStrykerReport(cwd: string, selectors: string[], files: string[], opts?: { survived?: boolean }): void {
  const filesMap: Record<string, unknown> = {};
  let id = 1;
  for (const file of files) {
    const source = readFileSync(join(cwd, file), "utf8");
    filesMap[file] = {
      language: "typescript",
      source,
      mutants: [
        {
          id: `m${id++}`,
          mutatorName: "ArithmeticOperator",
          replacement: "a - b",
          location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
          status: opts?.survived ? "Survived" : "Killed",
          ...(opts?.survived ? {} : { killedBy: ["t1"] }),
          testsCompleted: 1,
        },
      ],
    };
  }
  const out = join(cwd, ".superman-ci", "mutation.json");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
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
      testFiles: { "test/feature.test.ts": { tests: [{ id: "t1", name: "adds numbers" }] } },
      files: filesMap,
    }),
  );
}

function makeFixtureRepo(options?: {
  biomeErrors?: number;
  trivyHighVuln?: boolean;
  missingTrivy?: boolean;
  hasTrivyignore?: boolean;
  candidateToolAsset?: boolean;
  candidateDarwinAsset?: boolean;
  zeroTests?: boolean;
  undeclaredDelegation?: boolean;
  omitDeclarations?: boolean;
  divergentStages?: boolean;
  dirtyTreeAfter?: boolean;
  slowLaneRequired?: boolean;
  dailyNightlySkip?: boolean;
  includeCoveragePolicy?: boolean;
  coverageFloorFail?: boolean;
  strykerDryRunOmitCount?: boolean;
  strykerSurvived?: boolean;
  includeExecutionProfiles?: boolean;
  censusCatFileResponse?: Reply | ((call: Call) => Reply);
  knipDisabled?: boolean;
}) {
  const cwd = mkdtempSync(join(tmpdir(), "superman-stage-q-"));
  directories.push(cwd);
  git(cwd, "init", "-b", "main");

  const config = JSON.parse(
    configTemplate({
      repoKind: "ts",
      repo: "r3dlex/demo",
      approver: "alice",
      appId: 12345,
      appSlug: "demo-bot",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  const gates = config.gates as Record<string, unknown>;
  gates.comments = { enabled: false };
  gates.test = ["vitest", "run"];
  gates.typecheck = ["tsrs", "--noEmit"];
  if (options?.knipDisabled) gates.knip = { enabled: false };
  writeFile(cwd, "superman.config.json", `${JSON.stringify(config, null, 2)}\n`);
  writeFile(
    cwd,
    "package.json",
    JSON.stringify({
      name: "demo",
      private: true,
      devDependencies: {
        "@biomejs/biome": "2.4.10",
        jscpd: "5.4.3",
        knip: "6.4.0",
        vitest: "5.0.5",
        "@stryker-mutator/core": "10.1.1",
        typescript: "5.9.3",
      },
    }),
  );
  writeFile(
    cwd,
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
  writeFile(cwd, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  writeFile(cwd, ".jscpd.json", JSON.stringify({ minTokens: 50, minLines: 5 }));
  if (!options?.knipDisabled) writeFile(cwd, "knip.json", JSON.stringify({ entry: ["src/feature.ts"] }));
  writeFile(
    cwd,
    "stryker.config.json",
    JSON.stringify({
      testRunner: "vitest",
      incremental: false,
      mutator: { excludedMutations: ["StringLiteral"] },
    }),
  );
  writeFile(
    cwd,
    ".superman/ci/tool-assets.json",
    JSON.stringify({
      deno: {
        version: "2.9.8",
        "linux-x64": {
          url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
          sha256: "a".repeat(64),
          binarySha256: "b".repeat(64),
          status: options?.candidateToolAsset ? "candidate" : "accepted",
          approval: "gate1-preparation.md#64",
        },
        "darwin-arm64": {
          url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-aarch64-apple-darwin.zip",
          sha256: "c".repeat(64),
          binarySha256: "d".repeat(64),
          status: options?.candidateDarwinAsset ? "candidate" : "accepted",
          approval: "gate1-preparation.md#64",
        },
      },
    }),
  );
  if (options?.includeExecutionProfiles) {
    writeFile(
      cwd,
      ".superman/ci/execution-profiles.json",
      `${JSON.stringify({ version: 1, profiles: [fixtureExecutionProfile()] }, null, 2)}\n`,
    );
  }
  if (options?.includeCoveragePolicy) {
    writeFile(
      cwd,
      ".superman/ci/coverage.json",
      JSON.stringify({
        version: 1,
        target: 100,
        minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
        inventories: { product: ["src/**/*.ts"] },
        exclude: ["**/*.test.ts", "test/**", ".superman/**", "superman.config.json"],
      }),
    );
  }
  const fullGates = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11", "G12"];
  const bootstrapObj = {
    version: 1,
    tools: {
      archgate: "0.28.4",
      biome: "2.4.10",
      trivy: "0.69.3",
      jscpd: "5.4.3",
      knip: "6.4.0",
      vitest: "5.0.5",
      stryker: "10.1.1",
      typescript: "5.9.3",
    },
    policyInputs: [".jscpd.json", "biome.json", "stryker.config.json", ...(options?.knipDisabled ? [] : ["knip.json"])],
    stages: {
      "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G10"] },
      "pre-pr": { feedback: "full", scope: "full", gates: fullGates },
      ci: {
        feedback: "full",
        scope: "full",
        gates: options?.divergentStages ? fullGates.slice(0, 5) : fullGates,
      },
      nightly: { feedback: "full", scope: "full", gates: fullGates },
    },
    declarations: options?.omitDeclarations
      ? {}
      : {
          G4: { nightly: { status: "n/a", reason: "post-merge run on main" } },
          ...(options?.dailyNightlySkip
            ? { G5: { nightly: { status: "n/a", reason: "nightly fixture without baseline" } } }
            : {}),
          G6: {
            "pre-pr": {
              status: "n/a",
              reason: "no risk-affected product mutation scope; critical cases executed fresh",
            },
            ci: { status: "n/a", reason: "no risk-affected product mutation scope; critical cases executed fresh" },
            nightly: { status: "n/a", reason: "daily-skip: weekly broad audit not yet due" },
          },
          G7: {
            "pre-pr": { status: "n/a", reason: "skills catalog not activated" },
            ci: { status: "n/a", reason: "skills catalog not activated" },
            nightly: { status: "n/a", reason: "skills catalog not activated" },
          },
          G8: { nightly: { status: "n/a", reason: "post-merge run on main" } },
          G9: { nightly: { status: "n/a", reason: "post-merge run on main" } },
          G12: {
            "pre-pr": { status: "unarmed", reason: "G12 wiki-check activates in ticket 28" },
            ci: { status: "unarmed", reason: "G12 wiki-check activates in ticket 28" },
            nightly: { status: "unarmed", reason: "G12 wiki-check activates in ticket 28" },
          },
        },
    delegations: options?.undeclaredDelegation
      ? {}
      : {
          G11: {
            ci: {
              "darwin-arm64": { delegatedTo: "linux-x64", reason: "G11 Trivy runs on canonical linux-x64 leg" },
              "macos-arm64": { delegatedTo: "linux-x64", reason: "G11 Trivy runs on canonical linux-x64 leg" },
            },
            nightly: {
              "darwin-arm64": { delegatedTo: "linux-x64", reason: "G11 Trivy runs on canonical linux-x64 nightly leg" },
              "macos-arm64": { delegatedTo: "linux-x64", reason: "G11 Trivy runs on canonical linux-x64 nightly leg" },
            },
          },
        },
    quality: {
      duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
      mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], budget: options?.slowLaneRequired ? 1 : 300, critical: [] },
    },
  };
  if (options?.knipDisabled) {
    const declared = bootstrapObj.declarations as Record<string, Record<string, { status: string; reason: string }>>;
    for (const gate of ["G3", "G4", "G5", "G8", "G9"]) declared[gate] ??= {};
    if (!options.omitDeclarations) {
      declared.G3 = {
        "pre-pr": { status: "n/a", reason: KNIP_DISABLED_NA_REASON },
        ci: { status: "n/a", reason: KNIP_DISABLED_NA_REASON },
        nightly: { status: "n/a", reason: KNIP_DISABLED_NA_REASON },
      };
    }
    for (const gate of ["G4", "G8", "G9"]) {
      for (const stage of ["pre-pr", "ci"]) {
        declared[gate][stage] = { status: "n/a", reason: `fixture runs ${stage} on main without a pull request` };
      }
    }
    for (const stage of ["pre-pr", "ci"]) {
      declared.G5[stage] = { status: "n/a", reason: "fixture declares no duplication baseline" };
    }
  }
  writeFile(cwd, ".superman/ci/bootstrap.json", JSON.stringify(bootstrapObj));

  const realInputsHash = computeDailyNightlyQualityInputsHash(cwd, bootstrapObj.tools);
  if (options?.dailyNightlySkip) {
    writeFile(
      cwd,
      ".superman/ci/broad-audit-state.json",
      JSON.stringify({
        version: 1,
        activatedAt: "2026-12-01T00:00:00.000Z",
        lastAccepted: {
          sha: "1".repeat(40),
          completedAt: "2026-12-05T00:00:00.000Z",
          qualityInputsHash: realInputsHash,
        },
      }),
    );
  }
  if (options?.hasTrivyignore) {
    writeFile(cwd, "nested/.trivyignore", "CVE-2026-0001\n");
  }
  writeFile(cwd, "src/feature.ts", "export function add(a: number, b: number): number {\n  return a + b;\n}\n");
  writeFile(cwd, "test/feature.test.ts", "export const ok = true;\n");
  writeFile(cwd, ".scratch/demo/spec.md", "# Spec\n");
  writeFile(
    cwd,
    ".scratch/demo/issues/01-feature.md",
    "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
  );
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", "base");
  const baseSha = git(cwd, "rev-parse", "HEAD");
  git(cwd, "update-ref", "refs/remotes/origin/main", baseSha);

  const trivyReport = {
    CreatedAt: "2026-12-07T12:00:00.000Z",
    Results: options?.trivyHighVuln
      ? [
          {
            Target: "pnpm-lock.yaml",
            Vulnerabilities: [{ VulnerabilityID: "CVE-2026-9999", Severity: "HIGH", PkgName: "bad-pkg" }],
          },
        ]
      : [],
  };

  let statusCalls = 0;
  const rows: Row[] = [
    ...(options?.censusCatFileResponse
      ? ([
          [
            ({ program, args }: Call) =>
              program === "git" && args[0] === "cat-file" && args.some((a) => a.startsWith("--batch-check")),
            options.censusCatFileResponse,
          ],
        ] as Row[])
      : []),
    [
      ({ program, args }) => program === "git" && args[0] === "status",
      () => {
        statusCalls += 1;
        if (options?.dirtyTreeAfter && statusCalls > 1) return { stdout: " M src/feature.ts\0" };
        return { stdout: "" };
      },
    ],
    [
      ({ program }) => program === "git",
      ({ args }) => {
        try {
          const out = execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
          return { status: 0, stdout: out, stderr: "" };
        } catch (err) {
          const e = err as { status?: number; stderr?: string };
          return { status: e.status ?? 1, stdout: "", stderr: String(e.stderr ?? "") };
        }
      },
    ],
    [
      ({ program, args }) =>
        (isBinary(program, "archgate", "ARCHGATE_BIN") || args.includes("archgate")) && args.includes("--version"),
      { stdout: "0.28.4\n" },
    ],
    [
      ({ program, args }) =>
        (isBinary(program, "archgate", "ARCHGATE_BIN") || args.includes("archgate")) && args.includes("check"),
      () =>
        options?.hasTrivyignore
          ? {
              status: 1,
              stdout: JSON.stringify({
                pass: false,
                totalViolations: 1,
                results: [
                  { adrId: "SUP-007", ruleId: "no-trivyignore", violations: [{ file: "nested/.trivyignore" }] },
                ],
              }),
            }
          : { status: 0, stdout: JSON.stringify({ pass: true, totalViolations: 0, results: [] }) },
    ],
    [
      ({ program, args }) => isBinary(program, "trivy", "TRIVY_BIN") && args[0] === "--version",
      options?.missingTrivy ? { throwNotFound: true } : { stdout: "Version: 0.69.3\n" },
    ],
    [
      ({ program, args }) => isBinary(program, "trivy", "TRIVY_BIN") && args[0] === "fs",
      { status: options?.trivyHighVuln ? 1 : 0, stdout: JSON.stringify(trivyReport) },
    ],
    [({ args }) => args.includes("biome") && args.includes("--version"), { stdout: "Version: 2.4.10\n" }],
    [
      ({ args }) => args.includes("biome") && args.includes("ci"),
      {
        status: (options?.biomeErrors ?? 0) > 0 ? 1 : 0,
        stdout: JSON.stringify({
          summary: { errors: options?.biomeErrors ?? 0, warnings: 0, infos: 1 },
          diagnostics:
            (options?.biomeErrors ?? 0) > 0
              ? [{ severity: "error", category: "lint/suspicious/noExplicitAny", description: "Unexpected any" }]
              : [
                  {
                    severity: "information",
                    category: "lint/complexity/noExcessiveCognitiveComplexity",
                    description: "Advisory",
                  },
                ],
        }),
      },
    ],
    [
      ({ program, args }) => (program === "tsrs" || args.includes("tsrs")) && args.includes("--noEmit"),
      { status: 0, stdout: "" },
    ],
    [
      ({ program, args }) => (program === "deno" || program.endsWith("/deno")) && args[0] === "--version",
      { stdout: "deno 2.9.8\n" },
    ],
    [
      ({ program, args }) => (program === "deno" || program.endsWith("/deno")) && args[0] === "check",
      { status: 0, stdout: "" },
    ],
    [({ args }) => args.includes("knip") && args.includes("--version"), { stdout: "6.4.0\n" }],
    [({ args }) => args.includes("knip"), { status: 0, stdout: JSON.stringify({ issues: [] }) }],
    [({ args }) => args.includes("jscpd") && args.includes("--version"), { stdout: "jscpd 5.4.3\n" }],
    [
      ({ args }) => args.includes("jscpd") && args.includes("--output"),
      ({ args }) => {
        const outDir = args[args.indexOf("--output") + 1];
        mkdirSync(outDir, { recursive: true });
        writeFileSync(
          join(outDir, "jscpd-report.json"),
          JSON.stringify({
            duplicates: [],
            statistics: {
              detectionDate: "2026-12-07T12:00:00.000Z",
              total: {
                lines: 10,
                tokens: 60,
                sources: 1,
                clones: 0,
                duplicatedLines: 0,
                duplicatedTokens: 0,
                percentage: 0,
                percentageTokens: 0,
                newClones: 0,
                newDuplicatedLines: 0,
              },
              formats: {
                typescript: {
                  lines: 10,
                  tokens: 60,
                  sources: 1,
                  clones: 0,
                  duplicatedLines: 0,
                  duplicatedTokens: 0,
                  percentage: 0,
                  percentageTokens: 0,
                  newClones: 0,
                  newDuplicatedLines: 0,
                },
              },
            },
          }),
        );
        return { status: 0, stdout: "" };
      },
    ],
    [
      ({ program, args }) => program === "vitest" || args.includes("vitest"),
      {
        status: 0,
        stdout: JSON.stringify({
          numTotalTestSuites: options?.zeroTests ? 0 : 1,
          numPassedTestSuites: options?.zeroTests ? 0 : 1,
          numFailedTestSuites: 0,
          numTotalTests: options?.zeroTests ? 0 : 3,
          numPassedTests: options?.zeroTests ? 0 : 3,
          numFailedTests: 0,
          numPendingTests: 0,
          success: true,
        }),
      },
    ],
    [
      ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
      ({ args }) => {
        const measuredFileCount = new Set(args[args.indexOf("--mutate") + 1].split(",").map((s) => s.split(":")[0]))
          .size;
        return {
          status: 0,
          stdout: options?.strykerDryRunOmitCount
            ? "Done\n"
            : options?.slowLaneRequired
              ? "Instrumented 1 source file(s) with 42 mutant(s)\n"
              : `Instrumented ${measuredFileCount} source file(s) with ${measuredFileCount} mutant(s)\n`,
        };
      },
    ],
    [
      ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
      ({ args, cwd: callCwd }) => {
        const mutIdx = args.indexOf("--mutate");
        const selectors = mutIdx >= 0 ? args[mutIdx + 1].split(",") : ["src/feature.ts"];
        const files = [...new Set(selectors.map((s) => s.split(":")[0]))];
        writeStrykerReport(callCwd ?? cwd, selectors, files, { survived: options?.strykerSurvived });
        return { status: 0, stdout: `Instrumented ${files.length} source file(s) with ${files.length} mutant(s)\n` };
      },
    ],
  ];
  const responder = responderHost(rows, cwd);
  type FixtureHostOptions = ConstructorParameters<ExecHost["Command"]>[1];
  const host = {
    Command: class {
      private readonly inner: InstanceType<ExecHost["Command"]>;
      constructor(
        private readonly program: string,
        private readonly options: FixtureHostOptions,
      ) {
        this.inner = new responder.host.Command(program, options);
      }
      spawn() {
        if (
          options?.censusCatFileResponse ||
          this.program !== "git" ||
          this.options.args[0] !== "cat-file" ||
          !this.options.args.some((arg) => arg.startsWith("--batch-check"))
        ) {
          return this.inner.spawn();
        }
        const commandOptions = this.options;
        const decoder = new TextDecoder();
        let stdinText = "";
        let stdoutController: ReadableStreamDefaultController<Uint8Array> | undefined;
        let resolveStatus: (value: { code: number; signal: null }) => void = () => {};
        const status = new Promise<{ code: number; signal: null }>((resolve) => {
          resolveStatus = resolve;
        });
        const stdout = new ReadableStream<Uint8Array>({
          start(controller) {
            stdoutController = controller;
          },
        });
        const stderr = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        });
        const stdin = new WritableStream<Uint8Array>({
          write(chunk) {
            stdinText += decoder.decode(chunk, { stream: true });
          },
          close() {
            stdinText += decoder.decode();
            try {
              const out = execFileSync("git", commandOptions.args, {
                cwd: commandOptions.cwd ?? cwd,
                encoding: "utf8",
                input: stdinText,
              });
              if (out) stdoutController?.enqueue(new TextEncoder().encode(out));
              resolveStatus({ code: 0, signal: null });
            } catch (error) {
              resolveStatus({ code: (error as { status?: number }).status ?? 1, signal: null });
            }
            stdoutController?.close();
          },
        });
        return { pid: 1, stdin, stdout, stderr, status, kill() {} };
      }
    } as unknown as ExecHost["Command"],
    kill: responder.host.kill,
    cwd: responder.host.cwd,
  };
  const calls = responder.calls;
  if (options?.includeExecutionProfiles) {
    writeFile(
      cwd,
      ".superman/ci/execution-profiles.json",
      `${JSON.stringify({ version: 1, profiles: [fixtureExecutionProfile()] }, null, 2)}\n`,
    );
  }
  if (options?.includeCoveragePolicy) {
    const covOutDir = join(cwd, ".superman-ci", "cov-out");
    mkdirSync(covOutDir, { recursive: true });
    writeFile(
      cwd,
      ".superman-ci/coverage-summary.json",
      JSON.stringify({
        outputDir: realpathSync.native(covOutDir),
        reusedFiles: 0,
        inventories: [
          {
            name: "product",
            expectedFiles: ["src/feature.ts"],
            reportedFiles: ["src/feature.ts"],
            totals: options.coverageFloorFail
              ? {
                  lines: { total: 10, covered: 8, skipped: 0, pct: 80 },
                  statements: { total: 10, covered: 8, skipped: 0, pct: 80 },
                  branches: { total: 10, covered: 8, skipped: 0, pct: 80 },
                  functions: { total: 10, covered: 8, skipped: 0, pct: 80 },
                }
              : {
                  lines: { total: 10, covered: 10, skipped: 0, pct: 100 },
                  statements: { total: 10, covered: 10, skipped: 0, pct: 100 },
                  branches: { total: 10, covered: 10, skipped: 0, pct: 100 },
                  functions: { total: 10, covered: 10, skipped: 0, pct: 100 },
                },
          },
        ],
      }),
    );
  }
  return { cwd, baseSha, host, calls };
}

describe("evaluateFullStageQuality pre-pr, ci, and nightly stages", () => {
  test("fails G11 on HIGH lockfile vuln with tool version, fails G10 on Biome error with tool version, and fails G1 on nested .trivyignore (SUP-007)", async () => {
    const vulnRepo = makeFixtureRepo({ trivyHighVuln: true });
    const g11Res = await runStageGate({
      cwd: vulnRepo.cwd,
      stage: "pre-pr",
      gate: "G11",
      host: vulnRepo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(g11Res.code).toBe(1);
    const g11Receipt = JSON.parse(readFileSync(g11Res.receipt as string, "utf8"));
    expect(g11Receipt.results[0]).toMatchObject({ gate: "G11", status: "fail", toolVersion: "0.69.3" });

    const biomeRepo = makeFixtureRepo({ biomeErrors: 1 });
    const g10Res = await runStageGate({
      cwd: biomeRepo.cwd,
      stage: "pre-pr",
      gate: "G10",
      host: biomeRepo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(g10Res.code).toBe(1);
    const g10Receipt = JSON.parse(readFileSync(g10Res.receipt as string, "utf8"));
    expect(g10Receipt.results[0]).toMatchObject({ gate: "G10", status: "fail", toolVersion: "2.4.10" });

    const trivyIgnoreRepo = makeFixtureRepo({ hasTrivyignore: true });
    const g1Res = await runStageGate({
      cwd: trivyIgnoreRepo.cwd,
      stage: "pre-pr",
      gate: "G1",
      host: trivyIgnoreRepo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(g1Res.code).toBe(1);
    expect(g1Res.stderr).toContain("SUP-007");
  });

  test("evaluateFullStageQuality refuses missing local Trivy, zero G2 tests, candidate tool-assets on linux-x64 and darwin-arm64, undeclared n/a gates, stage divergence, and dirty input integrity", async () => {
    const noTrivy = makeFixtureRepo({ missingTrivy: true });
    const res1 = await runStageGate({
      cwd: noTrivy.cwd,
      stage: "pre-pr",
      gate: "G11",
      host: noTrivy.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(res1.code).toBe(1);
    expect(JSON.parse(readFileSync(res1.receipt as string, "utf8")).results[0].kind).toBe("missing-tool");

    const zeroTests = makeFixtureRepo({ zeroTests: true });
    const res2 = await runStageGate({
      cwd: zeroTests.cwd,
      stage: "pre-pr",
      gate: "G2",
      host: zeroTests.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(res2.code).toBe(1);

    const candDarwin = makeFixtureRepo({ candidateDarwinAsset: true });
    const resMac = await runStageGate({
      cwd: candDarwin.cwd,
      stage: "pre-pr",
      gate: "G10",
      host: candDarwin.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "macos-arm64" },
    });
    expect(resMac.code).toBe(1);
    expect(resMac.stderr).toContain("GC05");

    const undeclaredNa = makeFixtureRepo({ omitDeclarations: true });
    const resDecl = await runStageGate({
      cwd: undeclaredNa.cwd,
      stage: "pre-pr",
      gate: "G12",
      host: undeclaredNa.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(resDecl.code).toBe(1);

    const divRepo = makeFixtureRepo({ divergentStages: true });
    const resDiv = await runStageGate({
      cwd: divRepo.cwd,
      stage: "pre-pr",
      gate: "G10",
      host: divRepo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(resDiv.code).toBe(1);

    const dirtyRepo = makeFixtureRepo({ dirtyTreeAfter: true, dailyNightlySkip: true });
    const res4 = await evaluateFullStageQuality({
      root: dirtyRepo.cwd,
      stage: "nightly",
      baseSha: dirtyRepo.baseSha,
      evaluatedSha: dirtyRepo.baseSha,
      branch: "main",
      leg: "linux-x64",
      host: dirtyRepo.host,
      env: { PATH: process.env.PATH },
      now: FIXED_NOW,
    });
    expect(res4.inputIntegrity.status).toBe("fail");
    expect(res4.code).toBe(1);
  });

  test("runStageGate fails G2 when coverage is below the declared 90 percent floor", async () => {
    const covFail = makeFixtureRepo({ includeCoveragePolicy: true, coverageFloorFail: true });
    const g2Fail = await runStageGate({
      cwd: covFail.cwd,
      stage: "pre-pr",
      gate: "G2",
      host: covFail.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(g2Fail.code).toBe(1);
    expect(g2Fail.stderr).toContain("below 90%");
  });

  test("runStageGate runs G6 across both changed existing files and new files", async () => {
    const g6Repo = makeFixtureRepo();
    git(g6Repo.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(
      g6Repo.cwd,
      "src/feature.ts",
      "export function add(a: number, b: number): number {\n  return a + b + 0;\n}\n",
    );
    writeFile(
      g6Repo.cwd,
      "src/brandNew.ts",
      "export function sub(a: number, b: number): number {\n  return a - b;\n}\n",
    );
    git(g6Repo.cwd, "add", ".");
    git(g6Repo.cwd, "commit", "-m", "edit existing and add new");

    const g6Pass = await runStageGate({
      cwd: g6Repo.cwd,
      stage: "pre-pr",
      gate: "G6",
      host: g6Repo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(g6Pass.code, g6Pass.stderr).toBe(0);
    const g6Receipt = JSON.parse(readFileSync(g6Pass.receipt as string, "utf8"));
    expect(g6Receipt.quality.existingFiles).toEqual(["src/feature.ts"]);
    expect(g6Receipt.quality.newFiles).toEqual(["src/brandNew.ts"]);
    expect(g6Receipt.stage).toBe("scoped");
    expect(g6Receipt.satisfiesFullBar).toBe(false);
  });

  test("runStageGate fails G6 closed as incomplete-report when the Stryker dry run omits the instrumented count", async () => {
    const badDry = makeFixtureRepo({ strykerDryRunOmitCount: true });
    git(badDry.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(
      badDry.cwd,
      "src/feature.ts",
      "export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n",
    );
    git(badDry.cwd, "add", ".");
    git(badDry.cwd, "commit", "-m", "edit");
    const dryFail = await runStageGate({
      cwd: badDry.cwd,
      stage: "pre-pr",
      gate: "G6",
      host: badDry.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(dryFail.code).toBe(1);
    expect(JSON.parse(readFileSync(dryFail.receipt as string, "utf8")).results[0].kind).toBe("incomplete-report");
  });

  test("runStageGate fails G6 on pre-pr when the slow lane is required and marks it deferred on ci", async () => {
    const slowRepo = makeFixtureRepo({ slowLaneRequired: true });
    git(slowRepo.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(
      slowRepo.cwd,
      "src/feature.ts",
      "export function add(a: number, b: number): number {\n  return a + b + 2;\n}\n",
    );
    git(slowRepo.cwd, "add", ".");
    git(slowRepo.cwd, "commit", "-m", "big change");
    const headSha = git(slowRepo.cwd, "rev-parse", "HEAD");

    const localSlow = await runStageGate({
      cwd: slowRepo.cwd,
      stage: "pre-pr",
      gate: "G6",
      host: slowRepo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(localSlow.code).toBe(1);
    expect(JSON.parse(readFileSync(localSlow.receipt as string, "utf8")).results[0].kind).toBe("slow-lane-required");

    git(slowRepo.cwd, "checkout", "--detach", slowRepo.baseSha);
    git(slowRepo.cwd, "merge", "--no-ff", "--no-edit", headSha);
    const mergeSha = git(slowRepo.cwd, "rev-parse", "HEAD");
    const eventPath = join(slowRepo.cwd, "..", `event-slow-${Date.now()}.json`);
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          head: { sha: headSha, ref: "ticket/demo-01" },
          base: { sha: slowRepo.baseSha },
          merge_commit_sha: mergeSha,
        },
      }),
    );
    try {
      const ciSlow = await runStageGate({
        cwd: slowRepo.cwd,
        stage: "ci",
        gate: "G6",
        host: slowRepo.host,
        now: FIXED_NOW,
        env: {
          PATH: process.env.PATH,
          SUPERMAN_LEG: "linux-x64",
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_SHA: mergeSha,
          HEAD_REF: "ticket/demo-01",
        },
      });
      expect(ciSlow.code).toBe(0);
      const ciSlowReceipt = JSON.parse(readFileSync(ciSlow.receipt as string, "utf8"));
      expect(ciSlowReceipt.verdict).toBe("deferred");
      expect(ciSlowReceipt.results[0]).toMatchObject({ gate: "G6", status: "deferred", kind: "slow-lane-required" });
    } finally {
      rmSync(eventPath, { force: true });
    }
  });

  test("runStageGate nightly delegates G11 on darwin-arm64 to the declared linux-x64 leg and refuses an undeclared delegation", async () => {
    const declaredRepo = makeFixtureRepo({ dailyNightlySkip: true });
    const nightlyOk = await runStageGate({
      cwd: declaredRepo.cwd,
      stage: NIGHTLY_STAGE,
      host: declaredRepo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "darwin-arm64" },
    });
    expect(nightlyOk.code, nightlyOk.stderr).toBe(0);
    const rOk = JSON.parse(readFileSync(nightlyOk.receipt as string, "utf8"));
    expect(rOk.results.find((r: { gate: string }) => r.gate === "G11")).toMatchObject({
      gate: "G11",
      status: "n/a",
      delegatedTo: "linux-x64",
    });

    const undeclaredRepo = makeFixtureRepo({ undeclaredDelegation: true });
    const nightlyFail = await runStageGate({
      cwd: undeclaredRepo.cwd,
      stage: NIGHTLY_STAGE,
      gate: "G11",
      host: undeclaredRepo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "darwin-arm64" },
    });
    expect(nightlyFail.code).toBe(1);
    const rFail = JSON.parse(readFileSync(nightlyFail.receipt as string, "utf8"));
    expect(rFail.results[0]).toMatchObject({ gate: "G11", status: "fail", kind: "policy-refusal" });
  });

  test("superman gate nightly refuses --affected with exit 2", async () => {
    const repo = makeFixtureRepo({ dailyNightlySkip: true, includeCoveragePolicy: true });
    const refusedAffected = await cliRun(["gate", "nightly", "--affected"], { cwd: repo.cwd, host: repo.host });
    expect(refusedAffected.code).toBe(2);
    expect(refusedAffected.stderr).toContain("--affected");
  });

  test("runStageGate nightly writes a passing full-bar receipt with CI run identity, coverage, and broad audit, runs tests with --no-cache, and records the daily G6 skip as declared n/a", async () => {
    const repo = makeFixtureRepo({ dailyNightlySkip: true, includeCoveragePolicy: true });
    const nightly = await runStageGate({
      cwd: repo.cwd,
      stage: NIGHTLY_STAGE,
      host: repo.host,
      now: FIXED_NOW,
      env: {
        PATH: process.env.PATH,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_SHA: repo.baseSha,
        GITHUB_RUN_ID: "777",
        GITHUB_RUN_ATTEMPT: "1",
        SUPERMAN_LEG: "linux-x64",
      },
    });
    expect(nightly.code, nightly.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(nightly.receipt as string, "utf8"));
    expect(receipt.kind).toBe("gate.nightly");
    expect(receipt.stage).toBe("nightly");
    expect(receipt.satisfiesFullBar).toBe(true);
    expect(receipt.feedback).toBe("full");
    expect(receipt.verdict).toBe("pass");
    expect(receipt.executionIdentity.runId).toBe(777);
    expect(receipt.executionIdentity.artifactName).toContain("superman-receipt-777-1-");
    expect(receipt.coverage).toBeDefined();
    expect(receipt.broadAudit).toBeDefined();
    expect(receipt.results.find((r: { gate: string }) => r.gate === "G6")).toMatchObject({
      gate: "G6",
      status: "n/a",
    });
    expect(receipt.results.find((r: { gate: string }) => r.gate === "G12")).toMatchObject({
      gate: "G12",
      status: "unarmed",
    });
    expect(
      repo.calls.some((c) => (c.program === "vitest" || c.args.includes("vitest")) && c.args.includes("--no-cache")),
    ).toBe(true);
  });

  test("runStageGate CI accepts a push-on-main event", async () => {
    const repo = makeFixtureRepo({ dailyNightlySkip: true, includeCoveragePolicy: true });
    const pushCi = await runStageGate({
      cwd: repo.cwd,
      stage: "ci",
      gate: "G10",
      host: repo.host,
      now: FIXED_NOW,
      env: {
        PATH: process.env.PATH,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "push",
        GITHUB_SHA: repo.baseSha,
        HEAD_REF: "main",
        SUPERMAN_LEG: "linux-x64",
      },
    });
    expect(pushCi.code, pushCi.stderr).toBe(0);
  });

  test("with gates.knip.enabled false and no knip.json, the whole pre-pr, ci, and nightly stages exit 0 with G3 declared n/a and never call knip", async () => {
    const repo = makeFixtureRepo({ knipDisabled: true, dailyNightlySkip: true, includeCoveragePolicy: true });
    const localLeg = { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" };
    const stages = [
      {
        stage: "pre-pr" as const,
        env: localLeg,
      },
      {
        stage: "ci" as const,
        env: {
          ...localLeg,
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "push",
          GITHUB_SHA: repo.baseSha,
          HEAD_REF: "main",
        },
      },
      {
        stage: NIGHTLY_STAGE,
        env: {
          ...localLeg,
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "schedule",
          GITHUB_SHA: repo.baseSha,
          GITHUB_RUN_ID: "777",
          GITHUB_RUN_ATTEMPT: "1",
        },
      },
    ];
    for (const { stage, env } of stages) {
      const run = await runStageGate({ cwd: repo.cwd, stage, host: repo.host, now: FIXED_NOW, env });
      expect(run.code, `${stage}: ${run.stderr}`).toBe(0);
      const receipt = JSON.parse(readFileSync(run.receipt as string, "utf8"));
      expect(receipt.verdict, stage).toBe("pass");
      expect(
        receipt.results.find((r: { gate: string }) => r.gate === "G3"),
        stage,
      ).toEqual({
        gate: "G3",
        status: "n/a",
        reason: KNIP_DISABLED_NA_REASON,
      });
      expect(receipt.declarations, stage).toEqual(
        expect.arrayContaining([expect.objectContaining({ gate: "G3", stage, status: "n/a" })]),
      );
    }
    expect(repo.calls.filter((call) => call.args.includes("knip"))).toEqual([]);
  });

  test("the public CLI exits 0 for the whole pre-pr, ci, and nightly stages with gates.knip.enabled false and records G3 as a declared n/a in the receipt JSON", async () => {
    const repo = makeFixtureRepo({ knipDisabled: true, dailyNightlySkip: true, includeCoveragePolicy: true });
    const localLeg = { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" };
    const stages = [
      { stage: "pre-pr" as const, env: localLeg },
      {
        stage: "ci" as const,
        env: {
          ...localLeg,
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "push",
          GITHUB_SHA: repo.baseSha,
          HEAD_REF: "main",
        },
      },
      {
        stage: NIGHTLY_STAGE,
        env: {
          ...localLeg,
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "schedule",
          GITHUB_SHA: repo.baseSha,
          GITHUB_RUN_ID: "777",
          GITHUB_RUN_ATTEMPT: "1",
        },
      },
    ];
    for (const { stage, env } of stages) {
      const receiptPath = `.superman-ci/${stage}.json`;
      const res = await cliRun(["gate", stage, "--base", repo.baseSha, "--receipt", receiptPath], {
        cwd: repo.cwd,
        host: repo.host,
        env,
        now: () => FIXED_NOW().getTime(),
      });
      expect(res.code, `${stage}: ${res.stderr}`).toBe(0);
      const receipt = JSON.parse(readFileSync(join(repo.cwd, receiptPath), "utf8"));
      expect(receipt.verdict, stage).toBe("pass");
      expect(
        receipt.results.find((r: { gate: string }) => r.gate === "G3"),
        stage,
      ).toEqual({
        gate: "G3",
        status: "n/a",
        reason: KNIP_DISABLED_NA_REASON,
      });
      expect(receipt.declarations, stage).toEqual(
        expect.arrayContaining([expect.objectContaining({ gate: "G3", stage, status: "n/a" })]),
      );
    }
    expect(repo.calls.filter((call) => call.args.includes("knip"))).toEqual([]);
  });

  test("with gates.knip.enabled false but no bootstrap.json G3 declaration, the whole stage fails closed as an undeclared n/a", async () => {
    const repo = makeFixtureRepo({
      knipDisabled: true,
      omitDeclarations: true,
      dailyNightlySkip: true,
      includeCoveragePolicy: true,
    });
    const run = await runStageGate({
      cwd: repo.cwd,
      stage: "ci",
      host: repo.host,
      now: FIXED_NOW,
      env: {
        PATH: process.env.PATH,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "push",
        GITHUB_SHA: repo.baseSha,
        HEAD_REF: "main",
        SUPERMAN_LEG: "linux-x64",
      },
    });
    expect(run.code).toBe(1);
    const receipt = JSON.parse(readFileSync(run.receipt as string, "utf8"));
    expect(receipt.results.find((r: { gate: string }) => r.gate === "G3")).toMatchObject({
      gate: "G3",
      status: "fail",
      kind: "policy-refusal",
      reason: "G3: undeclared n/a for ci/linux-x64",
    });
    expect(repo.calls.filter((call) => call.args.includes("knip"))).toEqual([]);
  });

  test("runStageGate stamps reviewed execution-profile identity on a CI receipt when job and runner match", async () => {
    const repo = makeFixtureRepo({ includeExecutionProfiles: true });
    const stamped = await runStageGate({
      cwd: repo.cwd,
      stage: "ci",
      gate: "G10",
      host: repo.host,
      now: FIXED_NOW,
      env: {
        PATH: process.env.PATH,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "push",
        GITHUB_SHA: repo.baseSha,
        GITHUB_RUN_ID: "777",
        GITHUB_RUN_ATTEMPT: "1",
        HEAD_REF: "main",
        SUPERMAN_LEG: "linux-x64",
        SUPERMAN_JOB: "ci",
        RUNNER_NAME: "r3dlex-linux-x64-1",
      },
    });
    expect(stamped.code, stamped.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(stamped.receipt as string, "utf8"));
    const identity = receipt.executionIdentity as Record<string, unknown>;
    expect(identity.profileId).toBe("linux-x64-precision5570");
    expect(identity.profileHash).toBe(fixtureExecutionProfile().profileHash);
    expect(identity.runnerId).toBe(200);
    expect(identity.runnerGroupId).toBe(1);
    expect(identity.runnerGroup).toBe("default");
    expect(identity.trustProfile).toBe("linux-x64");
    expect(identity.environmentKind).toBe("existing-native");
    expect(identity.access).toEqual({
      tokenPermission: "read-only",
      persistedCredentials: false,
      privilegedSecrets: false,
    });
    expect(identity.nativeInventory).toEqual(fixtureExecutionProfile().nativeInventory);
  });

  test("runStageGate leaves execution-profile access unstamped without a numeric CI run id", async () => {
    const repo = makeFixtureRepo({ includeExecutionProfiles: true });
    const local = await runStageGate({
      cwd: repo.cwd,
      stage: "ci",
      gate: "G10",
      host: repo.host,
      now: FIXED_NOW,
      env: {
        PATH: process.env.PATH,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "push",
        GITHUB_SHA: repo.baseSha,
        HEAD_REF: "main",
        SUPERMAN_LEG: "linux-x64",
        SUPERMAN_JOB: "ci",
        RUNNER_NAME: "r3dlex-linux-x64-1",
      },
    });
    expect(local.code, local.stderr).toBe(0);
    const localReceipt = JSON.parse(readFileSync(local.receipt as string, "utf8"));
    expect(localReceipt.executionIdentity.access).toBeUndefined();
  });
});

describe("pre-pr snapshot census materialization", () => {
  test("pre-pr snapshot census falls back to legacy entries when cat-file batch-check exits 1 silently", async () => {
    const repo = makeFixtureRepo({
      censusCatFileResponse: { status: 1, stdout: "", stderr: "" },
    });
    git(repo.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(
      repo.cwd,
      "src/feature.ts",
      "export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n",
    );
    git(repo.cwd, "add", ".");
    git(repo.cwd, "commit", "-m", "edit");
    const res = await runStageGate({
      cwd: repo.cwd,
      stage: "pre-pr",
      gate: "G10",
      host: repo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(res.code, res.stderr).toBe(0);
  });

  test("pre-pr snapshot census falls back to legacy entries when cat-file batch-check exits 0 with empty stdout", async () => {
    const repo = makeFixtureRepo({
      censusCatFileResponse: { status: 0, stdout: "", stderr: "" },
    });
    git(repo.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(
      repo.cwd,
      "src/feature.ts",
      "export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n",
    );
    git(repo.cwd, "add", ".");
    git(repo.cwd, "commit", "-m", "edit");
    const res = await runStageGate({
      cwd: repo.cwd,
      stage: "pre-pr",
      gate: "G10",
      host: repo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(res.code, res.stderr).toBe(0);
  });

  test("pre-pr snapshot census falls back when cat-file exits 1 with whitespace-only stderr", async () => {
    const repo = makeFixtureRepo({
      censusCatFileResponse: { status: 1, stdout: "", stderr: "   \n\t  " },
    });
    git(repo.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(
      repo.cwd,
      "src/feature.ts",
      "export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n",
    );
    git(repo.cwd, "add", ".");
    git(repo.cwd, "commit", "-m", "edit");
    const res = await runStageGate({
      cwd: repo.cwd,
      stage: "pre-pr",
      gate: "G10",
      host: repo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(res.code, res.stderr).toBe(0);
  });

  test("pre-pr snapshot census fails closed when cat-file exits 1 with a stderr message", async () => {
    const repo = makeFixtureRepo({
      censusCatFileResponse: { status: 1, stdout: "", stderr: "fatal: not a git repository" },
    });
    git(repo.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(
      repo.cwd,
      "src/feature.ts",
      "export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n",
    );
    git(repo.cwd, "add", ".");
    git(repo.cwd, "commit", "-m", "edit");
    const res = await runStageGate({
      cwd: repo.cwd,
      stage: "pre-pr",
      gate: "G10",
      host: repo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("failed to materialize evaluated commit snapshot");
    expect(res.stderr).toContain("fatal: not a git repository");
  });

  test("pre-pr snapshot census does not fall back for another silent failure status", async () => {
    const repo = makeFixtureRepo({
      censusCatFileResponse: { status: 2, stdout: "", stderr: "" },
    });
    git(repo.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(
      repo.cwd,
      "src/feature.ts",
      "export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n",
    );
    git(repo.cwd, "add", ".");
    git(repo.cwd, "commit", "-m", "edit");
    const res = await runStageGate({
      cwd: repo.cwd,
      stage: "pre-pr",
      gate: "G10",
      host: repo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("failed to materialize evaluated commit snapshot");
    expect(res.stderr).toContain("git exit 2");
  });

  test("pre-pr snapshot census succeeds when cat-file returns valid records for every file", async () => {
    const repo = makeFixtureRepo({
      censusCatFileResponse: (call: Call) => {
        const realOut = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", "HEAD"], {
          cwd: call.cwd ?? process.cwd(),
          encoding: "utf8",
        });
        const fileCount = realOut.split("\0").filter(Boolean).length;
        const records = Array.from({ length: fileCount }, (_, i) =>
          ["a".repeat(40), "blob", String(100 + i)].join(" "),
        );
        return { status: 0, stdout: records.join("\0") + "\0", stderr: "" };
      },
    });
    git(repo.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(
      repo.cwd,
      "src/feature.ts",
      "export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n",
    );
    git(repo.cwd, "add", ".");
    git(repo.cwd, "commit", "-m", "edit");
    const res = await runStageGate({
      cwd: repo.cwd,
      stage: "pre-pr",
      gate: "G10",
      host: repo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(res.code, res.stderr).toBe(0);
  });

  test("pre-pr snapshot census fails when cat-file returns fewer records than files", async () => {
    const repo = makeFixtureRepo({
      censusCatFileResponse: {
        status: 0,
        stdout: ["a".repeat(40), "blob", "100"].join(" ") + "\0",
        stderr: "",
      },
    });
    git(repo.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(
      repo.cwd,
      "src/feature.ts",
      "export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n",
    );
    git(repo.cwd, "add", ".");
    git(repo.cwd, "commit", "-m", "edit");
    const res = await runStageGate({
      cwd: repo.cwd,
      stage: "pre-pr",
      gate: "G10",
      host: repo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("incomplete git cat-file census");
  });

  test("pre-pr snapshot census fails when a cat-file record is malformed", async () => {
    const repo = makeFixtureRepo({
      censusCatFileResponse: (call: Call) => {
        const realOut = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", "HEAD"], {
          cwd: call.cwd ?? process.cwd(),
          encoding: "utf8",
        });
        const fileCount = realOut.split("\0").filter(Boolean).length;
        const records = Array.from({ length: fileCount }, (_, i) =>
          i === 0 ? "not-a-valid-record" : ["a".repeat(40), "blob", String(100 + i)].join(" "),
        );
        return { status: 0, stdout: records.join("\0") + "\0", stderr: "" };
      },
    });
    git(repo.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(
      repo.cwd,
      "src/feature.ts",
      "export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n",
    );
    git(repo.cwd, "add", ".");
    git(repo.cwd, "commit", "-m", "edit");
    const res = await runStageGate({
      cwd: repo.cwd,
      stage: "pre-pr",
      gate: "G10",
      host: repo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("invalid git cat-file census entry");
  });

  test("pre-pr snapshot census rejects records with leading or trailing garbage", async () => {
    for (const malformed of [`x${"a".repeat(40)} blob 100`, `${"a".repeat(40)} blob 100 trailing`]) {
      const repo = makeFixtureRepo({
        censusCatFileResponse: (call: Call) => {
          const realOut = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", "HEAD"], {
            cwd: call.cwd ?? process.cwd(),
            encoding: "utf8",
          });
          const fileCount = realOut.split("\0").filter(Boolean).length;
          const records = Array.from({ length: fileCount }, (_, i) =>
            i === 0 ? malformed : ["a".repeat(40), "blob", String(100 + i)].join(" "),
          );
          return { status: 0, stdout: records.join("\0") + "\0", stderr: "" };
        },
      });
      git(repo.cwd, "checkout", "-b", "ticket/demo-01");
      writeFile(
        repo.cwd,
        "src/feature.ts",
        "export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n",
      );
      git(repo.cwd, "add", ".");
      git(repo.cwd, "commit", "-m", "edit");
      const res = await runStageGate({
        cwd: repo.cwd,
        stage: "pre-pr",
        gate: "G10",
        host: repo.host,
        now: FIXED_NOW,
        env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
      });
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("invalid git cat-file census entry");
    }
  });

  test("pre-pr snapshot census rejects extra NUL framing in records", async () => {
    const repo = makeFixtureRepo({
      censusCatFileResponse: (call: Call) => {
        const realOut = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", "HEAD"], {
          cwd: call.cwd ?? process.cwd(),
          encoding: "utf8",
        });
        const fileCount = realOut.split("\0").filter(Boolean).length;
        const records = Array.from({ length: fileCount }, (_, i) =>
          ["a".repeat(40), "blob", String(100 + i)].join(" "),
        );
        return { status: 0, stdout: `${records.join("\0")}\0\0`, stderr: "" };
      },
    });
    git(repo.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(
      repo.cwd,
      "src/feature.ts",
      "export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n",
    );
    git(repo.cwd, "add", ".");
    git(repo.cwd, "commit", "-m", "edit");
    const res = await runStageGate({
      cwd: repo.cwd,
      stage: "pre-pr",
      gate: "G10",
      host: repo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("invalid git cat-file census entry");
  });

  test("pre-pr snapshot census rejects missing trailing NUL framing", async () => {
    const repo = makeFixtureRepo({
      censusCatFileResponse: (call: Call) => {
        const realOut = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", "HEAD"], {
          cwd: call.cwd ?? process.cwd(),
          encoding: "utf8",
        });
        const fileCount = realOut.split("\0").filter(Boolean).length;
        const records = Array.from({ length: fileCount }, (_, i) =>
          ["a".repeat(40), "blob", String(100 + i)].join(" "),
        );
        return { status: 0, stdout: records.join("\0"), stderr: "" };
      },
    });
    git(repo.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(
      repo.cwd,
      "src/feature.ts",
      "export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n",
    );
    git(repo.cwd, "add", ".");
    git(repo.cwd, "commit", "-m", "edit");
    const res = await runStageGate({
      cwd: repo.cwd,
      stage: "pre-pr",
      gate: "G10",
      host: repo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("invalid git cat-file census entry");
  });

  test("pre-pr snapshot census with no tracked files names the evaluated sha on framing and empty-record refusals", async () => {
    for (const stdout of ["garbage", "\0"]) {
      const repo = setupVirtualStage({
        lsTreeBaseReply: { stdout: "" },
        lsTreeCandReply: { stdout: "" },
        censusCatFileFromRows: true,
        extraRows: [
          [({ program, args }) => program === "git" && args[0] === "cat-file", { status: 0, stdout, stderr: "" }],
        ],
      });
      const result = await evaluateFullStageQuality({
        root: repo.root,
        stage: "pre-pr",
        baseSha: SHA_BASE,
        evaluatedSha: SHA_BASE,
        branch: "ticket/demo-01",
        leg: "linux-x64",
        gate: "G10",
        host: repo.host,
        env: {},
        now: FIXED_NOW,
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`invalid git cat-file census entry for ${SHA_BASE}`);
    }
  });

  test("pre-pr snapshot census fails when a cat-file record has an unsafe integer size", async () => {
    const repo = makeFixtureRepo({
      censusCatFileResponse: (call: Call) => {
        const realOut = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", "HEAD"], {
          cwd: call.cwd ?? process.cwd(),
          encoding: "utf8",
        });
        const fileCount = realOut.split("\0").filter(Boolean).length;
        const records = Array.from({ length: fileCount }, (_, i) =>
          i === 0
            ? ["a".repeat(40), "blob", "99999999999999999999"].join(" ")
            : ["a".repeat(40), "blob", String(100 + i)].join(" "),
        );
        return { status: 0, stdout: records.join("\0") + "\0", stderr: "" };
      },
    });
    git(repo.cwd, "checkout", "-b", "ticket/demo-01");
    writeFile(
      repo.cwd,
      "src/feature.ts",
      "export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n",
    );
    git(repo.cwd, "add", ".");
    git(repo.cwd, "commit", "-m", "edit");
    const res = await runStageGate({
      cwd: repo.cwd,
      stage: "pre-pr",
      gate: "G10",
      host: repo.host,
      now: FIXED_NOW,
      env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("invalid blob size in git cat-file census");
  });
});

const SHA_BASE = "1".repeat(40);
const SHA_HEAD = "2".repeat(40);
const VALID_ASSET_ENTRY = {
  url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
  sha256: "a".repeat(64),
  binarySha256: "b".repeat(64),
  status: "accepted",
  approval: "gate1-preparation.md#64",
};
const VALID_BIOME_CONFIG = JSON.stringify({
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
});

function projectTestFileForV4(path: string, text: string): string {
  if (path === ".superman/ci/bootstrap.json") {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (["stages", "requiredChecks", "declarations", "delegations", "broadAudit"].includes(k)) continue;
      if (k === "tools" && v && typeof v === "object" && !Array.isArray(v)) {
        out[k] = Object.fromEntries(
          Object.entries(v as Record<string, unknown>).filter(([tk]) => !["knip", "c8", "trivy"].includes(tk)),
        );
      } else {
        out[k] = v;
      }
    }
    return JSON.stringify(out);
  }
  if (path === "stryker.config.json") {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const out = Object.fromEntries(Object.entries(parsed).filter(([k]) => k !== "timeoutFactor"));
    return JSON.stringify(out);
  }
  return text;
}

function computeCanonicalTestHash(
  files: Record<string, string>,
  tools: Record<string, string> = {},
  recipe: 3 | 4 = 3,
): string {
  const policies = Object.keys(files)
    .sort()
    .filter((p) => recipe === 3 || (p !== "knip.json" && p !== ".superman/ci/mutation-dispositions.json"))
    .map((p): [string, string] => {
      const content = recipe === 4 ? projectTestFileForV4(p, files[p]) : files[p];
      const bytes = Buffer.from(content, "utf8");
      const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      return [p, `100644 blob ${oid}\t${p}\0`];
    });
  const effectiveTools =
    recipe === 4
      ? Object.fromEntries(Object.entries(tools).filter(([k]) => !["knip", "c8", "trivy"].includes(k)))
      : tools;
  return sha256(
    JSON.stringify({
      schema: recipe === 3 ? "superman.bootstrap-quality/3" : "superman.bootstrap-quality/4",
      tools: effectiveTools,
      policies,
      scopes: {
        duplication: ["src/**/*.ts"],
        mutation: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequest: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestSelection: "changed-files",
      },
      execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
      critical: [],
      ...(recipe === 3 ? { checker: "superman-cli", snapshotRunner: "superman-cli" } : {}),
    }),
  );
}

const VIRTUAL_STAGE_FILES = {
  ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5 }),
  "biome.json": VALID_BIOME_CONFIG,
  "knip.json": JSON.stringify({ entry: ["src/feature.ts"] }),
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "stryker.config.json": JSON.stringify({
    testRunner: "vitest",
    incremental: false,
    mutator: { excludedMutations: ["StringLiteral"] },
  }),
};
const VIRTUAL_STAGE_HASH = computeCanonicalTestHash(VIRTUAL_STAGE_FILES, {}, 3);
const VIRTUAL_STAGE_HASH_V4 = computeCanonicalTestHash(VIRTUAL_STAGE_FILES, {}, 4);

function makeRatchetProfile(profile: "product" | "broad", filesMap: Record<string, string>, jscpdPct?: number) {
  const files = Object.fromEntries(Object.entries(filesMap).map(([k, v]) => [k, sha256(v)]));
  return {
    profile,
    engine: "stryker",
    scope: profile === "broad" ? "whole-operational" : "src/**/*.ts",
    lane: profile === "broad" ? "broad" : "corpus",
    qualityInputsHash: VIRTUAL_STAGE_HASH,
    sourceDigest: computeSourceDigest(files),
    files,
    mutationScore: 100,
    ...(jscpdPct !== undefined ? { jscpdPct } : {}),
    counts: {
      Killed: 1,
      Survived: 0,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      totalMutants: 1,
    },
    receiptRef: {
      receiptDigest: "c".repeat(64),
      verdict: "pass",
      inputIntegrityStatus: "pass",
      gateStatus: "pass",
      reportPresent: true,
    },
    dispositions: [],
  };
}

type VirtualStageOpts = {
  files?: Record<string, string>;
  baseFiles?: string[];
  candidateFiles?: string[];
  changedFiles?: string[];
  baseBlobs?: Record<string, string>;
  candBlobs?: Record<string, string>;
  statusReplies?: Reply[];
  lsTreeBaseReply?: Reply;
  lsTreeCandReply?: Reply;
  diffNameReply?: Reply;
  diffUnifiedReply?: Reply;
  failShowSpecs?: ReadonlySet<string>;
  archgateReply?: Reply;
  knipReply?: Reply;
  jscpdPct?: number;
  jscpdExitStatus?: number;
  vitestReply?: Reply;
  extraRows?: Row[];
  censusCatFileFromRows?: boolean;
};

function setupVirtualStage(opts: VirtualStageOpts = {}) {
  const root = mkdtempSync(join(tmpdir(), "superman-vstage-"));
  directories.push(root);
  const defaultFiles: Record<string, string> = {
    "src/feature.ts": "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
    "test/feature.test.ts": "export const ok = true;\n",
    "biome.json": VALID_BIOME_CONFIG,
    "knip.json": JSON.stringify({ entry: ["src/feature.ts"] }),
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "stryker.config.json": JSON.stringify({
      testRunner: "vitest",
      incremental: false,
      mutator: { excludedMutations: ["StringLiteral"] },
    }),
    ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5 }),
    ".superman/ci/tool-assets.json": JSON.stringify({
      deno: {
        version: "2.9.8",
        "linux-x64": VALID_ASSET_ENTRY,
        "linux-arm64": VALID_ASSET_ENTRY,
        "darwin-arm64": VALID_ASSET_ENTRY,
      },
    }),
    ...opts.files,
  };
  for (const [rel, content] of Object.entries(defaultFiles)) writeFile(root, rel, content);
  const allTracked = Object.keys(defaultFiles).sort();
  const baseFiles = opts.baseFiles ?? allTracked;
  const candidateFiles = opts.candidateFiles ?? allTracked;
  const changedFiles = opts.changedFiles ?? [];
  let statusIdx = 0;
  let lsTreeCalls = 0;
  const rows: Row[] = [
    ...(opts.extraRows ?? []),
    [
      ({ program, args }) => program === "git" && args[0] === "status",
      () => {
        const replies = opts.statusReplies ?? [{ stdout: "" }];
        const reply = replies[Math.min(statusIdx, replies.length - 1)];
        statusIdx += 1;
        return reply;
      },
    ],
    [
      ({ program, args }) => program === "git" && args[0] === "ls-tree",
      ({ args }) => {
        const sha = args.at(-1);
        lsTreeCalls += 1;
        if (sha === SHA_BASE && (opts.lsTreeBaseReply !== undefined || lsTreeCalls === 1)) {
          return opts.lsTreeBaseReply ?? { stdout: `${baseFiles.join("\0")}\0` };
        }
        return opts.lsTreeCandReply ?? { stdout: `${candidateFiles.join("\0")}\0` };
      },
    ],
    [
      ({ program, args }) => program === "git" && args[0] === "diff" && args.includes("--name-only"),
      opts.diffNameReply ?? { stdout: changedFiles.length ? `${changedFiles.join("\0")}\0` : "" },
    ],
    [
      ({ program, args }) => program === "git" && args[0] === "diff" && args.includes("--unified=0"),
      opts.diffUnifiedReply ?? { stdout: "@@ -1,3 +1,3 @@\n-  return a + b;\n+  return a + b + 0;\n" },
    ],
    [
      ({ program, args }) => program === "git" && args[0] === "show",
      ({ args }) => {
        const spec = args[1] ?? "";
        if (opts.failShowSpecs?.has(spec)) return { status: 128, stderr: `missing ${spec}` };
        const colon = spec.indexOf(":");
        const rev = spec.slice(0, colon);
        const file = spec.slice(colon + 1);
        const map = rev === SHA_BASE ? { ...defaultFiles, ...opts.baseBlobs } : { ...defaultFiles, ...opts.candBlobs };
        return Object.hasOwn(map, file) ? { stdout: map[file] } : { status: 128, stderr: "" };
      },
    ],
    [
      ({ program, args }) =>
        (isBinary(program, "archgate", "ARCHGATE_BIN") || args.includes("archgate")) && args.includes("--version"),
      { stdout: "0.28.4\n" },
    ],
    [
      ({ program, args }) =>
        (isBinary(program, "archgate", "ARCHGATE_BIN") || args.includes("archgate")) && args.includes("check"),
      opts.archgateReply ?? { status: 0, stdout: JSON.stringify({ pass: true, totalViolations: 0, results: [] }) },
    ],
    [({ program, args }) => (program === "tsrs" || args.includes("tsrs")) && args.includes("--noEmit"), { stdout: "" }],
    [
      ({ program, args }) => (program === "deno" || program.endsWith("/deno")) && args[0] === "--version",
      { stdout: "deno 2.9.8\n" },
    ],
    [({ program, args }) => (program === "deno" || program.endsWith("/deno")) && args[0] === "check", { stdout: "" }],
    [
      ({ program, args }) => program === "vitest" || args.includes("vitest"),
      opts.vitestReply ?? {
        stdout: JSON.stringify({
          numTotalTestSuites: 1,
          numPassedTestSuites: 1,
          numFailedTestSuites: 0,
          numTotalTests: 2,
          numPassedTests: 2,
          numFailedTests: 0,
          numPendingTests: 0,
          success: true,
        }),
      },
    ],
    [({ args }) => args.includes("knip") && args.includes("--version"), { stdout: "6.4.0\n" }],
    [({ args }) => args.includes("knip"), opts.knipReply ?? { stdout: JSON.stringify({ issues: [] }) }],
    [({ args }) => args.includes("biome") && args.includes("--version"), { stdout: "Version: 2.4.10\n" }],
    [({ args }) => args.includes("biome") && args.includes("ci"), { stdout: JSON.stringify({ diagnostics: [] }) }],
    [
      ({ program, args }) => isBinary(program, "trivy", "TRIVY_BIN") && args[0] === "--version",
      { stdout: "Version: 0.69.3\n" },
    ],
    [
      ({ program, args }) => isBinary(program, "trivy", "TRIVY_BIN") && args[0] === "fs",
      () => ({ stdout: JSON.stringify({ CreatedAt: new Date().toISOString(), Results: [] }) }),
    ],
    [({ args }) => args.includes("jscpd") && args.includes("--version"), { stdout: "jscpd 5.4.3\n" }],
    [
      ({ args }) => args.includes("jscpd") && args.includes("--output"),
      ({ args }) => {
        const outDir = args[args.indexOf("--output") + 1];
        mkdirSync(outDir, { recursive: true });
        const pct = opts.jscpdPct ?? 0;
        const stats = {
          lines: 10,
          tokens: 60,
          sources: 1,
          clones: 0,
          duplicatedLines: 0,
          duplicatedTokens: 0,
          percentage: pct,
          percentageTokens: pct,
          newClones: 0,
          newDuplicatedLines: 0,
        };
        writeFileSync(
          join(outDir, "jscpd-report.json"),
          JSON.stringify({
            duplicates: [],
            statistics: {
              detectionDate: "2026-12-07T12:00:00.000Z",
              total: stats,
              formats: { typescript: stats },
            },
          }),
        );
        return { status: opts.jscpdExitStatus ?? 0, stdout: "", stderr: opts.jscpdExitStatus ? "jscpd err" : "" };
      },
    ],
    [
      ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
      { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" },
    ],
    [
      ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
      ({ args, cwd: callCwd }) => {
        const mutIdx = args.indexOf("--mutate");
        const selectors = mutIdx >= 0 ? args[mutIdx + 1].split(",") : ["src/feature.ts"];
        const files = [...new Set(selectors.map((s) => s.split(":")[0]))];
        writeStrykerReport(callCwd ?? root, selectors, files);
        return { stdout: `Instrumented ${files.length} source file(s) with ${files.length} mutant(s)\n` };
      },
    ],
  ];
  const responder = responderHost(rows, root);
  const host = {
    Command: class {
      private readonly inner: InstanceType<ExecHost["Command"]>;
      constructor(
        private readonly program: string,
        private readonly options: ConstructorParameters<ExecHost["Command"]>[1],
      ) {
        this.inner = new responder.host.Command(program, options);
      }
      spawn() {
        if (
          opts.censusCatFileFromRows ||
          this.program !== "git" ||
          this.options.args[0] !== "cat-file" ||
          !this.options.args.some((arg) => arg.startsWith("--batch-check"))
        ) {
          return this.inner.spawn();
        }
        const decoder = new TextDecoder();
        let stdinText = "";
        let stdoutController: ReadableStreamDefaultController<Uint8Array> | undefined;
        let resolveStatus: (value: { code: number; signal: null }) => void = () => {};
        const status = new Promise<{ code: number; signal: null }>((resolve) => {
          resolveStatus = resolve;
        });
        const stdout = new ReadableStream<Uint8Array>({
          start(controller) {
            stdoutController = controller;
          },
        });
        const stderr = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        });
        const stdin = new WritableStream<Uint8Array>({
          write(chunk) {
            stdinText += decoder.decode(chunk, { stream: true });
          },
          close() {
            stdinText += decoder.decode();
            const entries = stdinText.split("\0").filter(Boolean);
            const records = entries.map((entry) => {
              const colon = entry.indexOf(":");
              const sha = entry.slice(0, colon);
              const file = entry.slice(colon + 1);
              const map =
                sha === SHA_BASE ? { ...defaultFiles, ...opts.baseBlobs } : { ...defaultFiles, ...opts.candBlobs };
              if (!Object.hasOwn(map, file)) return `${entry} missing`;
              const bytes = Buffer.from(map[file] ?? "", "utf8");
              const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
              return `${oid} blob ${bytes.length}`;
            });
            if (records.length) stdoutController?.enqueue(new TextEncoder().encode(`${records.join("\0")}\0`));
            stdoutController?.close();
            resolveStatus({ code: 0, signal: null });
          },
        });
        return { pid: 1, stdin, stdout, stderr, status, kill() {} };
      }
    } as unknown as ExecHost["Command"],
    kill: responder.host.kill,
    cwd: responder.host.cwd,
  };
  const calls = responder.calls;
  return { root, host, calls };
}

describe("stageQuality exhaustive branch and policy coverage", () => {
  test("evaluateFullStageQuality passes G5 with the default policy settings and jscpd 5.4.3 when bootstrap.json is absent", async () => {
    const noBoot = setupVirtualStage({
      files: {
        "superman.ratchet.json": JSON.stringify({
          jscpdPct: 0,
          mutationScore: 95,
          qualityInputsHash: VIRTUAL_STAGE_HASH_V4,
        }),
      },
    });
    const g5Default = await evaluateFullStageQuality({
      root: noBoot.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: noBoot.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g5Default.code, g5Default.stderr).toBe(0);
    expect(g5Default.results[0]).toMatchObject({ gate: "G5", status: "pass", toolVersion: "5.4.3" });
  });

  test("evaluateFullStageQuality refuses malformed bootstrap.json, invalid declarations, invalid ruleDeclarations, invalid critical cases, and invalid stage policies", async () => {
    for (const [content, expectedReason, gate] of [
      ["{bad", "malformed JSON", undefined],
      ["[]", "must be a JSON object", "G10"],
    ] as const) {
      const badBoot = setupVirtualStage({ files: { ".superman/ci/bootstrap.json": content } });
      const res = await evaluateFullStageQuality({
        root: badBoot.root,
        stage: "pre-pr",
        baseSha: SHA_BASE,
        evaluatedSha: SHA_BASE,
        branch: "ticket/demo-01",
        leg: "linux-x64",
        gate,
        host: badBoot.host,
        env: {},
        now: FIXED_NOW,
      });
      expect(res.code).toBe(1);
      expect(res.satisfiesFullBar).toBe(false);
      expect(res.stderr).toContain(expectedReason);
      expect(res.selected).toEqual([gate ?? "pre-pr"]);
    }

    const invalidDecls: [unknown, string][] = [
      [42, "GC01: declarations must be an object or array"],
      [{ G12: "not-object" }, "GC01: invalid stage map for G12"],
      [{ G12: { "pre-pr": "not-object" } }, "GC01: invalid declaration for G12/pre-pr"],
      [{ G12: { "pre-pr": { status: "unarmed", reason: "  " } } }, "GC01: invalid declaration for G12/pre-pr"],
      [{ G12: { "pre-pr": { status: "pass", reason: "nope" } } }, "GC01: invalid status pass for G12/pre-pr"],
      [[null], "GC01: declaration missing gate or stage"],
      [[{ stage: "pre-pr", status: "n/a", reason: "x" }], "GC01: declaration missing gate or stage"],
      [[{ gate: "G12", status: "unarmed", reason: "x" }], "GC01: declaration missing gate or stage"],
      [[{ gate: "G12", stage: "pre-pr", status: "fail", reason: "x" }], "GC01: invalid status fail for G12/pre-pr"],
    ];
    for (const [declarations, err] of invalidDecls) {
      const repo = setupVirtualStage({ files: { ".superman/ci/bootstrap.json": JSON.stringify({ declarations }) } });
      const res = await evaluateFullStageQuality({
        root: repo.root,
        stage: "pre-pr",
        baseSha: SHA_BASE,
        evaluatedSha: SHA_BASE,
        branch: "ticket/demo-01",
        leg: "linux-x64",
        gate: "G12",
        host: repo.host,
        env: {},
        now: FIXED_NOW,
      });
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(err);
    }

    for (const [ruleDeclarations, err] of [
      ["bad", "GC01: ruleDeclarations must be an array"],
      [[null], "GC01: invalid rule declaration"],
      [[{ rule: "", stage: "pre-pr", reason: "ok" }], "GC01: invalid rule declaration"],
      [[{ rule: "SUP-007", stage: "", reason: "ok" }], "GC01: invalid rule declaration"],
      [[{ rule: "SUP-007", stage: "pre-pr", reason: "   " }], "GC01: invalid rule declaration"],
    ] as const) {
      const repo = setupVirtualStage({
        files: { ".superman/ci/bootstrap.json": JSON.stringify({ ruleDeclarations }) },
      });
      const res = await evaluateFullStageQuality({
        root: repo.root,
        stage: "pre-pr",
        baseSha: SHA_BASE,
        evaluatedSha: SHA_BASE,
        branch: "ticket/demo-01",
        leg: "linux-x64",
        gate: "G1",
        host: repo.host,
        env: {},
        now: FIXED_NOW,
      });
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(err);
    }

    for (const badCritical of [
      "not-an-array",
      [null],
      [{ id: "", module: "src/a.ts", case: "test/no-id.test.ts", runner: "vitest" }],
      [{ id: "c-nomod", module: "", case: "test/no-mod.test.ts", runner: "vitest" }],
      [{ id: "c-nocase", module: "src/a.ts", case: "", runner: "vitest" }],
      [{ id: "c0", module: "src/a.ts", case: "test/jest.test.ts", runner: "jest" }],
    ]) {
      const badCritRepo = setupVirtualStage({
        files: {
          ".superman/ci/bootstrap.json": JSON.stringify({ quality: { mutation: { critical: badCritical } } }),
        },
      });
      const badCritRes = await evaluateFullStageQuality({
        root: badCritRepo.root,
        stage: "ci",
        baseSha: SHA_BASE,
        evaluatedSha: SHA_BASE,
        branch: "main",
        leg: "linux-x64",
        gate: "G6",
        host: badCritRepo.host,
        env: {},
        now: FIXED_NOW,
      });
      expect(badCritRes.code).toBe(1);
      expect(badCritRes.results[0]).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
      expect(badCritRes.stderr).toContain("quality.mutation.critical");
    }

    const badStage = setupVirtualStage({
      files: {
        ".superman/ci/bootstrap.json": JSON.stringify({
          stages: { "pre-pr": { feedback: "full", scope: "staged", gates: ["G10"] } },
        }),
      },
    });
    const badStageRes = await evaluateFullStageQuality({
      root: badStage.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      host: badStage.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(badStageRes.code).toBe(1);
    expect(badStageRes.selected).toEqual(["pre-pr"]);
    expect(badStageRes.stderr).toContain("policy-refusal");
  });

  test("evaluateFullStageQuality applies array declarations, array delegations, ruleDeclarations, and valid vitest/node-test critical cases and returns partial-feedback on a scoped CI n/a run", async () => {
    const richBoot = setupVirtualStage({
      archgateReply: {
        status: 0,
        stdout: JSON.stringify({ pass: true, totalViolations: 0, results: [], unarmed: ["SUP-007"] }),
      },
      extraRows: [
        [
          ({ program, args }) => program === "node" && args.includes("--test"),
          { stdout: "ok 1 - crit\n# tests 1\n# pass 1\n# fail 0\n" },
        ],
      ],
      files: {
        "superman.config.json": configTemplate({
          repoKind: "ts",
          repo: "r3dlex/demo",
          approver: "alice",
          appId: 12345,
          appSlug: "demo-bot",
          requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
        }),
        ".superman/ci/bootstrap.json": JSON.stringify({
          tools: { archgate: "0.28.4", biome: "2.4.10", trivy: "0.69.3", ignoredNum: 99 },
          policyInputs: [".jscpd.json", 123],
          declarations: [
            { gate: "G12", stage: "ci", leg: "darwin-arm64", status: "unarmed", reason: "wiki ticket 28" },
            { gate: "G7", stage: "ci", status: "n/a", reason: "skills inactive" },
          ],
          ruleDeclarations: [
            { rule: "SUP-007", stage: "ci", leg: "darwin-arm64", reason: "no trivyignore tracked" },
            { rule: "SUP-009", stage: "pre-pr", reason: "fallback leg rule" },
          ],
          delegations: [
            null,
            { leg: "darwin-arm64", delegatedTo: "linux-x64", reason: "missing stage" },
            { stage: "ci", delegatedTo: "linux-x64", reason: "missing leg" },
            { stage: "pre-pr", leg: "darwin-arm64", delegatedTo: "linux-x64", reason: "bad stage" },
            { stage: "ci", leg: "darwin-arm64", reason: "missing delegatedTo" },
            { stage: "ci", leg: "darwin-arm64", delegatedTo: "linux-x64", reason: "  " },
            { stage: "ci", leg: "darwin-arm64", delegatedTo: "linux-x64", reason: "delegated via array" },
          ],
          quality: {
            mutation: {
              scope: ["src/**/*.ts"],
              critical: [
                { id: "c1", module: "src/feature.ts", case: "test/crit-vitest.test.ts", runner: "vitest" },
                { id: "c2", module: "src/feature.ts", case: "test/crit-node.test.ts", runner: "node-test" },
              ],
            },
          },
        }),
      },
    });
    const g1Unarmed = await evaluateFullStageQuality({
      root: richBoot.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "darwin-arm64",
      gate: "G1",
      host: richBoot.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g1Unarmed.code).toBe(0);
    expect(g1Unarmed.unarmed).toEqual([{ rule: "SUP-007", reason: "no trivyignore tracked" }]);

    const g11ArrayDel = await evaluateFullStageQuality({
      root: richBoot.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "darwin-arm64",
      gate: "G11",
      host: richBoot.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g11ArrayDel.results[0]).toMatchObject({
      gate: "G11",
      status: "n/a",
      delegatedTo: "linux-x64",
      reason: "delegated via array",
    });
    expect(g11ArrayDel.declarations).toEqual([
      {
        gate: "G11",
        stage: "ci",
        leg: "darwin-arm64",
        status: "n/a",
        reason: "delegated via array",
        delegatedTo: "linux-x64",
      },
    ]);
    expect(g11ArrayDel.verdict).toBe("partial-feedback");
    expect(g11ArrayDel.code).toBe(0);

    const callsBeforeCrit = richBoot.calls.length;
    const g6Crit = await evaluateFullStageQuality({
      root: richBoot.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "darwin-arm64",
      gate: "G6",
      host: richBoot.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g6Crit.results[0].gate).toBe("G6");
    const critCasesRun = richBoot.calls
      .slice(callsBeforeCrit)
      .filter((c) => c.args.includes("vitest") || (c.program === "node" && c.args.includes("--test")))
      .map((c) => c.args.at(-1));
    expect(critCasesRun).toEqual(["test/crit-vitest.test.ts", "test/crit-node.test.ts"]);

    const g12ArrayDecl = await evaluateFullStageQuality({
      root: richBoot.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "darwin-arm64",
      gate: "G12",
      host: richBoot.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g12ArrayDecl.results[0]).toEqual({ gate: "G12", status: "unarmed", reason: "wiki ticket 28" });
    const g7ArrayDecl = await evaluateFullStageQuality({
      root: richBoot.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "darwin-arm64",
      gate: "G7",
      host: richBoot.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g7ArrayDecl.results[0]).toEqual({ gate: "G7", status: "n/a", reason: "skills inactive" });
  });

  test("evaluateFullStageQuality runs only the gates a stage lists and applies an object delegation beside malformed entries", async () => {
    const objDelRepo = setupVirtualStage({
      files: {
        ".superman/ci/bootstrap.json": JSON.stringify({
          stages: {
            "pre-commit": { feedback: "partial", scope: "staged", gates: [] },
            "pre-pr": { feedback: "partial", scope: "staged", gates: ["G10"] },
            ci: { feedback: "partial", scope: "staged", gates: ["G10"] },
            nightly: {
              feedback: "full",
              scope: "full",
              gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
            },
          },
          delegations: {
            G11: {
              ci: {
                "bad-non-obj": "invalid",
                "bad-empty": { delegatedTo: "linux-x64", reason: "" },
                "darwin-arm64": { delegatedTo: "linux-x64", reason: "canon ci" },
              },
            },
          },
        }),
      },
    });
    const policySpyCalls: string[] = [];
    const partialFull = await evaluateFullStageQuality({
      root: objDelRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "darwin-arm64",
      host: objDelRepo.host,
      env: {},
      now: FIXED_NOW,
      evaluatePolicyGate: async (gate: string) => {
        policySpyCalls.push(gate);
        return { gate, status: "pass" };
      },
    });
    expect(partialFull.code).toBe(0);
    expect(partialFull.selected).toEqual(["G10"]);
    expect(policySpyCalls).toEqual([]);
    const objDelG11 = await evaluateFullStageQuality({
      root: objDelRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "darwin-arm64",
      gate: "G11",
      host: objDelRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(objDelG11.results[0]).toMatchObject({
      gate: "G11",
      status: "n/a",
      delegatedTo: "linux-x64",
      reason: "canon ci",
    });
  });

  test("evaluateFullStageQuality allows a missing tool-assets.json on pre-pr, refuses it on ci, and refuses malformed or schema-invalid tool-assets.json", async () => {
    const noAssets = setupVirtualStage({
      candidateFiles: ["src/feature.ts", "test/feature.test.ts", "biome.json"],
    });
    rmSync(join(noAssets.root, ".superman/ci/tool-assets.json"));
    const prePrOk = await evaluateFullStageQuality({
      root: noAssets.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: noAssets.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(prePrOk.code).toBe(0);

    const ciMissing = await evaluateFullStageQuality({
      root: noAssets.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      host: noAssets.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(ciMissing.code).toBe(1);
    expect(ciMissing.selected).toEqual(["G1"]);
    expect(ciMissing.stderr).toContain("GC05: missing .superman/ci/tool-assets.json");

    const malformedAssets = setupVirtualStage({ files: { ".superman/ci/tool-assets.json": "{bad" } });
    const malRes = await evaluateFullStageQuality({
      root: malformedAssets.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: malformedAssets.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(malRes.code).toBe(1);
    expect(malRes.stderr).toContain("GC05: malformed .superman/ci/tool-assets.json");

    const emptyAssets = setupVirtualStage({ files: { ".superman/ci/tool-assets.json": "{}" } });
    const emptyRes = await evaluateFullStageQuality({
      root: emptyAssets.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: emptyAssets.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(emptyRes.code).toBe(1);
    expect(emptyRes.stderr).toContain("GC05:");
  });

  test("evaluateFullStageQuality admits a candidate tool asset with SUPERMAN_ALLOW_CANDIDATE_ASSETS=1, ignores one for another leg, and refuses a macos-arm64 candidate on the darwin-arm64 leg", async () => {
    const candAssets = setupVirtualStage({
      files: {
        ".superman/ci/tool-assets.json": JSON.stringify({
          deno: { version: "2.9.8", "linux-x64": { ...VALID_ASSET_ENTRY, status: "candidate" } },
        }),
      },
    });
    const candAllowed = await evaluateFullStageQuality({
      root: candAssets.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G10",
      host: candAssets.host,
      env: { SUPERMAN_ALLOW_CANDIDATE_ASSETS: "1" },
      now: FIXED_NOW,
    });
    expect(candAllowed.code).toBe(0);

    const unmatchedLeg = await evaluateFullStageQuality({
      root: candAssets.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-arm64",
      gate: "G10",
      host: candAssets.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(unmatchedLeg.code).toBe(0);

    const macKeyAssets = setupVirtualStage({
      files: {
        ".superman/ci/tool-assets.json": JSON.stringify({
          deno: { version: "2.9.8", "macos-arm64": { ...VALID_ASSET_ENTRY, status: "candidate" } },
        }),
      },
    });
    const darwinRefused = await evaluateFullStageQuality({
      root: macKeyAssets.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "darwin-arm64",
      gate: "G10",
      host: macKeyAssets.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(darwinRefused.code).toBe(1);
    expect(darwinRefused.stderr).toContain("GC05:");
  });

  test("evaluateFullStageQuality resolves leg fallbacks, default env/clock, local linux-x64 TRIVY_BIN execution, and Deno runtime identity", async () => {
    const runtimeHolder = globalThis as Record<string, unknown>;
    const runtimeKey = `De${"no"}`;
    const prevRuntime = runtimeHolder[runtimeKey];
    const prevLegEnv = process.env.SUPERMAN_LEG;
    const prevTrivyBin = process.env.TRIVY_BIN;
    try {
      delete process.env.SUPERMAN_LEG;
      runtimeHolder[runtimeKey] = { version: { deno: "2.9.8" } };
      for (const trivyBin of [undefined, "/opt/locked/trivy-bin"]) {
        if (trivyBin === undefined) delete process.env.TRIVY_BIN;
        else process.env.TRIVY_BIN = trivyBin;
        const defaultsRepo = setupVirtualStage();
        const defaultEnvRes = await evaluateFullStageQuality({
          root: defaultsRepo.root,
          stage: "pre-pr",
          baseSha: SHA_BASE,
          evaluatedSha: SHA_BASE,
          branch: "ticket/demo-01",
          gate: "G11",
          host: defaultsRepo.host,
        });
        expect(defaultEnvRes.code, defaultEnvRes.stderr).toBe(0);
        expect(defaultEnvRes.runtimeIdentity).toEqual({
          host: "deno",
          version: "2.9.8",
          denoVersion: "2.9.8",
          channel: "stable",
          nodeCompat: process.versions.node,
        });
        expect(defaultEnvRes.executionIdentity.leg).toBe(`${process.platform}-${process.arch}`);
        expect(defaultsRepo.calls.some((c) => c.program === (trivyBin ?? "trivy") && c.args[0] === "--version")).toBe(
          true,
        );
      }

      const linuxCiRepo = setupVirtualStage({
        extraRows: [
          [
            ({ program, args }) => program === "/opt/ci/trivy" && args[0] === "fs",
            () => ({ stdout: JSON.stringify({ CreatedAt: FIXED_NOW().toISOString(), Results: [] }) }),
          ],
        ],
      });
      const linuxCiRes = await evaluateFullStageQuality({
        root: linuxCiRepo.root,
        stage: "ci",
        baseSha: SHA_BASE,
        evaluatedSha: SHA_BASE,
        branch: "main",
        gate: "G11",
        host: linuxCiRepo.host,
        env: { SUPERMAN_LEG: "linux-x64", TRIVY_BIN: "/opt/ci/trivy" },
        now: FIXED_NOW,
      });
      expect(linuxCiRes.code, linuxCiRes.stderr).toBe(0);
      expect(linuxCiRes.results[0]).toMatchObject({ gate: "G11", status: "pass", toolVersion: "0.69.3" });
      expect(linuxCiRepo.calls.some((c) => c.program === "/opt/ci/trivy" && c.args[0] === "fs")).toBe(true);
    } finally {
      if (prevLegEnv !== undefined) process.env.SUPERMAN_LEG = prevLegEnv;
      else delete process.env.SUPERMAN_LEG;
      if (prevTrivyBin !== undefined) process.env.TRIVY_BIN = prevTrivyBin;
      else delete process.env.TRIVY_BIN;
      if (prevRuntime === undefined) delete runtimeHolder[runtimeKey];
      else runtimeHolder[runtimeKey] = prevRuntime;
    }
  });

  test("evaluateFullStageQuality names run 1 and attempt 1 in the receipt artifact for invalid CI run metadata, keeps a 64-digit SHA, and identifies the node runtime", async () => {
    const weirdMetaRepo = setupVirtualStage();
    const weirdMeta = await evaluateFullStageQuality({
      root: weirdMetaRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: "not-a-sha",
      branch: "main",
      gate: "G10",
      host: weirdMetaRepo.host,
      env: { SUPERMAN_LEG: "linux-x64", GITHUB_RUN_ID: "0", GITHUB_RUN_ATTEMPT: "bad" },
      now: FIXED_NOW,
    });
    expect(weirdMeta.executionIdentity).toMatchObject({
      leg: "linux-x64",
      runId: "0",
      attempt: 1,
      artifactName: "superman-receipt-1-1-not-a-sha-linux-x64",
    });
    expect(weirdMeta.runtimeIdentity).toEqual({ host: "node", version: process.versions.node });

    const sha256Meta = await evaluateFullStageQuality({
      root: weirdMetaRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: "f".repeat(64),
      branch: "main",
      leg: "linux-x64",
      gate: "G10",
      host: weirdMetaRepo.host,
      env: { GITHUB_RUN_ID: "1.5", GITHUB_RUN_ATTEMPT: "2" },
      now: FIXED_NOW,
    });
    expect(sha256Meta.executionIdentity).toMatchObject({
      attempt: 2,
      artifactName: `superman-receipt-1-2-${"f".repeat(64)}-linux-x64`,
    });
  });

  test("evaluateFullStageQuality enforces nightly preconditions on branch, detached HEAD, custom baseBranch, CI event, and GITHUB_SHA, and runs a workflow_dispatch nightly with one --no-cache", async () => {
    const nightlyRepo = setupVirtualStage();
    const wrongBranch = await evaluateFullStageQuality({
      root: nightlyRepo.root,
      stage: "nightly",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: nightlyRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(wrongBranch.code).toBe(1);
    expect(wrongBranch.selected).toEqual(["G10"]);
    expect(wrongBranch.stderr).toContain("must run on main, not ticket/demo-01");

    const detached = await evaluateFullStageQuality({
      root: nightlyRepo.root,
      stage: "nightly",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "",
      baseBranch: "trunk",
      leg: "linux-x64",
      host: nightlyRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(detached.code).toBe(1);
    expect(detached.selected).toEqual(["nightly"]);
    expect(detached.stderr).toContain("must run on trunk, not detached HEAD");

    const badEvent = await evaluateFullStageQuality({
      root: nightlyRepo.root,
      stage: "nightly",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G10",
      host: nightlyRepo.host,
      env: { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push" },
      now: FIXED_NOW,
    });
    expect(badEvent.code).toBe(1);
    expect(badEvent.stderr).toContain("CI event must be schedule or workflow_dispatch, not push");

    const badShaNightly = await evaluateFullStageQuality({
      root: nightlyRepo.root,
      stage: "nightly",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G10",
      host: nightlyRepo.host,
      env: { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "schedule", GITHUB_SHA: SHA_HEAD },
      now: FIXED_NOW,
    });
    expect(badShaNightly.code).toBe(1);
    expect(badShaNightly.stderr).toContain("GITHUB_SHA");

    const dispatchOk = await evaluateFullStageQuality({
      root: nightlyRepo.root,
      stage: "nightly",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      testArgv: ["vitest", "run", "--no-cache"],
      host: nightlyRepo.host,
      env: { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_SHA: SHA_BASE },
      now: FIXED_NOW,
    });
    expect(dispatchOk.code).toBe(0);
    const vitestCall = nightlyRepo.calls.find((c) => c.program === "vitest");
    expect(vitestCall?.args.filter((a) => a === "--no-cache")).toHaveLength(1);
  });

  test("evaluateFullStageQuality enforces legacy scalar ratchets, versioned profiles, and refuses malformed base ratchet JSON", async () => {
    const legacyRatchet = JSON.stringify({ jscpdPct: 1.5, mutationScore: 95, qualityInputsHash: VIRTUAL_STAGE_HASH });
    const legacyFail = setupVirtualStage({
      files: { "superman.ratchet.json": legacyRatchet },
      jscpdPct: 2.5,
    });
    const legacyRes = await evaluateFullStageQuality({
      root: legacyFail.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: legacyFail.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(legacyRes.code).toBe(1);
    expect(legacyRes.results[0].gate).toBe("G5");

    const featureSrc = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    const versionedRatchet = JSON.stringify({
      version: 1,
      profiles: {
        product: makeRatchetProfile("product", { "src/feature.ts": featureSrc }, 0.5),
        broad: makeRatchetProfile("broad", { "src/feature.ts": featureSrc }),
      },
    });
    const versionedRepo = setupVirtualStage({
      files: { "superman.ratchet.json": versionedRatchet },
      jscpdPct: 1.0,
    });
    const versionedRes = await evaluateFullStageQuality({
      root: versionedRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: versionedRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(versionedRes.code).toBe(1);

    const emptyProfiles = setupVirtualStage({
      files: { "superman.ratchet.json": JSON.stringify({ version: 1, profiles: {} }) },
    });
    const emptyProfilesRes = await evaluateFullStageQuality({
      root: emptyProfiles.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: emptyProfiles.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(emptyProfilesRes.code).toBe(1);
    expect(emptyProfilesRes.results[0]).toMatchObject({ gate: "G5", status: "fail", kind: "policy-refusal" });

    const badRatchet = setupVirtualStage({ baseBlobs: { "superman.ratchet.json": "{bad" } });
    const badRatchetRes = await evaluateFullStageQuality({
      root: badRatchet.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G10",
      host: badRatchet.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(badRatchetRes.code).toBe(1);
    expect(badRatchetRes.stderr).toContain("malformed superman.ratchet.json at base");

    const badRatchetFull = await evaluateFullStageQuality({
      root: badRatchet.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      host: badRatchet.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(badRatchetFull.code).toBe(1);
    expect(badRatchetFull.selected).toEqual(["ci"]);
  });

  test("evaluateFullStageQuality fails closed on baseTree, candTree, diff, and git status failures and on inputs that are dirty before the gate run", async () => {
    const baseErr = setupVirtualStage({ lsTreeBaseReply: { throwNotFound: true } });
    const baseErrRes = await evaluateFullStageQuality({
      root: baseErr.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      host: baseErr.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(baseErrRes.code).toBe(1);
    expect(baseErrRes.selected).toEqual(["ci"]);
    expect(baseErrRes.stderr).toContain("ENOENT");

    const candErr = setupVirtualStage({ lsTreeCandReply: { status: 128, stderr: "" } });
    const candErrRes = await evaluateFullStageQuality({
      root: candErr.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: candErr.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(candErrRes.code).toBe(1);
    expect(candErrRes.stderr).toContain("git exit 128");

    const diffErr = setupVirtualStage({ diffNameReply: { status: 128, stderr: "diff boom\n" } });
    const diffErrRes = await evaluateFullStageQuality({
      root: diffErr.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: diffErr.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(diffErrRes.code).toBe(1);
    expect(diffErrRes.stderr).toContain("diff boom");

    const beforeFail = setupVirtualStage({ statusReplies: [{ status: 128, stderr: "status before err" }] });
    const beforeFailRes = await evaluateFullStageQuality({
      root: beforeFail.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G10",
      host: beforeFail.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(beforeFailRes.code).toBe(1);
    expect(beforeFailRes.inputIntegrity.reason).toContain("cannot inspect whole-tree before gate run");

    const afterFail = setupVirtualStage({
      statusReplies: [{ stdout: "" }, { status: 128, stderr: "status after err" }],
    });
    const afterFailRes = await evaluateFullStageQuality({
      root: afterFail.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G10",
      host: afterFail.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(afterFailRes.code).toBe(1);
    expect(afterFailRes.inputIntegrity.reason).toContain("cannot inspect whole-tree after gate run");

    const dirtyBefore = setupVirtualStage({ statusReplies: [{ stdout: "?? untracked.ts\0" }] });
    const dirtyBeforeRes = await evaluateFullStageQuality({
      root: dirtyBefore.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: dirtyBefore.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(dirtyBeforeRes.code).toBe(1);
    expect(dirtyBeforeRes.inputIntegrity.reason).toBe("gate-inputs dirty before gate run");
    expect(dirtyBeforeRes.stderr).toBe("gate-inputs dirty before gate run\n");
  });

  test("evaluateFullStageQuality runs pre-pr in an owned snapshot with node_modules, limits git status to the gate inputs, and removes the snapshot after the run", async () => {
    let capturedSnapDir = "";
    let snapHadNodeModules = false;
    const nmRepo = setupVirtualStage({
      extraRows: [
        [
          ({ args }) => args.includes("biome") && args.includes("ci"),
          ({ cwd: callCwd }) => {
            capturedSnapDir = callCwd ?? "";
            snapHadNodeModules = Boolean(callCwd && existsSync(join(callCwd, "node_modules")));
            return { stdout: JSON.stringify({ diagnostics: [] }) };
          },
        ],
      ],
    });
    mkdirSync(join(nmRepo.root, "node_modules"), { recursive: true });
    const nmRes = await evaluateFullStageQuality({
      root: nmRepo.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: nmRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(nmRes.code).toBe(0);
    expect(capturedSnapDir).not.toBe("");
    expect(capturedSnapDir).not.toBe(nmRepo.root);
    expect(snapHadNodeModules).toBe(true);
    expect(existsSync(capturedSnapDir)).toBe(false);
    const statusCall = nmRepo.calls.find((c) => c.program === "git" && c.args[0] === "status");
    expect(statusCall?.args).toContain("--");
    expect(statusCall?.args).toContain("src");
  });

  test("evaluateFullStageQuality reads bootstrap.json from the owned pre-pr snapshot instead of an uncommitted change in root", async () => {
    const tamperRepo = setupVirtualStage();
    writeFile(tamperRepo.root, ".superman/ci/bootstrap.json", "{corrupted-uncommitted");
    const tamperRes = await evaluateFullStageQuality({
      root: tamperRepo.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: tamperRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(tamperRes.code, tamperRes.stderr).toBe(0);
  });

  test("evaluateFullStageQuality fails pre-pr closed as incomplete-report when a blob of the evaluated commit cannot be read for the snapshot", async () => {
    const badBlobPrePr = setupVirtualStage({ failShowSpecs: new Set([`${SHA_BASE}:src/feature.ts`]) });
    const badBlobRes = await evaluateFullStageQuality({
      root: badBlobPrePr.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: badBlobPrePr.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(badBlobRes.code).toBe(1);
    expect(badBlobRes.results[0]).toMatchObject({ gate: "G10", status: "fail", kind: "incomplete-report" });
    expect(badBlobRes.stderr).toContain("failed to materialize evaluated commit snapshot");
  });

  test("evaluateFullStageQuality removes the pre-pr snapshot directory inside an isolated env.TMPDIR when writing the snapshot throws", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-snap-isolated-")));
    try {
      let seenDuringWrite: string[] = [];
      const collidePrePr = setupVirtualStage({
        candidateFiles: ["collide", "collide/child.ts"],
        candBlobs: { collide: "file-content", "collide/child.ts": "nested" },
        extraRows: [
          [
            ({ program, args }) => program === "git" && args[0] === "show" && args[1] === `${SHA_HEAD}:collide`,
            () => {
              seenDuringWrite = readdirSync(isolatedTmp).filter((n) => n.startsWith("superman-snap-"));
              return { stdout: "file-content" };
            },
          ],
        ],
      });
      await expect(
        evaluateFullStageQuality({
          root: collidePrePr.root,
          stage: "pre-pr",
          baseSha: SHA_BASE,
          evaluatedSha: SHA_HEAD,
          branch: "ticket/demo-01",
          leg: "linux-x64",
          gate: "G10",
          host: collidePrePr.host,
          env: { TMPDIR: isolatedTmp },
          now: FIXED_NOW,
        }),
      ).rejects.toThrow();
      expect(seenDuringWrite).toHaveLength(1);
      expect(readdirSync(isolatedTmp)).toEqual([]);
    } finally {
      rmSync(isolatedTmp, { recursive: true, force: true });
    }
  });

  test("evaluateFullStageQuality fails G6 closed as incomplete-report when materializeBaseSnapshot cannot read a base blob", async () => {
    const g6FailSnap = setupVirtualStage({
      changedFiles: ["src/feature.ts"],
      diffUnifiedReply: { status: 128, stderr: "diff err" },
      failShowSpecs: new Set([`${SHA_BASE}:src/feature.ts`, `${SHA_HEAD}:.jscpd.json`]),
      files: {
        ".superman/ci/bootstrap.json": JSON.stringify({
          tools: { stryker: "10.1.1", typescript: "5.9.3" },
          policyInputs: [".jscpd.json"],
          quality: { mutation: { scope: ["src/**/*.ts"], budget: 300, critical: [] } },
        }),
      },
    });
    const g6FailSnapRes = await evaluateFullStageQuality({
      root: g6FailSnap.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G6",
      host: g6FailSnap.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g6FailSnapRes.code).toBe(1);
    expect(g6FailSnapRes.results[0]).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  });

  test("evaluateFullStageQuality still passes G6 when the unified diff cannot be read", async () => {
    const g6DiffFail = setupVirtualStage({
      changedFiles: ["src/feature.ts"],
      diffUnifiedReply: { status: 128, stderr: "diff err" },
      files: {
        ".superman/ci/bootstrap.json": JSON.stringify({
          tools: { stryker: "10.1.1", typescript: "5.9.3" },
          policyInputs: [".jscpd.json"],
          quality: { mutation: { scope: ["src/**/*.ts"], budget: 300, critical: [] } },
        }),
      },
    });
    const g6DiffFailRes = await evaluateFullStageQuality({
      root: g6DiffFail.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G6",
      host: g6DiffFail.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g6DiffFailRes.code, g6DiffFailRes.stderr).toBe(0);
  });

  test("evaluateFullStageQuality refuses a nightly G6 without activatedAt when a policy input blob is missing", async () => {
    const nightlyMissingBlob = setupVirtualStage({
      failShowSpecs: new Set([`${SHA_BASE}:.jscpd.json`]),
      files: {
        ".superman/ci/bootstrap.json": JSON.stringify({
          policyInputs: [".jscpd.json"],
        }),
      },
    });
    const nMissingRes = await evaluateFullStageQuality({
      root: nightlyMissingBlob.root,
      stage: "nightly",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G6",
      host: nightlyMissingBlob.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(nMissingRes.code).toBe(1);
    expect(nMissingRes.stderr).toContain("activatedAt");
  });

  const validStageCoveragePolicy = JSON.stringify({
    version: 1,
    target: 100,
    minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
    inventories: { product: ["src/**/*.ts"] },
    exclude: ["**/*.test.ts", "test/**", ".superman/**", "superman.config.json"],
  });

  test("evaluateFullStageQuality G2 refuses malformed or schema-invalid coverage.json, missing tracked files, and missing coverage-summary.json", async () => {
    const badCovPolicy = setupVirtualStage({ files: { ".superman/ci/coverage.json": "{bad" } });
    const g2BadPol = await evaluateFullStageQuality({
      root: badCovPolicy.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      host: badCovPolicy.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g2BadPol.code).toBe(1);
    expect(g2BadPol.results[0]).toMatchObject({ gate: "G2", status: "fail", kind: "policy-refusal" });

    const invalidCovSchema = setupVirtualStage({
      files: { ".superman/ci/coverage.json": JSON.stringify({ version: 1 }) },
    });
    const g2InvalidPol = await evaluateFullStageQuality({
      root: invalidCovSchema.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      host: invalidCovSchema.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g2InvalidPol.code).toBe(1);
    expect(g2InvalidPol.results[0]).toMatchObject({ gate: "G2", status: "fail", kind: "policy-refusal" });
    expect(g2InvalidPol.stderr).toContain("coverage policy:");

    const ghostCov = setupVirtualStage({
      files: { ".superman/ci/coverage.json": validStageCoveragePolicy },
      candidateFiles: ["src/feature.ts", "src/ghost.ts", "test/feature.test.ts"],
    });
    const g2Ghost = await evaluateFullStageQuality({
      root: ghostCov.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      host: ghostCov.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g2Ghost.code).toBe(1);
    expect(g2Ghost.results[0]).toMatchObject({ gate: "G2", status: "fail", kind: "incomplete-report" });
    expect(g2Ghost.stderr).toContain("unreadable inventoried file src/ghost.ts");

    const noSummary = setupVirtualStage({ files: { ".superman/ci/coverage.json": validStageCoveragePolicy } });
    const g2NoSum = await evaluateFullStageQuality({
      root: noSummary.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      host: noSummary.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g2NoSum.code).toBe(1);
    expect(g2NoSum.results[0]).toMatchObject({ gate: "G2", status: "fail", kind: "incomplete-report" });
    expect(g2NoSum.stderr).toContain("missing coverage summary report");
  });

  test("evaluateFullStageQuality G2 rejects malformed, symlinked, or escaping coverage summaries, missing or malformed inventories, and stale or invalid generatedAt values", async () => {
    const noSummary = setupVirtualStage({ files: { ".superman/ci/coverage.json": validStageCoveragePolicy } });
    const customSummaryPath = join(noSummary.root, ".superman-ci", "custom-summary.json");
    writeFile(noSummary.root, ".superman-ci/custom-summary.json", "{bad");
    const g2BadSum = await evaluateFullStageQuality({
      root: noSummary.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      host: noSummary.host,
      env: { SUPERMAN_COVERAGE_REPORT: customSummaryPath },
      now: FIXED_NOW,
    });
    expect(g2BadSum.code).toBe(1);
    expect(g2BadSum.results[0]).toMatchObject({ gate: "G2", status: "fail", kind: "incomplete-report" });

    const symSummary = join(noSummary.root, ".superman-ci", "sym-summary.json");
    symlinkSync(customSummaryPath, symSummary);
    const g2Sym = await evaluateFullStageQuality({
      root: noSummary.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      host: noSummary.host,
      env: { SUPERMAN_COVERAGE_REPORT: symSummary },
      now: FIXED_NOW,
    });
    expect(g2Sym.code).toBe(1);
    expect(g2Sym.results[0]).toMatchObject({ gate: "G2", status: "fail", kind: "policy-refusal" });
    expect(g2Sym.stderr).toContain("regular file");

    const outsideSummary = join(noSummary.root, "outside-summary.json");
    writeFile(noSummary.root, "outside-summary.json", JSON.stringify({ inventories: [] }));
    const g2Traversal = await evaluateFullStageQuality({
      root: noSummary.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      host: noSummary.host,
      env: { SUPERMAN_COVERAGE_REPORT: outsideSummary },
      now: FIXED_NOW,
    });
    expect(g2Traversal.code).toBe(1);
    expect(g2Traversal.results[0]).toMatchObject({ gate: "G2", status: "fail", kind: "policy-refusal" });
    expect(g2Traversal.stderr).toContain("must stay inside .superman-ci");

    writeFile(noSummary.root, ".superman-ci/custom-summary.json", "{}");
    const g2NoInvArr = await evaluateFullStageQuality({
      root: noSummary.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      host: noSummary.host,
      env: { SUPERMAN_COVERAGE_REPORT: customSummaryPath },
      now: FIXED_NOW,
    });
    expect(g2NoInvArr.code).toBe(1);
    expect(g2NoInvArr.results[0]).toMatchObject({ gate: "G2", status: "fail", kind: "incomplete-report" });
    expect(g2NoInvArr.stderr).toContain("missing inventories array");

    for (const badInv of [
      [null],
      [{ name: "", expectedFiles: [], reportedFiles: [], totals: {} }],
      [{ name: "product", expectedFiles: "bad", reportedFiles: [], totals: {} }],
      [{ name: "product", expectedFiles: [], reportedFiles: "bad", totals: {} }],
      [{ name: "product", expectedFiles: [], reportedFiles: [], totals: null }],
    ]) {
      writeFile(noSummary.root, ".superman-ci/custom-summary.json", JSON.stringify({ inventories: badInv }));
      const res = await evaluateFullStageQuality({
        root: noSummary.root,
        stage: "ci",
        baseSha: SHA_BASE,
        evaluatedSha: SHA_BASE,
        branch: "main",
        leg: "linux-x64",
        gate: "G2",
        host: noSummary.host,
        env: { SUPERMAN_COVERAGE_REPORT: customSummaryPath },
        now: FIXED_NOW,
      });
      expect(res.code).toBe(1);
      expect(res.results[0]).toMatchObject({ gate: "G2", status: "fail", kind: "incomplete-report" });
      expect(res.stderr).toContain("malformed inventory entry");
    }

    writeFile(noSummary.root, ".superman-ci/custom-summary.json", JSON.stringify({ inventories: [] }));
    const g2EmptySum = await evaluateFullStageQuality({
      root: noSummary.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      host: noSummary.host,
      env: { SUPERMAN_COVERAGE_REPORT: customSummaryPath },
      now: FIXED_NOW,
    });
    expect(g2EmptySum.code).toBe(1);
    expect(g2EmptySum.results[0]).toMatchObject({ gate: "G2", status: "fail", kind: "policy-refusal" });
    expect(g2EmptySum.stderr).toContain("missing declared inventory product");

    for (const badGen of [123, "not-a-date", new Date(FIXED_NOW().getTime() - 60_001).toISOString()]) {
      writeFile(
        noSummary.root,
        ".superman-ci/custom-summary.json",
        JSON.stringify({ generatedAt: badGen, inventories: [] }),
      );
      const staleRes = await evaluateFullStageQuality({
        root: noSummary.root,
        stage: "ci",
        baseSha: SHA_BASE,
        evaluatedSha: SHA_BASE,
        branch: "main",
        leg: "linux-x64",
        gate: "G2",
        host: noSummary.host,
        env: { SUPERMAN_COVERAGE_REPORT: customSummaryPath },
        now: FIXED_NOW,
      });
      expect(staleRes.code).toBe(1);
      expect(staleRes.results[0]).toMatchObject({ gate: "G2", status: "fail", kind: "stale-report" });
    }
  });

  test("evaluateFullStageQuality handles G3 knip pass/fail, G5 empty corpus declared vs undeclared n/a and jscpd failures, and G7 skills pass and n/a rules", async () => {
    const knipPassRepo = setupVirtualStage();
    const g3Pass = await evaluateFullStageQuality({
      root: knipPassRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G3",
      host: knipPassRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g3Pass.code).toBe(0);
    expect(g3Pass.results[0]).toMatchObject({ gate: "G3", status: "pass", toolVersion: "6.4.0" });

    const knipFailRepo = setupVirtualStage({
      knipReply: { stdout: JSON.stringify({ issues: [{ file: "src/feature.ts", exports: [{ name: "unused" }] }] }) },
    });
    const g3Fail = await evaluateFullStageQuality({
      root: knipFailRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G3",
      host: knipFailRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g3Fail.code).toBe(1);
    expect(g3Fail.results[0].status).toBe("fail");

    const emptyCorpusDecl = setupVirtualStage({
      candidateFiles: ["test/feature.test.ts"],
      files: {
        ".superman/ci/bootstrap.json": JSON.stringify({
          declarations: { G5: { ci: { status: "n/a", reason: "empty src corpus" } } },
        }),
      },
    });
    const g5DeclaredNa = await evaluateFullStageQuality({
      root: emptyCorpusDecl.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: emptyCorpusDecl.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g5DeclaredNa.results[0]).toEqual({ gate: "G5", status: "n/a", reason: "empty src corpus" });
    expect(g5DeclaredNa.verdict).toBe("partial-feedback");
    expect(g5DeclaredNa.code).toBe(0);

    const emptyCorpusUndecl = setupVirtualStage({ candidateFiles: ["test/feature.test.ts"] });
    const g5Undecl = await evaluateFullStageQuality({
      root: emptyCorpusUndecl.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: emptyCorpusUndecl.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g5Undecl.code).toBe(1);
    expect(g5Undecl.results[0]).toMatchObject({ gate: "G5", status: "fail", kind: "policy-refusal" });

    const jscpdFail = setupVirtualStage({ jscpdExitStatus: 1 });
    const g5Fail = await evaluateFullStageQuality({
      root: jscpdFail.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: jscpdFail.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g5Fail.code).toBe(1);
    expect(g5Fail.results[0].status).toBe("fail");

    const validConfig = JSON.parse(
      readFileSync(new URL("./fixtures/config.valid.json", import.meta.url), "utf8"),
    ) as Record<string, unknown>;
    (validConfig.forge as Record<string, unknown>).repo = "acme/consumer";
    const skillsCfg = validConfig.skills as Record<string, unknown>;
    skillsCfg.pocock = ["tdd"];
    skillsCfg.overlay = ["ship"];
    (skillsCfg.catalog as Record<string, unknown>).pocockSha = "a".repeat(40);
    const g7PassRepo = setupVirtualStage({
      files: {
        "superman.config.json": JSON.stringify(validConfig),
        "superman.lock.json": JSON.stringify({
          version: 1,
          pocock: {
            repo: "mattpocock/skills",
            sha: "a".repeat(40),
            files: { "skills/engineering/tdd/SKILL.md": `sha256-${"b".repeat(64)}` },
          },
          overlay: {
            repo: "r3dlex/superman",
            version: "0.1.0",
            files: { "skills/ship/SKILL.md": `sha256-${"c".repeat(64)}` },
          },
          tools: {},
        }),
      },
    });
    const g7Pass = await evaluateFullStageQuality({
      root: g7PassRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G7",
      host: g7PassRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g7Pass.code).toBe(0);
    expect(g7Pass.results[0]).toEqual({ gate: "G7", status: "pass" });

    const g7UndeclRepo = setupVirtualStage();
    const g7Undecl = await evaluateFullStageQuality({
      root: g7UndeclRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G7",
      host: g7UndeclRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g7Undecl.code).toBe(1);
    expect(g7Undecl.results[0]).toMatchObject({ gate: "G7", status: "fail", kind: "policy-refusal" });
  });

  test("evaluateFullStageQuality enforces G4/G8/G9 policy callbacks, runs G4 and G8 before G1 without duplication, and rejects unknown or prototype-property gates", async () => {
    const polRepo = setupVirtualStage();
    const unwired = await evaluateFullStageQuality({
      root: polRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G4",
      host: polRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(unwired.code).toBe(1);
    expect(unwired.results[0]).toMatchObject({ gate: "G4", status: "fail", kind: "skipped-required-work" });

    const nightlyUndeclG4 = await evaluateFullStageQuality({
      root: polRepo.root,
      stage: "nightly",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G4",
      host: polRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(nightlyUndeclG4.code).toBe(1);
    expect(nightlyUndeclG4.results[0]).toMatchObject({ gate: "G4", status: "fail", kind: "policy-refusal" });

    const failNoReason = await evaluateFullStageQuality({
      root: polRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G8",
      host: polRepo.host,
      env: {},
      now: FIXED_NOW,
      evaluatePolicyGate: async () => ({ gate: "G8", status: "fail" }),
    });
    expect(failNoReason.code).toBe(1);
    expect(failNoReason.stderr).toBe("G8: fail\n");

    const undefinedStatus = await evaluateFullStageQuality({
      root: polRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G9",
      host: polRepo.host,
      env: {},
      now: FIXED_NOW,
      evaluatePolicyGate: async () => ({ gate: "G9" }),
    });
    expect(undefinedStatus.code).toBe(1);
    expect(undefinedStatus.verdict).toBe("fail");
    expect(undefinedStatus.annotations).toHaveLength(1);
    expect(undefinedStatus.annotations[0]).toContain("::error title=G9 (linux-x64)::");

    const badAccounting = await evaluateFullStageQuality({
      root: polRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G4",
      host: polRepo.host,
      env: {},
      now: FIXED_NOW,
      evaluatePolicyGate: async () => ({ gate: "G99", status: "pass" }),
    });
    expect(badAccounting.code).toBe(1);
    expect(badAccounting.results.at(-1)).toMatchObject({
      gate: "ci",
      status: "fail",
      kind: "incomplete-report",
    });

    const callOrder: string[] = [];
    const orderRepo = setupVirtualStage({
      files: {
        ".superman/ci/bootstrap.json": JSON.stringify({
          stages: {
            "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1"] },
            "pre-pr": { feedback: "partial", scope: "staged", gates: ["G1", "G4", "G8"] },
            ci: { feedback: "partial", scope: "staged", gates: ["G1", "G4", "G8"] },
            nightly: {
              feedback: "full",
              scope: "full",
              gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
            },
          },
        }),
      },
      extraRows: [
        [
          ({ args }) => args.includes("archgate") && args.includes("check"),
          () => {
            callOrder.push("G1");
            return { stdout: JSON.stringify({ pass: true, totalViolations: 0, results: [] }) };
          },
        ],
      ],
    });
    const orderRes = await evaluateFullStageQuality({
      root: orderRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      host: orderRepo.host,
      env: {},
      now: FIXED_NOW,
      evaluatePolicyGate: async (gate: string) => {
        callOrder.push(gate);
        return { gate, status: "pass" };
      },
    });
    expect(orderRes.code).toBe(0);
    expect(callOrder).toEqual(["G4", "G8", "G1"]);
    expect(orderRes.results.map((r: { gate: string }) => r.gate)).toEqual(["G1", "G4", "G8"]);

    for (const badGate of ["G99", "toString", "constructor"]) {
      const unknownGate = await evaluateFullStageQuality({
        root: polRepo.root,
        stage: "ci",
        baseSha: SHA_BASE,
        evaluatedSha: SHA_BASE,
        branch: "main",
        leg: "linux-x64",
        gate: badGate,
        host: polRepo.host,
        env: {},
        now: FIXED_NOW,
      });
      expect(unknownGate.code).toBe(1);
      expect(unknownGate.satisfiesFullBar).toBe(false);
      expect(unknownGate.results[0]).toMatchObject({
        gate: badGate,
        status: "fail",
        kind: "policy-refusal",
        reason: `unsupported gate ${badGate}`,
      });
    }
  });

  test("evaluateFullStageQuality isolates linux-x64 candidate asset refusal from darwin-arm64 candidates", async () => {
    const linuxCand = setupVirtualStage({
      files: {
        ".superman/ci/tool-assets.json": JSON.stringify({
          deno: { version: "2.9.8", "linux-x64": { ...VALID_ASSET_ENTRY, status: "candidate" } },
        }),
      },
    });
    const linuxRefused = await evaluateFullStageQuality({
      root: linuxCand.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G10",
      host: linuxCand.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(linuxRefused.code).toBe(1);
    expect(linuxRefused.satisfiesFullBar).toBe(false);
    expect(linuxRefused.stderr).toContain("GC05:");

    const darwinOnlyCand = setupVirtualStage({
      files: {
        ".superman/ci/tool-assets.json": JSON.stringify({
          deno: {
            version: "2.9.8",
            "linux-x64": VALID_ASSET_ENTRY,
            "darwin-arm64": { ...VALID_ASSET_ENTRY, status: "candidate" },
          },
        }),
      },
    });
    const linuxAllowed = await evaluateFullStageQuality({
      root: darwinOnlyCand.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G10",
      host: darwinOnlyCand.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(linuxAllowed.code, linuxAllowed.stderr).toBe(0);
  });

  test("evaluateFullStageQuality falls back to defaultLeg for legless ruleDeclarations and filters non-string tools and policyInputs", async () => {
    const policyRepo = setupVirtualStage({
      archgateReply: {
        status: 0,
        stdout: JSON.stringify({ pass: true, totalViolations: 0, results: [], unarmed: ["SUP-009"] }),
      },
      files: {
        "custom-policy.json": "{}\n",
        ".superman/ci/bootstrap.json": JSON.stringify({
          tools: { jscpd: 123, archgate: 99 },
          policyInputs: ["custom-policy.json", 123],
          ruleDeclarations: [{ rule: "SUP-009", stage: "pre-pr", reason: "fallback leg rule" }],
        }),
        "superman.ratchet.json": JSON.stringify({
          jscpdPct: 0,
          mutationScore: 95,
          qualityInputsHash: computeCanonicalTestHash(
            {
              "custom-policy.json": "{}\n",
              ".jscpd.json": VIRTUAL_STAGE_FILES[".jscpd.json"],
              "stryker.config.json": VIRTUAL_STAGE_FILES["stryker.config.json"],
              ".superman/ci/bootstrap.json": JSON.stringify({
                tools: { jscpd: 123, archgate: 99 },
                policyInputs: ["custom-policy.json", 123],
                ruleDeclarations: [{ rule: "SUP-009", stage: "pre-pr", reason: "fallback leg rule" }],
              }),
              "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
            },
            {},
            4,
          ),
        }),
      },
    });
    const g1FallbackLeg = await evaluateFullStageQuality({
      root: policyRepo.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G1",
      host: policyRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g1FallbackLeg.code, g1FallbackLeg.stderr).toBe(0);
    expect(g1FallbackLeg.unarmed).toEqual([{ rule: "SUP-009", reason: "fallback leg rule" }]);
    const prePrStatus = policyRepo.calls.find((c) => c.program === "git" && c.args[0] === "status");
    expect(prePrStatus?.args).toEqual([
      "status",
      "--porcelain=v1",
      "-z",
      "--",
      "src",
      "test",
      ".archgate",
      "superman.config.json",
      "superman.ratchet.json",
      ".superman/ci/bootstrap.json",
      ".superman/ci/tool-assets.json",
      "package.json",
      "pnpm-lock.yaml",
      "custom-policy.json",
    ]);

    const g5NonStringPin = await evaluateFullStageQuality({
      root: policyRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: policyRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g5NonStringPin.code, g5NonStringPin.stderr).toBe(0);
    expect(g5NonStringPin.results[0]).toMatchObject({ gate: "G5", status: "pass", toolVersion: "5.4.3" });
  });

  test("evaluateFullStageQuality passes G5 with a declared quality.duplication corpus, minTokens, and minLines instead of the defaults", async () => {
    const customJscpd = JSON.stringify({ minTokens: 75, minLines: 8 });
    const customBoot = JSON.stringify({
      quality: { duplication: { corpus: "lib/**/*.ts", minTokens: 75, minLines: 8 } },
    });
    const customDup = setupVirtualStage({
      candidateFiles: ["lib/mod.ts", "superman.ratchet.json"],
      files: {
        "lib/mod.ts": "export const x = 1;\n",
        ".jscpd.json": customJscpd,
        ".superman/ci/bootstrap.json": customBoot,
        "superman.ratchet.json": JSON.stringify({
          jscpdPct: 0,
          mutationScore: 95,
          qualityInputsHash: sha256(
            JSON.stringify({
              schema: "superman.bootstrap-quality/4",
              tools: {},
              policies: Object.entries({
                ...VIRTUAL_STAGE_FILES,
                ".jscpd.json": customJscpd,
                ".superman/ci/bootstrap.json": customBoot,
              })
                .filter(([p]) => p !== "knip.json")
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([p, text]) => {
                  const content = projectTestFileForV4(p, text);
                  const bytes = Buffer.from(content, "utf8");
                  const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
                  return [p, `100644 blob ${oid}\t${p}\0`];
                }),
              scopes: {
                duplication: ["lib/**/*.ts"],
                mutation: ["src/**/*.ts", "!**/*.test.ts"],
                pullRequest: ["src/**/*.ts", "!**/*.test.ts"],
                pullRequestSelection: "changed-files",
              },
              execution: {
                duplication: "jscpd explicit full corpus",
                mutation: "stryker inPlace force explicit files",
              },
              critical: [],
            }),
          ),
        }),
      },
    });
    const customDupRes = await evaluateFullStageQuality({
      root: customDup.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: customDup.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(customDupRes.code, customDupRes.stderr).toBe(0);
  });

  type CloneFloorStage = VirtualStageOpts & { approved?: string; declared: Record<string, unknown> };

  const duplicationPolicy = (duplication: Record<string, unknown>) => JSON.stringify({ quality: { duplication } });

  const runG5WithCloneFloors = async ({ approved, declared, ...opts }: CloneFloorStage) => {
    const jscpdText = JSON.stringify({ minTokens: declared.minTokens ?? 50, minLines: declared.minLines ?? 5 });
    const bootText = duplicationPolicy(declared);
    const floorHash = computeCanonicalTestHash(
      { ...VIRTUAL_STAGE_FILES, ".jscpd.json": jscpdText, ".superman/ci/bootstrap.json": bootText },
      {},
      4,
    );
    const ratchetText = JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: floorHash });
    const stage = setupVirtualStage({
      ...opts,
      files: {
        ".jscpd.json": jscpdText,
        ".superman/ci/bootstrap.json": bootText,
        "superman.ratchet.json": ratchetText,
        ...opts.files,
      },
      baseBlobs: {
        "superman.ratchet.json": ratchetText,
        ...(approved === undefined ? {} : { ".superman/ci/bootstrap.json": approved }),
        ...opts.baseBlobs,
      },
    });
    const outcome = await evaluateFullStageQuality({
      root: stage.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "spec/demo",
      leg: "linux-x64",
      gate: "G5",
      host: stage.host,
      env: {},
      now: FIXED_NOW,
    });
    return { outcome, scanned: stage.calls.some((call) => call.args.includes("jscpd")) };
  };

  test.each([
    { change: "a lowered token floor", declared: { minTokens: 49, minLines: 5 } },
    { change: "a raised token floor", declared: { minTokens: 51, minLines: 5 } },
    { change: "a lowered line floor", declared: { minTokens: 50, minLines: 4 } },
    { change: "a raised line floor", declared: { minTokens: 50, minLines: 6 } },
  ])("G5 refuses $change against the base commit before it scans the corpus", async ({ declared }) => {
    const { outcome, scanned } = await runG5WithCloneFloors({
      approved: duplicationPolicy({ minTokens: 50, minLines: 5 }),
      declared,
    });
    expect(outcome.code).toBe(1);
    expect(outcome.results).toEqual([
      {
        gate: "G5",
        status: "fail",
        kind: "policy-refusal",
        reason: `G5: the declared clone floors changed from 50 tokens, 5 lines to ${declared.minTokens} tokens, ${declared.minLines} lines`,
      },
    ]);
    expect(scanned).toBe(false);
  });

  test("G5 compares a base policy without clone floors by its default floors", async () => {
    const same = await runG5WithCloneFloors({
      approved: duplicationPolicy({ corpus: "src/**/*.ts" }),
      declared: { minTokens: 50, minLines: 5 },
    });
    expect(same.outcome.code, same.outcome.stderr).toBe(0);
    expect(same.scanned).toBe(true);

    const raised = await runG5WithCloneFloors({ approved: "{}", declared: { minTokens: 75, minLines: 8 } });
    expect(raised.outcome.results[0]).toMatchObject({
      status: "fail",
      kind: "policy-refusal",
      reason: "G5: the declared clone floors changed from 50 tokens, 5 lines to 75 tokens, 8 lines",
    });
  });

  test("G5 accepts a repository's own clone floors when the base commit declares the same ones", async () => {
    const { outcome, scanned } = await runG5WithCloneFloors({
      approved: duplicationPolicy({ corpus: "src/**/*.ts", minTokens: 75, minLines: 8 }),
      declared: { minTokens: 75, minLines: 8 },
    });
    expect(outcome.code, outcome.stderr).toBe(0);
    expect(scanned).toBe(true);
  });

  test("G5 accepts first declared clone floors when the base commit holds no bootstrap policy", async () => {
    const { outcome, scanned } = await runG5WithCloneFloors({
      declared: { minTokens: 75, minLines: 8 },
      baseFiles: ["src/feature.ts"],
      failShowSpecs: new Set([`${SHA_BASE}:.superman/ci/bootstrap.json`]),
    });
    expect(outcome.code, outcome.stderr).toBe(0);
    expect(scanned).toBe(true);
  });

  test.each([
    {
      state: "is unreadable",
      approved: undefined,
      failShowSpecs: new Set([`${SHA_BASE}:.superman/ci/bootstrap.json`]),
    },
    { state: "is malformed JSON", approved: "{bad", failShowSpecs: undefined },
    { state: "is not a JSON object", approved: "[]", failShowSpecs: undefined },
  ])("G5 refuses when the base bootstrap policy $state", async ({ approved, failShowSpecs }) => {
    const { outcome, scanned } = await runG5WithCloneFloors({
      approved,
      failShowSpecs,
      declared: { minTokens: 50, minLines: 5 },
    });
    expect(outcome.code).toBe(1);
    expect(outcome.results[0]).toEqual({
      gate: "G5",
      status: "fail",
      kind: "policy-refusal",
      reason: "G5: cannot read the approved clone floors from the base .superman/ci/bootstrap.json",
    });
    expect(scanned).toBe(false);
  });

  test("G5 refuses a changed clone floor even when the declared corpus is empty", async () => {
    const { outcome } = await runG5WithCloneFloors({
      approved: duplicationPolicy({ minTokens: 50, minLines: 5 }),
      declared: { corpus: "absent/**/*.ts", minTokens: 20, minLines: 5 },
    });
    expect(outcome.results[0]).toMatchObject({
      status: "fail",
      kind: "policy-refusal",
      reason: "G5: the declared clone floors changed from 50 tokens, 5 lines to 20 tokens, 5 lines",
    });
  });

  const stageFeatureSource = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
  const makeTenPctJscpdRow = (getRoot: () => string): Row => [
    ({ args }) => args.includes("jscpd") && args.includes("--output"),
    ({ args }) => {
      const outDir = args[args.indexOf("--output") + 1];
      mkdirSync(outDir, { recursive: true });
      const absFile = realpathSync(join(getRoot(), "src/feature.ts"));
      const stats = {
        lines: 100,
        tokens: 100,
        sources: 1,
        clones: 1,
        duplicatedLines: 10,
        duplicatedTokens: 10,
        percentage: 10,
        percentageTokens: 10,
        newClones: 0,
        newDuplicatedLines: 0,
      };
      const loc = {
        name: absFile,
        start: 1,
        end: 2,
        startLoc: { line: 1, column: 0, position: 0 },
        endLoc: { line: 2, column: 1, position: 10 },
      };
      writeFileSync(
        join(outDir, "jscpd-report.json"),
        JSON.stringify({
          duplicates: [
            {
              firstFile: loc,
              secondFile: loc,
              format: "typescript",
              fragment: "return a + b;",
              isNew: false,
              kind: "exact",
              lines: 10,
              tokens: 10,
            },
          ],
          statistics: {
            detectionDate: "2026-12-07T12:00:00.000Z",
            total: stats,
            formats: { typescript: stats },
          },
        }),
      );
      return { status: 0, stdout: "" };
    },
  ];

  test("evaluateFullStageQuality reports trimmed git stderr, the exit code on blank stderr, and a failure of baseTree alone as the refusal reason", async () => {
    const wsStderr = setupVirtualStage({ diffNameReply: { status: 128, stderr: "   \n" } });
    const wsRes = await evaluateFullStageQuality({
      root: wsStderr.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: wsStderr.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(wsRes.code).toBe(1);
    expect(wsRes.results[0].reason).toBe("git exit 128");

    const trimmedStderr = setupVirtualStage({ diffNameReply: { status: 128, stderr: "  diff boom \n" } });
    const trimRes = await evaluateFullStageQuality({
      root: trimmedStderr.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: trimmedStderr.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(trimRes.code).toBe(1);
    expect(trimRes.results[0].reason).toBe("diff boom");

    const baseOnlyErr = setupVirtualStage({ lsTreeBaseReply: { status: 128, stderr: "base tree missing" } });
    const baseOnlyRes = await evaluateFullStageQuality({
      root: baseOnlyErr.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: baseOnlyErr.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(baseOnlyRes.code).toBe(1);
    expect(baseOnlyRes.satisfiesFullBar).toBe(false);
    expect(baseOnlyRes.results[0].reason).toBe("base tree missing");
  });

  test("evaluateFullStageQuality reads pre-pr snapshot files in sorted order, links no node_modules when root has none, and passes when the snapshot is already removed", async () => {
    let prePrSnapDir = "";
    let prePrHasNodeModulesEntry = true;
    const sortedPrePr = setupVirtualStage({
      files: {
        "src/z.ts": "export const z = 1;\n",
        "src/a.ts": "export const a = 1;\n",
      },
      lsTreeCandReply: { stdout: "src/z.ts\0src/a.ts\0biome.json\0.superman/ci/tool-assets.json\0" },
      extraRows: [
        [
          ({ args }) => args.includes("biome") && args.includes("ci"),
          ({ cwd: callCwd }) => {
            prePrSnapDir = callCwd ?? "";
            prePrHasNodeModulesEntry = Boolean(callCwd && readdirSync(callCwd).includes("node_modules"));
            if (callCwd && callCwd !== sortedPrePr.root) rmSync(callCwd, { recursive: true, force: true });
            return { stdout: JSON.stringify({ diagnostics: [] }) };
          },
        ],
      ],
    });
    const sortedRes = await evaluateFullStageQuality({
      root: sortedPrePr.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: sortedPrePr.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(sortedRes.code, sortedRes.stderr).toBe(0);
    expect(prePrSnapDir).not.toBe(sortedPrePr.root);
    expect(prePrHasNodeModulesEntry).toBe(false);
    const srcShowOrder = sortedPrePr.calls
      .filter((c) => c.program === "git" && c.args[0] === "show" && c.args[1]?.includes(":src/"))
      .map((c) => c.args[1]?.split(":")[1]);
    expect(srcShowOrder).toEqual(["src/a.ts", "src/z.ts"]);
  });

  test("evaluateFullStageQuality runs ci directly in root and checks git status of the whole tree", async () => {
    let ciBiomeCwd = "";
    const ciRootRepo = setupVirtualStage({
      extraRows: [
        [
          ({ args }) => args.includes("biome") && args.includes("ci"),
          ({ cwd: callCwd }) => {
            ciBiomeCwd = callCwd ?? "";
            return { stdout: JSON.stringify({ diagnostics: [] }) };
          },
        ],
      ],
    });
    const ciRootRes = await evaluateFullStageQuality({
      root: ciRootRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G10",
      host: ciRootRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(ciRootRes.code, ciRootRes.stderr).toBe(0);
    expect(ciBiomeCwd).toBe(ciRootRepo.root);
    const ciStatusCall = ciRootRepo.calls.find((c) => c.program === "git" && c.args[0] === "status");
    expect(ciStatusCall?.args).toEqual(["status", "--porcelain=v1", "-z"]);
  });

  test("evaluateFullStageQuality validates legacy and versioned base ratchets, rejects higher duplication or unreadable base ratchets, and verifies base profile read-back", async () => {
    let legacyPassRoot = "";
    const legacyPassRepo = setupVirtualStage({
      files: {
        "superman.ratchet.json": JSON.stringify({
          jscpdPct: 15,
          mutationScore: 95,
          qualityInputsHash: VIRTUAL_STAGE_HASH,
        }),
      },
      extraRows: [makeTenPctJscpdRow(() => legacyPassRoot)],
    });
    legacyPassRoot = legacyPassRepo.root;
    const legacyPass = await evaluateFullStageQuality({
      root: legacyPassRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: legacyPassRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(legacyPass.code, legacyPass.stderr).toBe(0);

    let versionedPassRoot = "";
    const versionedPassRepo = setupVirtualStage({
      files: {
        "superman.ratchet.json": JSON.stringify({
          version: 1,
          profiles: { product: makeRatchetProfile("product", { "src/feature.ts": stageFeatureSource }, 15) },
        }),
      },
      extraRows: [makeTenPctJscpdRow(() => versionedPassRoot)],
    });
    versionedPassRoot = versionedPassRepo.root;
    const versionedPass = await evaluateFullStageQuality({
      root: versionedPassRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: versionedPassRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(versionedPass.code, versionedPass.stderr).toBe(0);

    let versionedFailRoot = "";
    const versionedFailRepo = setupVirtualStage({
      files: {
        "superman.ratchet.json": JSON.stringify({
          version: 1,
          profiles: { product: makeRatchetProfile("product", { "src/feature.ts": stageFeatureSource }, 5) },
        }),
      },
      extraRows: [makeTenPctJscpdRow(() => versionedFailRoot)],
    });
    versionedFailRoot = versionedFailRepo.root;
    const versionedFail = await evaluateFullStageQuality({
      root: versionedFailRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: versionedFailRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(versionedFail.code).toBe(1);
    expect(versionedFail.results[0].reason).toMatch(/10.*5|baseline|regression/iu);

    const unreadableRatchet = setupVirtualStage({
      baseFiles: ["src/feature.ts", "superman.ratchet.json"],
      failShowSpecs: new Set([`${SHA_BASE}:superman.ratchet.json`]),
    });
    const unreadableRes = await evaluateFullStageQuality({
      root: unreadableRatchet.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: unreadableRatchet.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(unreadableRes.code).toBe(1);
    expect(unreadableRes.results[0]).toMatchObject({ gate: "G5", status: "fail", kind: "policy-refusal" });
    expect(unreadableRes.stderr).toContain("could not read base superman.ratchet.json");

    const tamperedBaseProfile = setupVirtualStage({
      baseBlobs: {
        "superman.ratchet.json": JSON.stringify({
          version: 1,
          profiles: { product: makeRatchetProfile("product", { "src/feature.ts": "// wrong base bytes\n" }, 5) },
        }),
      },
    });
    const tamperedBaseProfileRes = await evaluateFullStageQuality({
      root: tamperedBaseProfile.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: tamperedBaseProfile.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(tamperedBaseProfileRes.code).toBe(1);
    expect(tamperedBaseProfileRes.stderr).toContain("invalid base superman.ratchet.json product profile");

    const missingBaseFileProfile = setupVirtualStage({
      baseBlobs: {
        "superman.ratchet.json": JSON.stringify({
          version: 1,
          profiles: { product: makeRatchetProfile("product", { "src/deleted-base.ts": "export const x = 1;\n" }, 5) },
        }),
      },
    });
    const missingBaseFileRes = await evaluateFullStageQuality({
      root: missingBaseFileProfile.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: missingBaseFileProfile.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(missingBaseFileRes.code).toBe(1);
    expect(missingBaseFileRes.stderr).toContain("missing bound source file");

    const baseProductWithDisp = makeRatchetProfile("product", { "src/feature.ts": stageFeatureSource }, 15);
    baseProductWithDisp.counts.Survived = 1;
    baseProductWithDisp.counts.totalMutants = 2;
    baseProductWithDisp.mutationScore = 50;
    baseProductWithDisp.dispositions = [
      {
        identity: "id-1",
        file: "src/feature.ts",
        kind: "equivalent",
        status: "Survived",
        approved: "2026-12-01",
        behaviour: "b",
        domain: "d",
        argument: "a",
        evidence: "e",
        assumptions: [{ path: "src/feature.ts", sha256: sha256(stageFeatureSource) }],
      },
    ] as unknown as never[];
    const validDispBaseRepo = setupVirtualStage({
      baseBlobs: {
        "superman.ratchet.json": JSON.stringify({ version: 1, profiles: { product: baseProductWithDisp } }),
      },
    });
    const validDispBaseRes = await evaluateFullStageQuality({
      root: validDispBaseRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: validDispBaseRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(validDispBaseRes.code, validDispBaseRes.stderr).toBe(0);
  });

  test("evaluateFullStageQuality G5 refuses malformed or forged candidate ratchets and allows improved duplication against an unchanged baseline", async () => {
    const badCandRatchet = setupVirtualStage({ candBlobs: { "superman.ratchet.json": "{bad" } });
    writeFile(badCandRatchet.root, "superman.ratchet.json", "{bad");
    const badCandRes = await evaluateFullStageQuality({
      root: badCandRatchet.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G5",
      host: badCandRatchet.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(badCandRes.code).toBe(1);
    expect(badCandRes.stderr).toContain("malformed candidate superman.ratchet.json");

    const forgedLegacyJson = JSON.stringify({
      jscpdPct: 5,
      mutationScore: 95,
      qualityInputsHash: VIRTUAL_STAGE_HASH_V4,
    });
    const forgedLegacy = setupVirtualStage({ candBlobs: { "superman.ratchet.json": forgedLegacyJson } });
    writeFile(forgedLegacy.root, "superman.ratchet.json", forgedLegacyJson);
    const forgedLegacyRes = await evaluateFullStageQuality({
      root: forgedLegacy.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "spec/demo-init",
      leg: "linux-x64",
      gate: "G5",
      host: forgedLegacy.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(forgedLegacyRes.code).toBe(1);
    expect(forgedLegacyRes.stderr).toContain("forged proposed jscpdPct");

    let changedForgedRoot = "";
    const changedForged = setupVirtualStage({
      changedFiles: ["superman.ratchet.json"],
      files: {
        "superman.ratchet.json": JSON.stringify({
          version: 1,
          profiles: { product: makeRatchetProfile("product", { "src/feature.ts": stageFeatureSource }, 15) },
        }),
      },
      extraRows: [makeTenPctJscpdRow(() => changedForgedRoot)],
    });
    changedForgedRoot = changedForged.root;
    const changedForgedRes = await evaluateFullStageQuality({
      root: changedForged.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G5",
      host: changedForged.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(changedForgedRes.code).toBe(1);
    expect(changedForgedRes.stderr).toContain("forged proposed jscpdPct");

    let unchangedImproveRoot = "";
    const unchangedImprove = setupVirtualStage({
      files: {
        "superman.ratchet.json": JSON.stringify({
          version: 1,
          profiles: { product: makeRatchetProfile("product", { "src/feature.ts": stageFeatureSource }, 15) },
        }),
      },
      extraRows: [makeTenPctJscpdRow(() => unchangedImproveRoot)],
    });
    unchangedImproveRoot = unchangedImprove.root;
    const unchangedImproveRes = await evaluateFullStageQuality({
      root: unchangedImprove.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: unchangedImprove.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(unchangedImproveRes.code, unchangedImproveRes.stderr).toBe(0);
  });

  test("evaluateFullStageQuality rejects undeclared unarmed outcomes and non-G11 spoofed delegatedTo", async () => {
    const declRepo = setupVirtualStage();
    const undeclUnarmed = await evaluateFullStageQuality({
      root: declRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G4",
      host: declRepo.host,
      env: {},
      now: FIXED_NOW,
      evaluatePolicyGate: async () => ({ gate: "G4", status: "unarmed", reason: "undeclared unarmed" }),
    });
    expect(undeclUnarmed.code).toBe(1);
    expect(undeclUnarmed.results[0]).toMatchObject({ gate: "G4", status: "fail", kind: "policy-refusal" });

    const spoofedDelegation = await evaluateFullStageQuality({
      root: declRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G4",
      host: declRepo.host,
      env: {},
      now: FIXED_NOW,
      evaluatePolicyGate: async () => ({
        gate: "G4",
        status: "n/a",
        reason: "spoofed delegation",
        delegatedTo: "linux-x64",
      }),
    });
    expect(spoofedDelegation.code).toBe(1);
    expect(spoofedDelegation.results[0]).toMatchObject({ gate: "G4", status: "fail", kind: "policy-refusal" });
  });

  test("evaluateFullStageQuality filters sourceFiles and testFiles in buildDirectCtx, keeps CI testArgv cached, and passes fullTreeForKnip to G3", async () => {
    const filterRepo = setupVirtualStage({
      candidateFiles: [
        "README.md",
        "scripts/build.ts",
        "src/feature.ts",
        "other/foo.test.ts",
        "test/helper.ts",
        "test/foo.test.ts.bak",
        "test/bad.test.xts",
        "test/a.test.mts",
        "test/b.test.cts",
        "test/c.test.ts",
      ],
      files: {
        "knip.json": JSON.stringify({ entry: ["src/feature.ts", "scripts/build.ts"] }),
        "scripts/build.ts": "export const built = true;\n",
      },
      extraRows: [
        [({ program, args }) => program === "deno" && args[0] === "--version", { stdout: "deno 2.9.8\n" }],
        [({ program, args }) => program === "deno" && args[0] === "check", { stdout: "" }],
      ],
    });
    const g2Filtered = await evaluateFullStageQuality({
      root: filterRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      testArgv: ["vitest", "run"],
      host: filterRepo.host,
      env: { SUPERMAN_DENO_BIN: "deno" },
      now: FIXED_NOW,
    });
    expect(g2Filtered.code, g2Filtered.stderr).toBe(0);
    expect(g2Filtered.results[0].metrics).toEqual({ tests: 3 });
    const denoCheck = filterRepo.calls.find((c) => c.program === "deno" && c.args[0] === "check");
    expect(denoCheck?.args).toEqual(["check", "--no-config", "--no-lock", "--no-npm", "--no-remote", "src/feature.ts"]);
    const ciVitest = filterRepo.calls.find((c) => c.program === "vitest");
    expect(ciVitest?.args).not.toContain("--no-cache");

    const g3FullTree = await evaluateFullStageQuality({
      root: filterRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G3",
      host: filterRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g3FullTree.code, g3FullTree.stderr).toBe(0);
  });

  test("evaluateFullStageQuality validates repo-shape coverage.json, exact generatedAt freshness boundaries, nightly vs full reuse modes, and early abort on failing tests", async () => {
    const covPolicy = JSON.stringify({
      version: 1,
      target: 100,
      minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
      product: ["src/**/*.ts"],
      exclude: ["**/*.test.ts", "test/**", ".superman/**", "superman.config.json"],
    });
    const fullTotals = {
      lines: { total: 10, covered: 10, skipped: 0, pct: 100 },
      statements: { total: 10, covered: 10, skipped: 0, pct: 100 },
      branches: { total: 10, covered: 10, skipped: 0, pct: 100 },
      functions: { total: 10, covered: 10, skipped: 0, pct: 100 },
    };
    const covRepo = setupVirtualStage({ files: { ".superman/ci/coverage.json": covPolicy } });
    const summaryPath = join(covRepo.root, ".superman-ci", "summary.json");
    writeFile(
      covRepo.root,
      ".superman-ci/summary.json",
      JSON.stringify({
        generatedAt: new Date(FIXED_NOW().getTime() - 60_000).toISOString(),
        inventories: [
          {
            name: "product",
            expectedFiles: ["src/feature.ts"],
            reportedFiles: ["src/feature.ts"],
            totals: fullTotals,
          },
        ],
      }),
    );
    const covDefaultFallback = await evaluateFullStageQuality({
      root: covRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      host: covRepo.host,
      env: { SUPERMAN_COVERAGE_REPORT: summaryPath },
      now: FIXED_NOW,
    });
    expect(covDefaultFallback.code, covDefaultFallback.stderr).toBe(0);
    expect(covDefaultFallback.coverage).toEqual({
      actualMode: "uncached-full",
      inventories: { product: ["src/feature.ts"] },
    });

    writeFile(
      covRepo.root,
      ".superman-ci/summary.json",
      JSON.stringify({
        outputDir: join(covRepo.root, ".superman-ci", "does-not-exist"),
        reusedFiles: 1,
        inventories: [
          {
            name: "product",
            expectedFiles: ["src/feature.ts"],
            reportedFiles: ["src/feature.ts"],
            totals: fullTotals,
          },
        ],
      }),
    );
    const covCiErr = await evaluateFullStageQuality({
      root: covRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      host: covRepo.host,
      env: { SUPERMAN_COVERAGE_REPORT: summaryPath },
      now: FIXED_NOW,
    });
    expect(covCiErr.code).toBe(1);
    expect(covCiErr.stderr).toContain("output directory cannot be missing or an alias:");
    expect(covCiErr.stderr).toContain("coverage: full coverage must run uncached full");

    const covNightlyErr = await evaluateFullStageQuality({
      root: covRepo.root,
      stage: "nightly",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      host: covRepo.host,
      env: { SUPERMAN_COVERAGE_REPORT: summaryPath },
      now: FIXED_NOW,
    });
    expect(covNightlyErr.code).toBe(1);
    expect(covNightlyErr.stderr).toContain("coverage: nightly coverage must run uncached full");

    const g2FailBeforeCov = setupVirtualStage({
      vitestReply: { status: 1, stderr: "suite crashed" },
      files: { ".superman/ci/coverage.json": "{bad" },
    });
    const g2EarlyAbort = await evaluateFullStageQuality({
      root: g2FailBeforeCov.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      host: g2FailBeforeCov.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g2EarlyAbort.code).toBe(1);
    expect(g2EarlyAbort.results[0]).toMatchObject({ gate: "G2", status: "fail", kind: "failed-command" });
    expect(g2EarlyAbort.results[0].reason).toContain("G2: tests failed");
    expect(g2EarlyAbort.coverage).toBeUndefined();
  });

  test("evaluateFullStageQuality runs G6 over whole enclosing files without a narrowing proof, on the candidate and on a complete base snapshot that it removes afterwards", async () => {
    const twoFnSrc = [
      "export function add(a: number, b: number): number {",
      "  return a + b + 1;",
      "}",
      "",
      "export function mul(a: number, b: number): number {",
      "  return a * b;",
      "}",
      "",
    ].join("\n");
    const strykerCwds: string[] = [];
    const strykerMutates: string[] = [];
    let baseSnapHadConfigAndTests = false;
    const g6Repo = setupVirtualStage({
      files: { "src/feature.ts": twoFnSrc },
      baseBlobs: { "src/feature.ts": twoFnSrc.replace("a + b + 1", "a + b") },
      changedFiles: ["src/feature.ts"],
      diffUnifiedReply: { stdout: "@@ -2,1 +2,1 @@\n-  return a + b;\n+  return a + b + 1;\n" },
      extraRows: [
        [
          ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
          ({ args, cwd: callCwd }) => {
            const targetCwd = callCwd ?? g6Repo.root;
            strykerCwds.push(targetCwd);
            if (targetCwd !== g6Repo.root) {
              baseSnapHadConfigAndTests =
                existsSync(join(targetCwd, "stryker.config.json")) &&
                existsSync(join(targetCwd, "test/feature.test.ts")) &&
                existsSync(join(targetCwd, "biome.json"));
            }
            const mutIdx = args.indexOf("--mutate");
            const mutateVal = mutIdx >= 0 ? args[mutIdx + 1] : "src/feature.ts";
            strykerMutates.push(mutateVal);
            const selectors = mutateVal.split(",");
            const files = [...new Set(selectors.map((s) => s.split(":")[0]))];
            writeStrykerReport(targetCwd, selectors, files);
            return { stdout: `Instrumented ${files.length} source file(s) with ${files.length} mutant(s)\n` };
          },
        ],
      ],
    });
    const g6Res = await evaluateFullStageQuality({
      root: g6Repo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G6",
      host: g6Repo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(g6Res.code, g6Res.stderr).toBe(0);
    expect(g6Res.quality).toMatchObject({
      broadened: false,
      broadenedReasons: [],
      existingSelectors: ["src/feature.ts"],
    });
    expect(strykerMutates).toEqual(["src/feature.ts", "src/feature.ts"]);
    expect(strykerCwds).toHaveLength(2);
    expect(strykerCwds[0]).toBe(g6Repo.root);
    expect(strykerCwds[1]).not.toBe(g6Repo.root);
    expect(baseSnapHadConfigAndTests).toBe(true);
    const leakedBaseSnap = existsSync(strykerCwds[1]);
    if (leakedBaseSnap) directories.push(strykerCwds[1]);
    expect(leakedBaseSnap).toBe(false);
  });

  test("evaluateFullStageQuality nightly compares a weekly broad audit with the last accepted SHA, forwards approvers, and fails closed when ls-tree of that SHA fails", async () => {
    const overrideSha = "9".repeat(40);
    const weeklyOverrideRepo = setupVirtualStage({
      files: {
        ".superman/ci/bootstrap.json": JSON.stringify({
          tools: { stryker: "10.1.1", typescript: "5.9.3" },
          policyInputs: [".jscpd.json"],
          quality: { mutation: { scope: ["src/**/*.ts"], budget: 300, critical: [] } },
        }),
        ".superman/ci/broad-audit-state.json": JSON.stringify({
          version: 1,
          activatedAt: "2026-11-29T00:00:00.000Z",
          lastAccepted: {
            sha: overrideSha,
            completedAt: "2026-11-29T00:00:00.000Z",
            qualityInputsHash: "0".repeat(64),
          },
          findings: [
            {
              id: "f-apr",
              kind: "noncritical-regression",
              severity: "noncritical",
              status: "triaged",
              owner: "carol",
              openedAt: "2026-12-06T00:00:00.000Z",
            },
          ],
        }),
      },
      extraRows: [
        [
          ({ program, args }) => program === "git" && args[0] === "ls-tree" && args.at(-1) === overrideSha,
          { stdout: "src/feature.ts\0stryker.config.json\0" },
        ],
      ],
    });
    const weeklyOverrideOk = await evaluateFullStageQuality({
      root: weeklyOverrideRepo.root,
      stage: "nightly",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "main",
      leg: "linux-x64",
      gate: "G6",
      approvers: ["carol"],
      host: weeklyOverrideRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(weeklyOverrideOk.code, weeklyOverrideOk.stderr).toBe(0);
    expect(
      weeklyOverrideRepo.calls.some(
        (c) => c.program === "git" && c.args[0] === "ls-tree" && c.args.at(-1) === overrideSha,
      ),
    ).toBe(true);

    const weeklyOverrideBadTree = setupVirtualStage({
      files: {
        ".superman/ci/bootstrap.json": JSON.stringify({
          tools: { stryker: "10.1.1", typescript: "5.9.3" },
          policyInputs: [".jscpd.json"],
          quality: { mutation: { scope: ["src/**/*.ts"], budget: 300, critical: [] } },
        }),
        ".superman/ci/broad-audit-state.json": JSON.stringify({
          version: 1,
          activatedAt: "2026-11-29T00:00:00.000Z",
          lastAccepted: {
            sha: overrideSha,
            completedAt: "2026-11-29T00:00:00.000Z",
            qualityInputsHash: "0".repeat(64),
          },
        }),
      },
      extraRows: [
        [
          ({ program, args }) => program === "git" && args[0] === "ls-tree" && args.at(-1) === overrideSha,
          { status: 128, stderr: "missing override tree" },
        ],
      ],
    });
    const weeklyOverrideFail = await evaluateFullStageQuality({
      root: weeklyOverrideBadTree.root,
      stage: "nightly",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "main",
      leg: "linux-x64",
      gate: "G6",
      host: weeklyOverrideBadTree.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(weeklyOverrideFail.code).toBe(1);
    expect(weeklyOverrideFail.results[0]).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  });

  test("evaluateFullStageQuality nightly feeds the readGitBlob bytes of the policy inputs into requiredQualityInputsHash", async () => {
    const jscpdText = JSON.stringify({ minTokens: 50, minLines: 5 });
    const nightlyBootstrap = JSON.stringify({
      policyInputs: [".jscpd.json"],
      declarations: { G6: { nightly: { status: "n/a", reason: "daily-skip" } } },
    });
    const expectedInputsHash = computeCanonicalTestHash(
      {
        ".jscpd.json": jscpdText,
        ".superman/ci/bootstrap.json": nightlyBootstrap,
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
        "stryker.config.json": JSON.stringify({
          testRunner: "vitest",
          incremental: false,
          mutator: { excludedMutations: ["StringLiteral"] },
        }),
      },
      {},
      4,
    );
    const nightlyHashRepo = setupVirtualStage({
      files: {
        ".jscpd.json": jscpdText,
        ".superman/ci/bootstrap.json": nightlyBootstrap,
        ".superman/ci/broad-audit-state.json": JSON.stringify({
          version: 1,
          activatedAt: "2026-12-01T00:00:00.000Z",
          lastAccepted: {
            sha: SHA_BASE,
            completedAt: "2026-12-05T00:00:00.000Z",
            qualityInputsHash: expectedInputsHash,
          },
        }),
      },
    });
    const nightlyHashRes = await evaluateFullStageQuality({
      root: nightlyHashRepo.root,
      stage: "nightly",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G6",
      host: nightlyHashRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(nightlyHashRes.results[0]).toMatchObject({ gate: "G6", status: "n/a" });
    expect(nightlyHashRes.broadAudit).toMatchObject({
      applicability: { requiredQualityInputsHash: expectedInputsHash },
    });
  });

  test("evaluateFullStageQuality normalizes executionIdentity attempt and SHA boundaries and populates finalizeStageOutcome tools, declarations, annotations, and verdicts", async () => {
    const idRepo = setupVirtualStage();
    for (const rawAttempt of ["0", "1.5"]) {
      const res = await evaluateFullStageQuality({
        root: idRepo.root,
        stage: "ci",
        baseSha: SHA_BASE,
        evaluatedSha: SHA_BASE,
        branch: "main",
        leg: "linux-x64",
        gate: "G10",
        host: idRepo.host,
        env: { GITHUB_RUN_ATTEMPT: rawAttempt },
        now: FIXED_NOW,
      });
      expect(res.executionIdentity.attempt).toBe(1);
    }
    for (const nonSha of [`x${"a".repeat(40)}`, `${"a".repeat(40)}x`, "a", "z".repeat(40), "z".repeat(64)]) {
      const res = await evaluateFullStageQuality({
        root: idRepo.root,
        stage: "ci",
        baseSha: SHA_BASE,
        evaluatedSha: nonSha,
        branch: "main",
        leg: "linux-x64",
        gate: "G10",
        host: idRepo.host,
        env: {},
        now: FIXED_NOW,
      });
      expect(res.executionIdentity.artifactName).toBe(`superman-receipt-1-1-${nonSha}-linux-x64`);
    }

    const multiRepo = setupVirtualStage({
      files: {
        ".superman/ci/bootstrap.json": JSON.stringify({
          tools: { biome: "2.4.10" },
          stages: {
            "pre-commit": { feedback: "partial", scope: "staged", gates: ["G10"] },
            "pre-pr": { feedback: "partial", scope: "staged", gates: ["G10", "G12", "G4"] },
            ci: { feedback: "partial", scope: "staged", gates: ["G10", "G12", "G4"] },
            nightly: {
              feedback: "full",
              scope: "full",
              gates: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
            },
          },
          declarations: {
            G12: { ci: { status: "unarmed", reason: "wiki ticket 28" } },
          },
        }),
      },
    });
    const multiPass = await evaluateFullStageQuality({
      root: multiRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      host: multiRepo.host,
      env: {},
      now: FIXED_NOW,
      evaluatePolicyGate: async () => ({ gate: "G4", status: "pass" }),
    });
    expect(multiPass.code).toBe(0);
    expect(multiPass.satisfiesFullBar).toBe(true);
    expect(multiPass.annotations).toEqual([]);
    expect(multiPass.declarations).toEqual([
      { gate: "G12", stage: "ci", leg: "linux-x64", status: "unarmed", reason: "wiki ticket 28" },
    ]);
    expect(multiPass.tools).toEqual({ biome: "2.4.10" });
    expect(Object.hasOwn(multiPass.tools, "G4")).toBe(false);
    expect(multiPass.stdout).toBe("G10: pass\nG12: unarmed\nG4: pass\n");
    expect(multiPass.stderr).toBe("");

    const multiDeferred = await evaluateFullStageQuality({
      root: multiRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      host: multiRepo.host,
      env: {},
      now: FIXED_NOW,
      evaluatePolicyGate: async () => ({ gate: "G4", status: "deferred", reason: "slow lane" }),
    });
    expect(multiDeferred.code).toBe(0);
    expect(multiDeferred.verdict).toBe("deferred");
    expect(multiDeferred.satisfiesFullBar).toBe(false);

    const multiFail = await evaluateFullStageQuality({
      root: multiRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      host: multiRepo.host,
      env: {},
      now: FIXED_NOW,
      evaluatePolicyGate: async () => ({ gate: "G4", status: "fail", reason: "G4 failed msg" }),
    });
    expect(multiFail.code).toBe(1);
    expect(multiFail.verdict).toBe("fail");
    expect(multiFail.satisfiesFullBar).toBe(false);
    expect(multiFail.stdout).toBe("G10: pass\nG12: unarmed\n");
    expect(multiFail.stderr).toBe("G4 failed msg\n");
    expect(multiFail.inputIntegrity.scope).toBe("whole-tree");
  });

  test("evaluateFullStageQuality refuses a non-array quality.mutation.critical and records inputIntegrity.scope as gate-inputs on pre-pr and whole-tree on ci, also for a passing pre-pr run and an unreadable candidate tree", async () => {
    const badCritArrayRepo = setupVirtualStage({
      files: {
        ".superman/ci/bootstrap.json": JSON.stringify({
          quality: { mutation: { critical: "not-an-array" } },
        }),
      },
    });
    const badCritPrePr = await evaluateFullStageQuality({
      root: badCritArrayRepo.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: badCritArrayRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(badCritPrePr.code).toBe(1);
    expect(badCritPrePr.results[0].reason).toContain("quality.mutation.critical must be an array");
    expect(badCritPrePr.inputIntegrity.scope).toBe("gate-inputs");

    const badCritCi = await evaluateFullStageQuality({
      root: badCritArrayRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G10",
      host: badCritArrayRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(badCritCi.code).toBe(1);
    expect(badCritCi.inputIntegrity.scope).toBe("whole-tree");

    const prePrPassRepo = setupVirtualStage();
    const prePrPass = await evaluateFullStageQuality({
      root: prePrPassRepo.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: prePrPassRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(prePrPass.code, prePrPass.stderr).toBe(0);
    expect(prePrPass.inputIntegrity.scope).toBe("gate-inputs");

    const earlyTreeFail = setupVirtualStage({ lsTreeCandReply: { status: 128, stderr: "tree err" } });
    const earlyPrePr = await evaluateFullStageQuality({
      root: earlyTreeFail.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: earlyTreeFail.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(earlyPrePr.code).toBe(1);
    expect(earlyPrePr.inputIntegrity.scope).toBe("gate-inputs");
    const earlyCi = await evaluateFullStageQuality({
      root: earlyTreeFail.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G10",
      host: earlyTreeFail.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(earlyCi.code).toBe(1);
    expect(earlyCi.inputIntegrity.scope).toBe("whole-tree");
  });

  test("evaluateFullStageQuality accepts a base ratchet profile whose disposition assumes a file outside the profile", async () => {
    const depSrc = "export const dep = 1;\n";
    const prodWithAssump = {
      ...makeRatchetProfile("product", { "src/feature.ts": stageFeatureSource }, 15),
      counts: {
        Killed: 1,
        Survived: 1,
        NoCoverage: 0,
        Timeout: 0,
        CompileError: 0,
        RuntimeError: 0,
        Ignored: 0,
        Pending: 0,
        totalMutants: 2,
      },
      mutationScore: 50,
      dispositions: [
        {
          identity: "m-1",
          file: "src/feature.ts",
          kind: "equivalent",
          status: "Survived",
          approved: "2026-12-01",
          behaviour: "b",
          domain: "d",
          argument: "a",
          evidence: "e",
          assumptions: [{ path: "src/dep.ts", sha256: sha256(depSrc) }],
        },
      ],
    };
    const baseAssumpRepo = setupVirtualStage({
      baseBlobs: {
        "superman.ratchet.json": JSON.stringify({ version: 1, profiles: { product: prodWithAssump } }),
        "src/feature.ts": stageFeatureSource,
        "src/dep.ts": depSrc,
      },
    });
    const baseAssumpRes = await evaluateFullStageQuality({
      root: baseAssumpRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G10",
      host: baseAssumpRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(baseAssumpRes.code, baseAssumpRes.stderr).toBe(0);
  });

  test("evaluateFullStageQuality G2 refuses a numeric generatedAt that Date.parse would read as a year later than now", async () => {
    const yearLaterThanFixedNow = 2027;
    const numGenRepo = setupVirtualStage({
      files: {
        ".superman/ci/coverage.json": JSON.stringify({
          inventories: { product: ["src/**/*.ts"] },
          exclude: ["test/**"],
        }),
        ".superman-ci/coverage-summary.json": JSON.stringify({
          generatedAt: yearLaterThanFixedNow,
          inventories: [],
        }),
      },
    });
    const numGenRes = await evaluateFullStageQuality({
      root: numGenRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G2",
      host: numGenRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(numGenRes.code).toBe(1);
    expect(numGenRes.results[0].reason).toContain("stale or invalid coverage summary generatedAt");
  });

  test("evaluateFullStageQuality refuses G5 when superman.ratchet.json holds only a broad profile without a G5 n/a declaration", async () => {
    const broadOnlyCandRepo = setupVirtualStage({
      files: {
        "superman.ratchet.json": JSON.stringify({
          version: 1,
          profiles: { broad: makeRatchetProfile("broad", { "src/feature.ts": stageFeatureSource }, 0) },
        }),
      },
    });
    const broadOnlyG5 = await evaluateFullStageQuality({
      root: broadOnlyCandRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "main",
      leg: "linux-x64",
      gate: "G5",
      host: broadOnlyCandRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(broadOnlyG5.code).toBe(1);
    expect(broadOnlyG5.results[0]).toMatchObject({ gate: "G5", status: "fail", kind: "policy-refusal" });
  });

  test("evaluateFullStageQuality nightly lists the base tree once when the last accepted SHA equals baseSha", async () => {
    const sameBaseWeeklyRepo = setupVirtualStage({
      files: {
        ".superman/ci/bootstrap.json": JSON.stringify({
          tools: { stryker: "10.1.1", typescript: "5.9.3" },
          policyInputs: [".jscpd.json"],
          quality: { mutation: { scope: ["src/**/*.ts"], budget: 300, critical: [] } },
        }),
        ".superman/ci/broad-audit-state.json": JSON.stringify({
          version: 1,
          activatedAt: "2026-11-29T00:00:00.000Z",
          lastAccepted: {
            sha: SHA_BASE,
            completedAt: "2026-11-29T00:00:00.000Z",
            qualityInputsHash: "0".repeat(64),
          },
        }),
      },
    });
    const sameBaseWeekly = await evaluateFullStageQuality({
      root: sameBaseWeeklyRepo.root,
      stage: "nightly",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "main",
      leg: "linux-x64",
      gate: "G6",
      host: sameBaseWeeklyRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(sameBaseWeekly.code, sameBaseWeekly.stderr).toBe(0);
    const baseLsTreeCalls = sameBaseWeeklyRepo.calls.filter(
      (c) => c.program === "git" && c.args[0] === "ls-tree" && c.args.at(-1) === SHA_BASE,
    );
    expect(baseLsTreeCalls).toHaveLength(1);
  });

  test("pre-pr owned snapshot honors env.TMPDIR and falls back to os.tmpdir when blank", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-snap-tmpdir-")));
    try {
      let capturedSnapDir = "";
      let activeEntries: string[] = [];
      const repo = setupVirtualStage({
        extraRows: [
          [
            ({ args }) => args.includes("biome") && args.includes("ci"),
            ({ cwd: callCwd }) => {
              capturedSnapDir = callCwd ? realpathSync(callCwd) : "";
              activeEntries = readdirSync(isolatedTmp);
              return { stdout: JSON.stringify({ diagnostics: [] }) };
            },
          ],
        ],
      });
      const res = await evaluateFullStageQuality({
        root: repo.root,
        stage: "pre-pr",
        baseSha: SHA_BASE,
        evaluatedSha: SHA_BASE,
        branch: "ticket/demo-60",
        leg: "linux-x64",
        gate: "G10",
        host: repo.host,
        env: { TMPDIR: isolatedTmp },
        now: FIXED_NOW,
      });
      expect(res.code, res.stderr).toBe(0);
      expect(dirname(capturedSnapDir)).toBe(isolatedTmp);
      expect(activeEntries).toHaveLength(1);
      expect(activeEntries[0]).toMatch(/^superman-snap-/u);
      expect(readdirSync(isolatedTmp)).toEqual([]);

      capturedSnapDir = "";
      const blankTmpRes = await evaluateFullStageQuality({
        root: repo.root,
        stage: "pre-pr",
        baseSha: SHA_BASE,
        evaluatedSha: SHA_BASE,
        branch: "ticket/demo-60",
        leg: "linux-x64",
        gate: "G10",
        host: repo.host,
        env: { TMPDIR: "   " },
        now: FIXED_NOW,
      });
      expect(blankTmpRes.code, blankTmpRes.stderr).toBe(0);
      expect(dirname(capturedSnapDir)).toBe(realpathSync(tmpdir()));
    } finally {
      rmSync(isolatedTmp, { recursive: true, force: true });
    }
  });

  test("pre-pr owned snapshot trims/resolves env.TMPDIR and fails closed when TMPDIR does not exist", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-snap-trim-")));
    try {
      let capturedSnapDir = "";
      const repo = setupVirtualStage({
        extraRows: [
          [
            ({ args }) => args.includes("biome") && args.includes("ci"),
            ({ cwd: callCwd }) => {
              capturedSnapDir = callCwd ? realpathSync(callCwd) : "";
              return { stdout: JSON.stringify({ diagnostics: [] }) };
            },
          ],
        ],
      });
      const baseOpts = {
        root: repo.root,
        stage: "pre-pr" as const,
        baseSha: SHA_BASE,
        evaluatedSha: SHA_BASE,
        branch: "ticket/demo-60",
        leg: "linux-x64",
        gate: "G10",
        host: repo.host,
        now: FIXED_NOW,
      };
      const padded = await evaluateFullStageQuality({ ...baseOpts, env: { TMPDIR: `  ${isolatedTmp}  ` } });
      expect(padded.code, padded.stderr).toBe(0);
      expect(dirname(capturedSnapDir)).toBe(isolatedTmp);
      expect(readdirSync(isolatedTmp)).toEqual([]);

      capturedSnapDir = "";
      const rel = await evaluateFullStageQuality({
        ...baseOpts,
        env: { TMPDIR: relative(process.cwd(), isolatedTmp) },
      });
      expect(rel.code, rel.stderr).toBe(0);
      expect(dirname(capturedSnapDir)).toBe(isolatedTmp);

      const missing = await evaluateFullStageQuality({ ...baseOpts, env: { TMPDIR: join(isolatedTmp, "missing") } });
      expect(missing.code).toBe(1);
      expect(missing.results[0]).toMatchObject({ gate: "G10", status: "fail", kind: "incomplete-report" });
      expect(missing.stderr).toContain("failed to materialize evaluated commit snapshot");
      expect(missing.stderr).toContain("ENOENT");
      expect(missing.stderr).toContain(join(isolatedTmp, "missing"));
    } finally {
      rmSync(isolatedTmp, { recursive: true, force: true });
    }
  });

  test("pre-pr G6 runs Stryker in owned snapshot under env.TMPDIR with SUPERMAN_REPO_ROOT bound to root", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-g6-tmp-")));
    try {
      const repo = setupVirtualStage({
        changedFiles: ["src/feature.ts"],
        diffUnifiedReply: { stdout: "@@ -2,1 +2,1 @@\n-  return a + b;\n+  return a + b + 0;\n" },
        files: {
          ".superman/ci/bootstrap.json": JSON.stringify({
            tools: { stryker: "10.1.1", typescript: "5.9.3" },
            policyInputs: [".jscpd.json"],
            quality: {
              mutation: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
            },
          }),
        },
      });
      const res = await evaluateFullStageQuality({
        root: repo.root,
        stage: "pre-pr",
        baseSha: SHA_BASE,
        evaluatedSha: SHA_HEAD,
        branch: "ticket/demo-60",
        leg: "linux-x64",
        gate: "G6",
        host: repo.host,
        env: { TMPDIR: isolatedTmp, SUPERMAN_REPO_ROOT: "/stale/outer", GITHUB_ACTIONS: "true" },
        now: FIXED_NOW,
      });
      expect(res.code, res.stderr).toBe(0);
      const strykerCalls = repo.calls.filter((c) => c.args.includes("stryker"));
      expect(strykerCalls).toHaveLength(3);
      for (const call of strykerCalls) {
        expect(dirname(call.cwd ?? "")).toBe(isolatedTmp);
        expect(call.env?.SUPERMAN_REPO_ROOT).toBe(repo.root);
        expect(call.env?.GITHUB_ACTIONS).toBeUndefined();
      }
      expect(readdirSync(isolatedTmp)).toEqual([]);
    } finally {
      rmSync(isolatedTmp, { recursive: true, force: true });
    }
  });

  test("pre-pr materializeSnapshot isolates snapshot node_modules per entry so cache writes stay out of repo node_modules", async () => {
    const externalStore = mkdtempSync(join(tmpdir(), "superman-ext-nm-"));
    directories.push(externalStore);
    const sourceNm = join(externalStore, "node_modules");
    mkdirSync(join(sourceNm, ".pnpm", "demo-pkg@1.0.0", "node_modules", "demo-pkg"), { recursive: true });
    writeFileSync(
      join(sourceNm, ".pnpm", "demo-pkg@1.0.0", "node_modules", "demo-pkg", "cli.js"),
      "#!/usr/bin/env node\n",
      "utf8",
    );
    symlinkSync(join(".pnpm", "demo-pkg@1.0.0", "node_modules", "demo-pkg"), join(sourceNm, "demo-pkg"));
    mkdirSync(join(sourceNm, "@scope"), { recursive: true });
    symlinkSync(
      join("..", ".pnpm", "demo-pkg@1.0.0", "node_modules", "demo-pkg"),
      join(sourceNm, "@scope", "demo-pkg"),
    );
    mkdirSync(join(sourceNm, ".bin"), { recursive: true });
    symlinkSync(
      join("..", ".pnpm", "demo-pkg@1.0.0", "node_modules", "demo-pkg", "cli.js"),
      join(sourceNm, ".bin", "demo-cli"),
    );
    symlinkSync(join(".pnpm", "missing@1.0.0", "node_modules", "missing"), join(sourceNm, "broken-pkg"));
    symlinkSync(join("..", ".pnpm", "missing@1.0.0", "cli.js"), join(sourceNm, ".bin", "broken-cli"));
    writeFileSync(join(sourceNm, ".modules.yaml"), "layoutVersion: 5\n", "utf8");
    writeFileSync(join(sourceNm, ".pnpm-workspace-state-v1.json"), "{}\n", "utf8");
    mkdirSync(join(sourceNm, ".vitest-cache"), { recursive: true });
    writeFileSync(join(sourceNm, ".vitest-cache", "old.json"), "{}\n", "utf8");

    let inspected = false;
    const repo = setupVirtualStage({
      extraRows: [
        [
          ({ args }) => args.includes("biome") && args.includes("ci"),
          ({ cwd: callCwd }) => {
            inspected = true;
            const snapNm = join(callCwd ?? "", "node_modules");
            expect(lstatSync(snapNm).isDirectory()).toBe(true);
            expect(lstatSync(snapNm).isSymbolicLink()).toBe(false);
            expect(readlinkSync(join(snapNm, "demo-pkg"))).toBe(realpathSync(join(sourceNm, "demo-pkg")));
            expect(readlinkSync(join(snapNm, "@scope"))).toBe(realpathSync(join(sourceNm, "@scope")));
            expect(readlinkSync(join(snapNm, ".pnpm"))).toBe(realpathSync(join(sourceNm, ".pnpm")));
            expect(readdirSync(snapNm).includes("broken-pkg")).toBe(false);
            expect(existsSync(join(snapNm, ".modules.yaml"))).toBe(false);
            expect(existsSync(join(snapNm, ".pnpm-workspace-state-v1.json"))).toBe(false);
            expect(existsSync(join(snapNm, ".vitest-cache"))).toBe(false);
            const snapBin = join(snapNm, ".bin");
            expect(lstatSync(snapBin).isDirectory()).toBe(true);
            expect(lstatSync(snapBin).isSymbolicLink()).toBe(false);
            expect(readdirSync(snapBin)).toEqual(["demo-cli"]);
            expect(readlinkSync(join(snapBin, "demo-cli"))).toBe(realpathSync(join(sourceNm, ".bin", "demo-cli")));
            mkdirSync(join(snapNm, ".vite-temp"), { recursive: true });
            writeFileSync(join(snapNm, ".vite-temp", "entry.mjs"), "export {};\n", "utf8");
            expect(existsSync(join(sourceNm, ".vite-temp"))).toBe(false);
            return { stdout: JSON.stringify({ diagnostics: [] }) };
          },
        ],
      ],
    });
    symlinkSync(sourceNm, join(repo.root, "node_modules"));

    const res = await evaluateFullStageQuality({
      root: repo.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-86",
      leg: "linux-x64",
      gate: "G10",
      host: repo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(res.code, res.stderr).toBe(0);
    expect(inspected).toBe(true);
    expect(existsSync(join(sourceNm, ".vite-temp"))).toBe(false);
    expect(readlinkSync(join(sourceNm, "demo-pkg"))).toBe(join(".pnpm", "demo-pkg@1.0.0", "node_modules", "demo-pkg"));

    const fileBinRepo = setupVirtualStage({
      extraRows: [
        [
          ({ args }) => args.includes("biome") && args.includes("ci"),
          ({ cwd: callCwd }) => {
            expect(existsSync(join(callCwd ?? "", "node_modules", ".bin"))).toBe(false);
            return { stdout: JSON.stringify({ diagnostics: [] }) };
          },
        ],
      ],
    });
    mkdirSync(join(fileBinRepo.root, "node_modules"), { recursive: true });
    writeFileSync(join(fileBinRepo.root, "node_modules", ".bin"), "not-a-dir", "utf8");
    const fileBinRes = await evaluateFullStageQuality({
      root: fileBinRepo.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-86",
      leg: "linux-x64",
      gate: "G10",
      host: fileBinRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(fileBinRes.code, fileBinRes.stderr).toBe(0);

    const fileNmRepo = setupVirtualStage({
      extraRows: [
        [
          ({ args }) => args.includes("biome") && args.includes("ci"),
          ({ cwd: callCwd }) => {
            expect(existsSync(join(callCwd ?? "", "node_modules"))).toBe(false);
            return { stdout: JSON.stringify({ diagnostics: [] }) };
          },
        ],
      ],
    });
    writeFileSync(join(fileNmRepo.root, "node_modules"), "not-a-dir", "utf8");
    const fileNmRes = await evaluateFullStageQuality({
      root: fileNmRepo.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-86",
      leg: "linux-x64",
      gate: "G10",
      host: fileNmRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(fileNmRes.code, fileNmRes.stderr).toBe(0);
  });

  test("ticket 109: re-key passes G5 when base holds /3, candidate holds /4 with cited decision, and metrics are unchanged", async () => {
    const baseRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: VIRTUAL_STAGE_HASH });
    const candRatchet = JSON.stringify({
      jscpdPct: 0,
      mutationScore: 95,
      qualityInputsHash: VIRTUAL_STAGE_HASH_V4,
      decision: "spec#28",
    });
    const repo = setupVirtualStage({
      changedFiles: ["superman.ratchet.json"],
      baseBlobs: { "superman.ratchet.json": baseRatchet },
      candBlobs: { "superman.ratchet.json": candRatchet },
    });
    writeFile(repo.root, "superman.ratchet.json", candRatchet);
    const res = await evaluateFullStageQuality({
      root: repo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "spec/superman-v0-quality-identity-rekey",
      leg: "linux-x64",
      gate: "G5",
      host: repo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(res.code, res.stderr).toBe(0);
    expect(res.results[0]).toMatchObject({ gate: "G5", status: "pass" });
  });

  test("ticket 153: runStageG5 refuses both-undefined baselines without a declaration and short-circuits declared n/a before evaluateFullCorpusDuplication", async () => {
    const undeclared = setupVirtualStage({
      files: { ".superman/ci/bootstrap.json": JSON.stringify({ declarations: [] }) },
    });
    const undeclaredRes = await evaluateFullStageQuality({
      root: undeclared.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/sample-01",
      leg: "linux-x64",
      gate: "G5",
      host: undeclared.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(undeclaredRes.code).toBe(1);
    expect(undeclaredRes.results[0]).toMatchObject({ gate: "G5", status: "fail", kind: "policy-refusal" });
    expect(undeclared.calls.filter((c) => c.args.includes("jscpd"))).toHaveLength(0);

    const declared = setupVirtualStage({
      files: {
        ".superman/ci/bootstrap.json": JSON.stringify({
          declarations: [{ gate: "G5", stage: "ci", leg: "linux-x64", status: "n/a", reason: "declared unmeasured" }],
        }),
      },
    });
    rmSync(join(declared.root, ".jscpd.json"), { force: true });
    const declaredRes = await evaluateFullStageQuality({
      root: declared.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/sample-01",
      leg: "linux-x64",
      gate: "G5",
      host: declared.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(declaredRes.code, declaredRes.stderr).toBe(0);
    expect(declaredRes.results[0]).toMatchObject({
      gate: "G5",
      status: "n/a",
      reason: "declared unmeasured",
    });
    expect(declared.calls.filter((c) => c.args.includes("jscpd"))).toHaveLength(0);
  });

  test("ticket 153 preservation: spec-kind first init and hashChanged input-change refresh pass on exact proposedPct and refuse forged mismatch", async () => {
    const initRatchet = JSON.stringify({
      jscpdPct: 0,
      mutationScore: 95,
      qualityInputsHash: VIRTUAL_STAGE_HASH_V4,
      decision: "gate1.md#1",
    });
    const firstInit = setupVirtualStage({
      baseFiles: Object.keys(VIRTUAL_STAGE_FILES).concat(["src/feature.ts", "test/feature.test.ts"]),
      changedFiles: ["superman.ratchet.json"],
      candBlobs: { "superman.ratchet.json": initRatchet },
      files: { "superman.ratchet.json": initRatchet },
      failShowSpecs: new Set([`${SHA_BASE}:superman.ratchet.json`]),
    });
    const firstInitRes = await evaluateFullStageQuality({
      root: firstInit.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "spec/first-init",
      leg: "linux-x64",
      gate: "G5",
      host: firstInit.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(firstInitRes.code, firstInitRes.stderr).toBe(0);
    expect(firstInitRes.results[0]).toMatchObject({ gate: "G5", status: "pass" });

    const oldBaseRatchet = JSON.stringify({
      jscpdPct: 2,
      mutationScore: 90,
      qualityInputsHash: "b".repeat(64),
    });
    const refreshRepo = setupVirtualStage({
      changedFiles: ["superman.ratchet.json"],
      baseBlobs: { "superman.ratchet.json": oldBaseRatchet },
      candBlobs: { "superman.ratchet.json": initRatchet },
      files: { "superman.ratchet.json": initRatchet },
    });
    const refreshRes = await evaluateFullStageQuality({
      root: refreshRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "spec/refresh-inputs",
      leg: "linux-x64",
      gate: "G5",
      host: refreshRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(refreshRes.code, refreshRes.stderr).toBe(0);
    expect(refreshRes.results[0]).toMatchObject({ gate: "G5", status: "pass" });

    const forgedRatchet = JSON.stringify({
      jscpdPct: 5,
      mutationScore: 95,
      qualityInputsHash: VIRTUAL_STAGE_HASH_V4,
      decision: "gate1.md#1",
    });
    const forgedRepo = setupVirtualStage({
      changedFiles: ["superman.ratchet.json"],
      baseBlobs: { "superman.ratchet.json": oldBaseRatchet },
      candBlobs: { "superman.ratchet.json": forgedRatchet },
      files: { "superman.ratchet.json": forgedRatchet },
    });
    const forgedRes = await evaluateFullStageQuality({
      root: forgedRepo.root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "spec/refresh-forged",
      leg: "linux-x64",
      gate: "G5",
      host: forgedRepo.host,
      env: {},
      now: FIXED_NOW,
    });
    expect(forgedRes.code).toBe(1);
    expect(forgedRes.results[0]).toMatchObject({ gate: "G5", status: "fail", kind: "policy-refusal" });
    expect(forgedRes.results[0]?.reason).toContain("forged proposed jscpdPct");
  });

  test("runStageG6Wrapper refuses pending config/lock pair markers when superman.lock.json is absent", async () => {
    for (const marker of ["superman.config.json.tmp", "superman.lock.json.tmp", "superman.config.json.bak"] as const) {
      const expectedReason = `G6: ${marker} is pending from an interrupted init, so the config/lock pair is refused until a full, valid superman init completes it; do not commit the untracked temp`;
      const repo = setupVirtualStage();
      expect(existsSync(join(repo.root, "superman.lock.json"))).toBe(false);
      writeFile(repo.root, marker, "{}");
      const res = await evaluateFullStageQuality({
        root: repo.root,
        stage: "ci",
        baseSha: SHA_BASE,
        evaluatedSha: SHA_BASE,
        branch: "ticket/sample-01",
        leg: "linux-x64",
        gate: "G6",
        host: repo.host,
        env: {},
        now: FIXED_NOW,
      });
      expect(res.code, marker).toBe(1);
      expect(res.results, marker).toEqual([
        { gate: "G6", status: "fail", kind: "policy-refusal", reason: expectedReason },
      ]);

      const brokenRepo = setupVirtualStage();
      symlinkSync("missing.json", join(brokenRepo.root, marker));
      const brokenRes = await evaluateFullStageQuality({
        root: brokenRepo.root,
        stage: "ci",
        baseSha: SHA_BASE,
        evaluatedSha: SHA_BASE,
        branch: "ticket/sample-01",
        leg: "linux-x64",
        gate: "G6",
        host: brokenRepo.host,
        env: {},
        now: FIXED_NOW,
      });
      expect(brokenRes.code, `broken-${marker}`).toBe(1);
      expect(brokenRes.results, `broken-${marker}`).toEqual([
        { gate: "G6", status: "fail", kind: "policy-refusal", reason: expectedReason },
      ]);
    }
  });
});

describe("ticket 151 binary snapshot materialization", () => {
  const HR_PATH = "docs/RIB PPT Template 2025_Full Master.potx";
  const HR_SIZE = 20_096_903;

  function writeHrBinary(root: string): Buffer {
    const bytes = Buffer.alloc(HR_SIZE);
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = (index * 31 + 17) % 256;
    bytes.set([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0xe2, 0x82, 0xac], 0);
    const destination = join(root, HR_PATH);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, bytes);
    return bytes;
  }

  function shellQuote(value: string): string {
    return "'" + value.replaceAll("'", "'\\''") + "'";
  }

  function writeExecutable(root: string, name: string, content: string): void {
    const path = join(root, name);
    writeFileSync(path, content, "utf8");
    chmodSync(path, 0o755);
  }

  test("real-Git pre-pr G10 streams the HR-shaped binary through the live owned snapshot and cleans it", async () => {
    const repo = makeFixtureRepo();
    const expectedBytes = writeHrBinary(repo.cwd);
    writeFile(repo.cwd, ".gitkeep", "");
    git(repo.cwd, "add", ".");
    git(repo.cwd, "commit", "-m", "hr binary");
    const evaluatedSha = git(repo.cwd, "rev-parse", "HEAD");
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-pre-pr-tmp-")));
    const observationDir = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-observation-")));
    const binDir = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-bin-")));
    directories.push(isolatedTmp, observationDir, binDir);
    const observation = join(observationDir, "observation.txt");
    const biomeScript = [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then',
      "  printf 'Version: 2.4.10\\n'",
      "  exit 0",
      "fi",
      'dest="$PWD"/' + shellQuote(HR_PATH),
      "{",
      "  printf 'cwd=%s\\n' \"$PWD\"",
      "  printf 'tmp_begin\\n'",
      '  ls -1 "$TMPDIR"',
      "  printf 'tmp_end\\n'",
      "  printf 'destination_bytes=%s\\n' \"$(wc -c < \"$dest\" | tr -d ' ')\"",
      '  printf \'destination_oid=%s\\n\' "$(git hash-object --no-filters "$dest")"',
      "  printf 'evaluated_oid=%s\\n' \"$(git -C " +
        shellQuote(repo.cwd) +
        " rev-parse " +
        shellQuote(evaluatedSha + ":" + HR_PATH) +
        ')"',
      '  if cmp -s "$dest" ' + shellQuote(join(repo.cwd, HR_PATH)) + "; then",
      "    printf 'bytes_equal=yes\\n'",
      "  else",
      "    printf 'bytes_equal=no\\n'",
      "  fi",
      '  if [ -f "$PWD/.gitkeep" ] && [ ! -s "$PWD/.gitkeep" ]; then',
      "    printf 'empty_snapshot=yes\\n'",
      "  else",
      "    printf 'empty_snapshot=no\\n'",
      "  fi",
      "} > " + shellQuote(observation),
      "printf '{\"diagnostics\":[]}\\n'",
    ].join("\n");
    writeExecutable(binDir, "biome", biomeScript);
    writeExecutable(
      binDir,
      "pnpm",
      ["#!/bin/sh", 'if [ "$1" = "exec" ]; then', "  shift", "fi", 'exec "$@"', ""].join("\n"),
    );
    const commands: string[] = [];
    const result = await evaluateFullStageQuality({
      root: repo.cwd,
      stage: "pre-pr",
      baseSha: repo.baseSha,
      evaluatedSha,
      branch: "ticket/demo-151",
      leg: "linux-x64",
      gate: "G10",
      host: nodeHost(commands),
      env: { TMPDIR: isolatedTmp, PATH: binDir + ":" + (process.env.PATH ?? "") },
      now: FIXED_NOW,
    });
    expect(result.code, result.stderr).toBe(0);
    const observed = readFileSync(observation, "utf8");
    const snapshotCwd = observed.match(/^cwd=(.*)$/mu)?.[1] ?? "";
    expect(snapshotCwd).not.toBe("");
    expect(snapshotCwd).not.toBe(repo.cwd);
    const tmpListing = observed.match(/tmp_begin\n([\s\S]*?)tmp_end/u)?.[1] ?? "";
    expect(tmpListing).toMatch(/superman-snap-/u);
    expect(observed).toContain("destination_bytes=" + HR_SIZE);
    expect(observed).toContain("bytes_equal=yes");
    expect(observed).toContain("empty_snapshot=yes");
    const expectedOid = git(repo.cwd, "rev-parse", evaluatedSha + ":" + HR_PATH);
    expect(observed).toContain("destination_oid=" + expectedOid);
    expect(observed).toContain("evaluated_oid=" + expectedOid);
    expect(readFileSync(join(repo.cwd, HR_PATH))).toEqual(expectedBytes);
    expect(existsSync(snapshotCwd)).toBe(false);

    expect(readdirSync(isolatedTmp)).toEqual([]);
    expect(
      commands.some((command) => command.startsWith("git cat-file --batch-check=") && command.endsWith(" -Z")),
    ).toBe(true);
  });

  type HostCommand = InstanceType<ExecHost["Command"]>;
  type HostChild = ReturnType<HostCommand["spawn"]>;
  type HostOptions = ConstructorParameters<ExecHost["Command"]>[1];

  function commandWrapperHost(
    cwd: string,
    command: (program: string, options: HostOptions) => HostCommand,
    wrap: (program: string, options: HostOptions, delegate: HostCommand) => HostChild,
  ): ExecHost {
    return {
      Command: class {
        private readonly delegate: HostCommand;
        constructor(
          private readonly program: string,
          private readonly options: HostOptions,
        ) {
          this.delegate = command(program, options);
        }
        spawn(): HostChild {
          return wrap(this.program, this.options, this.delegate);
        }
      } as unknown as ExecHost["Command"],
      kill() {},
      cwd: () => cwd,
    };
  }

  test("snapshot production constants and injected per-blob cap boundaries are exact", async () => {
    const module = await import("../src/exec.ts");
    const constants = module as unknown as {
      SNAPSHOT_BLOB_MAX_BYTES?: number;
      SNAPSHOT_BLOB_TIMEOUT_MS?: number;
      SNAPSHOT_STDERR_MAX_BYTES?: number;
    };
    expect(constants.SNAPSHOT_BLOB_MAX_BYTES).toBe(33_554_432);
    expect(constants.SNAPSHOT_BLOB_TIMEOUT_MS).toBe(300_000);
    expect(constants.SNAPSHOT_STDERR_MAX_BYTES).toBe(1024 * 1024);

    const repo = makeFixtureRepo();
    const cap = 1024 * 1024;
    const capPath = "docs/exact-cap.bin";
    const capBytes = Buffer.alloc(cap);
    capBytes.set([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28], 0);
    const capDestination = join(repo.cwd, capPath);
    mkdirSync(dirname(capDestination), { recursive: true });
    writeFileSync(capDestination, capBytes);
    git(repo.cwd, "add", ".");
    git(repo.cwd, "commit", "-m", "cap boundary");
    const evaluatedSha = git(repo.cwd, "rev-parse", "HEAD");
    const commands: string[] = [];
    const real = nodeHost(commands);
    const host = commandWrapperHost(
      repo.cwd,
      (program, options) =>
        program === "git" && options.args[0] !== "status"
          ? new real.Command(program, options)
          : new repo.host.Command(program, options),
      (_program, _options, delegate) => delegate.spawn(),
    );
    const evaluate = (isolatedTmp: string, maxBytes: number) =>
      evaluateFullStageQuality({
        root: repo.cwd,
        stage: "pre-pr",
        baseSha: repo.baseSha,
        evaluatedSha,
        branch: "ticket/demo-151",
        leg: "linux-x64",
        gate: "G10",
        host,
        env: { TMPDIR: isolatedTmp },
        now: FIXED_NOW,
        snapshotBlobMaxBytes: maxBytes,
      });
    const exactTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-exact-cap-")));
    directories.push(exactTmp);
    const exact = await evaluate(exactTmp, cap);
    expect(exact.code, exact.stderr).toBe(0);
    expect(readdirSync(exactTmp)).toEqual([]);

    const overTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-over-cap-")));
    directories.push(overTmp);
    const over = await evaluate(overTmp, cap - 1);
    expect(over.code).toBe(1);
    expect(over.results[0]).toMatchObject({ gate: "G10", status: "fail", kind: "incomplete-report" });
    expect(over.stderr).toContain(capPath);
    expect(over.stderr).toContain(String(cap));
    expect(over.stderr).toContain(`per-blob cap ${cap - 1}`);
    expect(readdirSync(overTmp)).toEqual([]);
    expect(
      commands.some((command) => command.startsWith("git cat-file --batch-check=") && command.endsWith(" -Z")),
    ).toBe(true);
  });

  test("snapshot census skips non-blob records, tracks the largest blob, and prefers the first equal-size path", async () => {
    const runCensus = async (
      mode: "tree-first" | "increasing" | "equal",
      cap: number,
    ): Promise<{ code: number; stderr: string; first: string; last: string }> => {
      const repo = makeFixtureRepo({
        censusCatFileResponse: (call: Call) => {
          const realOut = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", "HEAD"], {
            cwd: call.cwd ?? process.cwd(),
            encoding: "utf8",
          });
          const files = realOut.split("\0").filter(Boolean);
          const records = files.map((_path, index) => {
            const oid = "a".repeat(40);
            if (mode === "tree-first" && index === 0) return `${oid} tree 999999999`;
            if (mode === "tree-first" && index === files.length - 1) return `${oid} blob 1000`;
            if (mode === "increasing" && index === files.length - 1) return `${oid} blob 1000`;
            if (mode === "equal") return `${oid} blob 1000`;
            return `${oid} blob 1`;
          });
          return { status: 0, stdout: records.join("\0") + "\0", stderr: "" };
        },
      });
      git(repo.cwd, "checkout", "-b", "ticket/demo-151");
      writeFile(
        repo.cwd,
        "src/feature.ts",
        "export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n",
      );
      git(repo.cwd, "add", ".");
      git(repo.cwd, "commit", "-m", "census edit");
      const realOut = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", "HEAD"], {
        cwd: repo.cwd,
        encoding: "utf8",
      });
      const files = realOut.split("\0").filter(Boolean);
      const result = await evaluateFullStageQuality({
        root: repo.cwd,
        stage: "pre-pr",
        baseSha: repo.baseSha,
        evaluatedSha: git(repo.cwd, "rev-parse", "HEAD"),
        branch: "ticket/demo-151",
        leg: "linux-x64",
        gate: "G10",
        host: repo.host,
        env: { PATH: process.env.PATH, SUPERMAN_LEG: "linux-x64" },
        now: FIXED_NOW,
        snapshotBlobMaxBytes: cap,
      });
      return { code: result.code, stderr: result.stderr, first: files[0] ?? "", last: files.at(-1) ?? "" };
    };

    const treeFirst = await runCensus("tree-first", 500);
    expect(treeFirst.code).toBe(1);
    expect(treeFirst.stderr).toContain(`snapshot blob ${treeFirst.last} is 1000 bytes, exceeding per-blob cap 500`);

    const increasing = await runCensus("increasing", 500);
    expect(increasing.code).toBe(1);
    expect(increasing.stderr).toContain(`snapshot blob ${increasing.last} is 1000 bytes, exceeding per-blob cap 500`);

    const equal = await runCensus("equal", 500);
    expect(equal.code).toBe(1);
    expect(equal.stderr).toContain(`snapshot blob ${equal.first} is 1000 bytes, exceeding per-blob cap 500`);
  });

  test("snapshot materialization reports nonzero git show with empty or whitespace stderr using the exit fallback", async () => {
    for (const stderr of ["", "  \n\t "]) {
      const repo = setupVirtualStage({
        extraRows: [[({ program, args }) => program === "git" && args[0] === "show", { status: 3, stderr }]],
      });
      const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-show-status-")));
      directories.push(isolatedTmp);
      const result = await evaluateFullStageQuality({
        root: repo.root,
        stage: "pre-pr",
        baseSha: SHA_BASE,
        evaluatedSha: SHA_BASE,
        branch: "ticket/demo-151",
        leg: "linux-x64",
        gate: "G10",
        host: repo.host,
        env: { TMPDIR: isolatedTmp },
        now: FIXED_NOW,
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("failed to materialize evaluated commit snapshot");
      expect(result.stderr).toContain("git exit 3");
      expect(readdirSync(isolatedTmp)).toEqual([]);
    }
  });

  test("snapshot stderr overflow is ENOBUFS with pre-pr cause and cleanup", async () => {
    const repo = setupVirtualStage({
      extraRows: [
        [({ program, args }) => program === "git" && args[0] === "show", { stderr: "x".repeat(1024 * 1024 + 1) }],
      ],
    });
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-stderr-")));
    directories.push(isolatedTmp);
    const result = await evaluateFullStageQuality({
      root: repo.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-151",
      leg: "linux-x64",
      gate: "G10",
      host: repo.host,
      env: { TMPDIR: isolatedTmp },
      now: FIXED_NOW,
    });
    expect(result.code).toBe(1);
    expect(result.results[0]).toMatchObject({ gate: "G10", status: "fail", kind: "incomplete-report" });
    expect(result.stderr).toContain("failed to materialize evaluated commit snapshot");
    expect(result.stderr).toContain("ENOBUFS");
    expect(readdirSync(isolatedTmp)).toEqual([]);
  });

  test("injected snapshot timeout kills and awaits the blob child with ETIMEDOUT cause", async () => {
    const repo = setupVirtualStage();
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-timeout-")));
    directories.push(isolatedTmp);
    const kills: string[] = [];
    const host = commandWrapperHost(
      repo.root,
      (program, options) => new repo.host.Command(program, options),
      (program, options, delegate) => {
        if (program !== "git" || options.args[0] !== "show") return delegate.spawn();
        let stdoutController: ReadableStreamDefaultController<Uint8Array> | undefined;
        const stdout = new ReadableStream<Uint8Array>({
          start(controller) {
            stdoutController = controller;
          },
        });
        const stderr = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        });
        let settle: (value: { code: number; signal: string | null }) => void = () => {};
        const status = new Promise<{ code: number; signal: string | null }>((resolve) => {
          settle = resolve;
        });
        let finished = false;
        let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
        const finish = (signal: string | null) => {
          if (finished) return;
          finished = true;
          if (fallbackTimer) clearTimeout(fallbackTimer);
          try {
            stdoutController?.close();
          } catch {}
          settle({ code: 0, signal });
        };
        fallbackTimer = setTimeout(() => finish(null), 50);
        return {
          pid: 1,
          stdout,
          stderr,
          status,
          kill(signal: string) {
            kills.push(signal);
            finish(signal);
          },
        };
      },
    );
    const result = await evaluateFullStageQuality({
      root: repo.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-151",
      leg: "linux-x64",
      gate: "G10",
      host,
      env: { TMPDIR: isolatedTmp },
      now: FIXED_NOW,
      snapshotBlobTimeoutMs: 5,
    });
    expect(result.code).toBe(1);
    expect(result.results[0]).toMatchObject({ gate: "G10", status: "fail", kind: "incomplete-report" });
    expect(result.stderr).toContain("ETIMEDOUT");
    expect(kills).toEqual(["SIGTERM"]);
    expect(readdirSync(isolatedTmp)).toEqual([]);
  });

  test("real-Git G6 base snapshot preserves the HR-shaped binary, census, report shape, and cleanup", async () => {
    const repo = makeFixtureRepo();
    const expectedBytes = writeHrBinary(repo.cwd);
    writeFile(repo.cwd, ".gitkeep", "");
    git(repo.cwd, "add", ".");
    git(repo.cwd, "commit", "-m", "binary base");
    const baseSha = git(repo.cwd, "rev-parse", "HEAD");
    writeFile(
      repo.cwd,
      "src/feature.ts",
      "export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n",
    );
    git(repo.cwd, "add", ".");
    git(repo.cwd, "commit", "-m", "candidate");
    const evaluatedSha = git(repo.cwd, "rev-parse", "HEAD");
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-g6-real-")));
    directories.push(isolatedTmp);
    const commands: string[] = [];
    const real = nodeHost(commands);
    let baseSnapshotCwd = "";
    let baseSnapshotOid = "";
    let baseBytesEqual = false;
    let emptyFilePresent = false;
    const host = commandWrapperHost(
      repo.cwd,
      (program, options) =>
        program === "git" && options.args[0] !== "status"
          ? new real.Command(program, options)
          : new repo.host.Command(program, options),
      (program, options, delegate) => {
        if (program === "pnpm" && options.args.includes("stryker") && !options.args.includes("--dryRunOnly")) {
          const callCwd = options.cwd ?? repo.cwd;
          if (callCwd !== repo.cwd) {
            baseSnapshotCwd = callCwd;
            const destination = join(callCwd, HR_PATH);
            baseBytesEqual = readFileSync(destination).equals(expectedBytes);
            emptyFilePresent =
              existsSync(join(callCwd, ".gitkeep")) && readFileSync(join(callCwd, ".gitkeep")).length === 0;
            baseSnapshotOid = execFileSync("git", ["hash-object", "--no-filters", destination], {
              encoding: "utf8",
            }).trim();
          }
        }
        return delegate.spawn();
      },
    );
    const result = await evaluateFullStageQuality({
      root: repo.cwd,
      stage: "ci",
      baseSha,
      evaluatedSha,
      branch: "ticket/demo-151",
      leg: "linux-x64",
      gate: "G6",
      host,
      env: { TMPDIR: isolatedTmp },
      now: FIXED_NOW,
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.results[0]).toMatchObject({ gate: "G6", status: "pass" });
    expect(result.quality).toMatchObject({ existingSelectors: ["src/feature.ts"] });
    expect(baseSnapshotCwd).not.toBe("");
    expect(baseSnapshotCwd).not.toBe(repo.cwd);
    expect(baseBytesEqual).toBe(true);
    expect(emptyFilePresent).toBe(true);
    expect(baseSnapshotOid).toBe(git(repo.cwd, "rev-parse", baseSha + ":" + HR_PATH));
    expect(existsSync(baseSnapshotCwd)).toBe(false);
    expect(readdirSync(isolatedTmp)).toEqual([]);
    expect(
      commands.some((command) => command.startsWith("git cat-file --batch-check=") && command.endsWith(" -Z")),
    ).toBe(true);
  });

  test("pre-pr snapshot enforces the stdout cap after a passing census", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-stdout-cap-")));
    directories.push(isolatedTmp);
    const repo = setupVirtualStage({
      lsTreeBaseReply: { stdout: "src/feature.ts\0" },
      lsTreeCandReply: { stdout: "src/feature.ts\0" },
      censusCatFileFromRows: true,
      extraRows: [
        [
          ({ program, args }) => program === "git" && args[0] === "cat-file",
          { status: 0, stdout: `${"a".repeat(40)} blob 1\0`, stderr: "" },
        ],
        [({ program, args }) => program === "git" && args[0] === "show", { stdout: "12345" }],
      ],
    });
    const result = await evaluateFullStageQuality({
      root: repo.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: repo.host,
      env: { TMPDIR: isolatedTmp },
      now: FIXED_NOW,
      snapshotBlobMaxBytes: 3,
    });
    expect(result.code).toBe(1);
    expect(result.results[0]).toMatchObject({ gate: "G10", status: "fail", kind: "incomplete-report" });
    expect(result.stderr).toContain("failed to materialize evaluated commit snapshot");
    expect(result.stderr).toContain("ENOBUFS");
    expect(readdirSync(isolatedTmp)).toEqual([]);
  });

  test("pre-pr snapshot reports a git spawn failure cause and cleans up", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-spawn-")));
    directories.push(isolatedTmp);
    const repo = setupVirtualStage({
      extraRows: [[({ program, args }) => program === "git" && args[0] === "show", { throwNotFound: true }]],
    });
    const result = await evaluateFullStageQuality({
      root: repo.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host: repo.host,
      env: { TMPDIR: isolatedTmp },
      now: FIXED_NOW,
    });
    expect(result.code).toBe(1);
    expect(result.results[0]).toMatchObject({ gate: "G10", status: "fail", kind: "incomplete-report" });
    expect(result.stderr).toContain("failed to materialize evaluated commit snapshot");
    expect(result.stderr).toContain("ENOENT");
    expect(readdirSync(isolatedTmp)).toEqual([]);
  });

  test("pre-pr snapshot cleans up when a streamed chunk cannot be written to the destination", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-sink-write-")));
    directories.push(isolatedTmp);
    const repo = setupVirtualStage({
      extraRows: [
        [
          ({ program, args }) => program === "git" && args[0] === "show" && args[1] === `${SHA_BASE}:src/feature.ts`,
          () => {
            const snap = readdirSync(isolatedTmp).find((entry) => entry.startsWith("superman-snap-"));
            if (snap) {
              const dest = join(isolatedTmp, snap, "src/feature.ts");
              rmSync(dest, { force: true });
              mkdirSync(dest, { recursive: true });
            }
            return { stdout: "export const poisoned = true;\n" };
          },
        ],
      ],
    });
    await expect(
      evaluateFullStageQuality({
        root: repo.root,
        stage: "pre-pr",
        baseSha: SHA_BASE,
        evaluatedSha: SHA_BASE,
        branch: "ticket/demo-01",
        leg: "linux-x64",
        gate: "G10",
        host: repo.host,
        env: { TMPDIR: isolatedTmp },
        now: FIXED_NOW,
      }),
    ).rejects.toThrow();
    expect(readdirSync(isolatedTmp)).toEqual([]);
  });

  const G6_SNAPSHOT_BOOTSTRAP = JSON.stringify({
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    policyInputs: [".jscpd.json"],
    quality: { mutation: { scope: ["src/**/*.ts"], budget: 300, critical: [] } },
  });

  function g6SnapshotFixture(overrides: Partial<VirtualStageOpts> = {}) {
    return setupVirtualStage({
      changedFiles: ["src/feature.ts"],
      diffUnifiedReply: { status: 128, stderr: "diff err" },
      ...overrides,
      files: { ".superman/ci/bootstrap.json": G6_SNAPSHOT_BOOTSTRAP, ...(overrides.files ?? {}) },
    });
  }

  function runG6Snapshot(
    root: string,
    host: ExecHost,
    env: Record<string, string | undefined>,
    extra: { snapshotBlobMaxBytes?: number; snapshotBlobTimeoutMs?: number } = {},
  ) {
    return evaluateFullStageQuality({
      root,
      stage: "ci",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_HEAD,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G6",
      host,
      env,
      now: FIXED_NOW,
      ...extra,
    });
  }

  async function expectG6SnapshotFailure(
    repo: ReturnType<typeof setupVirtualStage>,
    host: ExecHost,
    env: Record<string, string | undefined>,
    isolatedTmp: string,
  ): Promise<void> {
    const result = await runG6Snapshot(repo.root, host, env);
    expect(result.code).toBe(1);
    expect(result.satisfiesFullBar).toBe(false);
    expect(result.results[0]).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(result.results[0].reason).toContain("failed to materialize base snapshot");
    expect(readdirSync(isolatedTmp)).toEqual([]);
  }

  test("G6 base snapshot fails closed and cleans up when TMPDIR creation fails", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-g6-tmpdir-missing-")));
    directories.push(isolatedTmp);
    const repo = g6SnapshotFixture();
    await expectG6SnapshotFailure(repo, repo.host, { TMPDIR: join(isolatedTmp, "missing") }, isolatedTmp);
  });

  test("G6 base snapshot fails closed and cleans up when the census is invalid", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-g6-census-")));
    directories.push(isolatedTmp);
    const repo = g6SnapshotFixture({
      censusCatFileFromRows: true,
      extraRows: [
        [
          ({ program, args }) => program === "git" && args[0] === "cat-file",
          { status: 0, stdout: "not-a-record\0", stderr: "" },
        ],
      ],
    });
    await expectG6SnapshotFailure(repo, repo.host, { TMPDIR: isolatedTmp }, isolatedTmp);
  });

  test("G6 base snapshot fails closed and cleans up when stderr overflows", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-g6-stderr-")));
    directories.push(isolatedTmp);
    const repo = g6SnapshotFixture({
      extraRows: [
        [
          ({ program, args }) => program === "git" && args[0] === "show" && (args[1] ?? "").startsWith(`${SHA_BASE}:`),
          { stdout: "x", stderr: "e".repeat(1024 * 1024 + 1) },
        ],
      ],
    });
    await expectG6SnapshotFailure(repo, repo.host, { TMPDIR: isolatedTmp }, isolatedTmp);
  });

  test("G6 base snapshot fails closed and cleans up when git show cannot spawn", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-g6-spawn-")));
    directories.push(isolatedTmp);
    const repo = g6SnapshotFixture({
      extraRows: [
        [
          ({ program, args }) => program === "git" && args[0] === "show" && (args[1] ?? "").startsWith(`${SHA_BASE}:`),
          { throwNotFound: true },
        ],
      ],
    });
    await expectG6SnapshotFailure(repo, repo.host, { TMPDIR: isolatedTmp }, isolatedTmp);
  });

  test("G6 base snapshot times out, kills the blob child, and cleans up", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-g6-timeout-")));
    directories.push(isolatedTmp);
    const repo = g6SnapshotFixture();
    const kills: string[] = [];
    const host = commandWrapperHost(
      repo.root,
      (program, options) => new repo.host.Command(program, options),
      (program, options, delegate) => {
        if (program !== "git" || options.args[0] !== "show" || options.args[1] !== `${SHA_BASE}:src/feature.ts`) {
          return delegate.spawn();
        }
        let stdoutController: ReadableStreamDefaultController<Uint8Array> | undefined;
        const stdout = new ReadableStream<Uint8Array>({
          start(controller) {
            stdoutController = controller;
          },
        });
        const stderr = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        });
        let settle: (value: { code: number; signal: string | null }) => void = () => {};
        const status = new Promise<{ code: number; signal: string | null }>((resolve) => {
          settle = resolve;
        });
        let finished = false;
        let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
        const finish = (signal: string | null) => {
          if (finished) return;
          finished = true;
          if (fallbackTimer) clearTimeout(fallbackTimer);
          try {
            stdoutController?.close();
          } catch {}
          settle({ code: 0, signal });
        };
        fallbackTimer = setTimeout(() => finish(null), 50);
        return {
          pid: 1,
          stdout,
          stderr,
          status,
          kill(signal: string) {
            kills.push(signal);
            finish(signal);
          },
        };
      },
    );
    const result = await runG6Snapshot(repo.root, host, { TMPDIR: isolatedTmp }, { snapshotBlobTimeoutMs: 5 });
    expect(result.code).toBe(1);
    expect(result.satisfiesFullBar).toBe(false);
    expect(result.results[0]).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(result.results[0].reason).toContain("failed to materialize base snapshot");
    expect(kills).toEqual(["SIGTERM"]);
    expect(readdirSync(isolatedTmp)).toEqual([]);
  });

  test("G6 base snapshot throws and cleans up nested destination creation failures", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-g6-destination-")));
    directories.push(isolatedTmp);
    const repo = g6SnapshotFixture({
      baseFiles: [
        "src/feature.ts",
        "test/feature.test.ts",
        "biome.json",
        "knip.json",
        "pnpm-lock.yaml",
        "stryker.config.json",
        ".jscpd.json",
        ".superman/ci/bootstrap.json",
        ".superman/ci/tool-assets.json",
        "collide",
        "collide/child.ts",
      ],
      baseBlobs: { collide: "file-content", "collide/child.ts": "nested" },
    });
    await expect(runG6Snapshot(repo.root, repo.host, { TMPDIR: isolatedTmp })).rejects.toThrow();
    expect(readdirSync(isolatedTmp)).toEqual([]);
  });

  test("pre-pr snapshot throws and cleans up when a destination write fails", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-pre-pr-write-")));
    directories.push(isolatedTmp);
    const repo = setupVirtualStage();
    fsFault.suffix = "src/feature.ts";
    fsFault.mode = "write";
    try {
      let caught: unknown;
      try {
        await evaluateFullStageQuality({
          root: repo.root,
          stage: "pre-pr",
          baseSha: SHA_BASE,
          evaluatedSha: SHA_BASE,
          branch: "ticket/demo-01",
          leg: "linux-x64",
          gate: "G10",
          host: repo.host,
          env: { TMPDIR: isolatedTmp },
          now: FIXED_NOW,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("simulated destination write failure");
      expect(readdirSync(isolatedTmp)).toEqual([]);
    } finally {
      fsFault.mode = "";
      fsFault.suffix = "";
    }
  });

  test("pre-pr snapshot throws and cleans up when a destination close fails", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-pre-pr-close-")));
    directories.push(isolatedTmp);
    const repo = setupVirtualStage();
    fsFault.suffix = "src/feature.ts";
    fsFault.mode = "close";
    try {
      let caught: unknown;
      try {
        await evaluateFullStageQuality({
          root: repo.root,
          stage: "pre-pr",
          baseSha: SHA_BASE,
          evaluatedSha: SHA_BASE,
          branch: "ticket/demo-01",
          leg: "linux-x64",
          gate: "G10",
          host: repo.host,
          env: { TMPDIR: isolatedTmp },
          now: FIXED_NOW,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("simulated destination close failure");
      expect(readdirSync(isolatedTmp)).toEqual([]);
    } finally {
      fsFault.mode = "";
      fsFault.suffix = "";
    }
  });

  test("G6 base snapshot throws and cleans up when the destination cannot be opened", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-g6-open-")));
    directories.push(isolatedTmp);
    const repo = g6SnapshotFixture({
      extraRows: [
        [
          ({ program, args }) => program === "git" && args[0] === "show" && args[1] === `${SHA_BASE}:src/feature.ts`,
          () => {
            const snap = readdirSync(isolatedTmp).find((entry) => entry.startsWith("superman-snap-"));
            if (snap) {
              const dest = join(isolatedTmp, snap, "src/feature.ts");
              rmSync(dest, { force: true });
              mkdirSync(dest, { recursive: true });
            }
            return { stdout: "export const poisoned = true;\n" };
          },
        ],
      ],
    });
    await expect(runG6Snapshot(repo.root, repo.host, { TMPDIR: isolatedTmp })).rejects.toThrow();
    expect(readdirSync(isolatedTmp)).toEqual([]);
  });

  test("G6 base snapshot throws and cleans up when a destination write fails", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-g6-write-")));
    directories.push(isolatedTmp);
    const repo = g6SnapshotFixture();
    fsFault.suffix = "src/feature.ts";
    fsFault.mode = "write";
    try {
      let caught: unknown;
      try {
        await runG6Snapshot(repo.root, repo.host, { TMPDIR: isolatedTmp });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("simulated destination write failure");
      expect(readdirSync(isolatedTmp)).toEqual([]);
    } finally {
      fsFault.mode = "";
      fsFault.suffix = "";
    }
  });

  test("G6 base snapshot throws and cleans up when a destination close fails", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-g6-close-")));
    directories.push(isolatedTmp);
    const repo = g6SnapshotFixture();
    fsFault.suffix = "src/feature.ts";
    fsFault.mode = "close";
    try {
      let caught: unknown;
      try {
        await runG6Snapshot(repo.root, repo.host, { TMPDIR: isolatedTmp });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain("simulated destination close failure");
      expect(readdirSync(isolatedTmp)).toEqual([]);
    } finally {
      fsFault.mode = "";
      fsFault.suffix = "";
    }
  });

  test("G6 base snapshot fails closed and cleans up when stdout exceeds the per-blob cap after census", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-g6-cap-")));
    directories.push(isolatedTmp);
    const repo = g6SnapshotFixture({
      extraRows: [
        [
          ({ program, args }) => program === "git" && args[0] === "show" && args[1] === `${SHA_BASE}:src/feature.ts`,
          { stdout: "x".repeat(2048), stderr: "" },
        ],
      ],
    });
    const result = await runG6Snapshot(repo.root, repo.host, { TMPDIR: isolatedTmp }, { snapshotBlobMaxBytes: 1024 });
    expect(result.code).toBe(1);
    expect(result.satisfiesFullBar).toBe(false);
    expect(result.results[0]).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(result.results[0].reason).toContain("failed to materialize base snapshot");
    expect(readdirSync(isolatedTmp)).toEqual([]);
  });

  test("snapshot materialization keeps at most one git show child in flight", async () => {
    const isolatedTmp = realpathSync(mkdtempSync(join(tmpdir(), "superman-151-sequential-")));
    directories.push(isolatedTmp);
    const repo = setupVirtualStage({
      files: {
        "src/extra-one.ts": "export const one = 1;\n",
        "src/extra-two.ts": "export const two = 2;\n",
      },
    });
    const baseHost = repo.host;
    let active = 0;
    let maxActive = 0;
    let showSpawns = 0;
    const host = commandWrapperHost(
      repo.root,
      (program, options) => new baseHost.Command(program, options),
      (program, options, delegate) => {
        if (program !== "git" || options.args[0] !== "show") return delegate.spawn();
        showSpawns += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        const child = delegate.spawn();
        return {
          ...child,
          status: child.status.finally(() => {
            active -= 1;
          }),
        };
      },
    );
    const result = await evaluateFullStageQuality({
      root: repo.root,
      stage: "pre-pr",
      baseSha: SHA_BASE,
      evaluatedSha: SHA_BASE,
      branch: "ticket/demo-01",
      leg: "linux-x64",
      gate: "G10",
      host,
      env: { TMPDIR: isolatedTmp },
      now: FIXED_NOW,
    });
    expect(result.code, result.stderr).toBe(0);
    expect(showSpawns).toBeGreaterThan(1);
    expect(maxActive).toBe(1);
    expect(readdirSync(isolatedTmp)).toEqual([]);
  });
});
