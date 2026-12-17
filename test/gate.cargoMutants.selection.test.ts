import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { loadConfig } from "../src/config.ts";
import type { ExecHost } from "../src/exec.ts";
import {
  buildCargoMutantsFlags,
  CARGO_MUTANTS_BUILT_IN_OMISSIONS,
  CARGO_MUTANTS_ENGINE_NAME,
  CARGO_MUTANTS_SELECTION_RULE,
  createCargoMutantsAdapter,
  resolveCargoWorkspace,
} from "../src/gates/cargoMutantsEngine.ts";
import { executeMutationEngineSeam } from "../src/gates/mutationEngineRunner.ts";
import { executeStageG6 } from "../src/gates/stageMutation.ts";
import { evaluateFullStageQuality } from "../src/gates/stageQuality.ts";
import { configTemplate } from "../src/templates/config.ts";
import { CARGO_MUTANTS_FIXTURES, CARGO_MUTANTS_RECORDED_VERSION } from "./fixtures/cargo-mutants-27.1.0/index.ts";
import {
  createTempTracker,
  extractArgValue,
  makeSeamContext as makeBaseSeamContext,
  makeCargoMutantsHost,
  makeRustEngineEntry,
  SHA_BASE,
  SHA_EVAL,
  writeCargoMutantsOutput,
  writeFixtureFile,
  writeSingleCrate,
} from "./support/cargoMutants.ts";
import { nodeHost, type Row, responderHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

const makeSeamContext = (
  root: string,
  host: Parameters<typeof makeBaseSeamContext>[1],
  overrides: Record<string, unknown> = {},
) => makeBaseSeamContext(root, host, [createCargoMutantsAdapter()], overrides);

const tracker = createTempTracker();

afterEach(() => {
  tracker.cleanup();
});

const TOUCHED_BASE_SRC = [
  "pub fn touched(n: i32) -> i32 {",
  "    let base = n;",
  "    let delta = 1;",
  "    base + delta",
  "}",
  "",
  "pub fn untouched(n: i32) -> i32 {",
  "    n",
  "}",
  "",
].join("\n");

const TOUCHED_CAND_SRC = TOUCHED_BASE_SRC.replace("let delta = 1;", "let delta = 2;");

const ADDED_NEW_SRC = ["pub fn added(x: i32) -> i32 {", "    x + 1", "}", ""].join("\n");

function makeSingleCaughtOutcomes(file: string, replacement = "0", summary = "CaughtMutant"): string {
  return JSON.stringify({
    outcomes: [
      { scenario: "Baseline", summary: "Success", log_path: "log/baseline.log", diff_path: null, phase_results: [] },
      {
        scenario: {
          Mutant: {
            name: `${file}:2:5: replace added -> i32 with ${replacement}`,
            package: "sample-core",
            file,
            span: { start: { line: 2, column: 5 }, end: { line: 2, column: 10 } },
            genre: "FnValue",
            replacement,
          },
        },
        summary,
        log_path: "log/m.log",
        diff_path: "diff/m.diff",
        phase_results: [],
      },
    ],
    total_mutants: 1,
    missed: summary === "MissedMutant" ? 1 : 0,
    caught: summary === "CaughtMutant" ? 1 : 0,
    timeout: summary === "Timeout" ? 1 : 0,
    unviable: summary === "Unviable" ? 1 : 0,
    success: 0,
    start_time: "2026-12-17T04:53:38.515389Z",
    end_time: "2026-12-17T04:53:40.257522Z",
    cargo_mutants_version: CARGO_MUTANTS_RECORDED_VERSION,
  });
}

function makeSingleListEntry(file: string, replacement = "0"): string {
  return JSON.stringify([
    {
      name: `${file}:2:5: replace added -> i32 with ${replacement}`,
      package: "sample-core",
      file,
      span: { start: { line: 2, column: 5 }, end: { line: 2, column: 10 } },
      genre: "FnValue",
      replacement,
    },
  ]);
}

function hybridGitHost(cargoRules: readonly Row[]): {
  host: ExecHost;
  calls: { program: string; args: string[]; cwd?: string }[];
} {
  const real = nodeHost();
  const fake = responderHost(cargoRules);
  const calls: { program: string; args: string[]; cwd?: string }[] = [];
  class Command {
    private readonly inner: InstanceType<ExecHost["Command"]>;
    constructor(program: string, options: ConstructorParameters<ExecHost["Command"]>[1]) {
      calls.push({ program, args: options.args, cwd: options.cwd });
      this.inner = program === "git" ? new real.Command(program, options) : new fake.host.Command(program, options);
    }
    spawn() {
      return this.inner.spawn();
    }
  }
  return { host: { Command: Command as unknown as ExecHost["Command"], kill() {}, cwd: real.cwd }, calls };
}

describe("cargo-mutants pull-request line and new-file selection", () => {
  test("writes workspace-relative diff naming only existing changed file and passes new file via --file", async () => {
    const root = tracker.track(initRepo("superman-cm-pr-"));
    writeFixtureFile(root, "Cargo.toml", '[workspace]\nmembers = ["crates/core"]\n');
    writeFixtureFile(root, "crates/core/Cargo.toml", '[package]\nname = "sample-core"\nversion = "0.1.0"\n');
    writeFixtureFile(root, "crates/core/src/lib.rs", TOUCHED_BASE_SRC);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    const baseSha = git(root, "rev-parse", "HEAD");
    writeFixtureFile(root, "crates/core/src/lib.rs", TOUCHED_CAND_SRC);
    writeFixtureFile(root, "crates/core/src/added.rs", ADDED_NEW_SRC);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "candidate");
    const headSha = git(root, "rev-parse", "HEAD");

    const capturedDiffs: string[] = [];
    const { host, calls } = hybridGitHost([
      [
        ({ program, args }) => program === "cargo" && args[0] === "mutants" && args.includes("--version"),
        { status: 0, stdout: CARGO_MUTANTS_FIXTURES.versionText },
      ],
      [
        ({ program, args }) =>
          program === "cargo" && args[0] === "mutants" && args.includes("--list") && args.includes("--in-diff"),
        (call) => {
          capturedDiffs.push(readFileSync(extractArgValue(call.args, "--in-diff") as string, "utf8"));
          return { status: 0, stdout: CARGO_MUTANTS_FIXTURES.inDiffFnBody.listJson };
        },
      ],
      [
        ({ program, args }) =>
          program === "cargo" && args[0] === "mutants" && args.includes("--list") && args.includes("--file"),
        { status: 0, stdout: makeSingleListEntry("crates/core/src/added.rs") },
      ],
      [
        ({ program, args }) =>
          program === "cargo" && args[0] === "mutants" && args.includes("--output") && args.includes("--in-diff"),
        (call) => {
          capturedDiffs.push(readFileSync(extractArgValue(call.args, "--in-diff") as string, "utf8"));
          writeCargoMutantsOutput(
            extractArgValue(call.args, "--output") as string,
            CARGO_MUTANTS_FIXTURES.inDiffFnBody.outcomesJson,
          );
          return { status: 0 };
        },
      ],
      [
        ({ program, args }) =>
          program === "cargo" && args[0] === "mutants" && args.includes("--output") && args.includes("--file"),
        (call) => {
          writeCargoMutantsOutput(
            extractArgValue(call.args, "--output") as string,
            makeSingleCaughtOutcomes("crates/core/src/added.rs"),
          );
          return { status: 0 };
        },
      ],
    ]);

    const out = await executeMutationEngineSeam(
      makeSeamContext(root, host, {
        baseSha,
        evaluatedSha: headSha,
        mutationEngines: [makeRustEngineEntry({ scope: ["crates/core/src/**/*.rs"] })],
        baseFiles: ["Cargo.toml", "crates/core/Cargo.toml", "crates/core/src/lib.rs"],
        candidateFiles: ["Cargo.toml", "crates/core/Cargo.toml", "crates/core/src/lib.rs", "crates/core/src/added.rs"],
        changedFiles: ["crates/core/src/lib.rs", "crates/core/src/added.rs"],
      }),
    );

    expect(out.result.status).toBe("pass");
    expect(out.result.score).toBe(100);
    expect(out.result.rawCounts).toEqual({ CaughtMutant: 4 });
    const inDiffListed = JSON.parse(CARGO_MUTANTS_FIXTURES.inDiffFnBody.listJson) as {
      name: string;
      genre: string;
      replacement: string;
    }[];
    expect(inDiffListed.every((m) => m.genre === "FnValue" && m.name.includes("touched"))).toBe(true);
    expect(inDiffListed.some((m) => m.name.includes("untouched"))).toBe(false);
    expect(inDiffListed.map((m) => m.replacement)).toEqual(["0", "1", "-1"]);
    expect(capturedDiffs).toHaveLength(2);
    for (const diff of capturedDiffs) {
      expect(diff).toContain("--- a/crates/core/src/lib.rs");
      expect(diff).toContain("+++ b/crates/core/src/lib.rs");
      expect(diff).toContain("-    let delta = 1;");
      expect(diff).toContain("+    let delta = 2;");
      expect(diff).not.toContain("added.rs");
    }
    const newFileCalls = calls.filter((c) => c.program === "cargo" && c.args.includes("--file"));
    expect(newFileCalls).toHaveLength(2);
    for (const call of newFileCalls) {
      expect(call.args).toContain("--file");
      expect(call.args).toContain("crates/core/src/added.rs");
      expect(call.args).not.toContain("--in-diff");
      expect(call.args).toContain("--no-config");
    }
  });

  test("nested cargo crate runs inside workspace root with crate-relative diff and maps mutant paths back to repo root", async () => {
    const root = tracker.track(initRepo("superman-cm-nested-"));
    writeFixtureFile(root, "apps/sarif-core/Cargo.toml", '[package]\nname = "sarif-core"\nversion = "0.1.0"\n');
    writeFixtureFile(root, "apps/sarif-core/src/lib.rs", TOUCHED_BASE_SRC);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    const baseSha = git(root, "rev-parse", "HEAD");
    writeFixtureFile(root, "apps/sarif-core/src/lib.rs", TOUCHED_CAND_SRC);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "candidate");
    const headSha = git(root, "rev-parse", "HEAD");

    const capturedDiffs: string[] = [];
    const { host, calls } = hybridGitHost([
      [
        ({ program, args }) => program === "cargo" && args[0] === "mutants" && args.includes("--version"),
        { status: 0, stdout: CARGO_MUTANTS_FIXTURES.versionText },
      ],
      [
        ({ program, args }) => program === "cargo" && args[0] === "mutants" && args.includes("--list"),
        (call) => {
          capturedDiffs.push(readFileSync(extractArgValue(call.args, "--in-diff") as string, "utf8"));
          return { status: 0, stdout: makeSingleListEntry("src/lib.rs") };
        },
      ],
      [
        ({ program, args }) => program === "cargo" && args[0] === "mutants" && args.includes("--output"),
        (call) => {
          writeCargoMutantsOutput(
            extractArgValue(call.args, "--output") as string,
            makeSingleCaughtOutcomes("src/lib.rs"),
          );
          return { status: 0 };
        },
      ],
    ]);

    const out = await executeMutationEngineSeam(
      makeSeamContext(root, host, {
        baseSha,
        evaluatedSha: headSha,
        mutationEngines: [makeRustEngineEntry({ scope: ["apps/sarif-core/src/**/*.rs"] })],
        baseFiles: ["apps/sarif-core/Cargo.toml", "apps/sarif-core/src/lib.rs"],
        candidateFiles: ["apps/sarif-core/Cargo.toml", "apps/sarif-core/src/lib.rs"],
        changedFiles: ["apps/sarif-core/src/lib.rs"],
      }),
    );

    expect(out.result.status).toBe("pass");
    expect(capturedDiffs[0]).toContain("--- a/src/lib.rs");
    expect(capturedDiffs[0]).toContain("+++ b/src/lib.rs");
    expect(capturedDiffs[0]).not.toContain("apps/sarif-core");
    const cargoRunCalls = calls.filter((c) => c.program === "cargo" && !c.args.includes("--version"));
    expect(cargoRunCalls.every((c) => c.cwd?.endsWith("/apps/sarif-core"))).toBe(true);
  });

  test("uses merge-base SHA when available and falls back to baseSha on error, non-zero exit, or blank stdout", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", TOUCHED_CAND_SRC);
    const mergeSha = "9".repeat(40);
    const cases = [
      { reply: { status: 0, stdout: `${mergeSha}\n` }, expectedBase: mergeSha },
      { reply: { status: 1, stdout: `${mergeSha}\n` }, expectedBase: SHA_BASE },
      { reply: { status: 0, stdout: "   \n" }, expectedBase: SHA_BASE },
      { reply: { throwNotFound: true }, expectedBase: SHA_BASE },
    ];
    for (const item of cases) {
      const diffArgsSeen: string[][] = [];
      const { host } = makeCargoMutantsHost({
        mergeBaseReply: item.reply,
        diffReply: (call) => {
          diffArgsSeen.push(call.args);
          return { status: 0, stdout: "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1,1 +1,1 @@\n-a\n+b\n" };
        },
        listReply: { status: 0, stdout: makeSingleListEntry("src/lib.rs") },
        measureReply: (call) => {
          writeCargoMutantsOutput(
            extractArgValue(call.args, "--output") as string,
            makeSingleCaughtOutcomes("src/lib.rs"),
          );
          return { status: 0 };
        },
      });
      const out = await executeMutationEngineSeam(makeSeamContext(root, host));
      expect(out.result.status).toBe("pass");
      expect(diffArgsSeen[0]).toContain(item.expectedBase);
      expect(diffArgsSeen[0]).toContain(SHA_EVAL);
      expect(diffArgsSeen[0]?.some((arg) => arg.startsWith("--relative="))).toBe(false);
    }
  });

  test("fails command when git diff exits non-zero during count or during measured preparation", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", TOUCHED_CAND_SRC);
    const { host: countFailHost } = makeCargoMutantsHost({
      diffReply: { status: 128, stderr: "fatal: bad object" },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, countFailHost));
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("failed-command");
    expect(out.result.reason).toContain("failed to build unified diff");

    let diffCount = 0;
    const { host: measureFailHost } = makeCargoMutantsHost({
      diffReply: () => {
        diffCount += 1;
        return diffCount === 1
          ? { status: 0, stdout: "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1,1 +1,1 @@\n-a\n+b\n" }
          : { status: 128, stderr: "fatal: measure diff failed" };
      },
      listReply: { status: 0, stdout: makeSingleListEntry("src/lib.rs") },
    });
    const measureFailOut = await executeMutationEngineSeam(makeSeamContext(root, measureFailHost));
    expect(measureFailOut.result.status).toBe("fail");
    expect(measureFailOut.result.kind).toBe("failed-command");
    expect(measureFailOut.result.reason).toContain("failed to build unified diff");
  });
});

