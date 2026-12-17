import { mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  CARGO_MUTANTS_BUILT_IN_OMISSIONS,
  CARGO_MUTANTS_ENGINE_NAME,
  createCargoMutantsAdapter,
  parseCargoMutantsListOutput,
  parseCargoMutantsVersion,
  readCargoMutantsInstalledVersion,
  scanInScopeRustForMutantsSkip,
} from "../src/gates/cargoMutantsEngine.ts";
import type { MutationEngineAdapter, MutationEngineSubResult } from "../src/gates/mutationEngine.ts";
import { executeMutationEngineSeam } from "../src/gates/mutationEngineRunner.ts";
import { CARGO_MUTANTS_FIXTURES, CARGO_MUTANTS_RECORDED_VERSION } from "./fixtures/cargo-mutants-27.1.0/index.ts";
import {
  createTempTracker,
  extractArgValue,
  makeSeamContext as makeBaseSeamContext,
  makeCargoMutantsHost,
  makeRustEngineEntry,
  writeCargoMutantsOutput,
  writeFixtureFile,
  writeSingleCrate,
} from "./support/cargoMutants.ts";
import { responderHost } from "./support/execHost.ts";

const makeSeamContext = (
  root: string,
  host: Parameters<typeof makeBaseSeamContext>[1],
  overrides: Record<string, unknown> = {},
) => makeBaseSeamContext(root, host, [createCargoMutantsAdapter()], overrides);

const tracker = createTempTracker();

afterEach(() => {
  tracker.cleanup();
});

const SAMPLE_SRC = [
  "pub fn should_stop() -> bool {",
  "    true",
  "}",
  "",
  "pub fn missed_mark(slot: &mut u32) {",
  "    *slot = 1;",
  "}",
  "",
].join("\n");

function makeCaughtOutcomes(file: string): string {
  return JSON.stringify({
    outcomes: [
      { scenario: "Baseline", summary: "Success", log_path: "log/baseline.log", diff_path: null, phase_results: [] },
      {
        scenario: {
          Mutant: {
            name: `${file}:2:5: replace should_stop -> bool with false`,
            package: "sample-core",
            file,
            span: { start: { line: 2, column: 5 }, end: { line: 2, column: 9 } },
            genre: "FnValue",
            replacement: "false",
          },
        },
        summary: "CaughtMutant",
        log_path: "log/m.log",
        diff_path: "diff/m.diff",
        phase_results: [],
      },
    ],
    total_mutants: 1,
    missed: 0,
    caught: 1,
    timeout: 0,
    unviable: 0,
    success: 0,
    start_time: "2026-12-17T04:53:38.515389Z",
    end_time: "2026-12-17T04:53:40.257522Z",
    cargo_mutants_version: CARGO_MUTANTS_RECORDED_VERSION,
  });
}

function makeOneList(file: string): string {
  return JSON.stringify([
    {
      name: `${file}:2:5: replace should_stop -> bool with false`,
      package: "sample-core",
      file,
      span: { start: { line: 2, column: 5 }, end: { line: 2, column: 9 } },
      genre: "FnValue",
      replacement: "false",
    },
  ]);
}

function makeFakeSiblingAdapter(budgetCount: number): MutationEngineAdapter {
  return {
    name: "fake-elixir",
    languages: ["elixir"],
    canonicalLeg: "linux-arm64",
    selectionRule: "fake-rule",
    builtInOmissions: [],
    optionsAllowlist: [],
    outcomeTable: { killed: "killed" },
    readPin: ({ lockTools }) => lockTools["fake-elixir"],
    readInstalledVersion: async () => ({ ok: true, version: "1.0.0" }),
    runControl: async () => ({ ok: true }),
    buildRequiredFlags: ({ outputPath }) => ["--out", outputPath],
    runPreRunCount: async () => ({
      ok: true,
      mode: "measured",
      expectedCount: budgetCount,
      testableCount: budgetCount,
      equivalentCount: 0,
      budgetCount,
    }),
    runMeasured: async ({ run, outputPath }) => {
      writeFileSync(
        outputPath,
        JSON.stringify({
          partial: false,
          controlPassed: true,
          mutants: [
            {
              id: "e1",
              file: run.files[0],
              line: 1,
              span: { startLine: 1, endLine: 1 },
              rawOutcome: "killed",
              mutation: { op: "a" },
            },
          ],
        }),
      );
      return { ok: true };
    },
    parseReport: ({ outputPath }) => {
      const parsed = JSON.parse(readFileSync(outputPath, "utf8"));
      return { ok: true, ...parsed };
    },
  };
}

