import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ExecHost } from "../src/exec.ts";
import { createMuexAdapter, MUEX_ENGINE_NAME, MUEX_SELECTION_RULE, parseMuexReport } from "../src/gates/muexEngine.ts";
import type {
  EngineReviewedDisposition,
  MutationEngineAdapter,
  MutationEngineConfigEntry,
} from "../src/gates/mutationEngine.ts";
import { executeMutationEngineSeam, type MutationEngineSeamContext } from "../src/gates/mutationEngineRunner.ts";
import { executeStageG6, type StageMutationContext } from "../src/gates/stageMutation.ts";
import {
  EMPTY_NO_FILES_STDOUT,
  EMPTY_ZERO_MUTS_STDOUT,
  ONLY_EQUIVALENTS_REPORT,
  ONLY_EQUIVALENTS_STDOUT,
  OUTCOMES_MATRIX_REPORT,
  OUTCOMES_MATRIX_STDOUT,
  OUTCOMES_NO_COVERAGE_GUIDED_REPORT,
  OUTCOMES_NO_COVERAGE_GUIDED_STDOUT,
  OUTCOMES_PARTIAL_REPORT,
  OUTCOMES_PARTIAL_STDOUT,
  RECORDED_MIX_LOCK,
  RECORDED_MUEX_VERSION,
  TWO_APP_UMBRELLA_CHANGED_REPORT,
  TWO_APP_UMBRELLA_CHANGED_STDERR,
  TWO_APP_UMBRELLA_CHANGED_STDOUT,
  TWO_APP_UMBRELLA_NEWFILE_REPORT,
  TWO_APP_UMBRELLA_NEWFILE_STDERR,
  TWO_APP_UMBRELLA_NEWFILE_STDOUT,
  UMBRELLA_RED_BASELINE_STDERR,
  UMBRELLA_RED_BASELINE_STDOUT,
} from "./fixtures/muex-0.13.1/recorded.ts";
import { nodeHost, type Row, responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 3_660_000, hookTimeout: 3_660_000 });

const SHA_BASE = "1".repeat(40);
const SHA_EVAL = "2".repeat(40);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "superman-muex-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeText(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function argValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function setupTwoAppUmbrella(root: string): { calcSrc: string; extraSrc: string; coreSrc: string } {
  const calcSrc = [
    "defmodule Web.Calc do",
    "  def add(a, b) do",
    "    a + b + 1",
    "  end",
    "",
    "  def clamp(x, y) do",
    "    if x > 0 do",
    "      x +",
    "        y * 2",
    "    else",
    "      0",
    "    end",
    "  end",
    "",
    "  def untouched(z), do: z + 10",
    "end",
    "",
  ].join("\n");
  const extraSrc = [
    "defmodule Web.Extra do",
    "  def scale(x, factor) do",
    "    if factor > 0 do",
    "      x * factor",
    "    else",
    "      0",
    "    end",
    "  end",
    "end",
    "",
  ].join("\n");
  const coreSrc = "defmodule Core.Math do\n  def double(x), do: x * 2\nend\n";
  writeText(root, "mix.exs", 'defmodule Umbrella.MixProject do def project, do: [apps_path: "apps"] end\n');
  writeText(root, "mix.lock", RECORDED_MIX_LOCK);
  writeText(root, "apps/web/mix.exs", "defmodule Web.MixProject do def project, do: [app: :web] end\n");
  writeText(root, "apps/web/lib/calc.ex", calcSrc);
  writeText(root, "apps/web/lib/extra.ex", extraSrc);
  writeText(root, "apps/web/test/calc_test.exs", "defmodule Web.CalcTest do end\n");
  writeText(root, "apps/core/mix.exs", "defmodule Core.MixProject do def project, do: [app: :core] end\n");
  writeText(root, "apps/core/lib/math.ex", coreSrc);
  writeText(root, "apps/core/test/math_test.exs", "defmodule Core.MathTest do end\n");
  return { calcSrc, extraSrc, coreSrc };
}

function setupPlainMixProject(root: string, files: Record<string, string>): void {
  writeText(root, "mix.exs", "defmodule Plain.MixProject do def project, do: [app: :plain] end\n");
  writeText(root, "mix.lock", RECORDED_MIX_LOCK);
  for (const [rel, content] of Object.entries(files)) {
    writeText(root, rel, content);
  }
}

function dispositionsFromReport(
  reportJson: string,
  fileContents: Record<string, string>,
  statuses: readonly string[] = ["survived", "equivalent"],
): EngineReviewedDisposition[] {
  const parsed = JSON.parse(reportJson) as {
    mutations: { status: string; mutator: string; description: string; location: { file: string; line: number } }[];
  };
  const seen = new Set<string>();
  const out: EngineReviewedDisposition[] = [];
  for (const item of parsed.mutations) {
    if (!statuses.includes(item.status)) continue;
    const key = `${item.location.file}:${item.location.line}:${item.mutator}:${item.description}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      engine: MUEX_ENGINE_NAME,
      version: RECORDED_MUEX_VERSION,
      file: item.location.file,
      fileSha256: sha256(fileContents[item.location.file] as string),
      line: item.location.line,
      span: { startLine: item.location.line, endLine: item.location.line },
      mutation: { mutator: item.mutator, description: item.description },
      kind: item.status === "timeout" ? "temporal" : "equivalent",
      approved: "2026-12-16",
      behaviour: "recorded fixture mutant",
      domain: "elixir",
      argument: "reviewed in fixture test",
      evidence: "recorded report",
      assumptions: [],
    });
  }
  return out;
}

type MuexSeamOverrides = Partial<MutationEngineSeamContext> & {
  criticalModules?: readonly { id: string; module: string }[];
  materializeBaseSnapshot?: (files: readonly string[], baseShaOverride: string) => Promise<string | undefined>;
};

function makeMuexSeamCtx(dir: string, host: ExecHost, overrides: MuexSeamOverrides = {}): MutationEngineSeamContext {
  return {
    root: dir,
    scanRoot: dir,
    stage: "ci",
    leg: "linux-arm64",
    branch: "feature/muex",
    baseSha: SHA_BASE,
    evaluatedSha: SHA_EVAL,
    lane: "normal",
    mutationEngines: [
      {
        language: "elixir",
        tool: MUEX_ENGINE_NAME,
        scope: ["apps/*/lib/**/*.ex", "lib/**/*.ex"],
        options: [],
        leg: "linux-arm64",
        normalLane: { budget: 50, p95TargetSeconds: 20, hardSeconds: 60 },
      },
    ],
    adapters: [createMuexAdapter()],
    baseFiles: [],
    candidateFiles: [],
    changedFiles: [],
    lockTools: { muex: RECORDED_MUEX_VERSION },
    policyTools: {},
    gateDeclarations: [
      { gate: "G6", engine: MUEX_ENGINE_NAME, stage: "ci", leg: "linux-arm64", status: "n/a", reason: "empty" },
    ],
    dispositions: [],
    readGitBlob: async () => undefined,
    host,
    env: { PATH: "/usr/bin:/bin" },
    now: () => new Date("2026-12-16T00:00:00Z"),
    ...overrides,
  } as MutationEngineSeamContext;
}

function makeFakeMixBin(dir: string, scriptBody: string): string {
  const binDir = join(dir, ".fake-bin");
  mkdirSync(binDir, { recursive: true });
  const mixPath = join(binDir, "mix");
  writeFileSync(mixPath, `#!/usr/bin/env node\n${scriptBody}\n`, "utf8");
  chmodSync(mixPath, 0o755);
  return binDir;
}

function makeSingleMutantReport(file: string, status: string, line = 1): string {
  return JSON.stringify({
    summary: { total: 1 },
    mutations: [
      {
        status,
        mutator: "Muex.Mutator.Arithmetic",
        description: "Arithmetic: + to -",
        location: { file, line },
        error: status === "killed" ? "killed" : null,
      },
    ],
  });
}

function makeKilledSurvivedReport(file: string, killed: number, survived = 0): string {
  return JSON.stringify({
    summary: { total: killed + survived },
    mutations: [
      ...Array.from({ length: killed }, (_, i) => ({
        status: "killed",
        mutator: "Muex.Mutator.Arithmetic",
        description: `Arithmetic: op ${i}`,
        location: { file, line: 2 },
        error: "killed",
      })),
      ...Array.from({ length: survived }, (_, i) => ({
        status: "survived",
        mutator: "Muex.Mutator.Arithmetic",
        description: `Arithmetic: surv ${i}`,
        location: { file, line: 3 },
        error: null,
      })),
    ],
  });
}

function makeSpecialHost(dir: string, kind: "timeout" | "overflow" | "signal", signalName = "SIGTERM"): ExecHost {
  return {
    Command: class {
      spawn() {
        if (kind === "overflow") {
          const chunk = new Uint8Array(1024 * 1024);
          let emitted = 0;
          const stdout = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (emitted < 17) {
                emitted += 1;
                controller.enqueue(chunk);
              } else {
                controller.close();
              }
            },
          });
          return {
            pid: 501,
            stdout,
            stderr: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
            status: Promise.resolve({ code: 0, signal: null }),
            kill() {},
          };
        }
        if (kind === "signal") {
          return {
            pid: 502,
            stdout: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
            stderr: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
            status: Promise.resolve({ code: null as unknown as number, signal: signalName }),
            kill() {},
          };
        }
        let done = false;
        let closeStdout = () => {};
        let settle!: (v: { code: number; signal: string | null }) => void;
        const status = new Promise<{ code: number; signal: string | null }>((r) => {
          settle = r;
        });
        const finish = (sig: string | null) => {
          if (done) return;
          done = true;
          closeStdout();
          settle({ code: 0, signal: sig });
        };
        const timer = setTimeout(() => finish("SIGKILL"), 60);
        return {
          pid: 503,
          stdout: new ReadableStream<Uint8Array>({
            start(controller) {
              closeStdout = () => {
                clearTimeout(timer);
                try {
                  controller.close();
                } catch {}
              };
            },
          }),
          stderr: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
          status,
          kill(sig: string) {
            finish(sig);
          },
        };
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => dir,
  };
}

function makeStageCtx(
  dir: string,
  host: ExecHost,
  overrides: Partial<StageMutationContext> = {},
): StageMutationContext {
  return {
    root: dir,
    scanRoot: dir,
    stage: "ci",
    leg: "linux-arm64",
    branch: "feature/muex",
    baseSha: SHA_BASE,
    headSha: SHA_EVAL,
    testedMergeSha: SHA_EVAL,
    evaluatedSha: SHA_EVAL,
    baseFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
    candidateFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
    changedFiles: ["lib/a.ex"],
    policyInputs: [],
    tools: {},
    lockTools: { muex: RECORDED_MUEX_VERSION },
    mutationPolicy: { scope: ["lib/**/*.ex"], critical: [] },
    mutationEngines: [
      {
        language: "elixir",
        tool: MUEX_ENGINE_NAME,
        scope: ["lib/**/*.ex"],
        options: [],
        leg: "linux-arm64",
        normalLane: { budget: 50, p95TargetSeconds: 20, hardSeconds: 60 },
      },
    ],
    gateDeclarations: [
      { gate: "G6", engine: MUEX_ENGINE_NAME, stage: "ci", leg: "linux-arm64", status: "n/a", reason: "empty" },
    ],
    host,
    env: { PATH: "/usr/bin:/bin" },
    now: () => new Date("2026-12-16T00:00:00Z"),
    readGitBlob: async () => undefined,
    readUnifiedDiff: async () => undefined,
    ...overrides,
  };
}