describe("cargo-mutants base-vs-candidate whole-file comparison", () => {
  test("runs cargo-mutants at both base and candidate revisions over whole files with --file and without --in-diff", async () => {
    const baseDir = tracker.makeDir("superman-cm-base-");
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(baseDir, "sample-core", TOUCHED_BASE_SRC);
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    const seenCwds: string[] = [];
    const { host, calls } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeSingleListEntry("src/lib.rs") },
      measureReply: (call) => {
        seenCwds.push(call.cwd ?? "");
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeSingleCaughtOutcomes("src/lib.rs"),
        );
        return { status: 0 };
      },
    });

    const out = await executeMutationEngineSeam(
      makeSeamContext(candDir, host, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );

    expect(out.result.status).toBe("pass");
    expect(out.result.score).toBe(100);
    expect(seenCwds).toEqual([baseDir, candDir]);
    const fileCalls = calls.filter((c) => c.program === "cargo" && !c.args.includes("--version"));
    expect(fileCalls).toHaveLength(4);
    for (const call of fileCalls) {
      expect(call.args).toContain("--file");
      expect(call.args).toContain("src/lib.rs");
      expect(call.args).not.toContain("--in-diff");
      expect(call.args).toContain("--no-config");
    }
  });

  test("fails compare lane when candidate mutation score regresses below base and passes when equal with missed mutants", async () => {
    const baseDir = tracker.makeDir("superman-cm-base-");
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(baseDir, "sample-core", TOUCHED_BASE_SRC);
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    const makeOutcomes = (summaries: readonly string[]) =>
      JSON.stringify({
        outcomes: [
          { scenario: "Baseline", summary: "Success", log_path: "log/b.log", diff_path: null, phase_results: [] },
          ...summaries.map((summary, i) => ({
            scenario: {
              Mutant: {
                name: `src/lib.rs:2:5: replace added with ${i}`,
                package: "sample-core",
                file: "src/lib.rs",
                span: { start: { line: 2, column: 5 }, end: { line: 2, column: 10 } },
                genre: "FnValue",
                replacement: String(i),
              },
            },
            summary,
            log_path: "log/m.log",
            diff_path: "diff/m.diff",
            phase_results: [],
          })),
        ],
        total_mutants: summaries.length,
        missed: summaries.filter((s) => s === "MissedMutant").length,
        caught: summaries.filter((s) => s === "CaughtMutant").length,
        timeout: 0,
        unviable: 0,
        success: 0,
        start_time: "2026-12-17T04:53:38.515389Z",
        end_time: "2026-12-17T04:53:40.257522Z",
        cargo_mutants_version: CARGO_MUTANTS_RECORDED_VERSION,
      });
    const makeList = (count: number) =>
      JSON.stringify(
        Array.from({ length: count }, (_, i) => ({
          name: `src/lib.rs:2:5: replace added with ${i}`,
          package: "sample-core",
          file: "src/lib.rs",
          span: { start: { line: 2, column: 5 }, end: { line: 2, column: 10 } },
          genre: "FnValue",
          replacement: String(i),
        })),
      );

    const { host: equalHost } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeList(2) },
      measureReply: (call) => {
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeOutcomes(["CaughtMutant", "MissedMutant"]),
        );
        return { status: 2 };
      },
    });
    const equalOut = await executeMutationEngineSeam(
      makeSeamContext(candDir, equalHost, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(equalOut.result.status).toBe("pass");
    expect(equalOut.result.score).toBe(50);

    const { host: regressHost } = makeCargoMutantsHost({
      listReply: (call) => ({ status: 0, stdout: makeList(call.cwd === baseDir ? 2 : 3) }),
      measureReply: (call) => {
        const summaries =
          call.cwd === baseDir ? ["CaughtMutant", "MissedMutant"] : ["CaughtMutant", "MissedMutant", "MissedMutant"];
        writeCargoMutantsOutput(extractArgValue(call.args, "--output") as string, makeOutcomes(summaries));
        return { status: 2 };
      },
    });
    const out = await executeMutationEngineSeam(
      makeSeamContext(candDir, regressHost, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("policy-refusal");
    expect(out.result.reason).toContain("regressed against base");
  });

  test("fails compare lane when candidate drops to zero denominator against non-empty base", async () => {
    const baseDir = tracker.makeDir("superman-cm-base-");
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(baseDir, "sample-core", TOUCHED_BASE_SRC);
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeSingleListEntry("src/lib.rs") },
      measureReply: (call) => {
        const summary = call.cwd === baseDir ? "CaughtMutant" : "Unviable";
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeSingleCaughtOutcomes("src/lib.rs", "0", summary),
        );
        return { status: 0 };
      },
    });
    const out = await executeMutationEngineSeam(
      makeSeamContext(candDir, host, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("policy-refusal");
    expect(out.result.reason).toContain("zero denominator mutants against non-empty base");
  });

  test("fails compare lane when base snapshot callback is omitted or returns undefined", async () => {
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    const { host } = makeCargoMutantsHost({});
    for (const materializeBaseSnapshot of [undefined, async () => undefined]) {
      const out = await executeMutationEngineSeam(
        makeSeamContext(candDir, host, {
          lane: "compare",
          mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
          materializeBaseSnapshot,
        }),
      );
      expect(out.result.status).toBe("fail");
      expect(out.result.kind).toBe("incomplete-report");
      expect(out.result.reason).toContain("failed to materialize base snapshot");
    }
  });

  test("compare lane passes when base report evaluatedSha matches baseSha rather than candidate evaluatedSha", async () => {
    const baseDir = tracker.makeDir("superman-cm-base-");
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(baseDir, "sample-core", TOUCHED_BASE_SRC);
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    const shaAdapter = {
      name: "sha-rust",
      languages: ["rust"] as const,
      canonicalLeg: "linux-arm64" as const,
      selectionRule: "whole-file",
      builtInOmissions: [],
      optionsAllowlist: [],
      outcomeTable: { CaughtMutant: "killed" as const },
      readPin: ({ lockTools }: { lockTools: Readonly<Record<string, string>> }) => lockTools["sha-rust"],
      readInstalledVersion: async () => ({ ok: true as const, version: "1.0.0" }),
      runControl: async () => ({ ok: true as const }),
      buildRequiredFlags: ({ outputPath }: { outputPath: string }) => ["--out", outputPath],
      runPreRunCount: async () => ({
        ok: true as const,
        mode: "measured" as const,
        expectedCount: 1,
        testableCount: 1,
        equivalentCount: 0,
        budgetCount: 1,
      }),
      runMeasured: async ({ outputPath, run }: { outputPath: string; run: { revision?: string; files: string[] } }) => {
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            evaluatedSha: run.revision === "base" ? SHA_BASE : SHA_EVAL,
            mutants: [
              {
                id: "m1",
                file: run.files[0],
                line: 1,
                span: { startLine: 1, endLine: 1 },
                rawOutcome: "CaughtMutant",
                mutation: { genre: "FnValue", replacement: "0" },
              },
            ],
          }),
        );
        return { ok: true as const };
      },
      parseReport: ({ outputPath }: { outputPath: string }) => ({
        ok: true as const,
        ...JSON.parse(readFileSync(outputPath, "utf8")),
      }),
    };
    const { host } = makeCargoMutantsHost({});
    const out = await executeMutationEngineSeam(
      makeSeamContext(candDir, host, {
        lane: "compare",
        adapters: [shaAdapter],
        mutationEngines: [
          { language: "rust", tool: "sha-rust", scope: ["src/**/*.rs"], options: [], leg: "linux-arm64" },
        ],
        lockTools: { "sha-rust": "1.0.0" },
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(out.result.status).toBe("pass");
  });

  test("fails compare lane when base revision contains mutants::skip or base timeout", async () => {
    const baseDir = tracker.makeDir("superman-cm-base-");
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(baseDir, "sample-core", "#[mutants::skip]\npub fn f() {}\n");
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    const { host } = makeCargoMutantsHost({});
    const skipOut = await executeMutationEngineSeam(
      makeSeamContext(candDir, host, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(skipOut.result.status).toBe("fail");
    expect(skipOut.result.kind).toBe("policy-refusal");
    expect(skipOut.result.reason).toContain("mutants::skip at src/lib.rs:1");

    writeSingleCrate(baseDir, "sample-core", TOUCHED_BASE_SRC);
    const { host: timeoutHost } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeSingleListEntry("src/lib.rs") },
      measureReply: (call) => {
        const summary = call.cwd === baseDir ? "Timeout" : "CaughtMutant";
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeSingleCaughtOutcomes("src/lib.rs", "0", summary),
        );
        return { status: summary === "Timeout" ? 3 : 0 };
      },
    });
    const timeoutOut = await executeMutationEngineSeam(
      makeSeamContext(candDir, timeoutHost, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(timeoutOut.result.status).toBe("fail");
    expect(timeoutOut.result.kind).toBe("mutation-survivor");
    expect(timeoutOut.result.reason).toContain("base blocking mutant");
  });

  test("fails compare lane when candidate has unresolved timeout or surviving new-file mutant", async () => {
    const baseDir = tracker.makeDir("superman-cm-base-");
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(baseDir, "sample-core", TOUCHED_BASE_SRC);
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    writeFixtureFile(candDir, "src/new_mod.rs", ADDED_NEW_SRC);

    const { host: candTimeoutHost } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeSingleListEntry("src/lib.rs") },
      measureReply: (call) => {
        const summary = call.cwd === baseDir ? "CaughtMutant" : "Timeout";
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeSingleCaughtOutcomes("src/lib.rs", "0", summary),
        );
        return { status: summary === "Timeout" ? 3 : 0 };
      },
    });
    const timeoutOut = await executeMutationEngineSeam(
      makeSeamContext(candDir, candTimeoutHost, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(timeoutOut.result.status).toBe("fail");
    expect(timeoutOut.result.kind).toBe("mutation-survivor");

    const { host: newFailHost } = makeCargoMutantsHost({
      listReply: (call) => ({
        status: 0,
        stdout: makeSingleListEntry(call.args.includes("src/new_mod.rs") ? "src/new_mod.rs" : "src/lib.rs"),
      }),
      measureReply: (call) => {
        const isNew = call.args.includes("src/new_mod.rs");
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeSingleCaughtOutcomes(
            isNew ? "src/new_mod.rs" : "src/lib.rs",
            "0",
            isNew ? "MissedMutant" : "CaughtMutant",
          ),
        );
        return { status: isNew ? 2 : 0 };
      },
    });
    const newOut = await executeMutationEngineSeam(
      makeSeamContext(candDir, newFailHost, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        baseFiles: ["Cargo.toml", "src/lib.rs"],
        candidateFiles: ["Cargo.toml", "src/lib.rs", "src/new_mod.rs"],
        changedFiles: ["src/lib.rs", "src/new_mod.rs"],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(newOut.result.status).toBe("fail");
    expect(newOut.result.kind).toBe("mutation-survivor");
    expect(newOut.result.reason).toContain("new-file blocking mutant");
  });

  test("compare lane passes with only new files and skips base snapshot materialization", async () => {
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(candDir, "sample-core", TOUCHED_BASE_SRC);
    writeFixtureFile(candDir, "src/new_mod.rs", ADDED_NEW_SRC);
    let materialized = false;
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeSingleListEntry("src/new_mod.rs") },
      measureReply: (call) => {
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeSingleCaughtOutcomes("src/new_mod.rs"),
        );
        return { status: 0 };
      },
    });
    const out = await executeMutationEngineSeam(
      makeSeamContext(candDir, host, {
        lane: "compare",
        mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        baseFiles: ["Cargo.toml", "src/lib.rs"],
        candidateFiles: ["Cargo.toml", "src/lib.rs", "src/new_mod.rs"],
        changedFiles: ["src/new_mod.rs"],
        materializeBaseSnapshot: async () => {
          materialized = true;
          return candDir;
        },
      }),
    );
    expect(out.result.status).toBe("pass");
    expect(materialized).toBe(false);
  });

  test("compare lane surfaces invalid outcomes on base, candidate whole-files, and new-files", async () => {
    const baseDir = tracker.makeDir("superman-cm-base-");
    const candDir = tracker.makeDir("superman-cm-cand-");
    writeSingleCrate(baseDir, "sample-core", TOUCHED_BASE_SRC);
    writeSingleCrate(candDir, "sample-core", TOUCHED_CAND_SRC);
    writeFixtureFile(candDir, "src/new_mod.rs", ADDED_NEW_SRC);

    for (const badTarget of ["base", "cand", "new"] as const) {
      const { host } = makeCargoMutantsHost({
        listReply: (call) => ({
          status: 0,
          stdout: makeSingleListEntry(call.args.includes("src/new_mod.rs") ? "src/new_mod.rs" : "src/lib.rs"),
        }),
        measureReply: (call) => {
          const isNew = call.args.includes("src/new_mod.rs");
          const isBase = call.cwd === baseDir;
          const bad =
            (badTarget === "base" && isBase) ||
            (badTarget === "cand" && !isBase && !isNew) ||
            (badTarget === "new" && isNew);
          writeCargoMutantsOutput(
            extractArgValue(call.args, "--output") as string,
            makeSingleCaughtOutcomes(isNew ? "src/new_mod.rs" : "src/lib.rs", "0", bad ? "Failure" : "CaughtMutant"),
          );
          return { status: 0 };
        },
      });
      const res = await executeMutationEngineSeam(
        makeSeamContext(candDir, host, {
          lane: "compare",
          mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
          baseFiles: ["Cargo.toml", "src/lib.rs"],
          candidateFiles: ["Cargo.toml", "src/lib.rs", "src/new_mod.rs"],
          changedFiles: ["src/lib.rs", "src/new_mod.rs"],
          materializeBaseSnapshot: async () => baseDir,
        }),
      );
      expect(res.result.status).toBe("fail");
      expect(res.result.kind).toBe("incomplete-report");
    }
  });
});