describe("cargo-mutants pre-run count and completeness", () => {
  test("recorded empty-list JSON array yields empty selection and skips measured run", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", SAMPLE_SRC);
    const { host, calls } = makeCargoMutantsHost({
      listReply: {
        status: CARGO_MUTANTS_FIXTURES.emptyList.exitCode,
        stdout: CARGO_MUTANTS_FIXTURES.emptyList.stdout,
        stderr: CARGO_MUTANTS_FIXTURES.emptyList.stderr,
      },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host));
    expect(out.result.status).toBe("n/a");
    expect(calls.some((c) => c.args.includes("--output"))).toBe(false);
  });

  test("recorded in-diff-no-mutants empty stdout with NoMutants INFO line counts as 0 without measured run", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", SAMPLE_SRC);
    const { host, calls } = makeCargoMutantsHost({
      listReply: {
        status: CARGO_MUTANTS_FIXTURES.inDiffNoMutants.exitCode,
        stdout: CARGO_MUTANTS_FIXTURES.inDiffNoMutants.stdout,
        stderr: CARGO_MUTANTS_FIXTURES.inDiffNoMutants.stderr,
      },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host));
    expect(out.result.status).toBe("n/a");
    expect(calls.some((c) => c.args.includes("--output"))).toBe(false);

    const wsEmpty = parseCargoMutantsListOutput("  \n", "other\n  INFO  No mutants to filter  \n", {
      isInDiff: true,
    });
    expect(wsEmpty.ok).toBe(true);
    if (wsEmpty.ok) expect(wsEmpty.mode).toBe("empty");

    const wholeScopeRes = await executeMutationEngineSeam(makeSeamContext(root, host, { lane: "corpus" }));
    expect(wholeScopeRes.result.status).toBe("fail");
    expect(wholeScopeRes.result.kind).toBe("incomplete-report");
    expect(wholeScopeRes.result.reason).toContain("unrecognized empty stdout");
  });

  test("exit 0 with zero listed mutants fails when empty selection is undeclared", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", SAMPLE_SRC);
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: CARGO_MUTANTS_FIXTURES.emptyList.stdout },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host, { gateDeclarations: [] }));
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("policy-refusal");
    expect(out.result.reason).toContain("undeclared n/a");
  });

  test.each([
    {
      label: "empty stdout without NoMutants",
      stdout: "",
      stderr: "",
      isInDiff: true,
      expected: "unrecognized empty stdout",
    },
    {
      label: "empty stdout with non-INFO noise",
      stdout: "",
      stderr: "error: No mutants to filter\n",
      isInDiff: true,
      expected: "unrecognized empty stdout",
    },
    {
      label: "prefixed INFO NoMutants line",
      stdout: "",
      stderr: "prefix INFO No mutants to filter\n",
      isInDiff: true,
      expected: "unrecognized empty stdout",
    },
    {
      label: "trailing text on INFO NoMutants",
      stdout: "",
      stderr: "INFO No mutants to filter trailing\n",
      isInDiff: true,
      expected: "unrecognized empty stdout",
    },
    {
      label: "missing space after INFO token",
      stdout: "",
      stderr: "INFOXNo mutants to filter\n",
      isInDiff: true,
      expected: "unrecognized empty stdout",
    },
    {
      label: "NoMutants outside in-diff mode",
      stdout: "",
      stderr: CARGO_MUTANTS_FIXTURES.inDiffNoMutants.stderr,
      isInDiff: false,
      expected: "unrecognized empty stdout",
    },
    { label: "malformed JSON stdout", stdout: "[{bad", stderr: "", isInDiff: false, expected: "malformed JSON" },
    { label: "non-array JSON stdout", stdout: "{}", stderr: "", isInDiff: false, expected: "must emit a JSON array" },
    {
      label: "malformed mutant entry in list",
      stdout: JSON.stringify([{ file: "src/lib.rs" }]),
      stderr: "",
      isInDiff: false,
      expected: "malformed mutant entry",
    },
  ])("parseCargoMutantsListOutput rejects $label", ({ stdout, stderr, isInDiff, expected }) => {
    const res = parseCargoMutantsListOutput(stdout, stderr, { isInDiff });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.kind).toBe("incomplete-report");
      expect(res.reason).toContain(expected);
    }
  });

  test("pre-run count fails on non-zero exit, missing binary ENOENT, and ETIMEDOUT", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", SAMPLE_SRC);

    const { host: failHost } = makeCargoMutantsHost({ listReply: { status: 1, stderr: "boom" } });
    const failOut = await executeMutationEngineSeam(makeSeamContext(root, failHost));
    expect(failOut.result.status).toBe("fail");
    expect(failOut.result.kind).toBe("failed-command");

    const { host: enoentHost } = makeCargoMutantsHost({ listReply: { throwNotFound: true } });
    const enoentOut = await executeMutationEngineSeam(makeSeamContext(root, enoentHost));
    expect(enoentOut.result.status).toBe("fail");
    expect(enoentOut.result.kind).toBe("missing-tool");

    const adapter = createCargoMutantsAdapter();
    const run = { id: "whole-scope", mode: "whole-scope" as const, files: ["src/lib.rs"] };
    await adapter.prepareRun?.({
      mode: "count",
      run,
      root,
      cwd: root,
      runDir: root,
      outputPath: join(root, "mutants.out/outcomes.json"),
      selection: {
        selectionRule: "r",
        changedFiles: [],
        changedLineFiles: [],
        newFiles: [],
        measuredNewFiles: [],
        notMeasured: [],
        wholeFiles: ["src/lib.rs"],
      },
      lane: "corpus",
      baseSha: "1".repeat(40),
      evaluatedSha: "2".repeat(40),
      env: {},
      timeoutMs: 1000,
    });
    const hangingHost = {
      Command: class {
        spawn() {
          let resolveStatus!: (v: { code: number; signal: string | null }) => void;
          const status = new Promise<{ code: number; signal: string | null }>((r) => {
            resolveStatus = r;
          });
          return {
            pid: 1,
            stdout: new ReadableStream({
              start(c) {
                c.close();
              },
            }),
            stderr: new ReadableStream({
              start(c) {
                c.close();
              },
            }),
            status,
            kill(sig: string) {
              resolveStatus({ code: 0, signal: sig });
            },
          };
        }
      },
      kill() {},
      cwd: () => root,
    };
    const timeoutRes = await adapter.runPreRunCount({
      cwd: root,
      env: {},
      host: hangingHost as unknown as Parameters<typeof adapter.runPreRunCount>[0]["host"],
      run,
      argv: ["--list", "--json", "--no-config"],
      outputPath: join(root, "mutants.out/outcomes.json"),
      timeoutMs: 10,
    });
    expect(timeoutRes.ok).toBe(false);
    if (!timeoutRes.ok) expect(timeoutRes.kind).toBe("deadline-exceeded");
  });

  test("fails G6 when measured run writes no outcomes.json despite pre-existing workspace mutants.out", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", SAMPLE_SRC);
    writeCargoMutantsOutput(root, makeCaughtOutcomes("src/lib.rs"));
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeOneList("src/lib.rs") },
      measureReply: { status: 0 },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host));
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("incomplete-report");
    expect(out.result.reason).toContain("missing mutation report");
  });

  test("fails G6 when outcomes.json has stale mtime or escapes owned directory via symlink", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", SAMPLE_SRC);
    const { host: staleHost } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeOneList("src/lib.rs") },
      measureReply: (call) => {
        const outDir = extractArgValue(call.args, "--output") as string;
        writeCargoMutantsOutput(outDir, makeCaughtOutcomes("src/lib.rs"));
        const past = new Date(Date.now() - 60_000);
        utimesSync(join(outDir, "mutants.out", "outcomes.json"), past, past);
        return { status: 0 };
      },
    });
    const staleOut = await executeMutationEngineSeam(makeSeamContext(root, staleHost));
    expect(staleOut.result.status).toBe("fail");
    expect(staleOut.result.kind).toBe("stale-report");

    const externalDir = tracker.makeDir("superman-cm-ext-");
    writeCargoMutantsOutput(externalDir, makeCaughtOutcomes("src/lib.rs"));
    const { host: symlinkHost } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeOneList("src/lib.rs") },
      measureReply: (call) => {
        const outDir = extractArgValue(call.args, "--output") as string;
        mkdirSync(outDir, { recursive: true });
        symlinkSync(join(externalDir, "mutants.out"), join(outDir, "mutants.out"));
        return { status: 0 };
      },
    });
    const symlinkOut = await executeMutationEngineSeam(makeSeamContext(root, symlinkHost));
    expect(symlinkOut.result.status).toBe("fail");
    expect(symlinkOut.result.kind).toBe("stale-report");
  });

  test("fails G6 when outcomes.json is missing a listed mutant or substitutes a different mutant", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", SAMPLE_SRC);
    const { host: missingHost } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: CARGO_MUTANTS_FIXTURES.threeMutant.listJson },
      measureReply: (call) => {
        writeCargoMutantsOutput(extractArgValue(call.args, "--output") as string, makeCaughtOutcomes("src/lib.rs"));
        return { status: 0 };
      },
    });
    const missingOut = await executeMutationEngineSeam(makeSeamContext(root, missingHost));
    expect(missingOut.result.status).toBe("fail");
    expect(missingOut.result.kind).toBe("incomplete-report");
    expect(missingOut.result.reason).toContain("population does not match --list --json");

    const twoListed = JSON.stringify([
      JSON.parse(makeOneList("src/lib.rs"))[0],
      {
        name: "src/lib.rs:6:5: replace missed_mark with ()",
        package: "sample-core",
        file: "src/lib.rs",
        span: { start: { line: 6, column: 5 }, end: { line: 6, column: 15 } },
        genre: "FnValue",
        replacement: "()",
      },
    ]);
    const baseTwo = JSON.parse(makeCaughtOutcomes("src/lib.rs")) as { outcomes: unknown[]; total_mutants: number };
    const substitutedTwo = JSON.stringify({
      ...baseTwo,
      outcomes: [
        ...baseTwo.outcomes,
        {
          scenario: {
            Mutant: {
              name: "src/lib.rs:6:5: replace missed_mark with true",
              package: "sample-core",
              file: "src/lib.rs",
              span: { start: { line: 6, column: 5 }, end: { line: 6, column: 15 } },
              genre: "FnValue",
              replacement: "true",
            },
          },
          summary: "CaughtMutant",
          log_path: "log/m2.log",
          diff_path: "diff/m2.diff",
          phase_results: [],
        },
      ],
      total_mutants: 2,
    });
    const { host: substHost } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: twoListed },
      measureReply: (call) => {
        writeCargoMutantsOutput(extractArgValue(call.args, "--output") as string, substitutedTwo);
        return { status: 0 };
      },
    });
    const substOut = await executeMutationEngineSeam(makeSeamContext(root, substHost));
    expect(substOut.result.status).toBe("fail");
    expect(substOut.result.kind).toBe("incomplete-report");
    expect(substOut.result.reason).toContain("population does not match --list --json");

    const oneMutant = JSON.parse(makeCaughtOutcomes("src/lib.rs")) as { outcomes: unknown[]; total_mutants: number };
    const extraOutcomes = JSON.stringify({
      ...oneMutant,
      outcomes: [...oneMutant.outcomes, oneMutant.outcomes[1]],
      total_mutants: 2,
    });
    const { host: extraHost } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeOneList("src/lib.rs") },
      measureReply: (call) => {
        writeCargoMutantsOutput(extractArgValue(call.args, "--output") as string, extraOutcomes);
        return { status: 0 };
      },
    });
    const extraOut = await executeMutationEngineSeam(makeSeamContext(root, extraHost));
    expect(extraOut.result.status).toBe("fail");
    expect(extraOut.result.kind).toBe("incomplete-report");
    expect(extraOut.result.reason).toContain("population does not match --list --json");
  });
});