function makeStubSecondEngineAdapter(name: string): MutationEngineAdapter {
  return {
    name,
    languages: ["rust"],
    canonicalLeg: "linux-arm64",
    selectionRule: "stub-rule",
    builtInOmissions: [],
    optionsAllowlist: [],
    outcomeTable: { killed: "killed", survived: "survived" },
    readPin: ({ lockTools }) => lockTools[name],
    readInstalledVersion: async () => ({ ok: true, version: "1.0.0" }),
    runControl: async () => ({ ok: true }),
    buildRequiredFlags: ({ outputPath }) => ["--out", outputPath],
    runPreRunCount: async () => ({
      ok: true,
      mode: "measured",
      expectedCount: 1,
      testableCount: 1,
      equivalentCount: 0,
      budgetCount: 1,
    }),
    runMeasured: async ({ outputPath }) => {
      writeFileSync(outputPath, "ok", "utf8");
      return { ok: true };
    },
    parseReport: () => ({
      ok: true,
      partial: false,
      controlPassed: true,
      mutants: [
        {
          id: "stub:0",
          file: "crates/a/src/lib.rs",
          line: 1,
          span: { startLine: 1, endLine: 1 },
          rawOutcome: "killed",
          mutation: { mutator: "Stub", description: "flip" },
        },
      ],
    }),
  };
}

describe("two-app umbrella pull-request scoping and multi-line selection", () => {
  function setupRecordedTwoAppUmbrellaFixture() {
    const dir = makeTempDir();
    const { calcSrc, extraSrc } = setupTwoAppUmbrella(dir);
    const leakedMarker = join(dir, "count-leaked-sandbox.marker");
    const callsLog = join(dir, "mix-calls.jsonl");
    const fixturesPath = join(dir, "fixture-payloads.json");
    writeFileSync(
      fixturesPath,
      JSON.stringify({
        changedStdout: TWO_APP_UMBRELLA_CHANGED_STDOUT,
        changedStderr: TWO_APP_UMBRELLA_CHANGED_STDERR,
        changedReport: TWO_APP_UMBRELLA_CHANGED_REPORT,
        newfileStdout: TWO_APP_UMBRELLA_NEWFILE_STDOUT,
        newfileStderr: TWO_APP_UMBRELLA_NEWFILE_STDERR,
        newfileReport: TWO_APP_UMBRELLA_NEWFILE_REPORT,
      }),
      "utf8",
    );
    const fakeBin = makeFakeMixBin(
      dir,
      `
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(args) + "\\n");
const payloads = JSON.parse(fs.readFileSync(${JSON.stringify(fixturesPath)}, "utf8"));
const files = args[args.indexOf("--files") + 1];
const output = args[args.indexOf("--output") + 1];
const isCount = args.includes("--verbose");
const isChanged = files === "apps/web/lib/calc.ex";
if (isCount) {
  const full = isChanged ? payloads.changedStdout : payloads.newfileStdout;
  const lines = full.split("\\n");
  const idx = lines.findIndex((l) => l.startsWith("Testing "));
  process.stdout.write(lines.slice(0, idx + 1).join("\\n") + "\\n");
  setTimeout(() => {
    fs.writeFileSync(${JSON.stringify(leakedMarker)}, "sandbox started\\n");
    process.stdout.write("Analyzing test dependencies...\\nRunning tests...\\n");
    process.exit(0);
  }, 400);
} else {
  fs.writeFileSync(output, isChanged ? payloads.changedReport : payloads.newfileReport, "utf8");
  process.stderr.write(isChanged ? payloads.changedStderr : payloads.newfileStderr);
  process.stdout.write(isChanged ? payloads.changedStdout : payloads.newfileStdout);
  process.exit(0);
}
`,
    );
    const env = { PATH: `${fakeBin}:${process.env.PATH ?? ""}` };
    const baseFiles = [
      "mix.exs",
      "mix.lock",
      "apps/web/mix.exs",
      "apps/web/lib/calc.ex",
      "apps/core/mix.exs",
      "apps/core/lib/math.ex",
    ];
    const candidateFiles = [...baseFiles, "apps/web/lib/extra.ex"];
    const changedFiles = ["apps/web/lib/calc.ex", "apps/web/lib/extra.ex"];
    return { dir, calcSrc, extraSrc, leakedMarker, callsLog, env, baseFiles, candidateFiles, changedFiles };
  }

  test("fails with mutation-survivor on unresolved mutants while killing count start before sandbox and running web only with split --since and whole-file args", async () => {
    const fx = setupRecordedTwoAppUmbrellaFixture();
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(fx.dir, nodeHost(), {
        env: fx.env,
        baseFiles: fx.baseFiles,
        candidateFiles: fx.candidateFiles,
        changedFiles: fx.changedFiles,
        mutationEngines: [
          {
            language: "elixir",
            tool: MUEX_ENGINE_NAME,
            scope: ["apps/*/lib/**/*.ex"],
            options: ["--concurrency", "2"],
            leg: "linux-arm64",
            normalLane: { budget: 50, p95TargetSeconds: 20, hardSeconds: 60 },
          },
        ],
      }),
    );

    expect(existsSync(fx.leakedMarker)).toBe(false);
    expect(res.result).toMatchObject({
      gate: "G6",
      status: "fail",
      kind: "mutation-survivor",
      engine: MUEX_ENGINE_NAME,
      version: RECORDED_MUEX_VERSION,
      selectionRule: MUEX_SELECTION_RULE,
      rawCounts: {
        killed: 24,
        survived: 6,
        equivalent: 4,
        "invalid:compile_error": 1,
      },
    });

    const recordedCalls = readFileSync(fx.callsLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(recordedCalls).toHaveLength(4);
    expect(recordedCalls.every((argv) => argv[0] === "muex")).toBe(true);
    expect(recordedCalls.some((argv) => argv.join(" ").includes("apps/core"))).toBe(false);
    for (const argv of recordedCalls) {
      const concIdx = argv.indexOf("--concurrency");
      const noFilterIdx = argv.indexOf("--no-filter");
      expect(concIdx).toBe(1);
      expect(noFilterIdx).toBeGreaterThan(concIdx);
      expect(argv).toContain("--no-optimize");
      expect(argv).toContain("--keep-metadata-mutations");
      expect(argValue(argv, "--fail-at")).toBe("0");
      expect(argValue(argv, "--test-paths")).toBe("apps/web/test");
    }
    const changedCalls = recordedCalls.filter((argv) => argValue(argv, "--files") === "apps/web/lib/calc.ex");
    const newfileCalls = recordedCalls.filter((argv) => argValue(argv, "--files") === "apps/web/lib/extra.ex");
    expect(changedCalls).toHaveLength(2);
    expect(newfileCalls).toHaveLength(2);
    expect(changedCalls.every((argv) => argValue(argv, "--since") === SHA_BASE)).toBe(true);
    expect(newfileCalls.every((argv) => !argv.includes("--since"))).toBe(true);
  });

  test("passes with score 24/34 once reviewed dispositions resolve every survived and equivalent mutant", async () => {
    const fx = setupRecordedTwoAppUmbrellaFixture();
    const dispositions = [
      ...dispositionsFromReport(TWO_APP_UMBRELLA_CHANGED_REPORT, { "apps/web/lib/calc.ex": fx.calcSrc }),
      ...dispositionsFromReport(TWO_APP_UMBRELLA_NEWFILE_REPORT, { "apps/web/lib/extra.ex": fx.extraSrc }),
    ];
    const passRes = await executeMutationEngineSeam(
      makeMuexSeamCtx(fx.dir, nodeHost(), {
        env: fx.env,
        baseFiles: fx.baseFiles,
        candidateFiles: fx.candidateFiles,
        changedFiles: fx.changedFiles,
        dispositions,
      }),
    );
    expect(passRes.result).toMatchObject({
      gate: "G6",
      status: "pass",
      engine: MUEX_ENGINE_NAME,
      version: RECORDED_MUEX_VERSION,
      rawCounts: {
        killed: 24,
        survived: 6,
        equivalent: 4,
        "invalid:compile_error": 1,
      },
    });
    expect(passRes.result.score).toBeCloseTo((24 / 34) * 100, 5);
  });

  test("parseMuexReport maps recorded multi-line expression mutants to single-line spans on reported lines 3 and 9", () => {
    const parsed = parseMuexReport(TWO_APP_UMBRELLA_CHANGED_REPORT);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const mutants: readonly { file: string; line: number; span: { startLine: number; endLine: number } }[] =
      parsed.mutants;
    const lines = [...new Set(mutants.map((mutant) => mutant.line))].sort((a, b) => a - b);
    expect(lines).toEqual([3, 9]);
    expect(lines).not.toContain(7);
    expect(lines).not.toContain(8);
    expect(lines).not.toContain(15);
    expect(mutants.every((mutant) => mutant.file === "apps/web/lib/calc.ex")).toBe(true);
    expect(
      mutants.every((mutant) => mutant.span.startLine === mutant.line && mutant.span.endLine === mutant.line),
    ).toBe(true);
    expect(parsed.mutants).toContainEqual({
      id: "muex:8",
      file: "apps/web/lib/calc.ex",
      line: 9,
      span: { startLine: 9, endLine: 9 },
      mutation: { mutator: "Muex.Mutator.Arithmetic", description: "Arithmetic: * to /" },
      rawOutcome: "survived",
    });
  });
});