describe("cargo-mutants whole-scope package resolution", () => {
  test("resolves multi-package workspace with multi-line members, comments, quoted hashes, single quotes, and ignores [[bin]] name", () => {
    const root = tracker.makeDir();
    writeFixtureFile(
      root,
      "Cargo.toml",
      [
        "[ workspace ] # root workspace",
        'default-members = ["crates/alpha"]',
        "members = [",
        '  "crates/x#1", "./crates/alpha//", # member after quoted hash',
        '  "./crates/beta/",',
        '  "./crates/ignored/",',
        "]",
        "exclude = [",
        "  'crates/y#1', 'crates/ignored/',",
        "] # trailing comment",
        "",
      ].join("\n"),
    );
    writeFixtureFile(
      root,
      "crates/alpha/Cargo.toml",
      [
        "[ package ]",
        'rename = "ignored"',
        'exclude = ["crates/alpha"]',
        'name = "alpha-pkg" # primary name',
        "name = aba",
        "name = invalid_unquoted",
        'name = "unterminated',
        "name = 'unterminated",
        'name = broken"',
        "name = broken'",
        'version = "0.1.0"',
        "[[bin]]",
        'name = "not-package-name"',
        "[package.metadata]",
        'name = "also-ignored"',
        "",
      ].join("\n"),
    );
    writeFixtureFile(root, "crates/beta/Cargo.toml", "[package]\nname = 'beta-pkg'\n");
    writeFixtureFile(root, "crates/ignored/Cargo.toml", "[package]\nname = 'ignored-pkg'\n");
    writeFixtureFile(root, "crates/orphan/Cargo.toml", "[package]\nname = 'orphan-pkg'\n");
    writeFixtureFile(root, "crates/alpha/src/lib.rs", "pub fn a() {}\n");
    writeFixtureFile(root, "crates/beta/src/lib.rs", "pub fn b() {}\n");
    writeFixtureFile(root, "crates/ignored/src/lib.rs", "pub fn i() {}\n");
    writeFixtureFile(root, "crates/orphan/src/lib.rs", "pub fn o() {}\n");

    const resolved = resolveCargoWorkspace(root, ["crates/beta/src/lib.rs", "crates/alpha/src/lib.rs"]);
    expect(resolved).toEqual({
      ok: true,
      workspace: {
        wsRelDir: "",
        wsCwd: root,
        isWorkspace: true,
        packages: ["alpha-pkg", "beta-pkg"],
        wsRelFiles: ["crates/alpha/src/lib.rs", "crates/beta/src/lib.rs"],
      },
    });
    const ignoredRes = resolveCargoWorkspace(root, ["crates/ignored/src/lib.rs"]);
    expect(ignoredRes.ok).toBe(false);
    if (!ignoredRes.ok) expect(ignoredRes.reason).toContain("excluded from Cargo workspace");
    const orphanRes = resolveCargoWorkspace(root, ["crates/orphan/src/lib.rs"]);
    expect(orphanRes.ok).toBe(false);
    if (!orphanRes.ok) expect(orphanRes.reason).toContain("not a Cargo workspace member");
    expect(resolveCargoWorkspace(root, ["stray.rs"]).ok).toBe(false);
  });

  test("whole-scope run passes declared packages via --package without --in-diff or --file", async () => {
    const root = tracker.makeDir();
    writeFixtureFile(root, "Cargo.toml", '[workspace]\nmembers = ["crates/alpha", "crates/beta"]\n');
    writeFixtureFile(root, "crates/alpha/Cargo.toml", '[package]\nname = "alpha-pkg"\n');
    writeFixtureFile(root, "crates/beta/Cargo.toml", '[package]\nname = "beta-pkg"\n');
    writeFixtureFile(root, "crates/alpha/src/lib.rs", ADDED_NEW_SRC);
    writeFixtureFile(root, "crates/beta/src/lib.rs", ADDED_NEW_SRC);

    const { host, calls } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeSingleListEntry("crates/alpha/src/lib.rs") },
      measureReply: (call) => {
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          makeSingleCaughtOutcomes("crates/alpha/src/lib.rs"),
        );
        return { status: 0 };
      },
    });
    const out = await executeMutationEngineSeam(
      makeSeamContext(root, host, {
        lane: "corpus",
        mutationEngines: [makeRustEngineEntry({ scope: ["crates/*/src/**/*.rs"], normalLane: undefined })],
        baseFiles: [
          "Cargo.toml",
          "crates/alpha/Cargo.toml",
          "crates/beta/Cargo.toml",
          "crates/alpha/src/lib.rs",
          "crates/beta/src/lib.rs",
        ],
        candidateFiles: [
          "Cargo.toml",
          "crates/alpha/Cargo.toml",
          "crates/beta/Cargo.toml",
          "crates/alpha/src/lib.rs",
          "crates/beta/src/lib.rs",
        ],
        changedFiles: [],
      }),
    );
    expect(out.result.status).toBe("pass");
    const countCall = calls.find((c) => c.program === "cargo" && c.args.includes("--list"));
    const measureCall = calls.find((c) => c.program === "cargo" && c.args.includes("--output"));
    expect(countCall?.args).toEqual([
      "mutants",
      "--list",
      "--json",
      "--package",
      "alpha-pkg",
      "--package",
      "beta-pkg",
      "--no-config",
    ]);
    expect(measureCall?.args.slice(0, 6)).toEqual([
      "mutants",
      "--package",
      "alpha-pkg",
      "--package",
      "beta-pkg",
      "--no-config",
    ]);
    expect(measureCall?.args).not.toContain("--in-diff");
    expect(measureCall?.args).not.toContain("--file");
  });

  test("refuses files without Cargo.toml, invalid package names, excluded members, unlisted members, and multiple workspaces", () => {
    const missing = tracker.makeDir();
    writeFixtureFile(missing, "src/lib.rs", "pub fn f() {}\n");
    expect(resolveCargoWorkspace(missing, ["src/lib.rs"]).ok).toBe(false);

    const badName = tracker.makeDir();
    writeFixtureFile(badName, "Cargo.toml", '[package]\nname = "123-bad"\n');
    writeFixtureFile(badName, "src/lib.rs", "pub fn f() {}\n");
    expect(resolveCargoWorkspace(badName, ["src/lib.rs"]).ok).toBe(false);
    writeFixtureFile(badName, "Cargo.toml", '[package]\nname = "bad;pkg"\n');
    expect(resolveCargoWorkspace(badName, ["src/lib.rs"]).ok).toBe(false);
    writeFixtureFile(badName, "Cargo.toml", '[package]\nname = "a"\n');
    writeFixtureFile(badName, "lib.rs", "pub fn f() {}\n");
    const singleCharRes = resolveCargoWorkspace(badName, ["lib.rs"]);
    expect(singleCharRes).toEqual({
      ok: true,
      workspace: {
        wsRelDir: "",
        wsCwd: badName,
        isWorkspace: false,
        packages: ["a"],
        wsRelFiles: ["lib.rs"],
      },
    });

    const excluded = tracker.makeDir();
    writeFixtureFile(excluded, "Cargo.toml", '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/skip"]\n');
    writeFixtureFile(excluded, "crates/skip/Cargo.toml", '[package]\nname = "skip-pkg"\n');
    writeFixtureFile(excluded, "crates/skip/src/lib.rs", "pub fn f() {}\n");
    const exclRes = resolveCargoWorkspace(excluded, ["crates/skip/src/lib.rs"]);
    expect(exclRes.ok).toBe(false);
    if (!exclRes.ok) expect(exclRes.reason).toContain("excluded from Cargo workspace");

    const unlisted = tracker.makeDir();
    writeFixtureFile(unlisted, "Cargo.toml", '[workspace]\nmembers = ["crates/core"]\n');
    writeFixtureFile(unlisted, "crates/orphan/Cargo.toml", '[package]\nname = "orphan-pkg"\n');
    writeFixtureFile(unlisted, "crates/orphan/src/lib.rs", "pub fn f() {}\n");
    const unlistRes = resolveCargoWorkspace(unlisted, ["crates/orphan/src/lib.rs"]);
    expect(unlistRes.ok).toBe(false);
    if (!unlistRes.ok) expect(unlistRes.reason).toContain("not a Cargo workspace member");

    const multi = tracker.makeDir();
    writeFixtureFile(multi, "a/Cargo.toml", '[package]\nname = "pkg-a"\n');
    writeFixtureFile(multi, "a/src/lib.rs", "pub fn a() {}\n");
    writeFixtureFile(multi, "b/Cargo.toml", '[package]\nname = "pkg-b"\n');
    writeFixtureFile(multi, "b/src/lib.rs", "pub fn b() {}\n");
    const multiRes = resolveCargoWorkspace(multi, ["b/src/lib.rs", "a/src/lib.rs"]);
    expect(multiRes.ok).toBe(false);
    if (!multiRes.ok) expect(multiRes.reason).toContain("multiple Cargo workspaces: a, b");
  });

  test("resolves root-package workspace, sub-crate under root package, omitted members, and independent nested crate", async () => {
    const rootWs = tracker.makeDir();
    writeFixtureFile(
      rootWs,
      "Cargo.toml",
      '[package]\nname = "root-pkg"\nexclude = ["crates/sub"]\n[workspace]\nmembers = ["crates/sub"]\n',
    );
    writeFixtureFile(rootWs, "crates/sub/Cargo.toml", '[package]\nname = "sub-pkg"\n');
    writeFixtureFile(rootWs, "src/lib.rs", "pub fn r() {}\n");
    writeFixtureFile(rootWs, "crates/sub/src/lib.rs", "pub fn s() {}\n");
    const rootRes = resolveCargoWorkspace(rootWs, ["src/lib.rs"]);
    expect(rootRes.ok).toBe(true);
    if (rootRes.ok) expect(rootRes.workspace.packages).toEqual(["root-pkg"]);
    const subRes = resolveCargoWorkspace(rootWs, ["crates/sub/src/lib.rs"]);
    expect(subRes.ok).toBe(true);
    if (subRes.ok) expect(subRes.workspace.packages).toEqual(["sub-pkg"]);

    const omittedMembers = tracker.makeDir();
    writeFixtureFile(omittedMembers, "Cargo.toml", '[package]\nname = "root-pkg"\n[workspace]\nresolver = "2"\n');
    writeFixtureFile(omittedMembers, "crates/sub/Cargo.toml", '[package]\nname = "sub-pkg"\n');
    writeFixtureFile(omittedMembers, "crates/sub/src/lib.rs", "pub fn s() {}\n");
    const omittedRes = resolveCargoWorkspace(omittedMembers, ["crates/sub/src/lib.rs"]);
    expect(omittedRes.ok).toBe(true);
    if (omittedRes.ok) expect(omittedRes.workspace.packages).toEqual(["sub-pkg"]);

    const nestedNonWs = tracker.makeDir();
    writeFixtureFile(nestedNonWs, "Cargo.toml", '[package]\nname = "outer-pkg"\n');
    writeFixtureFile(nestedNonWs, "sub/Cargo.toml", '[package]\nname = "inner-pkg"\n');
    writeFixtureFile(nestedNonWs, "sub/src/lib.rs", "pub fn i() {}\n");
    const nestedRes = resolveCargoWorkspace(nestedNonWs, ["sub/src/lib.rs"]);
    expect(nestedRes.ok).toBe(true);
    if (nestedRes.ok) {
      expect(nestedRes.workspace.wsRelDir).toBe("sub");
      expect(nestedRes.workspace.isWorkspace).toBe(false);
      expect(nestedRes.workspace.packages).toEqual(["inner-pkg"]);
    }

    const noManifest = tracker.makeDir();
    writeFixtureFile(noManifest, "src/lib.rs", "pub fn f() {}\n");
    const { host } = makeCargoMutantsHost({});
    const seamRes = await executeMutationEngineSeam(
      makeSeamContext(noManifest, host, {
        baseFiles: ["src/lib.rs"],
        candidateFiles: ["src/lib.rs"],
        changedFiles: ["src/lib.rs"],
      }),
    );
    expect(seamRes.result.status).toBe("fail");
    expect(seamRes.result.kind).toBe("policy-refusal");
    expect(seamRes.result.reason).toContain("could not resolve a Cargo.toml package");
  });

  test("buildCargoMutantsFlags formats single-crate and workspace flags across all run modes", () => {
    expect(
      buildCargoMutantsFlags({
        mode: "count",
        runMode: "changed-lines",
        files: ["src/lib.rs"],
        packages: ["demo"],
        isWorkspace: false,
        diffPath: "/tmp/changes.diff",
      }),
    ).toEqual(["--list", "--json", "--in-diff", "/tmp/changes.diff", "--no-config"]);

    expect(
      buildCargoMutantsFlags({
        mode: "measure",
        runMode: "changed-lines",
        files: ["crates/core/src/lib.rs"],
        packages: ["core"],
        isWorkspace: true,
        diffPath: "/tmp/changes.diff",
        outputDir: "/tmp/out",
      }),
    ).toEqual(["--package", "core", "--in-diff", "/tmp/changes.diff", "--no-config", "--output", "/tmp/out"]);

    expect(
      buildCargoMutantsFlags({
        mode: "measure",
        runMode: "new-files",
        files: ["src/new.rs"],
        packages: ["demo"],
        isWorkspace: false,
        outputDir: "/tmp/out",
      }),
    ).toEqual(["--file", "src/new.rs", "--no-config", "--output", "/tmp/out"]);

    expect(
      buildCargoMutantsFlags({
        mode: "count",
        runMode: "whole-files",
        files: ["crates/core/src/lib.rs"],
        packages: ["core"],
        isWorkspace: true,
      }),
    ).toEqual(["--list", "--json", "--package", "core", "--file", "crates/core/src/lib.rs", "--no-config"]);
  });
});