describe("cargo-mutants exit code classification", () => {
  test("recorded exit 3 timeout report preserves MissedMutant alongside Timeout so timeout never hides missed mutant", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "timeout-hides-missed", SAMPLE_SRC);
    const parsedDoc = JSON.parse(CARGO_MUTANTS_FIXTURES.timeoutHidesMissed.outcomesJson) as {
      outcomes: { scenario: string | { Mutant: Record<string, unknown> } }[];
    };
    const listedMutants = parsedDoc.outcomes
      .filter((entry) => typeof entry.scenario === "object")
      .map((entry) => (entry.scenario as { Mutant: Record<string, unknown> }).Mutant);
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: JSON.stringify(listedMutants) },
      measureReply: (call) => {
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          CARGO_MUTANTS_FIXTURES.timeoutHidesMissed.outcomesJson,
        );
        return { status: CARGO_MUTANTS_FIXTURES.timeoutHidesMissed.exitCode };
      },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host));
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("mutation-survivor");
    expect(out.result.rawCounts).toEqual({ Timeout: 1, MissedMutant: 1 });
    const survivors = out.result.survivors as { rawOutcome: string; line: number }[];
    expect(survivors).toHaveLength(2);
    expect(survivors.map((s) => s.rawOutcome).sort()).toEqual(["MissedMutant", "Timeout"]);
  });

  test.each([
    { label: "exit 1 usage or runtime error", status: 1, expected: "exit 1" },
    { label: "exit 4 baseline failed", status: 4, expected: "baseline failed (exit 4)" },
    { label: "exit 5 filter diff mismatch", status: 5, expected: "filter diff mismatch (exit 5)" },
    { label: "exit 6 filter diff invalid", status: 6, expected: "filter diff invalid (exit 6)" },
    { label: "exit 70 software error", status: 70, expected: "exit 70" },
  ])("measured run fails closed on $label", async ({ status, expected }) => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", SAMPLE_SRC);
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeOneList("src/lib.rs") },
      measureReply: { status },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host));
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("failed-command");
    expect(out.result.reason).toContain(expected);
  });

  test("measured run classifies missing binary, timeout, signal termination, and output overflow", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", SAMPLE_SRC);

    const { host: enoentHost } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeOneList("src/lib.rs") },
      measureReply: { throwNotFound: true },
    });
    const enoentOut = await executeMutationEngineSeam(makeSeamContext(root, enoentHost));
    expect(enoentOut.result.kind).toBe("missing-tool");

    const adapter = createCargoMutantsAdapter();
    const run = { id: "whole-scope", mode: "whole-scope" as const, files: ["src/lib.rs"] };
    const signalHost = {
      Command: class {
        spawn() {
          return {
            pid: 1,
            stdout: new ReadableStream({
              start(c) {
                c.close();
              },
            }),
            stderr: new ReadableStream({
              start(c) {
                c.close();
              },
            }),
            status: Promise.resolve({ code: 0, signal: "SIGKILL" }),
            kill() {},
          };
        }
      },
      kill() {},
      cwd: () => root,
    };
    const sigRes = await adapter.runMeasured({
      cwd: root,
      env: {},
      host: signalHost as unknown as Parameters<typeof adapter.runMeasured>[0]["host"],
      run,
      argv: ["--no-config", "--output", root],
      outputPath: join(root, "mutants.out/outcomes.json"),
      timeoutMs: 1000,
    });
    expect(sigRes.ok).toBe(false);
    if (!sigRes.ok) {
      expect(sigRes.kind).toBe("failed-command");
      expect(sigRes.reason).toContain("signal SIGKILL");
    }

    const timeoutHost = {
      Command: class {
        spawn() {
          let resolveStatus!: (v: { code: number; signal: string | null }) => void;
          const status = new Promise<{ code: number; signal: string | null }>((r) => {
            resolveStatus = r;
          });
          return {
            pid: 1,
            stdout: new ReadableStream({
              start(c) {
                c.close();
              },
            }),
            stderr: new ReadableStream({
              start(c) {
                c.close();
              },
            }),
            status,
            kill(sig: string) {
              resolveStatus({ code: 0, signal: sig });
            },
          };
        }
      },
      kill() {},
      cwd: () => root,
    };
    const toRes = await adapter.runMeasured({
      cwd: root,
      env: {},
      host: timeoutHost as unknown as Parameters<typeof adapter.runMeasured>[0]["host"],
      run,
      argv: ["--no-config", "--output", root],
      outputPath: join(root, "mutants.out/outcomes.json"),
      timeoutMs: 10,
    });
    expect(toRes.ok).toBe(false);
    if (!toRes.ok) expect(toRes.kind).toBe("deadline-exceeded");

    const overflowHost = {
      Command: class {
        spawn() {
          const big = new Uint8Array(33 * 1024 * 1024);
          return {
            pid: 1,
            stdout: new ReadableStream({
              start(c) {
                c.enqueue(big);
                c.close();
              },
            }),
            stderr: new ReadableStream({
              start(c) {
                c.close();
              },
            }),
            status: Promise.resolve({ code: 0, signal: null }),
            kill() {},
          };
        }
      },
      kill() {},
      cwd: () => root,
    };
    const ovRes = await adapter.runMeasured({
      cwd: root,
      env: {},
      host: overflowHost as unknown as Parameters<typeof adapter.runMeasured>[0]["host"],
      run,
      argv: ["--no-config", "--output", root],
      outputPath: join(root, "mutants.out/outcomes.json"),
      timeoutMs: 5000,
    });
    expect(ovRes.ok).toBe(false);
    if (!ovRes.ok) {
      expect(ovRes.kind).toBe("failed-command");
      expect(ovRes.reason).toContain("ENOBUFS");
    }
  });
});