describe("outcome mapping across recorded muex reports", () => {
  function setupOutcomesRepo(dir: string): string[] {
    const files: Record<string, string> = {
      "lib/math_ops.ex": "defmodule Outcomes.MathOps do end\n",
      "lib/compile_err_ops.ex": "defmodule Outcomes.CompileErrOps do end\n",
      "lib/halt_ops.ex": "defmodule Outcomes.HaltOps do end\n",
      "lib/slow_ops.ex": "defmodule Outcomes.SlowOps do end\n",
      "lib/skipped_ops.ex": "defmodule Outcomes.SkippedOps do end\n",
      "lib/uncovered_ops.ex": "defmodule Outcomes.UncoveredOps do end\n",
    };
    setupPlainMixProject(dir, files);
    return ["mix.exs", "mix.lock", ...Object.keys(files)];
  }

  function makeOutcomesHost(countStdout: string, reportJson: string): ExecHost {
    const rows: Row[] = [
      [({ program, args }) => program === "mix" && args[0] === "test", { status: 0, stdout: "ok\n" }],
      [
        ({ program, args }) => program === "mix" && args[0] === "muex" && args.includes("--verbose"),
        { status: 0, stdout: countStdout },
      ],
      [
        ({ program, args }) => program === "mix" && args[0] === "muex",
        ({ args }) => {
          const out = argValue(args, "--output");
          if (out) writeFileSync(out, reportJson, "utf8");
          return { status: 0, stdout: "done\n" };
        },
      ],
    ];
    return responderHost(rows).host;
  }

  test("invalidates measurement with incomplete-report on recorded non-compile invalid outcome", async () => {
    const dir = makeTempDir();
    const files = setupOutcomesRepo(dir);
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(dir, makeOutcomesHost(OUTCOMES_MATRIX_STDOUT, OUTCOMES_MATRIX_REPORT), {
        baseFiles: files,
        candidateFiles: files,
        changedFiles: files.filter((f) => f.startsWith("lib/")),
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  });

  test("invalidates measurement with incomplete-report on recorded no_coverage outcome", async () => {
    const dir = makeTempDir();
    const files = setupOutcomesRepo(dir);
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(dir, makeOutcomesHost(OUTCOMES_NO_COVERAGE_GUIDED_STDOUT, OUTCOMES_NO_COVERAGE_GUIDED_REPORT), {
        baseFiles: files,
        candidateFiles: files,
        changedFiles: files.filter((f) => f.startsWith("lib/")),
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  });

  test("invalidates measurement with incomplete-report on recorded partial report", async () => {
    const dir = makeTempDir();
    const files = setupOutcomesRepo(dir);
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(dir, makeOutcomesHost(OUTCOMES_PARTIAL_STDOUT, OUTCOMES_PARTIAL_REPORT), {
        baseFiles: files,
        candidateFiles: files,
        changedFiles: files.filter((f) => f.startsWith("lib/")),
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  });

  test.each([
    {
      label: "unknown raw outcome",
      report: JSON.stringify({
        summary: { total: 1 },
        mutations: [
          {
            status: "mystery_status",
            mutator: "Muex.Mutator.Arithmetic",
            description: "unknown",
            location: { file: "lib/a.ex", line: 1 },
          },
        ],
      }),
      writeReport: true,
      stale: false,
      expectedKind: "incomplete-report",
    },
    {
      label: "mutant count mismatch",
      report: JSON.stringify({ summary: { total: 0 }, mutations: [] }),
      writeReport: true,
      stale: false,
      expectedKind: "incomplete-report",
    },
    {
      label: "missing JSON report",
      report: "",
      writeReport: false,
      stale: false,
      expectedKind: "incomplete-report",
    },
    {
      label: "stale JSON report",
      report: makeSingleMutantReport("lib/a.ex", "killed"),
      writeReport: true,
      stale: true,
      expectedKind: "stale-report",
    },
  ])(
    "fails measurement with $expectedKind on $label despite exit 0",
    async ({ report, writeReport, stale, expectedKind }) => {
      const dir = makeTempDir();
      setupPlainMixProject(dir, { "lib/a.ex": "defmodule A do end\n" });
      const host = responderHost([
        [({ program, args }) => program === "mix" && args[0] === "test", { status: 0, stdout: "ok\n" }],
        [
          ({ program, args }) => program === "mix" && args[0] === "muex" && args.includes("--verbose"),
          { status: 0, stdout: "Found 0 equivalent mutant(s), reported without running\nTesting 1 mutation(s)\n" },
        ],
        [
          ({ program, args }) => program === "mix" && args[0] === "muex",
          ({ args }) => {
            if (writeReport) {
              const out = argValue(args, "--output") as string;
              writeFileSync(out, report, "utf8");
              if (stale) {
                const old = new Date(Date.now() - 120_000);
                utimesSync(out, old, old);
              }
            }
            return { status: 0, stdout: "ok\n" };
          },
        ],
      ]).host;
      const res = await executeMutationEngineSeam(
        makeMuexSeamCtx(dir, host, {
          baseFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
          candidateFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
          changedFiles: ["lib/a.ex"],
        }),
      );
      expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: expectedKind });
    },
  );

  test("clears selection made only of compile-error invalid mutants as declared n/a while retaining rawCounts", async () => {
    const dir = makeTempDir();
    setupPlainMixProject(dir, { "lib/compile_err_ops.ex": "defmodule CompileErrOps do end\n" });
    const compileOnlyReport = JSON.stringify({
      summary: { total: 1, invalid: 1 },
      mutations: [
        {
          status: "invalid",
          mutator: "Muex.Mutator.StatementDeletion",
          description: "StatementDeletion: remove statement",
          location: { file: "lib/compile_err_ops.ex", line: 3 },
          error: '{:compile_error, "undefined variable \\"y\\""}',
        },
      ],
    });
    const host = makeOutcomesHost(
      "Found 0 equivalent mutant(s), reported without running\nTesting 1 mutation(s)\n",
      compileOnlyReport,
    );
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(dir, host, {
        baseFiles: ["mix.exs", "mix.lock", "lib/compile_err_ops.ex"],
        candidateFiles: ["mix.exs", "mix.lock", "lib/compile_err_ops.ex"],
        changedFiles: ["lib/compile_err_ops.ex"],
      }),
    );
    expect(res.result).toMatchObject({
      gate: "G6",
      status: "n/a",
      rawCounts: { "invalid:compile_error": 1 },
    });
  });
});

describe("declared options allowlist and receipt omissions", () => {
  test("passes allowed options before required flags and records --preset and --mutators in receipt omissions", async () => {
    const dir = makeTempDir();
    setupPlainMixProject(dir, { "lib/a.ex": "defmodule A do end\n" });
    const killedReport = makeSingleMutantReport("lib/a.ex", "killed");
    const fake = responderHost([
      [({ program, args }) => program === "mix" && args[0] === "test", { status: 0, stdout: "ok\n" }],
      [
        ({ program, args }) => program === "mix" && args[0] === "muex" && args.includes("--verbose"),
        { status: 0, stdout: "Found 0 equivalent mutant(s), reported without running\nTesting 1 mutation(s)\n" },
      ],
      [
        ({ program, args }) => program === "mix" && args[0] === "muex",
        ({ args }) => {
          writeFileSync(argValue(args, "--output") as string, killedReport, "utf8");
          return { status: 0, stdout: "ok\n" };
        },
      ],
    ]);
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(dir, fake.host, {
        baseFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        candidateFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        mutationEngines: [
          {
            language: "elixir",
            tool: MUEX_ENGINE_NAME,
            scope: ["lib/**/*.ex"],
            options: ["--preset", "phoenix", "--mutators", "arithmetic", "--concurrency", "2", "--timeout", "4000"],
            leg: "linux-arm64",
            normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
      }),
    );
    expect(res.result).toMatchObject({
      gate: "G6",
      status: "pass",
      score: 100,
    });
    expect(res.result.omissions).toContain("--preset=phoenix");
    expect(res.result.omissions).toContain("--mutators=arithmetic");
    const muexCalls = fake.calls.filter((c) => c.program === "mix" && c.args[0] === "muex");
    expect(muexCalls).toHaveLength(2);
    for (const call of muexCalls) {
      expect(call.args.slice(1, 9)).toEqual([
        "--preset",
        "phoenix",
        "--mutators",
        "arithmetic",
        "--concurrency",
        "2",
        "--timeout",
        "4000",
      ]);
      expect(call.args.indexOf("--no-filter")).toBeGreaterThan(8);
    }
  });

  test.each([
    { label: "--optimize", options: ["--optimize"] },
    { label: "--files", options: ["--files", "lib/a.ex"] },
    { label: "--since", options: ["--since", "main"] },
    { label: "--deadline-minutes", options: ["--deadline-minutes", "1"] },
    { label: "--max-mutations", options: ["--max-mutations", "10"] },
    { label: "--coverage-guided", options: ["--coverage-guided"] },
  ])("refuses disallowed option $label with policy-refusal before mix ever starts", async ({ options }) => {
    const dir = makeTempDir();
    setupPlainMixProject(dir, { "lib/a.ex": "defmodule A do end\n" });
    const fake = responderHost([]);
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(dir, fake.host, {
        baseFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        candidateFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        mutationEngines: [
          {
            language: "elixir",
            tool: MUEX_ENGINE_NAME,
            scope: ["lib/**/*.ex"],
            options,
            leg: "linux-arm64",
            normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(fake.calls).toEqual([]);
  });
});

describe("pre-run counting, empty selections, and only-equivalents", () => {
  function setupOnlyEquivalentsFixture() {
    const dir = makeTempDir();
    const onlyEqSrc =
      "defmodule OnlyEq do\n  import Bitwise\n  def f(x, y, z) do\n    x <<< 0\n    y <<< 0\n    z >>> 0\n  end\nend\n";
    setupPlainMixProject(dir, { "lib/only_eq.ex": onlyEqSrc });
    const callsLog = join(dir, "only-eq-calls.jsonl");
    const reportPath = join(dir, "only-eq-report.json");
    writeFileSync(reportPath, ONLY_EQUIVALENTS_REPORT, "utf8");
    const stdoutPath = join(dir, "only-eq-stdout.txt");
    writeFileSync(stdoutPath, ONLY_EQUIVALENTS_STDOUT, "utf8");
    const fakeBin = makeFakeMixBin(
      dir,
      `
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(args) + "\\n");
if (args[0] === "test") process.exit(0);
const out = args[args.indexOf("--output") + 1];
fs.writeFileSync(out, fs.readFileSync(${JSON.stringify(reportPath)}, "utf8"), "utf8");
process.stdout.write(fs.readFileSync(${JSON.stringify(stdoutPath)}, "utf8"));
process.exit(0);
`,
    );
    const env = { PATH: `${fakeBin}:${process.env.PATH ?? ""}` };
    const common = {
      env,
      baseFiles: ["mix.exs", "mix.lock", "lib/only_eq.ex"],
      candidateFiles: ["mix.exs", "mix.lock", "lib/only_eq.ex"],
      changedFiles: ["lib/only_eq.ex"],
      mutationEngines: [
        {
          language: "elixir" as const,
          tool: MUEX_ENGINE_NAME,
          scope: ["lib/**/*.ex"],
          options: [],
          leg: "linux-arm64" as const,
          normalLane: { budget: 1, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    };
    return { dir, onlyEqSrc, callsLog, common };
  }

  test.each([
    { label: "recorded no-files early exit", stdout: EMPTY_NO_FILES_STDOUT },
    { label: "recorded zero-mutations split", stdout: EMPTY_ZERO_MUTS_STDOUT },
  ])("classifies $label as declared n/a without starting a measured run", async ({ stdout }) => {
    const dir = makeTempDir();
    setupPlainMixProject(dir, { "lib/empty_demo.ex": "defmodule EmptyDemo do end\n" });
    const fake = responderHost([
      [({ program, args }) => program === "mix" && args[0] === "test", { status: 0, stdout: "ok\n" }],
      [
        ({ program, args }) => program === "mix" && args[0] === "muex" && args.includes("--verbose"),
        { status: 0, stdout },
      ],
    ]);
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(dir, fake.host, {
        baseFiles: ["mix.exs", "mix.lock", "lib/empty_demo.ex"],
        candidateFiles: ["mix.exs", "mix.lock", "lib/empty_demo.ex"],
        changedFiles: ["lib/empty_demo.ex"],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "n/a" });
    expect(fake.calls.filter((c) => c.args[0] === "muex")).toHaveLength(1);
  });

  test("blocks PR changed-file only-equivalents as mutation-survivor after a single natural-exit count start", async () => {
    const fx = setupOnlyEquivalentsFixture();
    const res = await executeMutationEngineSeam(makeMuexSeamCtx(fx.dir, nodeHost(), fx.common));
    expect(res.result).toMatchObject({
      gate: "G6",
      status: "fail",
      kind: "mutation-survivor",
      rawCounts: { equivalent: 3 },
      score: 0,
    });
    const calls = readFileSync(fx.callsLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(calls.filter((argv) => argv[0] === "muex")).toHaveLength(1);
  });

  test("blocks PR new-file only-equivalents as mutation-survivor without starting a measured run", async () => {
    const fx = setupOnlyEquivalentsFixture();
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(fx.dir, nodeHost(), { ...fx.common, baseFiles: ["mix.exs", "mix.lock"] }),
    );
    expect(res.result).toMatchObject({
      gate: "G6",
      status: "fail",
      kind: "mutation-survivor",
      rawCounts: { equivalent: 3 },
    });
    const calls = readFileSync(fx.callsLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(calls.filter((argv) => argv[0] === "muex")).toHaveLength(1);
  });

  test("reports slow lane n/a for only-equivalents without routing to g6-slow", async () => {
    const fx = setupOnlyEquivalentsFixture();
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(fx.dir, nodeHost(), { ...fx.common, lane: "slow", mutationEngine: MUEX_ENGINE_NAME }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "n/a" });
  });

  test("passes PR only-equivalents with score 0 once reviewed dispositions resolve all 3 equivalents", async () => {
    const fx = setupOnlyEquivalentsFixture();
    const dispositions = dispositionsFromReport(ONLY_EQUIVALENTS_REPORT, { "lib/only_eq.ex": fx.onlyEqSrc }, [
      "equivalent",
    ]);
    expect(dispositions).toHaveLength(3);
    const res = await executeMutationEngineSeam(makeMuexSeamCtx(fx.dir, nodeHost(), { ...fx.common, dispositions }));
    expect(res.result).toMatchObject({
      gate: "G6",
      status: "pass",
      score: 0,
      rawCounts: { equivalent: 3 },
    });
  });

  test("blocks corpus critical-module only-equivalents as critical-survivor", async () => {
    const fx = setupOnlyEquivalentsFixture();
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(fx.dir, nodeHost(), {
        ...fx.common,
        lane: "corpus",
        criticalModules: [{ id: "crit-eq", module: "lib/only_eq.ex" }],
      }),
    );
    expect(res.result).toMatchObject({
      gate: "G6",
      status: "fail",
      kind: "critical-survivor",
      rawCounts: { equivalent: 3 },
    });
  });

  test("passes corpus non-critical only-equivalents with score 0 when criticalModules targets another file", async () => {
    const fx = setupOnlyEquivalentsFixture();
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(fx.dir, nodeHost(), {
        ...fx.common,
        lane: "corpus",
        criticalModules: [{ id: "crit-other", module: "lib/other.ex" }],
      }),
    );
    expect(res.result).toMatchObject({
      gate: "G6",
      status: "pass",
      score: 0,
      rawCounts: { equivalent: 3 },
    });
  });

  test.each([
    { label: "missing flushed report", mode: "missing" as const, expectedKind: "incomplete-report" },
    { label: "stale flushed report", mode: "stale" as const, expectedKind: "stale-report" },
    { label: "partial flushed report", mode: "partial" as const, expectedKind: "incomplete-report" },
    { label: "mismatched count report", mode: "mismatch" as const, expectedKind: "incomplete-report" },
  ])("fails only-equivalents selection with $expectedKind on $label", async ({ mode, expectedKind }) => {
    const dir = makeTempDir();
    setupPlainMixProject(dir, { "lib/only_eq.ex": "defmodule OnlyEq do end\n" });
    const parsedEq = JSON.parse(ONLY_EQUIVALENTS_REPORT) as {
      summary: Record<string, unknown>;
      mutations: Record<string, unknown>[];
    };
    const fake = responderHost([
      [({ program, args }) => program === "mix" && args[0] === "test", { status: 0, stdout: "ok\n" }],
      [
        ({ program, args }) => program === "mix" && args[0] === "muex" && args.includes("--verbose"),
        ({ args }) => {
          const out = argValue(args, "--output") as string;
          if (mode === "stale") {
            writeFileSync(out, ONLY_EQUIVALENTS_REPORT, "utf8");
            const old = new Date(Date.now() - 120_000);
            utimesSync(out, old, old);
          } else if (mode === "partial") {
            writeFileSync(
              out,
              JSON.stringify({ summary: { ...parsedEq.summary, partial: true }, mutations: parsedEq.mutations }),
              "utf8",
            );
          } else if (mode === "mismatch") {
            writeFileSync(
              out,
              JSON.stringify({
                summary: { ...parsedEq.summary, total: 2, equivalent: 2 },
                mutations: parsedEq.mutations.slice(0, 2),
              }),
              "utf8",
            );
          }
          return { status: 0, stdout: ONLY_EQUIVALENTS_STDOUT };
        },
      ],
    ]);
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(dir, fake.host, {
        baseFiles: ["mix.exs", "mix.lock", "lib/only_eq.ex"],
        candidateFiles: ["mix.exs", "mix.lock", "lib/only_eq.ex"],
        changedFiles: ["lib/only_eq.ex"],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: expectedKind });
  });
});

describe("pull-request mutant budget and slow-lane routing", () => {
  function setupBudgetFixture() {
    const dir = makeTempDir();
    const { calcSrc, extraSrc } = setupTwoAppUmbrella(dir);
    writeText(dir, "crates/a/src/lib.rs", "pub fn f() -> i32 { 1 }\n");
    const baseFiles = [
      "mix.exs",
      "mix.lock",
      "apps/web/mix.exs",
      "apps/web/lib/calc.ex",
      "apps/core/mix.exs",
      "apps/core/lib/math.ex",
      "crates/a/src/lib.rs",
    ];
    const candidateFiles = [...baseFiles, "apps/web/lib/extra.ex"];
    const changedFiles = ["apps/web/lib/calc.ex", "apps/web/lib/extra.ex", "crates/a/src/lib.rs"];
    const dispositions = [
      ...dispositionsFromReport(TWO_APP_UMBRELLA_CHANGED_REPORT, { "apps/web/lib/calc.ex": calcSrc }),
      ...dispositionsFromReport(TWO_APP_UMBRELLA_NEWFILE_REPORT, { "apps/web/lib/extra.ex": extraSrc }),
    ];
    const makeHost = () =>
      responderHost([
        [
          ({ program, args }) => program === "mix" && args[0] === "muex" && args.includes("--verbose"),
          ({ args }) => ({
            status: 0,
            stdout:
              argValue(args, "--files") === "apps/web/lib/calc.ex"
                ? TWO_APP_UMBRELLA_CHANGED_STDOUT
                : TWO_APP_UMBRELLA_NEWFILE_STDOUT,
          }),
        ],
        [
          ({ program, args }) => program === "mix" && args[0] === "muex",
          ({ args }) => {
            const out = argValue(args, "--output") as string;
            const report =
              argValue(args, "--files") === "apps/web/lib/calc.ex"
                ? TWO_APP_UMBRELLA_CHANGED_REPORT
                : TWO_APP_UMBRELLA_NEWFILE_REPORT;
            writeFileSync(out, report, "utf8");
            return { status: 0, stdout: "ok\n" };
          },
        ],
      ]);
    const muexTightBudget: MutationEngineConfigEntry = {
      language: "elixir",
      tool: MUEX_ENGINE_NAME,
      scope: ["apps/*/lib/**/*.ex"],
      options: [],
      leg: "linux-arm64",
      normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
    };
    const siblingRustEngine: MutationEngineConfigEntry = {
      language: "rust",
      tool: "stub-rust",
      scope: ["crates/**/*.rs"],
      options: [],
      leg: "linux-arm64",
      normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
    };
    return {
      dir,
      baseFiles,
      candidateFiles,
      changedFiles,
      dispositions,
      makeHost,
      muexTightBudget,
      siblingRustEngine,
    };
  }

  test("excludes N = 0 M > 0 runs from PR budget sum so an in-budget N > 0 run measures normally", async () => {
    const dir = makeTempDir();
    setupTwoAppUmbrella(dir);
    const onlyEqSrc = "defmodule EqApp.OnlyEq do end\n";
    writeText(dir, "apps/eq_app/mix.exs", "defmodule EqApp.MixProject do def project, do: [app: :eq_app] end\n");
    writeText(dir, "apps/eq_app/lib/only_eq.ex", onlyEqSrc);
    const eqReport = JSON.stringify({
      summary: { total: 3, equivalent: 3 },
      mutations: [1, 2, 3].map((line) => ({
        status: "equivalent",
        mutator: "Muex.Mutator.ExtendedMath",
        description: `eq ${line}`,
        location: { file: "apps/eq_app/lib/only_eq.ex", line },
        error: "judged equivalent by Muex.Equivalence, so it was not run",
      })),
    });
    const calcReport = makeKilledSurvivedReport("apps/web/lib/calc.ex", 2, 0);
    const fake = responderHost([
      [
        ({ program, args }) => program === "mix" && args[0] === "muex" && args.includes("--verbose"),
        ({ args }) => {
          if (argValue(args, "--files") === "apps/eq_app/lib/only_eq.ex") {
            writeFileSync(argValue(args, "--output") as string, eqReport, "utf8");
            return { status: 0, stdout: ONLY_EQUIVALENTS_STDOUT };
          }
          return { status: 0, stdout: "Found 0 equivalent mutant(s)\nTesting 2 mutation(s)\n" };
        },
      ],
      [
        ({ program, args }) => program === "mix" && args[0] === "muex",
        ({ args }) => {
          writeFileSync(argValue(args, "--output") as string, calcReport, "utf8");
          return { status: 0, stdout: "ok\n" };
        },
      ],
    ]);
    const baseFiles = [
      "mix.exs",
      "mix.lock",
      "apps/web/mix.exs",
      "apps/web/lib/calc.ex",
      "apps/eq_app/mix.exs",
      "apps/eq_app/lib/only_eq.ex",
    ];
    const dispositions = dispositionsFromReport(eqReport, { "apps/eq_app/lib/only_eq.ex": onlyEqSrc }, ["equivalent"]);
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(dir, fake.host, {
        stage: "ci",
        baseFiles,
        candidateFiles: baseFiles,
        changedFiles: ["apps/web/lib/calc.ex", "apps/eq_app/lib/only_eq.ex"],
        dispositions,
        mutationEngines: [
          {
            language: "elixir",
            tool: MUEX_ENGINE_NAME,
            scope: ["apps/*/lib/**/*.ex"],
            options: [],
            leg: "linux-arm64",
            normalLane: { budget: 2, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
  });

  test("defers only over-budget muex on ci naming g6-slow (muex) and mutant count 35 while an in-budget sibling engine passes", async () => {
    const fx = setupBudgetFixture();
    const fake = fx.makeHost();
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(fx.dir, fake.host, {
        stage: "ci",
        mutationEngines: [fx.muexTightBudget, fx.siblingRustEngine],
        adapters: [createMuexAdapter(), makeStubSecondEngineAdapter("stub-rust")],
        lockTools: { muex: RECORDED_MUEX_VERSION, "stub-rust": "1.0.0" },
        baseFiles: fx.baseFiles,
        candidateFiles: fx.candidateFiles,
        changedFiles: fx.changedFiles,
        dispositions: fx.dispositions,
      }),
    );
    expect(res.result.status).toBe("deferred");
    expect(res.result.kind).toBe("slow-lane-required");
    expect(res.result.reason).toBe("slow lane: g6-slow (muex) carries the verdict");
    const muexSub = res.result.engines?.find((item) => item.engine === MUEX_ENGINE_NAME);
    const rustSub = res.result.engines?.find((item) => item.engine === "stub-rust");
    expect(muexSub).toMatchObject({ status: "fail", kind: "slow-lane-required" });
    expect(muexSub?.reason).toContain("mutant count 35 exceeds normalLane.budget 20");
    expect(rustSub).toMatchObject({ status: "pass", score: 100 });
    expect(fake.calls.filter((c) => c.args[0] === "muex" && !c.args.includes("--verbose"))).toHaveLength(0);
  });

  test("fails over-budget muex on pre-pr with kind slow-lane-required and mutant count 35", async () => {
    const fx = setupBudgetFixture();
    const fake = fx.makeHost();
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(fx.dir, fake.host, {
        stage: "pre-pr",
        mutationEngines: [fx.muexTightBudget],
        baseFiles: fx.baseFiles,
        candidateFiles: fx.candidateFiles,
        changedFiles: fx.changedFiles,
        dispositions: fx.dispositions,
      }),
    );
    expect(res.result.status).toBe("fail");
    expect(res.result.kind).toBe("slow-lane-required");
    expect(res.result.reason).toContain("mutant count 35 exceeds normalLane.budget 20");
  });

  test("executes over-budget muex on slow lane and returns status pass once dispositions resolve survivors", async () => {
    const fx = setupBudgetFixture();
    const fake = fx.makeHost();
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(fx.dir, fake.host, {
        stage: "ci",
        lane: "slow",
        mutationEngine: MUEX_ENGINE_NAME,
        mutationEngines: [fx.muexTightBudget],
        baseFiles: fx.baseFiles,
        candidateFiles: fx.candidateFiles,
        changedFiles: fx.changedFiles,
        dispositions: fx.dispositions,
      }),
    );
    expect(res.result.status).toBe("pass");
    expect(fake.calls.filter((c) => c.args[0] === "muex" && !c.args.includes("--verbose"))).toHaveLength(2);
  });

  test("fails PR lane with policy-refusal when muex omits normalLane", async () => {
    const fx = setupBudgetFixture();
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(fx.dir, responderHost([]).host, {
        stage: "ci",
        mutationEngines: [
          {
            language: "elixir",
            tool: MUEX_ENGINE_NAME,
            scope: ["apps/*/lib/**/*.ex"],
            options: [],
            leg: "linux-arm64",
          },
        ],
        baseFiles: fx.baseFiles,
        candidateFiles: fx.candidateFiles,
        changedFiles: fx.changedFiles,
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  });

  test("fails leg with mutation-survivor instead of deferring when a sibling N = 0 M > 0 run has unresolved equivalents alongside an over-budget run", async () => {
    const dir = makeTempDir();
    setupTwoAppUmbrella(dir);
    writeText(dir, "apps/eq_app/mix.exs", "defmodule EqApp.MixProject do def project, do: [app: :eq_app] end\n");
    writeText(dir, "apps/eq_app/lib/only_eq.ex", "defmodule EqApp.OnlyEq do end\n");
    const baseFiles = [
      "mix.exs",
      "mix.lock",
      "apps/web/mix.exs",
      "apps/web/lib/calc.ex",
      "apps/eq_app/mix.exs",
      "apps/eq_app/lib/only_eq.ex",
    ];
    const eqReport = JSON.stringify({
      summary: { total: 3, equivalent: 3 },
      mutations: [1, 2, 3].map((line) => ({
        status: "equivalent",
        mutator: "Muex.Mutator.ExtendedMath",
        description: `eq ${line}`,
        location: { file: "apps/eq_app/lib/only_eq.ex", line },
        error: "judged equivalent by Muex.Equivalence, so it was not run",
      })),
    });
    const fake = responderHost([
      [
        ({ program, args }) => program === "mix" && args[0] === "muex" && args.includes("--verbose"),
        ({ args }) => {
          if (argValue(args, "--files") === "apps/eq_app/lib/only_eq.ex") {
            writeFileSync(argValue(args, "--output") as string, eqReport, "utf8");
            return { status: 0, stdout: ONLY_EQUIVALENTS_STDOUT };
          }
          return { status: 0, stdout: TWO_APP_UMBRELLA_CHANGED_STDOUT };
        },
      ],
    ]);
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(dir, fake.host, {
        stage: "ci",
        mutationEngines: [
          {
            language: "elixir",
            tool: MUEX_ENGINE_NAME,
            scope: ["apps/*/lib/**/*.ex"],
            options: [],
            leg: "linux-arm64",
            normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        baseFiles,
        candidateFiles: baseFiles,
        changedFiles: ["apps/web/lib/calc.ex", "apps/eq_app/lib/only_eq.ex"],
      }),
    );
    expect(res.result.status).toBe("fail");
    expect(res.result.kind).toBe("mutation-survivor");
    expect(res.result.status).not.toBe("deferred");
  });
});

describe("unmutated controls and workspace preflight refusals", () => {
  test("refuses plain Mix run with failed-command exit 1 when unmutated mix test control fails so muex never starts", async () => {
    const dir = makeTempDir();
    setupPlainMixProject(dir, { "lib/a.ex": "defmodule A do end\n" });
    const fake = responderHost([
      [({ program, args }) => program === "mix" && args[0] === "test", { status: 1, stderr: "1 failure\n" }],
    ]);
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(dir, fake.host, {
        baseFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        candidateFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
    expect(res.result.reason).toContain("unmutated mix test control failed (exit 1)");
    expect(fake.calls.map((c) => [c.program, ...c.args])).toEqual([["mix", "test"]]);
  });

  test("relies on muex baseline in an umbrella and fails with failed-command when recorded umbrella baseline is red", async () => {
    const dir = makeTempDir();
    setupTwoAppUmbrella(dir);
    const fake = responderHost([
      [
        ({ program, args }) => program === "mix" && args[0] === "muex" && args.includes("--verbose"),
        { status: 0, stdout: UMBRELLA_RED_BASELINE_STDOUT },
      ],
      [
        ({ program, args }) => program === "mix" && args[0] === "muex",
        { status: 1, stdout: UMBRELLA_RED_BASELINE_STDOUT, stderr: UMBRELLA_RED_BASELINE_STDERR },
      ],
    ]);
    const baseFiles = [
      "mix.exs",
      "mix.lock",
      "apps/web/mix.exs",
      "apps/web/lib/calc.ex",
      "apps/core/mix.exs",
      "apps/core/lib/math.ex",
    ];
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(dir, fake.host, {
        baseFiles,
        candidateFiles: baseFiles,
        changedFiles: ["apps/web/lib/calc.ex"],
        mutationEngines: [
          {
            language: "elixir",
            tool: MUEX_ENGINE_NAME,
            scope: ["apps/*/lib/**/*.ex"],
            options: [],
            leg: "linux-arm64",
            normalLane: { budget: 100, p95TargetSeconds: 20, hardSeconds: 60 },
          },
        ],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
    expect(res.result.reason).toContain("umbrella baseline failed");
    expect(fake.calls.some((c) => c.program === "mix" && c.args[0] === "test")).toBe(false);
  });

  test("skips plain Mix mix test control for a custom apps_path umbrella without an apps directory", async () => {
    const dir = makeTempDir();
    writeText(dir, "mix.exs", 'defmodule Custom.MixProject do def project, do: [apps_path: "services"] end\n');
    writeText(dir, "mix.lock", RECORDED_MIX_LOCK);
    writeText(dir, "services/web/mix.exs", "defmodule Web.MixProject do def project, do: [app: :web] end\n");
    writeText(dir, "services/web/lib/calc.ex", "defmodule Web.Calc do end\n");
    const fake = responderHost([
      [
        ({ program, args }) => program === "mix" && args[0] === "muex" && args.includes("--verbose"),
        { status: 0, stdout: "Found 0 equivalent mutant(s)\nTesting 1 mutation(s)\n" },
      ],
      [
        ({ program, args }) => program === "mix" && args[0] === "muex",
        ({ args }) => {
          writeFileSync(
            argValue(args, "--output") as string,
            makeSingleMutantReport("services/web/lib/calc.ex", "killed"),
            "utf8",
          );
          return { status: 0, stdout: "ok\n" };
        },
      ],
    ]);
    const files = ["mix.exs", "mix.lock", "services/web/mix.exs", "services/web/lib/calc.ex"];
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(dir, fake.host, {
        baseFiles: files,
        candidateFiles: files,
        changedFiles: ["services/web/lib/calc.ex"],
        mutationEngines: [
          {
            language: "elixir",
            tool: MUEX_ENGINE_NAME,
            scope: ["services/*/lib/**/*.ex"],
            options: [],
            leg: "linux-arm64",
            normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 100 });
    expect(fake.calls.some((c) => c.program === "mix" && c.args[0] === "test")).toBe(false);
  });

  test("refuses umbrella PR mixing an owned app file with an unowned file before mix ever starts", async () => {
    const dir = makeTempDir();
    setupTwoAppUmbrella(dir);
    writeText(dir, "lib/stray.ex", "defmodule Stray do end\n");
    const fake = responderHost([]);
    const files = ["mix.exs", "mix.lock", "apps/web/mix.exs", "apps/web/lib/calc.ex", "lib/stray.ex"];
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(dir, fake.host, {
        baseFiles: files,
        candidateFiles: files,
        changedFiles: ["apps/web/lib/calc.ex", "lib/stray.ex"],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain("lib/stray.ex");
    expect(fake.calls).toEqual([]);
  });

  test("refuses workspace with non-literal test_paths before mix ever starts", async () => {
    const dir = makeTempDir();
    writeText(
      dir,
      "mix.exs",
      "defmodule Plain.MixProject do def project, do: [app: :plain, test_paths: test_paths()] end\n",
    );
    writeText(dir, "mix.lock", RECORDED_MIX_LOCK);
    writeText(dir, "lib/a.ex", "defmodule A do end\n");
    const fake = responderHost([]);
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(dir, fake.host, {
        baseFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        candidateFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(fake.calls).toEqual([]);
  });

  test("runControl returns policy-refusal when root mix.exs is a symlink", async () => {
    const dir = makeTempDir();
    writeText(dir, "real.exs", "defmodule Plain.MixProject do def project, do: [app: :plain] end\n");
    symlinkSync(join(dir, "real.exs"), join(dir, "mix.exs"));
    const fake = responderHost([]);
    const res = await createMuexAdapter().runControl({ cwd: dir, env: {}, host: fake.host, timeoutMs: 1000 });
    expect(res).toMatchObject({ ok: false, kind: "policy-refusal" });
    expect(fake.calls).toEqual([]);
  });
});

describe("base-vs-candidate comparison and whole-scope lanes", () => {
  function setupUmbrellaCompareFixture() {
    const candDir = makeTempDir("superman-muex-cand-");
    const baseDir = makeTempDir("superman-muex-base-");
    setupTwoAppUmbrella(candDir);
    setupTwoAppUmbrella(baseDir);
    const baseFiles = [
      "mix.exs",
      "mix.lock",
      "apps/web/mix.exs",
      "apps/web/lib/calc.ex",
      "apps/core/mix.exs",
      "apps/core/lib/math.ex",
    ];
    const candidateFiles = [...baseFiles, "apps/web/lib/extra.ex"];
    const buildCompareHost = (candWebSurvived: number) =>
      responderHost([
        [
          ({ program, args }) => program === "mix" && args[0] === "muex" && args.includes("--verbose"),
          ({ args }) => {
            const files = (argValue(args, "--files") ?? "").split(",");
            return { status: 0, stdout: `Found 0 equivalent mutant(s)\nTesting ${files.length * 2} mutation(s)\n` };
          },
        ],
        [
          ({ program, args }) => program === "mix" && args[0] === "muex",
          ({ cwd, args }) => {
            const out = argValue(args, "--output") as string;
            const files = (argValue(args, "--files") ?? "").split(",");
            const mutations = files.flatMap((file) => {
              const survived = cwd === candDir && file === "apps/web/lib/calc.ex" ? candWebSurvived : 0;
              return JSON.parse(makeKilledSurvivedReport(file, 2 - survived, survived)).mutations;
            });
            writeFileSync(out, JSON.stringify({ summary: { total: mutations.length }, mutations }), "utf8");
            return { status: 0, stdout: "ok\n" };
          },
        ],
      ]);
    return { candDir, baseDir, baseFiles, candidateFiles, buildCompareHost };
  }

  function makePlainCompareHost(
    candDir: string,
    baseDir: string,
    candStatus: string,
    baseStatus: string,
  ): { host: ExecHost; calls: { program: string; args: string[]; cwd?: string }[] } {
    return responderHost([
      [({ program, args }) => program === "mix" && args[0] === "test", { status: 0, stdout: "ok\n" }],
      [
        ({ program, args }) => program === "mix" && args[0] === "muex" && args.includes("--verbose"),
        { status: 0, stdout: "Found 0 equivalent mutant(s)\nTesting 1 mutation(s)\n" },
      ],
      [
        ({ program, args }) => program === "mix" && args[0] === "muex",
        ({ cwd, args }) => {
          const status = cwd === baseDir ? baseStatus : cwd === candDir ? candStatus : "killed";
          writeFileSync(argValue(args, "--output") as string, makeSingleMutantReport("lib/a.ex", status), "utf8");
          return { status: 0, stdout: "ok\n" };
        },
      ],
    ]);
  }

  test("passes compare lane when candidate equals base kill ratio across shared whole files without --since", async () => {
    const fx = setupUmbrellaCompareFixture();
    const nonRegressing = fx.buildCompareHost(0);
    const passRes = await executeMutationEngineSeam(
      makeMuexSeamCtx(fx.candDir, nonRegressing.host, {
        stage: "ci",
        lane: "compare",
        baseFiles: fx.baseFiles,
        candidateFiles: fx.candidateFiles,
        changedFiles: ["apps/web/lib/calc.ex", "apps/core/lib/math.ex", "apps/web/lib/extra.ex"],
        mutationEngines: [{ language: "elixir", tool: MUEX_ENGINE_NAME, scope: ["apps/*/lib/**/*.ex"], options: [] }],
        materializeBaseSnapshot: async () => fx.baseDir,
      }),
    );
    expect(passRes.result).toMatchObject({ gate: "G6", status: "pass", score: 100 });
    const candCalls = nonRegressing.calls.filter((c) => c.cwd === fx.candDir && c.args[0] === "muex");
    const baseCalls = nonRegressing.calls.filter((c) => c.cwd === fx.baseDir && c.args[0] === "muex");
    expect(candCalls.length).toBeGreaterThan(0);
    expect(baseCalls.length).toBeGreaterThan(0);
    expect([...candCalls, ...baseCalls].every((c) => !c.args.includes("--since"))).toBe(true);
    expect([...candCalls, ...baseCalls].every((c) => !c.args.join(" ").includes("*"))).toBe(true);
    expect(baseCalls.some((c) => argValue(c.args, "--files")?.includes("extra.ex"))).toBe(false);
    expect(baseCalls.some((c) => argValue(c.args, "--files")?.includes("apps/core/lib/math.ex"))).toBe(true);
    expect(baseCalls.some((c) => argValue(c.args, "--files")?.includes("apps/web/lib/calc.ex"))).toBe(true);
    expect(candCalls.some((c) => argValue(c.args, "--files")?.includes("apps/web/lib/extra.ex"))).toBe(true);
  });

  test("passes compare lane using base revision test_paths when base and candidate umbrella test_paths differ", async () => {
    const fx = setupUmbrellaCompareFixture();
    writeText(
      fx.baseDir,
      "apps/web/mix.exs",
      'defmodule Web.MixProject do def project, do: [app: :web, test_paths: ["base_spec"]] end\n',
    );
    const fake = fx.buildCompareHost(0);
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(fx.candDir, fake.host, {
        stage: "ci",
        lane: "compare",
        baseFiles: fx.baseFiles,
        candidateFiles: fx.candidateFiles,
        changedFiles: ["apps/web/lib/calc.ex"],
        mutationEngines: [{ language: "elixir", tool: MUEX_ENGINE_NAME, scope: ["apps/*/lib/**/*.ex"], options: [] }],
        materializeBaseSnapshot: async () => fx.baseDir,
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 100 });
    const baseWeb = fake.calls.find((c) => c.cwd === fx.baseDir && c.args[0] === "muex");
    const candWeb = fake.calls.find((c) => c.cwd === fx.candDir && c.args[0] === "muex");
    expect(argValue(baseWeb?.args ?? [], "--test-paths")).toBe("apps/web/base_spec");
    expect(argValue(candWeb?.args ?? [], "--test-paths")).toBe("apps/web/test");
  });

  test("fails compare lane with policy-refusal when candidate kill ratio regresses below base", async () => {
    const fx = setupUmbrellaCompareFixture();
    const regressing = fx.buildCompareHost(1);
    const failRes = await executeMutationEngineSeam(
      makeMuexSeamCtx(fx.candDir, regressing.host, {
        stage: "ci",
        lane: "compare",
        baseFiles: fx.baseFiles,
        candidateFiles: fx.candidateFiles,
        changedFiles: ["apps/web/lib/calc.ex", "apps/web/lib/extra.ex"],
        mutationEngines: [{ language: "elixir", tool: MUEX_ENGINE_NAME, scope: ["apps/*/lib/**/*.ex"], options: [] }],
        materializeBaseSnapshot: async () => fx.baseDir,
      }),
    );
    expect(failRes.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(failRes.result.reason).toContain("regressed against base");
  });

  test("fails compare lane with incomplete-report when base snapshot cannot be materialized", async () => {
    const fx = setupUmbrellaCompareFixture();
    const missingBaseSnap = await executeMutationEngineSeam(
      makeMuexSeamCtx(fx.candDir, fx.buildCompareHost(0).host, {
        stage: "ci",
        lane: "compare",
        baseFiles: fx.baseFiles,
        candidateFiles: fx.candidateFiles,
        changedFiles: ["apps/web/lib/calc.ex"],
        mutationEngines: [{ language: "elixir", tool: MUEX_ENGINE_NAME, scope: ["apps/*/lib/**/*.ex"], options: [] }],
        materializeBaseSnapshot: async () => undefined,
      }),
    );
    expect(missingBaseSnap.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(missingBaseSnap.result.reason).toContain("failed to materialize base snapshot");
  });

  test("passes compare lane when candidate fixes a base survivor inside a critical module", async () => {
    const candDir = makeTempDir("superman-muex-critfix-cand-");
    const baseDir = makeTempDir("superman-muex-critfix-base-");
    setupPlainMixProject(candDir, { "lib/a.ex": "defmodule A do end\n" });
    setupPlainMixProject(baseDir, { "lib/a.ex": "defmodule A do end\n" });
    const fake = makePlainCompareHost(candDir, baseDir, "killed", "survived");
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(candDir, fake.host, {
        stage: "ci",
        lane: "compare",
        baseFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        candidateFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        criticalModules: [{ id: "crit-a", module: "lib/a.ex" }],
        mutationEngines: [{ language: "elixir", tool: MUEX_ENGINE_NAME, scope: ["lib/**/*.ex"], options: [] }],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 100 });
  });

  test("passes compare lane when a compared critical module timeout matches base and is resolved by an approved temporal disposition", async () => {
    const candDir = makeTempDir("superman-muex-tempdisp-cand-");
    const baseDir = makeTempDir("superman-muex-tempdisp-base-");
    const src = "defmodule A do end\n";
    setupPlainMixProject(candDir, { "lib/a.ex": src });
    setupPlainMixProject(baseDir, { "lib/a.ex": src });
    const fake = makePlainCompareHost(candDir, baseDir, "timeout", "timeout");
    const dispositions = dispositionsFromReport(makeSingleMutantReport("lib/a.ex", "timeout"), { "lib/a.ex": src }, [
      "timeout",
    ]);
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(candDir, fake.host, {
        stage: "ci",
        lane: "compare",
        baseFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        candidateFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        criticalModules: [{ id: "crit-a", module: "lib/a.ex" }],
        dispositions,
        mutationEngines: [{ language: "elixir", tool: MUEX_ENGINE_NAME, scope: ["lib/**/*.ex"], options: [] }],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 0 });
  });

  test("passes compare lane when a compared critical module equivalent matches base and is resolved by an approved equivalent disposition", async () => {
    const candDir = makeTempDir("superman-muex-eqdisp-cand-");
    const baseDir = makeTempDir("superman-muex-eqdisp-base-");
    const src = "defmodule A do end\n";
    setupPlainMixProject(candDir, { "lib/a.ex": src });
    setupPlainMixProject(baseDir, { "lib/a.ex": src });
    const fake = makePlainCompareHost(candDir, baseDir, "equivalent", "equivalent");
    const dispositions = dispositionsFromReport(makeSingleMutantReport("lib/a.ex", "equivalent"), { "lib/a.ex": src }, [
      "equivalent",
    ]);
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(candDir, fake.host, {
        stage: "ci",
        lane: "compare",
        baseFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        candidateFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        criticalModules: [{ id: "crit-a", module: "lib/a.ex" }],
        dispositions,
        mutationEngines: [{ language: "elixir", tool: MUEX_ENGINE_NAME, scope: ["lib/**/*.ex"], options: [] }],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 0 });
  });

  test("fails compare lane with critical-survivor when candidate fails inside a critical module", async () => {
    const candDir = makeTempDir("superman-muex-critfail-cand-");
    const baseDir = makeTempDir("superman-muex-critfail-base-");
    setupPlainMixProject(candDir, { "lib/a.ex": "defmodule A do end\n" });
    setupPlainMixProject(baseDir, { "lib/a.ex": "defmodule A do end\n" });
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(candDir, makePlainCompareHost(candDir, baseDir, "survived", "killed").host, {
        stage: "ci",
        lane: "compare",
        baseFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        candidateFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        criticalModules: [{ id: "crit-a", module: "lib/a.ex" }],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(res.result).toMatchObject({ status: "fail", kind: "critical-survivor" });
  });

  test.each([
    {
      label: "PR normal lane",
      overrides: {
        stage: "ci" as const,
        lane: "normal" as const,
        baseFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
      },
    },
    {
      label: "nightly corpus whole-scope lane",
      overrides: {
        stage: "nightly" as const,
        lane: "corpus" as const,
        baseFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
      },
    },
    {
      label: "broad audit whole-scope lane",
      overrides: {
        stage: "ci" as const,
        lane: "broad" as const,
        baseFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
      },
    },
    {
      label: "compare lane with only new files",
      overrides: {
        stage: "ci" as const,
        lane: "compare" as const,
        baseFiles: ["mix.exs", "mix.lock"],
      },
    },
  ])("passes without calling materializeBaseSnapshot for $label", async ({ overrides }) => {
    const dir = makeTempDir();
    setupPlainMixProject(dir, { "lib/a.ex": "defmodule A do end\n" });
    let baseCalls = 0;
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(dir, makePlainCompareHost(dir, dir, "killed", "killed").host, {
        candidateFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        materializeBaseSnapshot: async () => {
          baseCalls += 1;
          return dir;
        },
        ...overrides,
      }),
    );
    expect(res.result.status).toBe("pass");
    expect(baseCalls).toBe(0);
  });

  test("passes whole-scope corpus lane covering every declared umbrella app with explicit --files and --test-paths", async () => {
    const fx = setupUmbrellaCompareFixture();
    const fake = fx.buildCompareHost(0);
    let baseCalls = 0;
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(fx.candDir, fake.host, {
        stage: "nightly",
        lane: "corpus",
        baseFiles: fx.baseFiles,
        candidateFiles: fx.candidateFiles,
        changedFiles: ["apps/web/lib/calc.ex"],
        mutationEngines: [{ language: "elixir", tool: MUEX_ENGINE_NAME, scope: ["apps/*/lib/**/*.ex"], options: [] }],
        materializeBaseSnapshot: async () => {
          baseCalls += 1;
          return fx.baseDir;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 100 });
    expect(baseCalls).toBe(0);
    const muexCalls = fake.calls.filter((c) => c.args[0] === "muex");
    expect(muexCalls.every((c) => !c.args.includes("--since"))).toBe(true);
    expect(muexCalls.every((c) => !c.args.join(" ").includes("*"))).toBe(true);
    expect(
      muexCalls.some(
        (c) =>
          argValue(c.args, "--files") === "apps/core/lib/math.ex" &&
          argValue(c.args, "--test-paths") === "apps/core/test",
      ),
    ).toBe(true);
    expect(
      muexCalls.some(
        (c) =>
          argValue(c.args, "--files") === "apps/web/lib/calc.ex,apps/web/lib/extra.ex" &&
          argValue(c.args, "--test-paths") === "apps/web/test",
      ),
    ).toBe(true);
  });

  test("fails compare lane with deadline-exceeded when lane time expires before candidate control", async () => {
    const candDir = makeTempDir("superman-muex-dlcand-cand-");
    const baseDir = makeTempDir("superman-muex-dlcand-base-");
    setupPlainMixProject(candDir, { "lib/a.ex": "defmodule A do end\n" });
    setupPlainMixProject(baseDir, { "lib/a.ex": "defmodule A do end\n" });
    let clockMs = 1_000_000;
    const deadlineHost = makePlainCompareHost(candDir, baseDir, "killed", "killed");
    const deadlineRes = await executeMutationEngineSeam(
      makeMuexSeamCtx(candDir, deadlineHost.host, {
        stage: "ci",
        lane: "compare",
        baseFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        candidateFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        mutationEngines: [{ language: "elixir", tool: MUEX_ENGINE_NAME, scope: ["lib/**/*.ex"], options: [] }],
        now: () => new Date(clockMs),
        materializeBaseSnapshot: async () => {
          clockMs += 3_600_000;
          return baseDir;
        },
      }),
    );
    expect(deadlineHost.calls).toEqual([]);
    expect(deadlineRes.result).toMatchObject({ gate: "G6", status: "fail", kind: "deadline-exceeded" });
  });

  test("fails compare lane with deadline-exceeded when lane time expires before base control", async () => {
    const candDir = makeTempDir("superman-muex-dlbase-cand-");
    const baseDir = makeTempDir("superman-muex-dlbase-base-");
    setupPlainMixProject(candDir, { "lib/a.ex": "defmodule A do end\n" });
    setupPlainMixProject(baseDir, { "lib/a.ex": "defmodule A do end\n" });
    let clockMs = 1_000_000;
    const fake = responderHost([
      [
        ({ program, args, cwd }) => program === "mix" && args[0] === "test" && cwd === candDir,
        () => {
          clockMs += 3_600_000;
          return { status: 0, stdout: "ok\n" };
        },
      ],
    ]);
    const deadlineRes = await executeMutationEngineSeam(
      makeMuexSeamCtx(candDir, fake.host, {
        stage: "ci",
        lane: "compare",
        baseFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        candidateFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        mutationEngines: [{ language: "elixir", tool: MUEX_ENGINE_NAME, scope: ["lib/**/*.ex"], options: [] }],
        now: () => new Date(clockMs),
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(fake.calls.some((call) => call.cwd === baseDir)).toBe(false);
    expect(deadlineRes.result).toMatchObject({ gate: "G6", status: "fail", kind: "deadline-exceeded" });
  });

  test("fails compare lane with policy-refusal before running mix when base umbrella has an unowned shared file", async () => {
    const fx = setupUmbrellaCompareFixture();
    rmSync(join(fx.baseDir, "apps/core/mix.exs"));
    const fake = fx.buildCompareHost(0);
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(fx.candDir, fake.host, {
        stage: "ci",
        lane: "compare",
        baseFiles: fx.baseFiles,
        candidateFiles: fx.candidateFiles,
        changedFiles: ["apps/web/lib/calc.ex", "apps/core/lib/math.ex"],
        mutationEngines: [{ language: "elixir", tool: MUEX_ENGINE_NAME, scope: ["apps/*/lib/**/*.ex"], options: [] }],
        materializeBaseSnapshot: async () => fx.baseDir,
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain("apps/core/lib/math.ex");
    expect(fake.calls).toEqual([]);
  });

  test.each([
    { label: "base control failure", mode: "control" as const, expectedKind: "failed-command" },
    { label: "base pre-run count failure", mode: "count" as const, expectedKind: "failed-command" },
    { label: "base only-equivalents missing report", mode: "only-equiv" as const, expectedKind: "incomplete-report" },
    { label: "base measured run failure", mode: "measured" as const, expectedKind: "failed-command" },
    { label: "base invalid measurement outcome", mode: "invalid" as const, expectedKind: "incomplete-report" },
    { label: "base unresolved timeout mutant", mode: "timeout" as const, expectedKind: "mutation-survivor" },
  ])("fails compare lane with $expectedKind on $label", async ({ mode, expectedKind }) => {
    const candDir = makeTempDir("superman-muex-basefail-cand-");
    const baseDir = makeTempDir("superman-muex-basefail-base-");
    setupPlainMixProject(candDir, { "lib/a.ex": "defmodule A do end\n" });
    setupPlainMixProject(baseDir, { "lib/a.ex": "defmodule A do end\n" });
    const fake = responderHost([
      [
        ({ program, args, cwd }) => program === "mix" && args[0] === "test" && cwd === baseDir,
        mode === "control" ? { status: 1, stderr: "base red" } : { status: 0, stdout: "ok\n" },
      ],
      [({ program, args }) => program === "mix" && args[0] === "test", { status: 0, stdout: "ok\n" }],
      [
        ({ program, args, cwd }) =>
          program === "mix" && args[0] === "muex" && args.includes("--verbose") && cwd === baseDir,
        () => {
          if (mode === "count") return { status: 1, stderr: "count err" };
          if (mode === "only-equiv") return { status: 0, stdout: ONLY_EQUIVALENTS_STDOUT };
          return { status: 0, stdout: "Found 0 equivalent mutant(s)\nTesting 1 mutation(s)\n" };
        },
      ],
      [
        ({ program, args }) => program === "mix" && args[0] === "muex" && args.includes("--verbose"),
        { status: 0, stdout: "Found 0 equivalent mutant(s)\nTesting 1 mutation(s)\n" },
      ],
      [
        ({ program, args, cwd }) => program === "mix" && args[0] === "muex" && cwd === baseDir,
        ({ args }) => {
          if (mode === "measured") return { status: 1, stderr: "base crash" };
          const status = mode === "invalid" ? "no_coverage" : "timeout";
          writeFileSync(argValue(args, "--output") as string, makeSingleMutantReport("lib/a.ex", status), "utf8");
          return { status: 0, stdout: "ok\n" };
        },
      ],
      [
        ({ program, args }) => program === "mix" && args[0] === "muex",
        ({ args }) => {
          writeFileSync(argValue(args, "--output") as string, makeSingleMutantReport("lib/a.ex", "killed"), "utf8");
          return { status: 0, stdout: "ok\n" };
        },
      ],
    ]);
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(candDir, fake.host, {
        stage: "ci",
        lane: "compare",
        baseFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        candidateFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        mutationEngines: [{ language: "elixir", tool: MUEX_ENGINE_NAME, scope: ["lib/**/*.ex"], options: [] }],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: expectedKind });
  });

  test("passes compare lane through executeStageG6 when candidate matches base across shared whole files without --since", async () => {
    const candDir = makeTempDir("superman-muex-cmpstage-cand-");
    const baseDir = makeTempDir("superman-muex-cmpstage-base-");
    setupPlainMixProject(candDir, { "lib/a.ex": "defmodule A do end\n" });
    setupPlainMixProject(baseDir, { "lib/a.ex": "defmodule A do end\n" });
    const fake = makePlainCompareHost(candDir, baseDir, "killed", "killed");
    const res = await executeStageG6(
      makeStageCtx(candDir, fake.host, {
        compareLane: true,
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", engine: MUEX_ENGINE_NAME, score: 100 });
    const muexCalls = fake.calls.filter((call) => call.args[0] === "muex");
    expect(muexCalls.some((call) => call.cwd === baseDir)).toBe(true);
    expect(muexCalls.some((call) => call.cwd === candDir)).toBe(true);
    expect(muexCalls.every((call) => !call.args.includes("--since"))).toBe(true);
  });

  async function runOnlyEquivCompareFixture(opts: {
    baseSrc: string;
    candSrc: string;
    baseLine: number;
    candLine: number;
    baseMutantFile?: string;
    candMutantFile?: string;
    emitSha?: boolean;
    criticalModules?: readonly { id: string; module: string }[];
    dispositions?: readonly EngineReviewedDisposition[];
  }) {
    const candDir = makeTempDir("superman-muex-cmpeq-cand-");
    const baseDir = makeTempDir("superman-muex-cmpeq-base-");
    setupPlainMixProject(candDir, {
      "lib/a.ex": opts.candSrc,
      ...(opts.candMutantFile ? { [opts.candMutantFile]: opts.candSrc } : {}),
    });
    setupPlainMixProject(baseDir, {
      "lib/a.ex": opts.baseSrc,
      ...(opts.baseMutantFile ? { [opts.baseMutantFile]: opts.baseSrc } : {}),
    });
    const seenParseCwds: { rev?: string; cwd: string }[] = [];
    const stubAdapter: MutationEngineAdapter = {
      name: "stub-eq-cmp",
      languages: ["elixir"],
      canonicalLeg: "linux-arm64",
      selectionRule: "file-selection",
      builtInOmissions: [],
      optionsAllowlist: [],
      outcomeTable: { equivalent: "equivalent", killed: "killed" },
      readPin: () => "1.0.0",
      readInstalledVersion: async () => ({ ok: true, version: "1.0.0" }),
      runControl: async () => ({ ok: true }),
      buildRequiredFlags: () => [],
      runPreRunCount: async ({ outputPath, run }) => {
        writeFileSync(
          outputPath,
          JSON.stringify({
            file: run.revision === "base" ? (opts.baseMutantFile ?? "lib/a.ex") : (opts.candMutantFile ?? "lib/a.ex"),
            line: run.revision === "base" ? opts.baseLine : opts.candLine,
            ...(opts.emitSha ? { sha: run.revision === "base" ? SHA_BASE : SHA_EVAL } : {}),
          }),
          "utf8",
        );
        return {
          ok: true,
          mode: "only-equivalents",
          expectedCount: 1,
          testableCount: 0,
          equivalentCount: 1,
          budgetCount: 0,
          outputPath,
        };
      },
      runMeasured: async () => ({ ok: true }),
      parseReport: ({ outputPath, cwd, run }) => {
        seenParseCwds.push({ rev: run.revision, cwd });
        const doc = JSON.parse(readFileSync(outputPath, "utf8")) as { file: string; line: number; sha?: string };
        return {
          ok: true,
          partial: false,
          controlPassed: true,
          ...(doc.sha !== undefined ? { evaluatedSha: doc.sha } : {}),
          mutants: [
            {
              id: `eq-${doc.line}`,
              file: doc.file,
              line: doc.line,
              span: { startLine: doc.line, endLine: doc.line },
              mutation: { mutator: "EqMutator", description: `eq line ${doc.line}` },
              rawOutcome: "equivalent",
            },
          ],
        };
      },
    };
    const res = await executeMutationEngineSeam(
      makeMuexSeamCtx(candDir, responderHost([]).host, {
        stage: "ci",
        lane: "compare",
        baseFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        candidateFiles: ["mix.exs", "mix.lock", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        ...(opts.criticalModules ? { criticalModules: opts.criticalModules } : {}),
        ...(opts.dispositions ? { dispositions: opts.dispositions } : {}),
        adapters: [stubAdapter],
        lockTools: { "stub-eq-cmp": "1.0.0" },
        mutationEngines: [
          {
            language: "elixir",
            tool: "stub-eq-cmp",
            scope: ["lib/**/*.ex"],
            options: [],
            leg: "linux-arm64",
            normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        materializeBaseSnapshot: async () => baseDir,
      }),
    );
    return { res, baseDir, candDir, seenParseCwds };
  }

  test("passes compare lane parsing and resolving only-equivalents report files against each revision root", async () => {
    const out = await runOnlyEquivCompareFixture({
      baseSrc: "defmodule A do\n  def f(x), do: x\nend\n",
      candSrc: "defmodule A do\n  def f(x), do: x\nend\n",
      baseLine: 1,
      candLine: 1,
      baseMutantFile: "lib/base_only.ex",
      candMutantFile: "lib/cand_only.ex",
    });
    expect(out.res.result).toMatchObject({ gate: "G6", status: "pass" });
    expect(out.seenParseCwds).toEqual([
      { rev: "base", cwd: out.baseDir },
      { rev: "candidate", cwd: out.candDir },
    ]);
  });

  test("passes compare lane validating base only-equivalents evaluatedSha against baseSha rather than candidate evaluatedSha", async () => {
    const out = await runOnlyEquivCompareFixture({
      baseSrc: "defmodule A do\n  def f(x), do: x\nend\n",
      candSrc: "defmodule A do\n  def f(x), do: x\nend\n",
      baseLine: 1,
      candLine: 1,
      emitSha: true,
    });
    expect(out.res.result).toMatchObject({ gate: "G6", status: "pass" });
  });

  test("passes compare lane folding only-equivalents into score comparison and enforcing critical modules on candidate only", async () => {
    const baseSrc = "defmodule A do\n  def base_only(x), do: x\nend\n";
    const candSrc = "defmodule A do\n  def cand_only(x), do: x\nend\n";
    const candDisp: EngineReviewedDisposition = {
      engine: "stub-eq-cmp",
      version: "1.0.0",
      file: "lib/a.ex",
      fileSha256: createHash("sha256").update(candSrc).digest("hex"),
      line: 1,
      span: { startLine: 1, endLine: 1 },
      mutation: { mutator: "EqMutator", description: "eq line 1" },
      kind: "equivalent",
      approved: "2026-12-17",
      behaviour: "equivalent on candidate",
      domain: "elixir",
      argument: "verified equivalent on candidate",
      evidence: "fixture report",
      assumptions: [],
    };
    const out = await runOnlyEquivCompareFixture({
      baseSrc,
      candSrc,
      baseLine: 2,
      candLine: 1,
      criticalModules: [{ id: "crit-a", module: "lib/a.ex" }],
      dispositions: [candDisp],
    });
    expect(out.res.result).toMatchObject({ gate: "G6", status: "pass", score: 0 });
    expect(out.res.result.engines?.[0]).toMatchObject({ status: "pass", score: 0, denominator: 1 });
  });
});

describe("default adapter registration, mix.lock pin enforcement, and adapter error mapping", () => {
  const sampleRun = { id: "changed-lines", mode: "changed-lines" as const, files: ["lib/a.ex"], testPaths: ["test"] };

  test("wires default muex adapter into executeStageG6 and passes with score 100 when mix.lock matches lockTools pin", async () => {
    const dir = makeTempDir();
    setupPlainMixProject(dir, { "lib/a.ex": "defmodule A do end\n" });
    const fake = responderHost([
      [({ program, args }) => program === "mix" && args[0] === "test", { status: 0, stdout: "ok\n" }],
      [
        ({ program, args }) => program === "mix" && args[0] === "muex" && args.includes("--verbose"),
        { status: 0, stdout: "Found 0 equivalent mutant(s), reported without running\nTesting 1 mutation(s)\n" },
      ],
      [
        ({ program, args }) => program === "mix" && args[0] === "muex",
        ({ args }) => {
          writeFileSync(argValue(args, "--output") as string, makeSingleMutantReport("lib/a.ex", "killed"), "utf8");
          return { status: 0, stdout: "ok\n" };
        },
      ],
    ]);
    const okRes = await executeStageG6(makeStageCtx(dir, fake.host));
    expect(okRes.result).toMatchObject({
      gate: "G6",
      status: "pass",
      engine: MUEX_ENGINE_NAME,
      version: RECORDED_MUEX_VERSION,
      score: 100,
    });
  });

  test("refuses executeStageG6 with policy-refusal before running mix when mix.lock pin mismatches", async () => {
    const dir = makeTempDir();
    setupPlainMixProject(dir, { "lib/a.ex": "defmodule A do end\n" });
    const mismatchHost = responderHost([]);
    const mismatchRes = await executeStageG6(makeStageCtx(dir, mismatchHost.host, { lockTools: { muex: "0.14.0" } }));
    expect(mismatchRes.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(mismatchRes.result.reason).toContain("0.13.1 does not match pin 0.14.0");
    expect(mismatchHost.calls).toEqual([]);
  });

  test.each([
    { label: "runControl", method: "control" as const },
    { label: "runPreRunCount", method: "count" as const },
    { label: "runMeasured", method: "measured" as const },
  ])("$label returns missing-tool when mix binary is absent", async ({ method }) => {
    const dir = makeTempDir();
    setupPlainMixProject(dir, { "lib/a.ex": "defmodule A do end\n" });
    const adapter = createMuexAdapter();
    const missingHost = responderHost([[() => true, { throwNotFound: true }]]).host;
    const res =
      method === "control"
        ? await adapter.runControl({ cwd: dir, env: {}, host: missingHost, timeoutMs: 1000 })
        : method === "count"
          ? await adapter.runPreRunCount({
              cwd: dir,
              env: {},
              host: missingHost,
              run: sampleRun,
              argv: [],
              outputPath: join(dir, "out.json"),
              timeoutMs: 1000,
            })
          : await adapter.runMeasured({
              cwd: dir,
              env: {},
              host: missingHost,
              run: sampleRun,
              argv: [],
              outputPath: join(dir, "out.json"),
              timeoutMs: 1000,
            });
    expect(res).toMatchObject({ ok: false, kind: "missing-tool" });
  });

  test.each([
    { label: "runControl", method: "control" as const },
    { label: "runPreRunCount", method: "count" as const },
    { label: "runMeasured", method: "measured" as const },
  ])("$label returns deadline-exceeded when mix times out", async ({ method }) => {
    const dir = makeTempDir();
    setupPlainMixProject(dir, { "lib/a.ex": "defmodule A do end\n" });
    const adapter = createMuexAdapter();
    const timeoutHost = makeSpecialHost(dir, "timeout");
    const res =
      method === "control"
        ? await adapter.runControl({ cwd: dir, env: {}, host: timeoutHost, timeoutMs: 10 })
        : method === "count"
          ? await adapter.runPreRunCount({
              cwd: dir,
              env: {},
              host: timeoutHost,
              run: sampleRun,
              argv: [],
              outputPath: join(dir, "out.json"),
              timeoutMs: 10,
            })
          : await adapter.runMeasured({
              cwd: dir,
              env: {},
              host: timeoutHost,
              run: sampleRun,
              argv: [],
              outputPath: join(dir, "out.json"),
              timeoutMs: 10,
            });
    expect(res).toMatchObject({ ok: false, kind: "deadline-exceeded" });
  });

  test("runControl returns incomplete-report when mix stdout exceeds maxBytes buffer limit", async () => {
    const dir = makeTempDir();
    setupPlainMixProject(dir, { "lib/a.ex": "defmodule A do end\n" });
    const res = await createMuexAdapter().runControl({
      cwd: dir,
      env: {},
      host: makeSpecialHost(dir, "overflow"),
      timeoutMs: 5000,
    });
    expect(res).toMatchObject({ ok: false, kind: "incomplete-report" });
  });

  test("runControl returns failed-command preserving SIGTERM when mix test is signaled", async () => {
    const dir = makeTempDir();
    setupPlainMixProject(dir, { "lib/a.ex": "defmodule A do end\n" });
    const res = await createMuexAdapter().runControl({
      cwd: dir,
      env: {},
      host: makeSpecialHost(dir, "signal", "SIGTERM"),
      timeoutMs: 1000,
    });
    expect(res).toMatchObject({ ok: false, kind: "failed-command" });
    if (!res.ok) expect(res.reason).toContain("exit SIGTERM");
  });

  test("runPreRunCount returns stale-report when mix muex writes a report file during an empty selection", async () => {
    const dir = makeTempDir();
    setupPlainMixProject(dir, { "lib/a.ex": "defmodule A do end\n" });
    const unexpectedEmptyOut = join(dir, "unexpected-empty.json");
    const unexpectedEmptyHost = responderHost([
      [
        () => true,
        () => {
          writeFileSync(unexpectedEmptyOut, "{}", "utf8");
          return { status: 0, stdout: EMPTY_ZERO_MUTS_STDOUT };
        },
      ],
    ]).host;
    const res = await createMuexAdapter().runPreRunCount({
      cwd: dir,
      env: {},
      host: unexpectedEmptyHost,
      run: sampleRun,
      argv: [],
      outputPath: unexpectedEmptyOut,
      timeoutMs: 1000,
    });
    expect(res).toMatchObject({ ok: false, kind: "stale-report" });
  });

  test("runPreRunCount omits leftOut hint when an early-stopped count fails parsing", async () => {
    const dir = makeTempDir();
    setupPlainMixProject(dir, { "lib/a.ex": "defmodule A do end\n" });
    const earlyStopHost = responderHost([[() => true, { status: 1, stdout: "Testing 1 mutation(s)\n" }]]).host;
    const res = await createMuexAdapter().runPreRunCount({
      cwd: dir,
      env: { PATH: "/usr/bin", CALLER_SETTING: "made-up" },
      host: earlyStopHost,
      run: sampleRun,
      argv: [],
      outputPath: join(dir, "early-stop.json"),
      timeoutMs: 1000,
    });
    expect(res).toMatchObject({ ok: false, kind: "incomplete-report" });
    if (!res.ok) expect(res.reason).not.toContain("not passed on");
  });

  test.each([
    { label: "non-zero exit code 2", mode: "exit" as const, expectedExit: "exit 2" },
    { label: "SIGKILL termination", mode: "signal" as const, expectedExit: "exit SIGKILL" },
  ])("runMeasured returns failed-command preserving exit detail on $label", async ({ mode, expectedExit }) => {
    const dir = makeTempDir();
    setupPlainMixProject(dir, { "lib/a.ex": "defmodule A do end\n" });
    const host =
      mode === "exit"
        ? responderHost([[() => true, { status: 2, stderr: "unexpected crash" }]]).host
        : makeSpecialHost(dir, "signal", "SIGKILL");
    const res = await createMuexAdapter().runMeasured({
      cwd: dir,
      env: {},
      host,
      run: sampleRun,
      argv: [],
      outputPath: join(dir, "out.json"),
      timeoutMs: 1000,
    });
    expect(res).toMatchObject({ ok: false, kind: "failed-command" });
    if (!res.ok) expect(res.reason).toContain(expectedExit);
  });

  test("parseReport returns incomplete-report naming unreadable path when report file is absent", () => {
    const dir = makeTempDir();
    const res = createMuexAdapter().parseReport({
      outputPath: join(dir, "absent.json"),
      cwd: dir,
      run: sampleRun,
      mode: "measured",
    });
    expect(res).toMatchObject({ ok: false, kind: "incomplete-report" });
    if (!res.ok) expect(res.reason).toContain("cannot read muex report");
  });
});