describe("cargo-mutants default adapter end-to-end via PATH", () => {
  test("fake cargo executable on PATH replays recorded 27.1.0 fixture through default stageQuality and executeStageG6 wiring", async () => {
    const root = tracker.track(initRepo("superman-cm-e2e-"));
    const binDir = tracker.makeDir("superman-cm-bin-");
    const fakeCargo = join(binDir, "cargo");
    writeFileSync(
      fakeCargo,
      [
        "#!/usr/bin/env node",
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        "const args = process.argv.slice(2);",
        'if (args[0] === "mutants" && args.includes("--version")) {',
        `  process.stdout.write(${JSON.stringify(CARGO_MUTANTS_FIXTURES.versionText)});`,
        "  process.exit(0);",
        "}",
        'if (args[0] === "mutants" && args.includes("--list")) {',
        `  process.stdout.write(${JSON.stringify(CARGO_MUTANTS_FIXTURES.inDiffFnBody.listJson)});`,
        "  process.exit(0);",
        "}",
        'const outIdx = args.indexOf("--output");',
        "if (outIdx !== -1) {",
        '  const outDir = path.join(args[outIdx + 1], "mutants.out");',
        "  fs.mkdirSync(outDir, { recursive: true });",
        `  fs.writeFileSync(path.join(outDir, "outcomes.json"), ${JSON.stringify(CARGO_MUTANTS_FIXTURES.inDiffFnBody.outcomesJson)});`,
        "  process.exit(0);",
        "}",
        "process.exit(1);",
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(fakeCargo, 0o755);

    const cfg = JSON.parse(
      configTemplate({
        repo: "acme/rust-app",
        approver: "alice",
        appId: 123456,
        appSlug: "acme-bot",
        repoKind: "polyglot",
        requiredChecks: [
          { workflow: ".github/workflows/superman.yml", job: "gates (ubuntu-24.04-arm)", app: "github-actions" },
        ],
        mutationEngines: [makeRustEngineEntry({ scope: ["crates/core/src/**/*.rs"] })],
      }),
    ) as { gates: Record<string, unknown> };
    cfg.gates.typecheck = ["true"];
    cfg.gates.lint = ["true"];
    cfg.gates.test = ["true"];
    writeFixtureFile(root, "superman.config.json", `${JSON.stringify(cfg, null, 2)}\n`);
    writeFixtureFile(
      root,
      "superman.lock.json",
      JSON.stringify({
        version: 1,
        pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
        overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
        tools: { [CARGO_MUTANTS_ENGINE_NAME]: CARGO_MUTANTS_RECORDED_VERSION },
      }),
    );
    writeFixtureFile(
      root,
      ".superman/ci/bootstrap.json",
      JSON.stringify({
        version: 1,
        tools: {},
        declarations: [],
        stages: {
          "pre-pr": ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
          ci: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
          nightly: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
        },
      }),
    );
    writeFixtureFile(
      root,
      ".superman/ci/tool-assets.json",
      JSON.stringify({
        deno: {
          version: "2.9.9",
          "linux-arm64": {
            url: "https://github.com/denoland/deno/releases/download/v2.9.9/deno-aarch64-unknown-linux-gnu.zip",
            sha256: "a".repeat(64),
            status: "accepted",
            approval: "gate1.md#1",
          },
        },
      }),
    );
    writeFixtureFile(root, "Cargo.toml", '[workspace]\nmembers = ["crates/core"]\n');
    writeFixtureFile(root, "crates/core/Cargo.toml", '[package]\nname = "sample-core"\nversion = "0.1.0"\n');
    writeFixtureFile(root, "crates/core/src/lib.rs", TOUCHED_BASE_SRC);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    const baseSha = git(root, "rev-parse", "HEAD");
    writeFixtureFile(root, "crates/core/src/lib.rs", TOUCHED_CAND_SRC);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "head");
    const headSha = git(root, "rev-parse", "HEAD");

    const loaded = loadConfig(root);
    const env = { PATH: `${binDir}:${process.env.PATH ?? ""}` };
    const stageRes = await evaluateFullStageQuality({
      root,
      stage: "ci",
      gate: "G6",
      baseSha,
      evaluatedSha: headSha,
      branch: "ticket/sample-01",
      leg: "linux-arm64",
      config: loaded.config,
      host: nodeHost(),
      env,
      now: () => new Date("2026-12-17T00:00:00Z"),
    });
    expect(stageRes.code).toBe(0);
    expect(stageRes.tools[CARGO_MUTANTS_ENGINE_NAME]).toBe(CARGO_MUTANTS_RECORDED_VERSION);
    expect(stageRes.results[0]).toMatchObject({
      gate: "G6",
      status: "pass",
      engine: CARGO_MUTANTS_ENGINE_NAME,
      selectionRule: CARGO_MUTANTS_SELECTION_RULE,
      score: 100,
      omissions: [...CARGO_MUTANTS_BUILT_IN_OMISSIONS],
      rawCounts: { CaughtMutant: 3 },
    });

    const compareBaseDir = tracker.makeDir("superman-cm-cmp-base-");
    writeFixtureFile(compareBaseDir, "Cargo.toml", '[workspace]\nmembers = ["crates/core"]\n');
    writeFixtureFile(compareBaseDir, "crates/core/Cargo.toml", '[package]\nname = "sample-core"\nversion = "0.1.0"\n');
    writeFixtureFile(compareBaseDir, "crates/core/src/lib.rs", TOUCHED_BASE_SRC);
    const compareRes = await executeStageG6({
      root,
      scanRoot: root,
      stage: "pre-pr",
      leg: "linux-arm64",
      branch: "ticket/sample-01",
      baseSha,
      headSha,
      testedMergeSha: headSha,
      evaluatedSha: headSha,
      compareLane: true,
      baseFiles: ["Cargo.toml", "crates/core/Cargo.toml", "crates/core/src/lib.rs"],
      candidateFiles: ["Cargo.toml", "crates/core/Cargo.toml", "crates/core/src/lib.rs"],
      changedFiles: ["crates/core/src/lib.rs"],
      policyInputs: [],
      tools: {},
      mutationPolicy: { scope: [], critical: [] },
      mutationEngines: [makeRustEngineEntry({ scope: ["crates/core/src/**/*.rs"], normalLane: undefined })],
      lockTools: { [CARGO_MUTANTS_ENGINE_NAME]: CARGO_MUTANTS_RECORDED_VERSION },
      gateDeclarations: [],
      host: nodeHost(),
      env,
      now: () => new Date("2026-12-17T00:00:00Z"),
      readGitBlob: async () => undefined,
      readUnifiedDiff: async () => undefined,
      materializeBaseSnapshot: async () => compareBaseDir,
    } as unknown as Parameters<typeof executeStageG6>[0]);
    expect(compareRes.result.status).toBe("pass");
    expect(compareRes.result.score).toBe(100);
  });
});