describe("cargo-mutants pull-request mutant budget", () => {
  test("sums --list --json counts across --in-diff and --file runs and routes over-budget run to g6-slow (cargo-mutants)", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", SAMPLE_SRC);
    writeFixtureFile(root, "src/added.rs", SAMPLE_SRC);
    writeFixtureFile(root, "mix.exs", "defmodule Demo.MixProject do end\n");
    writeFixtureFile(root, "lib/a.ex", "defmodule A do end\n");

    const { host, calls } = makeCargoMutantsHost({
      listReply: (call) => ({
        status: 0,
        stdout: call.args.includes("--in-diff")
          ? CARGO_MUTANTS_FIXTURES.threeMutant.listJson
          : makeOneList("src/added.rs"),
      }),
    });

    const ciOut = await executeMutationEngineSeam(
      makeSeamContext(root, host, {
        stage: "ci",
        lane: "normal",
        mutationEngines: [
          makeRustEngineEntry({ normalLane: { budget: 3, p95TargetSeconds: 20, hardSeconds: 60 } }),
          {
            language: "elixir",
            tool: "fake-elixir",
            scope: ["lib/**/*.ex"],
            options: [],
            leg: "linux-arm64",
            normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        adapters: [createCargoMutantsAdapter(), makeFakeSiblingAdapter(1)],
        baseFiles: ["Cargo.toml", "src/lib.rs", "mix.exs", "lib/a.ex"],
        candidateFiles: ["Cargo.toml", "src/lib.rs", "src/added.rs", "mix.exs", "lib/a.ex"],
        changedFiles: ["src/lib.rs", "src/added.rs", "lib/a.ex"],
        lockTools: { [CARGO_MUTANTS_ENGINE_NAME]: CARGO_MUTANTS_RECORDED_VERSION, "fake-elixir": "1.0.0" },
      }),
    );

    expect(ciOut.result.status).toBe("deferred");
    expect(ciOut.result.kind).toBe("slow-lane-required");
    expect(ciOut.result.reason).toContain("g6-slow (cargo-mutants)");
    expect(calls.some((c) => c.args.includes("--output"))).toBe(false);
    const subs = ciOut.result.engines as MutationEngineSubResult[];
    expect(subs.find((s) => s.engine === CARGO_MUTANTS_ENGINE_NAME)?.kind).toBe("slow-lane-required");
    expect(subs.find((s) => s.engine === "fake-elixir")?.status).toBe("pass");

    const slowWithinOut = await executeMutationEngineSeam(
      makeSeamContext(root, host, {
        stage: "ci",
        lane: "slow",
        mutationEngine: CARGO_MUTANTS_ENGINE_NAME,
        mutationEngines: [makeRustEngineEntry({ normalLane: { budget: 10, p95TargetSeconds: 20, hardSeconds: 60 } })],
        baseFiles: ["Cargo.toml", "src/lib.rs"],
        candidateFiles: ["Cargo.toml", "src/lib.rs", "src/added.rs"],
        changedFiles: ["src/lib.rs", "src/added.rs"],
      }),
    );
    expect(slowWithinOut.result.status).toBe("n/a");
    expect(slowWithinOut.result.reason).toContain("within normalLane.budget 10");
  });

  test("counts NoMutants empty-stdout as 0 while summing sibling --file count against normalLane.budget", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", SAMPLE_SRC);
    writeFixtureFile(root, "src/added.rs", SAMPLE_SRC);
    const { host } = makeCargoMutantsHost({
      listReply: (call) =>
        call.args.includes("--in-diff")
          ? { status: 0, stdout: "", stderr: CARGO_MUTANTS_FIXTURES.inDiffNoMutants.stderr }
          : { status: 0, stdout: CARGO_MUTANTS_FIXTURES.threeMutant.listJson },
    });
    const out = await executeMutationEngineSeam(
      makeSeamContext(root, host, {
        stage: "pre-pr",
        lane: "normal",
        mutationEngines: [makeRustEngineEntry({ normalLane: { budget: 2, p95TargetSeconds: 20, hardSeconds: 60 } })],
        baseFiles: ["Cargo.toml", "src/lib.rs"],
        candidateFiles: ["Cargo.toml", "src/lib.rs", "src/added.rs"],
        changedFiles: ["src/lib.rs", "src/added.rs"],
      }),
    );
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("slow-lane-required");
    expect(out.result.reason).toContain("mutant count 3 exceeds normalLane.budget 2");
  });

  test("requires normalLane in PR and slow lanes and prevents deferred when cargo-mutants has non-budget failure", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", SAMPLE_SRC);
    writeFixtureFile(root, "mix.exs", "defmodule Demo.MixProject do end\n");
    writeFixtureFile(root, "lib/a.ex", "defmodule A do end\n");
    const { host } = makeCargoMutantsHost({});

    for (const lane of ["normal", "slow"] as const) {
      const missingOut = await executeMutationEngineSeam(
        makeSeamContext(root, host, {
          lane,
          mutationEngine: lane === "slow" ? CARGO_MUTANTS_ENGINE_NAME : undefined,
          mutationEngines: [makeRustEngineEntry({ normalLane: undefined })],
        }),
      );
      expect(missingOut.result.status).toBe("fail");
      expect(missingOut.result.kind).toBe("policy-refusal");
      expect(missingOut.result.reason).toContain("requires normalLane");
    }

    writeFixtureFile(root, "src/lib.rs", "#[mutants::skip]\npub fn f() {}\n");
    const combinedOut = await executeMutationEngineSeam(
      makeSeamContext(root, host, {
        stage: "ci",
        lane: "normal",
        mutationEngines: [
          makeRustEngineEntry({ normalLane: { budget: 20, p95TargetSeconds: 20, hardSeconds: 60 } }),
          {
            language: "elixir",
            tool: "fake-elixir",
            scope: ["lib/**/*.ex"],
            options: [],
            leg: "linux-arm64",
            normalLane: { budget: 1, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        adapters: [createCargoMutantsAdapter(), makeFakeSiblingAdapter(5)],
        baseFiles: ["Cargo.toml", "src/lib.rs", "mix.exs", "lib/a.ex"],
        candidateFiles: ["Cargo.toml", "src/lib.rs", "mix.exs", "lib/a.ex"],
        changedFiles: ["src/lib.rs", "lib/a.ex"],
        lockTools: { [CARGO_MUTANTS_ENGINE_NAME]: CARGO_MUTANTS_RECORDED_VERSION, "fake-elixir": "1.0.0" },
      }),
    );
    expect(combinedOut.result.status).toBe("fail");
    expect(combinedOut.result.kind).toBe("policy-refusal");
  });
});

describe("cargo-mutants in-scope mutants::skip refusal", () => {
  test.each([
    { label: "outer attribute", code: "pub fn a() {}\n#[mutants::skip]\npub fn b() {}\n", line: 2 },
    { label: "inner file attribute", code: "#![mutants::skip]\npub fn a() {}\n", line: 1 },
    { label: "cfg_attr form", code: "\n\n#[cfg_attr(test, mutants::skip)]\npub fn a() {}\n", line: 3 },
    { label: "whitespace around path", code: "#[mutants  ::  skip]\npub fn a() {}\n", line: 1 },
    { label: "multiline path separator", code: "pub fn a() {}\n#[mutants\n::\nskip]\npub fn b() {}\n", line: 2 },
    { label: "mention inside comment", code: "// do not use mutants::skip\npub fn a() {}\n", line: 1 },
    { label: "mention inside string literal", code: 'pub const S: &str = "mutants::skip";\n', line: 1 },
  ])("refuses $label before cargo-mutants starts and reports exact location", async ({ code, line }) => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", code);
    const { host, calls } = makeCargoMutantsHost({});
    const out = await executeMutationEngineSeam(makeSeamContext(root, host));
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("policy-refusal");
    expect(out.result.reason).toContain(`src/lib.rs:${line}`);
    expect(calls.some((c) => c.args.includes("--list") || c.args.includes("--output"))).toBe(false);
  });

  test("refuses mutants::skip in an unchanged parent in-scope Rust file and unreadable Rust files", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", "#[mutants::skip]\nmod child;\n");
    writeFixtureFile(root, "src/child.rs", "pub fn c() -> i32 { 1 }\n");
    const { host, calls } = makeCargoMutantsHost({});
    const out = await executeMutationEngineSeam(
      makeSeamContext(root, host, {
        baseFiles: ["Cargo.toml", "src/lib.rs", "src/child.rs"],
        candidateFiles: ["Cargo.toml", "src/lib.rs", "src/child.rs"],
        changedFiles: ["src/child.rs"],
      }),
    );
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("policy-refusal");
    expect(out.result.reason).toContain("src/lib.rs:1");
    expect(calls.some((c) => c.args.includes("--list"))).toBe(false);

    const missingScan = scanInScopeRustForMutantsSkip(root, ["src/**/*.rs"], ["src/missing.rs"]);
    expect(missingScan.ok).toBe(false);
    if (!missingScan.ok) expect(missingScan.reason).toContain("cannot read in-scope Rust file");

    const adapter = createCargoMutantsAdapter();
    expect(await adapter.runControl({ cwd: root, env: {}, timeoutMs: 1000 })).toEqual({ ok: true });

    const cleanDir = tracker.makeDir();
    writeFixtureFile(cleanDir, "src/notes.md", "mutants::skip is allowed in markdown\n");
    writeFixtureFile(cleanDir, "other/bench.rs", "#[mutants::skip]\npub fn b() {}\n");
    writeFixtureFile(
      cleanDir,
      "src/clean.rs",
      'pub const A: &str = "mutantsX::skip"; pub const B: &str = "mutants::Xskip";\n',
    );
    expect(
      scanInScopeRustForMutantsSkip(cleanDir, ["src/**"], ["src/notes.md", "other/bench.rs", "src/clean.rs"]),
    ).toEqual({ ok: true });

    writeFixtureFile(cleanDir, "src/z.rs", "#[mutants::skip]\npub fn z() {}\n");
    writeFixtureFile(cleanDir, "src/a.rs", "#[mutants::skip]\npub fn a() {}\n");
    const sortedRes = scanInScopeRustForMutantsSkip(cleanDir, ["src/**/*.rs"], ["src/z.rs", "src/a.rs"]);
    expect(sortedRes.ok).toBe(false);
    if (!sortedRes.ok) expect(sortedRes.reason).toContain("src/a.rs:1");
  });
});

describe("cargo-mutants option allowlist, required flags, omissions, and version pin", () => {
  test("accepts allowlisted feature, job, timeout, and profile flags before --no-config and records built-in omissions", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", SAMPLE_SRC);
    const { host, calls } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: makeOneList("src/lib.rs") },
      measureReply: (call) => {
        writeCargoMutantsOutput(extractArgValue(call.args, "--output") as string, makeCaughtOutcomes("src/lib.rs"));
        return { status: 0 };
      },
    });
    const declared = [
      "--features",
      "serde",
      "--all-features",
      "--no-default-features",
      "-j",
      "4",
      "-t",
      "30",
      "--timeout-multiplier=3",
      "--build-timeout",
      "60",
      "--build-timeout-multiplier",
      "2",
      "--minimum-test-timeout",
      "20",
      "--profile",
      "mutants",
    ];
    const out = await executeMutationEngineSeam(
      makeSeamContext(root, host, {
        mutationEngines: [makeRustEngineEntry({ options: declared })],
      }),
    );
    expect(out.result.status).toBe("pass");
    expect(out.result.omissions).toEqual([...CARGO_MUTANTS_BUILT_IN_OMISSIONS]);
    const measureCall = calls.find((c) => c.program === "cargo" && c.args.includes("--output"));
    expect(measureCall).toBeDefined();
    const args = measureCall?.args as string[];
    const noConfigIdx = args.indexOf("--no-config");
    const outputIdx = args.indexOf("--output");
    expect(noConfigIdx).toBeGreaterThan(args.indexOf("--profile"));
    expect(outputIdx).toBeGreaterThan(noConfigIdx);
    expect(args).toContain("--jobs");
    expect(args).toContain("--timeout");
  });

  test.each([
    { label: "--in-diff flag", options: ["--in-diff", "a.diff"] },
    { label: "-D short diff flag", options: ["-D", "a.diff"] },
    { label: "--file flag", options: ["--file", "src/lib.rs"] },
    { label: "-f short file flag", options: ["-f", "src/lib.rs"] },
    { label: "--exclude flag", options: ["--exclude", "src/lib.rs"] },
    { label: "-e short exclude flag", options: ["-e", "src/lib.rs"] },
    { label: "--re flag", options: ["--re", "foo"] },
    { label: "-F short re flag", options: ["-F", "foo"] },
    { label: "--exclude-re flag", options: ["--exclude-re", "foo"] },
    { label: "-E short exclude-re flag", options: ["-E", "foo"] },
    { label: "--package flag", options: ["--package", "core"] },
    { label: "-p short package flag", options: ["-p", "core"] },
    { label: "--workspace flag", options: ["--workspace"] },
    { label: "--skip-calls flag", options: ["--skip-calls", "log"] },
    { label: "--shard flag", options: ["--shard", "0/2"] },
    { label: "--test-workspace flag", options: ["--test-workspace=true"] },
    { label: "--test-package flag", options: ["--test-package", "core"] },
    { label: "--cargo-test-arg flag", options: ["--cargo-test-arg=--nocapture"] },
    { label: "--cargo-arg flag", options: ["--cargo-arg=--offline"] },
    { label: "-C short cargo-arg flag", options: ["-C", "--offline"] },
    { label: "--test-tool flag", options: ["--test-tool", "nextest"] },
    { label: "--iterate flag", options: ["--iterate"] },
    { label: "--baseline=skip flag", options: ["--baseline=skip"] },
    { label: "--check flag", options: ["--check"] },
    { label: "--config flag", options: ["--config", "mutants.toml"] },
    { label: "--output flag", options: ["--output", "/tmp/x"] },
    { label: "--list flag", options: ["--list"] },
    { label: "--list-files flag", options: ["--list-files"] },
    { label: "--json flag", options: ["--json"] },
    { label: "--in-place flag", options: ["--in-place"] },
    { label: "double-dash separator", options: ["--"] },
    { label: "positional argument", options: ["src/lib.rs"] },
    { label: "unknown flag", options: ["--bogus"] },
  ])("refuses declared $label before cargo-mutants starts", async ({ options }) => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", SAMPLE_SRC);
    const { host, calls } = makeCargoMutantsHost({});
    const out = await executeMutationEngineSeam(
      makeSeamContext(root, host, {
        mutationEngines: [makeRustEngineEntry({ options })],
      }),
    );
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("policy-refusal");
    expect(calls).toHaveLength(0);
  });

  test("enforces exact installed cargo-mutants version against superman.lock.json pin", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "sample-core", SAMPLE_SRC);

    expect(parseCargoMutantsVersion("cargo-mutants 27.1.0\n")).toBe("27.1.0");
    expect(parseCargoMutantsVersion("  cargo-mutants  27.10.12-rc.1  \r\n")).toBe("27.10.12-rc.1");
    expect(parseCargoMutantsVersion("cargo 1.100.1\n")).toBeUndefined();
    expect(parseCargoMutantsVersion("prefix cargo-mutants 27.1.0\n")).toBeUndefined();
    expect(parseCargoMutantsVersion("cargo-mutants 27.1.0 extra\n")).toBeUndefined();
    expect(parseCargoMutantsVersion("cargo-mutants   \n")).toBeUndefined();
    expect(parseCargoMutantsVersion("cargo-mutants v27.1.0\n")).toBeUndefined();
    expect(parseCargoMutantsVersion("cargo-mutants a.1.0\n")).toBeUndefined();
    expect(parseCargoMutantsVersion("cargo-mutants 27.b.0\n")).toBeUndefined();
    expect(parseCargoMutantsVersion("cargo-mutants 27.1.c\n")).toBeUndefined();
    expect(parseCargoMutantsVersion("cargo-mutants 27.1.0-!\n")).toBeUndefined();

    const { host: mismatchHost } = makeCargoMutantsHost({
      versionReply: { status: 0, stdout: "cargo-mutants 27.0.0\n" },
    });
    const mismatchOut = await executeMutationEngineSeam(makeSeamContext(root, mismatchHost));
    expect(mismatchOut.result.status).toBe("fail");
    expect(mismatchOut.result.kind).toBe("policy-refusal");
    expect(mismatchOut.result.reason).toContain("does not match pin 27.1.0");

    const { host: missingPinHost } = makeCargoMutantsHost({});
    const missingPinOut = await executeMutationEngineSeam(makeSeamContext(root, missingPinHost, { lockTools: {} }));
    expect(missingPinOut.result.status).toBe("fail");
    expect(missingPinOut.result.kind).toBe("policy-refusal");
    expect(missingPinOut.result.reason).toContain("missing version pin");

    const subMissing = await readCargoMutantsInstalledVersion({
      cwd: root,
      env: {},
      host: responderHost([[() => true, { status: 101, stderr: "error: no such command: `mutants`\n" }]]).host,
    });
    expect(subMissing).toEqual({ ok: false, kind: "missing-tool", reason: "cargo-mutants is not installed" });

    const enoent = await readCargoMutantsInstalledVersion({
      cwd: root,
      env: {},
      host: responderHost([[() => true, { throwNotFound: true }]]).host,
    });
    expect(enoent).toEqual({ ok: false, kind: "missing-tool", reason: "cargo-mutants is not installed" });

    const failed = await readCargoMutantsInstalledVersion({
      cwd: root,
      env: {},
      host: responderHost([[() => true, { status: 1, stderr: "internal error" }]]).host,
    });
    expect(failed).toEqual({ ok: false, kind: "failed-command", reason: "cargo-mutants --version failed" });

    const badText = await readCargoMutantsInstalledVersion({
      cwd: root,
      env: {},
      host: responderHost([[() => true, { status: 0, stdout: "cargo 1.100.1\n" }]]).host,
    });
    expect(badText).toEqual({ ok: false, kind: "policy-refusal", reason: "cargo-mutants version is missing" });
  });
});
