import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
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
import { sha256Hex } from "../src/core/hash.ts";
import type {
  EngineMutantRecord,
  EnginePreRunCountResult,
  EngineRunSpec,
  MutationEngineAdapter,
} from "../src/gates/mutationEngine.ts";
import {
  detectRepositoryLanguages,
  executeMutationEngineSeam,
  type MutationEngineSeamContext,
} from "../src/gates/mutationEngineRunner.ts";
import type { GateStatusDeclaration } from "../src/gates/qualityPolicy.ts";
import { computeSourceDigest, type QualityProfileRecord } from "../src/gates/qualityRecord.ts";
import { executeStageG6, type StageMutationContext } from "../src/gates/stageMutation.ts";

vi.setConfig({ testTimeout: 4_540_000, hookTimeout: 4_540_000 });

const SHA_BASE = "1".repeat(40);
const SHA_EVAL = "2".repeat(40);
const SHA_HASH = "a".repeat(64);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "superman-runner-"));
  tempDirs.push(dir);
  return dir;
}

function writeText(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function makeMutant(
  id: string,
  file: string,
  rawOutcome: string,
  extra?: Partial<EngineMutantRecord>,
): EngineMutantRecord {
  return {
    id,
    file,
    line: 1,
    span: { startLine: 1, endLine: 1 },
    rawOutcome,
    mutation: { op: id },
    ...extra,
  };
}

function makeProfile(params: {
  profile: "product" | "broad";
  engine: string;
  file: string;
  content: string;
  killed: number;
  survived: number;
  scoreOverride?: number;
  decision?: string;
}): QualityProfileRecord {
  const digest = sha256Hex(params.content);
  const files = { [params.file]: digest };
  const total = params.killed + params.survived;
  return {
    profile: params.profile,
    engine: params.engine,
    scope: params.file,
    lane: params.profile === "broad" ? "broad" : "corpus",
    qualityInputsHash: SHA_HASH,
    sourceDigest: computeSourceDigest(files),
    files,
    mutationScore: params.scoreOverride ?? (params.killed / total) * 100,
    counts: {
      Killed: params.killed,
      Survived: params.survived,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      totalMutants: total,
    },
    receiptRef: {
      receiptDigest: SHA_HASH,
      verdict: "pass",
      inputIntegrityStatus: "pass",
      gateStatus: "pass",
      reportPresent: true,
    },
    dispositions: [],
    evaluatedSha: SHA_BASE,
    ...(params.decision ? { decision: params.decision } : {}),
  };
}

function makeAdapter(options: {
  name?: string;
  language?: "elixir" | "rust";
  canonicalLeg?: MutationEngineAdapter["canonicalLeg"];
  measureNewSource?: boolean;
  readPin?: MutationEngineAdapter["readPin"];
  onControl?: (ctx: { timeoutMs: number }) => { ok: true } | { ok: false; kind: "failed-command"; reason: string };
  planRuns?: MutationEngineAdapter["planRuns"];
  onBuildFlags?: (ctx: { mode: "count" | "measure"; lane: string }) => void;
  onCount?: (ctx: {
    run: EngineRunSpec;
    outputPath: string;
    argv: readonly string[];
    timeoutMs: number;
  }) => EnginePreRunCountResult;
  onMeasure?: (ctx: {
    run: EngineRunSpec;
    outputPath: string;
    timeoutMs: number;
  }) => { ok: true } | { ok: false; kind: "failed-command" | "deadline-exceeded"; reason: string };
  onParse?: MutationEngineAdapter["parseReport"];
}): MutationEngineAdapter {
  const name = options.name ?? "eng-a";
  return {
    name,
    languages: [options.language ?? "elixir"],
    canonicalLeg: options.canonicalLeg ?? "linux-arm64",
    selectionRule: `${name}-rule`,
    builtInOmissions: [],
    optionsAllowlist: [{ flag: "--jobs", kind: "value" }],
    outcomeTable: {
      caught: "killed",
      missed: "survived",
      timed_out: "timeout",
      equiv: "equivalent",
      unviable: "compiler-rejected",
      broken: "invalid",
    },
    ...(options.measureNewSource !== undefined ? { measureNewSource: options.measureNewSource } : {}),
    readPin: options.readPin ?? (({ lockTools }: { lockTools: Readonly<Record<string, string>> }) => lockTools[name]),
    readInstalledVersion: async () => ({ ok: true, version: "1.0.0" }),
    runControl: async ({ timeoutMs }: { timeoutMs: number }) =>
      options.onControl ? options.onControl({ timeoutMs }) : { ok: true },
    ...(options.planRuns ? { planRuns: options.planRuns } : {}),
    buildRequiredFlags: ({
      mode,
      run,
      outputPath,
      lane,
    }: {
      mode: "count" | "measure";
      run: EngineRunSpec;
      outputPath: string;
      lane: string;
    }) => {
      options.onBuildFlags?.({ mode, lane });
      return ["--mode", mode, "--run", run.id, "--out", outputPath];
    },
    runPreRunCount: async ({
      run,
      outputPath,
      argv,
      timeoutMs,
    }: {
      run: EngineRunSpec;
      outputPath: string;
      argv: readonly string[];
      timeoutMs: number;
    }) => {
      if (options.onCount) return options.onCount({ run, outputPath, argv, timeoutMs });
      return { ok: true, mode: "measured", expectedCount: 1, testableCount: 1, equivalentCount: 0, budgetCount: 1 };
    },
    runMeasured: async ({
      run,
      outputPath,
      timeoutMs,
    }: {
      run: EngineRunSpec;
      outputPath: string;
      timeoutMs: number;
    }) => {
      if (options.onMeasure) return options.onMeasure({ run, outputPath, timeoutMs });
      writeFileSync(
        outputPath,
        JSON.stringify({
          partial: false,
          controlPassed: true,
          mutants: [makeMutant("m1", run.files[0] as string, "caught")],
        }),
        "utf8",
      );
      return { ok: true };
    },
    parseReport:
      options.onParse ??
      (({ outputPath }: { outputPath: string }) => {
        const parsed = JSON.parse(readFileSync(outputPath, "utf8")) as {
          partial: boolean;
          controlPassed: boolean;
          stale?: boolean;
          evaluatedSha?: string;
          mutants: EngineMutantRecord[];
        };
        return { ok: true, ...parsed };
      }),
  };
}

function makeCtx(dir: string, overrides: Partial<MutationEngineSeamContext> = {}): MutationEngineSeamContext {
  return {
    root: dir,
    scanRoot: dir,
    stage: "ci",
    leg: "linux-arm64",
    branch: "ticket/sample-01",
    baseSha: SHA_BASE,
    evaluatedSha: SHA_EVAL,
    lane: "normal",
    mutationEngines: [
      {
        language: "elixir",
        tool: "eng-a",
        scope: ["lib/**/*.ex"],
        options: [],
        normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
      },
    ],
    adapters: [makeAdapter({})],
    baseFiles: ["mix.exs", "lib/a.ex"],
    candidateFiles: ["mix.exs", "lib/a.ex"],
    changedFiles: ["lib/a.ex"],
    lockTools: { "eng-a": "1.0.0" },
    policyTools: {},
    gateDeclarations: [{ gate: "G6", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "declared gate n/a" }],
    dispositions: [],
    readGitBlob: async () => undefined,
    env: {},
    now: () => new Date("2026-12-16T00:00:00Z"),
    ...overrides,
  };
}

function setupElixir(dir: string): void {
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
}

describe("language detection and empty selection", () => {
  test("detectRepositoryLanguages includes explicit detectedLanguages and returns sorted list", async () => {
    const dir = makeTempDir();
    const langs = await detectRepositoryLanguages({
      scanRoot: dir,
      baseFiles: [],
      candidateFiles: [],
      readGitBlob: async () => undefined,
      env: {},
      detectedLanguages: ["rust", "elixir"],
    });
    expect(langs).toEqual(["elixir", "rust"]);
  });

  test("empty selection honors matching engine-scoped n/a declaration over decoys", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const adapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "empty",
        expectedCount: 0,
        testableCount: 0,
        equivalentCount: 0,
        budgetCount: 0,
        reason: "zero",
      }),
    });
    const decoys = [
      { gate: "G5", engine: "eng-a", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "wrong gate" },
      { gate: "G6", engine: "other", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "wrong engine" },
      { gate: "G6", engine: "eng-a", stage: "nightly", leg: "linux-arm64", status: "n/a", reason: "wrong stage" },
      { gate: "G6", engine: "eng-a", stage: "ci", leg: "linux-x64", status: "n/a", reason: "wrong leg" },
      { gate: "G6", engine: "eng-a", stage: "ci", leg: "linux-arm64", status: "unarmed", reason: "wrong status" },
      { gate: "G6", engine: "eng-a", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "engine specific n/a" },
    ] as unknown as GateStatusDeclaration[];
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter], gateDeclarations: decoys }));
    expect(res.result).toMatchObject({ gate: "G6", status: "n/a", reason: "engine specific n/a" });
    expect(Object.hasOwn(res.result, "notMeasured")).toBe(false);
    expect(Object.hasOwn(res.result, "omissions")).toBe(false);
    expect(Object.hasOwn(res.result, "rawCounts")).toBe(false);
  });

  test.each([
    {
      label: "empty engine-scoped n/a reason",
      decls: [{ gate: "G6", engine: "eng-a", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "  " }],
      expected: "non-empty reason",
    },
    {
      label: "empty gate-level n/a reason",
      decls: [{ gate: "G6", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "  " }],
      expected: "non-empty reason",
    },
    {
      label: "undeclared empty selection",
      decls: [],
      expected: "no mutants generated here",
    },
  ])("empty selection refuses $label", async ({ decls, expected }) => {
    const dir = makeTempDir();
    setupElixir(dir);
    const adapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "empty",
        expectedCount: 0,
        testableCount: 0,
        equivalentCount: 0,
        budgetCount: 0,
        reason: "no mutants generated here",
      }),
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, { adapters: [adapter], gateDeclarations: decls as GateStatusDeclaration[] }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain(expected);
  });

  test("empty selection without measured mutants omits rawCounts key from result", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        baseFiles: ["mix.exs"],
        candidateFiles: ["mix.exs"],
        changedFiles: [],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "n/a" });
    expect(Object.hasOwn(res.result, "rawCounts")).toBe(false);
  });

  test("empty selection made only of compiler-rejected mutants retains rawCounts on result", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const adapter = makeAdapter({
      onMeasure: ({ outputPath }) => {
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            mutants: [makeMutant("m1", "lib/a.ex", "unviable")],
          }),
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
    expect(res.result).toMatchObject({ gate: "G6", status: "n/a", rawCounts: { unviable: 1 } });
  });

  test("slow lane over-budget PR selection with only compiler-rejected mutants fails as policy-refusal when undeclared", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const adapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "measured",
        expectedCount: 1,
        testableCount: 1,
        equivalentCount: 0,
        budgetCount: 5,
      }),
      onMeasure: ({ outputPath }) => {
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            mutants: [makeMutant("m1", "lib/a.ex", "unviable")],
          }),
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "slow",
        gateDeclarations: [],
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 2, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        adapters: [adapter],
      }),
    );
    expect(res.result).toMatchObject({
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      rawCounts: { unviable: 1 },
    });
  });

  test("slow lane over-budget PR selection with only compiler-rejected mutants reports declared n/a reason", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const adapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "measured",
        expectedCount: 1,
        testableCount: 1,
        equivalentCount: 0,
        budgetCount: 5,
      }),
      onMeasure: ({ outputPath }) => {
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            mutants: [makeMutant("m1", "lib/a.ex", "unviable")],
          }),
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "slow",
        gateDeclarations: [
          { gate: "G6", engine: "eng-a", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "declared empty" },
        ],
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 2, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        adapters: [adapter],
      }),
    );
    expect(res.result).toMatchObject({
      gate: "G6",
      status: "n/a",
      reason: "declared empty",
      rawCounts: { unviable: 1 },
    });
  });

  test("normal lane with zero in-scope files fails as policy-refusal when G6 n/a is undeclared", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        baseFiles: ["mix.exs"],
        candidateFiles: ["mix.exs"],
        changedFiles: [],
        gateDeclarations: [],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  });
});

describe("report freshness and path containment", () => {
  test("measured report verification rejects report escaping owned directory via symlinked parent", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const outside = makeTempDir();
    const adapter = makeAdapter({
      onMeasure: ({ outputPath }) => {
        const parent = dirname(outputPath);
        rmSync(parent, { recursive: true, force: true });
        symlinkSync(outside, parent);
        writeFileSync(
          join(outside, "report.json"),
          JSON.stringify({ partial: false, controlPassed: true, mutants: [makeMutant("m1", "lib/a.ex", "caught")] }),
          "utf8",
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "stale-report" });
    expect(res.result.reason).toContain("escapes");
  });

  test("report timestamp equal to sentinel timestamp is accepted as fresh", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    let capturedOwnedRoot = "";
    const adapter = makeAdapter({
      onMeasure: ({ outputPath }) => {
        capturedOwnedRoot = dirname(dirname(outputPath));
        const sentinelSec = lstatSync(join(capturedOwnedRoot, ".sentinel")).mtimeMs / 1000;
        writeFileSync(
          outputPath,
          JSON.stringify({ partial: false, controlPassed: true, mutants: [makeMutant("m1", "lib/a.ex", "caught")] }),
          "utf8",
        );
        utimesSync(outputPath, sentinelSec, sentinelSec);
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
    expect(Object.hasOwn(res.result, "notMeasured")).toBe(false);
    expect(Object.hasOwn(res.result, "omissions")).toBe(false);
    expect(existsSync(capturedOwnedRoot)).toBe(false);
  });

  test("report timestamp within 1s clock-skew tolerance behind sentinel is accepted as fresh", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    let capturedOwnedRoot = "";
    const adapter = makeAdapter({
      onMeasure: ({ outputPath }) => {
        capturedOwnedRoot = dirname(dirname(outputPath));
        const sentinelSec = Math.floor(lstatSync(join(capturedOwnedRoot, ".sentinel")).mtimeMs / 1000);
        writeFileSync(
          outputPath,
          JSON.stringify({ partial: false, controlPassed: true, mutants: [makeMutant("m1", "lib/a.ex", "caught")] }),
          "utf8",
        );
        utimesSync(outputPath, sentinelSec - 1, sentinelSec - 1);
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
    expect(Object.hasOwn(res.result, "notMeasured")).toBe(false);
    expect(Object.hasOwn(res.result, "omissions")).toBe(false);
    expect(existsSync(capturedOwnedRoot)).toBe(false);
  });

  test("report timestamp older than 1s clock-skew tolerance behind sentinel is rejected as stale-report", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    let capturedOwnedRoot = "";
    const adapter = makeAdapter({
      onMeasure: ({ outputPath }) => {
        capturedOwnedRoot = dirname(dirname(outputPath));
        const sentinelSec = Math.floor(lstatSync(join(capturedOwnedRoot, ".sentinel")).mtimeMs / 1000);
        writeFileSync(
          outputPath,
          JSON.stringify({ partial: false, controlPassed: true, mutants: [makeMutant("m1", "lib/a.ex", "caught")] }),
          "utf8",
        );
        utimesSync(outputPath, sentinelSec - 2, sentinelSec - 2);
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "stale-report" });
    expect(res.result.reason).toContain("stale mutation report");
    expect(existsSync(capturedOwnedRoot)).toBe(false);
  });
});

describe("ratchet loading, initialization, and tightening", () => {
  test("candidate ratchet loads from git blob even when candidateFiles omits superman.ratchet.json", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const candText = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: "defmodule A do end\n",
          killed: 1,
          survived: 0,
        }),
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        branch: "ticket/sample-01",
        readGitBlob: async (sha: string, path: string) =>
          sha === SHA_EVAL && path === "superman.ratchet.json" ? candText : undefined,
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain("spec-kind branch");
  });

  test("candidate ratchet falls back to disk when tracked in candidateFiles", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const candText = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: "defmodule A do end\n",
          killed: 1,
          survived: 0,
        }),
      },
    });
    writeText(dir, "superman.ratchet.json", candText);
    const tracked = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        candidateFiles: ["mix.exs", "lib/a.ex", "superman.ratchet.json"],
      }),
    );
    expect(tracked.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  });

  test("candidate ratchet ignores untracked superman.ratchet.json on disk", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const candText = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: "defmodule A do end\n",
          killed: 1,
          survived: 0,
        }),
      },
    });
    writeText(dir, "superman.ratchet.json", candText);
    const untracked = await executeMutationEngineSeam(makeCtx(dir, { lane: "corpus" }));
    expect(untracked.result).toMatchObject({ gate: "G6", status: "pass" });
  });

  test.each([
    { label: "malformed base ratchet", baseBlob: "{bad", candBlob: undefined, expected: "invalid base" },
    { label: "malformed candidate ratchet", baseBlob: undefined, candBlob: "{bad", expected: "invalid candidate" },
  ])("ratchet loader refuses $label", async ({ baseBlob, candBlob, expected }) => {
    const dir = makeTempDir();
    setupElixir(dir);
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        readGitBlob: async (sha: string, path: string) => {
          if (path !== "superman.ratchet.json") return undefined;
          return sha === SHA_BASE ? baseBlob : candBlob;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal", leg: "linux-arm64" });
    expect(res.result.reason).toContain(expected);
  });

  test("ratchet loader ignores legacy unversioned base and candidate records", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const legacy = JSON.stringify({ jscpdPct: 0, mutationScore: 99, qualityInputsHash: SHA_HASH });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        readGitBlob: async (_sha: string, path: string) => (path === "superman.ratchet.json" ? legacy : undefined),
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
  });

  test("broad lane enforces broad engine ratchet profile", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const baseText = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "broad:eng-a": makeProfile({
          profile: "broad",
          engine: "eng-a",
          file: "lib/a.ex",
          content: "defmodule A do end\n",
          killed: 4,
          survived: 1,
        }),
      },
    });
    const adapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "measured",
        expectedCount: 2,
        testableCount: 2,
        equivalentCount: 0,
        budgetCount: 2,
      }),
      onMeasure: ({ outputPath }) => {
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            mutants: [makeMutant("m1", "lib/a.ex", "caught"), makeMutant("m2", "lib/a.ex", "missed")],
          }),
          "utf8",
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "broad",
        adapters: [adapter],
        readGitBlob: async (_sha: string, path: string) => {
          if (path === "superman.ratchet.json") return baseText;
          if (path === "lib/a.ex") return "defmodule A do end\n";
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal", score: 50 });
    expect(res.result.reason).toContain("broad:eng-a");
  });

  test("pull-request normal lane ignores whole-corpus product floor when changed lines are dispositioned equivalents", async () => {
    const dir = makeTempDir();
    const src = "defmodule A do end\n";
    setupElixir(dir);
    const fileSha = createHash("sha256").update(src).digest("hex");
    const baseText = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 5,
          survived: 0,
        }),
      },
    });
    const adapter = makeAdapter({
      onMeasure: ({ outputPath }) => {
        writeFileSync(
          outputPath,
          JSON.stringify({ partial: false, controlPassed: true, mutants: [makeMutant("eq", "lib/a.ex", "equiv")] }),
          "utf8",
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        adapters: [adapter],
        dispositions: [
          {
            engine: "eng-a",
            version: "1.0.0",
            file: "lib/a.ex",
            fileSha256: fileSha,
            line: 1,
            span: { startLine: 1, endLine: 1 },
            mutation: { op: "eq" },
            kind: "equivalent",
            approved: "2026-12-16",
            behaviour: "id",
            domain: "int",
            argument: "equiv",
            evidence: "proof",
            assumptions: [],
          },
        ],
        readGitBlob: async (_sha: string, path: string) => {
          if (path === "superman.ratchet.json") return baseText;
          if (path === "lib/a.ex") return src;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 0 });
  });

  function runRatchetInitFixture(params: {
    branch: string;
    rootDec?: string;
    profDec?: string;
    killed: number;
    survived: number;
  }) {
    const dir = makeTempDir();
    setupElixir(dir);
    const candText = JSON.stringify({
      version: 1,
      ...(params.rootDec ? { decision: params.rootDec } : {}),
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: "defmodule A do end\n",
          killed: params.killed,
          survived: params.survived,
          ...(params.profDec ? { decision: params.profDec } : {}),
        }),
      },
    });
    return executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        branch: params.branch,
        readGitBlob: async (sha: string, path: string) =>
          sha === SHA_EVAL && path === "superman.ratchet.json" ? candText : undefined,
      }),
    );
  }

  test.each([
    { label: "root decision within 0.01 diff", rootDec: "gate1.md#1", profDec: undefined, killed: 9999, survived: 1 },
    { label: "profile decision exact match", rootDec: undefined, profDec: "gate1.md#2", killed: 1, survived: 0 },
  ])("ratchet profile initialization passes with $label", async ({ rootDec, profDec, killed, survived }) => {
    const res = await runRatchetInitFixture({ branch: "spec/init-eng", rootDec, profDec, killed, survived });
    expect(res.result.status).toBe("pass");
  });

  test.each([
    { label: "spec branch missing decision", rootDec: undefined, profDec: undefined, killed: 1, survived: 0 },
    { label: "score drift over 0.01", rootDec: "gate1.md#1", profDec: undefined, killed: 4999, survived: 1 },
  ])("ratchet profile initialization refuses $label", async ({ rootDec, profDec, killed, survived }) => {
    const res = await runRatchetInitFixture({ branch: "spec/init-eng", rootDec, profDec, killed, survived });
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  });

  function runRatchetTightenFixture(params: {
    candKilled: number;
    candSurvived: number;
    measuredKilled: number;
    measuredMissed: number;
  }) {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const baseText = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candText = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: params.candKilled,
          survived: params.candSurvived,
        }),
      },
    });
    const total = params.measuredKilled + params.measuredMissed;
    const adapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "measured",
        expectedCount: total,
        testableCount: total,
        equivalentCount: 0,
        budgetCount: total,
      }),
      onMeasure: ({ outputPath }) => {
        const mutants = [
          ...Array.from({ length: params.measuredKilled }, (_, i) => makeMutant(`k${i}`, "lib/a.ex", "caught")),
          ...Array.from({ length: params.measuredMissed }, (_, i) => makeMutant(`m${i}`, "lib/a.ex", "missed")),
        ];
        writeFileSync(outputPath, JSON.stringify({ partial: false, controlPassed: true, mutants }), "utf8");
        return { ok: true };
      },
    });
    return executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return src;
          if (path !== "superman.ratchet.json") return undefined;
          return sha === SHA_BASE ? baseText : candText;
        },
      }),
    );
  }

  test.each([
    { label: "exact base floor match", candKilled: 4, candSurvived: 1, measuredKilled: 4, measuredMissed: 1 },
    { label: "tightened candidate floor match", candKilled: 9, candSurvived: 1, measuredKilled: 18, measuredMissed: 2 },
  ])("ratchet tightening passes on $label", async ({ candKilled, candSurvived, measuredKilled, measuredMissed }) => {
    const res = await runRatchetTightenFixture({ candKilled, candSurvived, measuredKilled, measuredMissed });
    expect(res.result.status).toBe("pass");
  });

  test("ratchet tightening refuses measured score below tightened candidate floor", async () => {
    const res = await runRatchetTightenFixture({
      candKilled: 9,
      candSurvived: 1,
      measuredKilled: 17,
      measuredMissed: 3,
    });
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  });

  test("ratchet initialization accepts exact tolerance boundary difference", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const candText = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: "defmodule A do end\n",
          killed: 1,
          survived: 9999,
        }),
      },
    });
    const adapter = makeAdapter({
      onMeasure: ({ outputPath }) => {
        writeFileSync(
          outputPath,
          JSON.stringify({ partial: false, controlPassed: true, mutants: [makeMutant("m1", "lib/a.ex", "missed")] }),
          "utf8",
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        branch: "spec/init-boundary",
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) =>
          sha === SHA_EVAL && path === "superman.ratchet.json" ? candText : undefined,
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 0 });
  });

  test("ratchet check refuses deleting recorded engine profile when candidate ratchet is absent", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const baseText = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 1,
          survived: 0,
        }),
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        readGitBlob: async (sha: string, path: string) => {
          if (sha === SHA_BASE && path === "lib/a.ex") return src;
          return sha === SHA_BASE && path === "superman.ratchet.json" ? baseText : undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain("cannot be deleted");
  });
});

describe("evidence integrity, outcomes, and deadlines", () => {
  test("corpus lane with zero in-scope files skips control and reports declared empty selection n/a", async () => {
    const dir = makeTempDir();
    writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
    const adapter = makeAdapter({
      onControl: () => ({ ok: false, kind: "failed-command", reason: "must not run control" }),
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        adapters: [adapter],
        baseFiles: ["mix.exs"],
        candidateFiles: ["mix.exs"],
        changedFiles: [],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "n/a" });
  });

  test("normal lane with only a new file runs new-files selection", async () => {
    const dir = makeTempDir();
    writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
    writeText(dir, "lib/added.ex", "defmodule Added do end\n");
    const seenRunIds: string[] = [];
    const adapter = makeAdapter({
      onCount: ({ run }) => {
        seenRunIds.push(run.id);
        return { ok: true, mode: "measured", expectedCount: 1, testableCount: 1, equivalentCount: 0, budgetCount: 1 };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        adapters: [adapter],
        baseFiles: ["mix.exs"],
        candidateFiles: ["mix.exs", "lib/added.ex"],
        changedFiles: ["lib/added.ex"],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
    expect(seenRunIds).toEqual(["new-files"]);
  });

  test.each([
    {
      label: "parseReport error",
      expectedKind: "incomplete-report",
      report: undefined,
      parseErr: { ok: false as const, kind: "incomplete-report" as const, reason: "bad json" },
    },
    {
      label: "stale flag",
      expectedKind: "stale-report",
      report: { partial: false, controlPassed: true, stale: true, mutants: [makeMutant("e1", "lib/a.ex", "equiv")] },
    },
    {
      label: "evaluatedSha mismatch",
      expectedKind: "stale-report",
      report: {
        partial: false,
        controlPassed: true,
        evaluatedSha: SHA_BASE,
        mutants: [makeMutant("e1", "lib/a.ex", "equiv")],
      },
    },
    {
      label: "partial flag",
      expectedKind: "incomplete-report",
      report: { partial: true, controlPassed: true, mutants: [makeMutant("e1", "lib/a.ex", "equiv")] },
    },
    {
      label: "count mismatch",
      expectedKind: "incomplete-report",
      report: { partial: false, controlPassed: true, mutants: [] },
    },
    {
      label: "non-equivalent outcome",
      expectedKind: "incomplete-report",
      report: { partial: false, controlPassed: true, mutants: [makeMutant("e1", "lib/a.ex", "caught")] },
    },
  ])("only-equivalents verification rejects $label", async ({ expectedKind, report, parseErr }) => {
    const dir = makeTempDir();
    setupElixir(dir);
    const adapter = makeAdapter({
      onCount: ({ outputPath }) => {
        writeFileSync(outputPath, JSON.stringify(report ?? {}), "utf8");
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
      ...(parseErr ? { onParse: () => parseErr } : {}),
    });
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: expectedKind });
    if (parseErr) expect(res.result.reason).toBe(parseErr.reason);
  });

  test("only-equivalents verification accepts report with matching evaluatedSha", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const adapter = makeAdapter({
      onCount: ({ outputPath }) => {
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            evaluatedSha: SHA_EVAL,
            mutants: [makeMutant("e1", "lib/a.ex", "equiv")],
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
    });
    const res = await executeMutationEngineSeam(makeCtx(dir, { lane: "corpus", adapters: [adapter] }));
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 0 });
  });

  test("engine seam fails when pre-run count returns failed-command", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const adapter = makeAdapter({
      onCount: () => ({ ok: false, kind: "failed-command", reason: "count failed" }),
    });
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command", reason: "count failed" });
  });

  test("engine seam fails when measured run returns failed-command", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const adapter = makeAdapter({
      onMeasure: () => ({ ok: false, kind: "failed-command", reason: "measure crashed" }),
    });
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command", reason: "measure crashed" });
  });

  test.each([
    {
      label: "parseReport failure",
      expectedKind: "incomplete-report",
      report: undefined,
      parseErr: { ok: false as const, kind: "incomplete-report" as const, reason: "corrupt" },
    },
    {
      label: "stale measured report",
      expectedKind: "stale-report",
      report: { partial: false, controlPassed: true, stale: true, mutants: [makeMutant("m1", "lib/a.ex", "caught")] },
    },
    {
      label: "mismatched evaluatedSha",
      expectedKind: "stale-report",
      report: {
        partial: false,
        controlPassed: true,
        evaluatedSha: SHA_BASE,
        mutants: [makeMutant("m1", "lib/a.ex", "caught")],
      },
    },
  ])("measured report verification rejects $label", async ({ expectedKind, report, parseErr }) => {
    const dir = makeTempDir();
    setupElixir(dir);
    const adapter = makeAdapter({
      onMeasure: ({ outputPath }) => {
        writeFileSync(outputPath, JSON.stringify(report ?? {}), "utf8");
        return { ok: true };
      },
      ...(parseErr ? { onParse: () => parseErr } : {}),
    });
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: expectedKind });
    if (parseErr) expect(res.result.reason).toBe(parseErr.reason);
  });

  test("measured report verification accepts matching evaluatedSha", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const adapter = makeAdapter({
      onMeasure: ({ outputPath }) => {
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            evaluatedSha: SHA_EVAL,
            mutants: [makeMutant("m1", "lib/a.ex", "caught")],
          }),
          "utf8",
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
  });

  test("multi-run timeout deducts elapsed time across runs and halts before next run at zero remaining", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    writeText(dir, "lib/b.ex", "defmodule B do end\n");
    const observedTimeouts: number[] = [];
    let nowMs = 1000;
    const adapter = makeAdapter({
      planRuns: () => [
        { id: "r1", mode: "changed-lines", files: ["lib/a.ex"] },
        { id: "r2", mode: "new-files", files: ["lib/b.ex"] },
      ],
      onMeasure: ({ run, outputPath, timeoutMs }) => {
        observedTimeouts.push(timeoutMs);
        nowMs += 30_000;
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            mutants: [makeMutant("m1", run.files[0] as string, "caught")],
          }),
          "utf8",
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        adapters: [adapter],
        now: () => new Date(nowMs),
      }),
    );
    expect(observedTimeouts).toEqual([30_000]);
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "deadline-exceeded" });
  });

  test("multi-run timeout passes reduced remaining budget to second run when time remains", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    writeText(dir, "lib/b.ex", "defmodule B do end\n");
    const observedTimeouts: number[] = [];
    let nowMs = 1000;
    const adapter = makeAdapter({
      planRuns: () => [
        { id: "r1", mode: "changed-lines", files: ["lib/a.ex"] },
        { id: "r2", mode: "new-files", files: ["lib/b.ex"] },
      ],
      onMeasure: ({ run, outputPath, timeoutMs }) => {
        observedTimeouts.push(timeoutMs);
        nowMs += 10_000;
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            mutants: [makeMutant("m1", run.files[0] as string, "caught")],
          }),
          "utf8",
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        adapters: [adapter],
        now: () => new Date(nowMs),
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
    expect(observedTimeouts).toEqual([30_000, 20_000]);
  });

  test("empty selection preserves notMeasured files and omissions when populated", async () => {
    const dir = makeTempDir();
    writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
    writeText(dir, "lib/added.ex", "defmodule Added do end\n");
    const adapter: MutationEngineAdapter = {
      ...makeAdapter({ measureNewSource: false }),
      builtInOmissions: ["builtin-omit"],
    };
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        adapters: [adapter],
        baseFiles: ["mix.exs"],
        candidateFiles: ["mix.exs", "lib/added.ex"],
        changedFiles: ["lib/added.ex"],
      }),
    );
    expect(res.result).toMatchObject({
      gate: "G6",
      status: "n/a",
      notMeasured: ["lib/added.ex"],
      omissions: ["builtin-omit"],
    });
  });

  test("reaching exact hardSeconds boundary fails normal run with hardSeconds deadline reason", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    let nowMs = 0;
    const adapter = makeAdapter({
      onMeasure: ({ outputPath }) => {
        nowMs = 30_000;
        writeFileSync(
          outputPath,
          JSON.stringify({ partial: false, controlPassed: true, mutants: [makeMutant("m1", "lib/a.ex", "caught")] }),
          "utf8",
        );
        return { ok: true };
      },
    });
    const normalExact = await executeMutationEngineSeam(
      makeCtx(dir, { adapters: [adapter], now: () => new Date(nowMs) }),
    );
    expect(normalExact.result).toMatchObject({ gate: "G6", status: "fail", kind: "deadline-exceeded" });
    expect(normalExact.result.reason).toContain("hardSeconds deadline (30s)");
  });

  test("reaching slow lane cap fails slow run with slow lane deadline reason", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    let nowMs = 0;
    const slowAdapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "measured",
        expectedCount: 25,
        testableCount: 25,
        equivalentCount: 0,
        budgetCount: 25,
      }),
      onMeasure: ({ outputPath }) => {
        nowMs = 3_000_000;
        const mutants = Array.from({ length: 25 }, (_, i) => makeMutant(`m${i}`, "lib/a.ex", "caught"));
        writeFileSync(outputPath, JSON.stringify({ partial: false, controlPassed: true, mutants }), "utf8");
        return { ok: true };
      },
    });
    const slowExact = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "slow",
        mutationEngine: "eng-a",
        adapters: [slowAdapter],
        now: () => new Date(nowMs),
      }),
    );
    expect(slowExact.result).toMatchObject({ gate: "G6", status: "fail", kind: "deadline-exceeded" });
    expect(slowExact.result.reason).toContain("slow lane deadline");
  });

  function runManySurvivorsFixture(withCritical: boolean) {
    const dir = makeTempDir();
    setupElixir(dir);
    const adapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "measured",
        expectedCount: 25,
        testableCount: 25,
        equivalentCount: 0,
        budgetCount: 25,
      }),
      onMeasure: ({ outputPath }) => {
        const mutants = Array.from({ length: 25 }, (_, i) =>
          makeMutant(
            `m${i}`,
            "lib/a.ex",
            "missed",
            withCritical && i === 0 ? { critical: "critical-path" } : undefined,
          ),
        );
        writeFileSync(outputPath, JSON.stringify({ partial: false, controlPassed: true, mutants }), "utf8");
        return { ok: true };
      },
    });
    return executeMutationEngineSeam(
      makeCtx(dir, {
        adapters: [adapter],
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 30, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
      }),
    );
  }

  test("blocking mutants classify critical-survivor when any mutant is marked critical", async () => {
    const res = await runManySurvivorsFixture(true);
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "critical-survivor" });
  });

  test("blocking mutants cap reported survivors list at 20 entries", async () => {
    const res = await runManySurvivorsFixture(false);
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
    expect(res.result.survivors).toHaveLength(20);
  });

  test("unresolved sibling only-equivalents run blocks before over-budget routing and prevents deferred verdict", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    writeText(dir, "lib/b.ex", "defmodule B do end\n");
    const adapter = makeAdapter({
      planRuns: () => [
        { id: "r1", mode: "changed-lines", files: ["lib/a.ex"] },
        { id: "r2", mode: "new-files", files: ["lib/b.ex"] },
      ],
      onCount: ({ run, outputPath }) => {
        if (run.id === "r1") {
          writeFileSync(
            outputPath,
            JSON.stringify({ partial: false, controlPassed: true, mutants: [makeMutant("eq1", "lib/a.ex", "equiv")] }),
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
        }
        return {
          ok: true,
          mode: "measured",
          expectedCount: 50,
          testableCount: 50,
          equivalentCount: 0,
          budgetCount: 50,
        };
      },
    });
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
    expect(res.result.reason).toContain("only-equivalent");
  });

  test("report path occupied by a directory inside owned dir fails as stale-report", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const adapter = makeAdapter({
      onMeasure: ({ outputPath }) => {
        mkdirSync(outputPath);
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "stale-report" });
  });

  test.each([
    { label: "zero expectedCount", expectedCount: 0, testableCount: 1, budgetCount: 1 },
    { label: "fractional expectedCount", expectedCount: 1.5, testableCount: 1, budgetCount: 1 },
    { label: "zero testableCount", expectedCount: 1, testableCount: 0, budgetCount: 1 },
    { label: "fractional testableCount", expectedCount: 1, testableCount: 1.5, budgetCount: 1 },
    { label: "zero budgetCount", expectedCount: 1, testableCount: 1, budgetCount: 0 },
    { label: "negative budgetCount", expectedCount: 1, testableCount: 1, budgetCount: -1 },
    { label: "NaN budgetCount", expectedCount: 1, testableCount: 1, budgetCount: Number.NaN },
    { label: "fractional budgetCount", expectedCount: 1, testableCount: 1, budgetCount: 1.5 },
  ])("pre-run count refuses measured mode with $label", async ({ expectedCount, testableCount, budgetCount }) => {
    const dir = makeTempDir();
    setupElixir(dir);
    const adapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "measured",
        expectedCount,
        testableCount,
        equivalentCount: 0,
        budgetCount,
      }),
    });
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(res.result.reason).toContain("expectedCount >= 1, testableCount >= 1, and budgetCount >= 1");
  });

  test("clock moving backwards clamps elapsed lane time to zero without inflating timeoutMs", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    let nowMs = 50_000;
    let observedTimeout = 0;
    const adapter = makeAdapter({
      onControl: () => {
        nowMs = 40_000;
        return { ok: true };
      },
      onMeasure: ({ outputPath, timeoutMs }) => {
        observedTimeout = timeoutMs;
        writeFileSync(
          outputPath,
          JSON.stringify({ partial: false, controlPassed: true, mutants: [makeMutant("m1", "lib/a.ex", "caught")] }),
          "utf8",
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter], now: () => new Date(nowMs) }));
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
    expect(Object.hasOwn(res.result, "delegatedTo")).toBe(false);
    expect(observedTimeout).toBe(30_000);
  });

  test.each([
    { label: "exact zero remaining time", secondTickMs: 30_000 },
    { label: "negative remaining time", secondTickMs: 31_000 },
  ])("measured phase refuses to spawn second run when remaining lane time is $label", async ({ secondTickMs }) => {
    const dir = makeTempDir();
    setupElixir(dir);
    writeText(dir, "lib/b.ex", "defmodule B do end\n");
    let nowMs = 1_000;
    let measureCalls = 0;
    const adapter = makeAdapter({
      planRuns: () => [
        { id: "r1", mode: "changed-lines", files: ["lib/a.ex"] },
        { id: "r2", mode: "new-files", files: ["lib/b.ex"] },
      ],
      onMeasure: ({ run, outputPath }) => {
        measureCalls += 1;
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            mutants: [makeMutant("m1", run.files[0] as string, "caught")],
          }),
        );
        return { ok: true };
      },
      onParse: ({ outputPath }: { outputPath: string }) => {
        nowMs = 1_000 + secondTickMs;
        const parsed = JSON.parse(readFileSync(outputPath, "utf8")) as {
          partial: boolean;
          controlPassed: boolean;
          mutants: EngineMutantRecord[];
        };
        return { ok: true, ...parsed };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        adapters: [adapter],
        now: () => new Date(nowMs),
      }),
    );
    expect(measureCalls).toBe(1);
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "deadline-exceeded" });
    expect(res.result.reason).toContain("hardSeconds deadline");
  });

  test("pre-run count finishing at exact lane deadline fails closed even on empty selection", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    let nowMs = 1_000;
    const adapter = makeAdapter({
      onCount: () => {
        nowMs = 1_000 + 30_000;
        return {
          ok: true,
          mode: "empty",
          expectedCount: 0,
          testableCount: 0,
          equivalentCount: 0,
          budgetCount: 0,
          reason: "nothing to mutate",
        };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        adapters: [adapter],
        now: () => new Date(nowMs),
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "deadline-exceeded" });
    expect(res.result.reason).toContain("hardSeconds deadline");
  });
});

describe("leg delegation, pins, and Stryker interoperability", () => {
  test("unregistered adapter fails with policy-refusal and omits version", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [] }));
    expect(res.result).toMatchObject({
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      selectionRule: "unregistered",
    });
    expect(Object.hasOwn(res.result, "version")).toBe(false);
    expect(Object.hasOwn((res.result.engines as object[])[0] as object, "version")).toBe(false);
  });

  test("missing engine pin fails with policy-refusal and omits version", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const res = await executeMutationEngineSeam(makeCtx(dir, { lockTools: {} }));
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain("missing version pin");
    expect(Object.hasOwn(res.result, "version")).toBe(false);
  });

  test("Stryker without wired runner fails with policy-refusal", async () => {
    const dir = makeTempDir();
    writeText(dir, "package.json", JSON.stringify({ devDependencies: { "@stryker-mutator/core": "10.1.1" } }));
    writeText(dir, "node_modules/@stryker-mutator/core/package.json", JSON.stringify({ version: "10.1.1" }));
    writeText(dir, "src/a.ts", "export const x = 1;\n");
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        baseFiles: ["package.json", "src/a.ts"],
        candidateFiles: ["package.json", "src/a.ts"],
        changedFiles: ["src/a.ts"],
        mutationEngines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
        adapters: [],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal", version: "10.1.1" });
  });

  test("Stryker delegate preserves quality, broadAudit, and status across a multi-engine leg", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    writeText(dir, "package.json", JSON.stringify({ devDependencies: { "@stryker-mutator/core": "10.1.1" } }));
    writeText(dir, "node_modules/@stryker-mutator/core/package.json", JSON.stringify({ version: "10.1.1" }));
    writeText(dir, "src/a.ts", "export const x = 1;\n");
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        baseFiles: ["mix.exs", "lib/a.ex", "package.json", "src/a.ts"],
        candidateFiles: ["mix.exs", "lib/a.ex", "package.json", "src/a.ts"],
        changedFiles: ["lib/a.ex", "src/a.ts"],
        mutationEngines: [
          { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] },
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        runStrykerEngine: async () => ({
          result: { gate: "G6", status: "n/a", reason: "no ts hunks", score: 100 },
          quality: { strykerMarker: true },
          broadAudit: { status: "pass" },
        }),
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
    expect(res.quality).toMatchObject({ strykerMarker: true, lane: "normal" });
    expect(res.broadAudit).toEqual({ status: "pass" });
    const subs = res.result.engines as { engine: string; status: string; selectionRule: string; score?: number }[];
    expect(subs.find((s) => s.engine === "stryker")).toMatchObject({
      status: "n/a",
      selectionRule: "changed-line (D15)",
      score: 100,
    });
  });

  test("Stryker delegate propagates failure status cleanly", async () => {
    const dir = makeTempDir();
    writeText(dir, "package.json", JSON.stringify({ devDependencies: { "@stryker-mutator/core": "10.1.1" } }));
    writeText(dir, "node_modules/@stryker-mutator/core/package.json", JSON.stringify({ version: "10.1.1" }));
    writeText(dir, "src/a.ts", "export const x = 1;\n");
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        baseFiles: ["package.json", "src/a.ts"],
        candidateFiles: ["package.json", "src/a.ts"],
        changedFiles: ["src/a.ts"],
        mutationEngines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
        adapters: [],
        runStrykerEngine: async () => ({
          result: { gate: "G6", status: "fail", kind: "mutation-survivor", reason: "ts survivor" },
        }),
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
    expect(Object.hasOwn(res.result, "score")).toBe(false);
    expect(Object.hasOwn((res.result.engines as object[])[0] as object, "score")).toBe(false);
  });

  test("leg with one delegated engine and one empty-selection n/a engine does not require gate-level delegation", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    writeText(dir, "Cargo.toml", '[package]\nname = "demo"\n');
    writeText(dir, "src/lib.rs", "pub fn f() {}\n");
    const emptyAdapter = makeAdapter({
      name: "eng-a",
      language: "elixir",
      onCount: () => ({
        ok: true,
        mode: "empty",
        expectedCount: 0,
        testableCount: 0,
        equivalentCount: 0,
        budgetCount: 0,
        reason: "empty",
      }),
    });
    const delegatedAdapter = makeAdapter({ name: "eng-rs", language: "rust", canonicalLeg: "linux-x64" });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        leg: "linux-arm64",
        baseFiles: ["mix.exs", "lib/a.ex", "Cargo.toml", "src/lib.rs"],
        candidateFiles: ["mix.exs", "lib/a.ex", "Cargo.toml", "src/lib.rs"],
        changedFiles: ["lib/a.ex", "src/lib.rs"],
        lockTools: { "eng-a": "1.0.0", "eng-rs": "1.0.0" },
        adapters: [emptyAdapter, delegatedAdapter],
        gateDeclarations: [
          { gate: "G6", engine: "eng-a", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "empty elixir" },
          {
            gate: "G6",
            engine: "eng-rs",
            stage: "ci",
            leg: "linux-arm64",
            status: "n/a",
            delegatedTo: "linux-x64",
            reason: "runs on x64",
          },
        ],
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            leg: "linux-arm64",
            normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
          },
          {
            language: "rust",
            tool: "eng-rs",
            scope: ["src/**/*.rs"],
            options: [],
            leg: "linux-x64",
            normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "n/a" });
    expect(res.result.reason).toContain("empty elixir");
    expect(res.result.reason).toContain("runs on x64");
  });

  test("invalid mutationEngines config passed directly fails without leg field", async () => {
    const dir = makeTempDir();
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        baseFiles: [],
        candidateFiles: [],
        changedFiles: [],
        mutationEngines: [{ language: "elixir", status: "n/a", reason: "" }],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain("/gates/mutation/engines/0/reason");
    expect(Object.hasOwn(res.result, "leg")).toBe(false);
  });

  test("empty mutationEngines with no detected languages fails closed as not declared unmeasured", async () => {
    const dir = makeTempDir();
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        baseFiles: [],
        candidateFiles: [],
        changedFiles: [],
        mutationEngines: [],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain("at least one N/A engine entry");
  });

  test("slow lane rejects an undeclared mutationEngine target", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const res = await executeMutationEngineSeam(makeCtx(dir, { lane: "slow", mutationEngine: "missing-tool" }));
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain("missing-tool");
  });

  test("nightly stage delegates Stryker from linux-arm64 to linux-x64", async () => {
    const dir = makeTempDir();
    writeText(dir, "package.json", JSON.stringify({ devDependencies: { "@stryker-mutator/core": "10.1.1" } }));
    writeText(dir, "src/a.ts", "export const x = 1;\n");
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "nightly",
        leg: "linux-arm64",
        lane: "broad",
        baseFiles: ["package.json", "src/a.ts"],
        candidateFiles: ["package.json", "src/a.ts"],
        changedFiles: ["src/a.ts"],
        mutationEngines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
        adapters: [],
        gateDeclarations: [
          {
            gate: "G6",
            engine: "stryker",
            stage: "nightly",
            leg: "linux-arm64",
            status: "n/a",
            delegatedTo: "linux-x64",
            reason: "stryker nightly runs on x64",
          },
          { gate: "G6", stage: "nightly", leg: "linux-arm64", status: "n/a", reason: "all nightly engines delegated" },
        ],
      }),
    );
    expect(res.result).toMatchObject({
      gate: "G6",
      status: "n/a",
      leg: "linux-x64",
      selectionRule: "changed-line (D15)",
    });
  });

  test("normal leg hardSeconds cap excludes Stryker overhead when Stryker does not run on the leg", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 20, p95TargetSeconds: 100, hardSeconds: 4480 },
          },
        ],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
  });

  test("corpus lane skips normal-lane 75-minute leg hardSeconds cap", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 20, p95TargetSeconds: 100, hardSeconds: 5000 },
          },
        ],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
  });

  test("normal lane ignores mutationEngine filter intended only for slow lane", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const res = await executeMutationEngineSeam(makeCtx(dir, { lane: "normal", mutationEngine: "missing-tool" }));
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
  });

  test("CI deferred verdict names g6-slow job for over-budget engine", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const overAdapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "measured",
        expectedCount: 25,
        testableCount: 25,
        equivalentCount: 0,
        budgetCount: 25,
      }),
    });
    const ciRes = await executeMutationEngineSeam(makeCtx(dir, { stage: "ci", adapters: [overAdapter] }));
    expect(ciRes.result).toMatchObject({ gate: "G6", status: "deferred", kind: "slow-lane-required" });
    expect(ciRes.result.reason).toBe("slow lane: g6-slow (eng-a) carries the verdict");
  });

  test("local pre-pr over-budget failure preserves engine budget reason", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const overAdapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "measured",
        expectedCount: 25,
        testableCount: 25,
        equivalentCount: 0,
        budgetCount: 25,
      }),
    });
    const localRes = await executeMutationEngineSeam(makeCtx(dir, { stage: "pre-pr", adapters: [overAdapter] }));
    expect(localRes.result).toMatchObject({ gate: "G6", status: "fail", kind: "slow-lane-required" });
    expect(localRes.result.reason).toContain("exceeds normalLane.budget 20");
  });

  test("CI stage runs Stryker locally on linux-arm64 without requiring delegation", async () => {
    const dir = makeTempDir();
    writeText(dir, "package.json", JSON.stringify({ devDependencies: { "@stryker-mutator/core": "10.1.1" } }));
    writeText(dir, "node_modules/@stryker-mutator/core/package.json", JSON.stringify({ version: "10.1.1" }));
    writeText(dir, "src/a.ts", "export const x = 1;\n");
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        leg: "linux-arm64",
        baseFiles: ["package.json", "src/a.ts"],
        candidateFiles: ["package.json", "src/a.ts"],
        changedFiles: ["src/a.ts"],
        gateDeclarations: [],
        mutationEngines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
        adapters: [],
        runStrykerEngine: async () => ({ result: { gate: "G6", status: "pass", score: 100 } }),
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", leg: "linux-arm64" });
  });

  function runDelegatedSelectionRuleFixture() {
    const dir = makeTempDir();
    setupElixir(dir);
    writeText(dir, "Cargo.toml", '[package]\nname = "demo"\n');
    writeText(dir, "src/lib.rs", "pub fn f() {}\n");
    return executeMutationEngineSeam(
      makeCtx(dir, {
        leg: "linux-x64",
        baseFiles: ["mix.exs", "lib/a.ex", "Cargo.toml", "src/lib.rs"],
        candidateFiles: ["mix.exs", "lib/a.ex", "Cargo.toml", "src/lib.rs"],
        changedFiles: ["lib/a.ex", "src/lib.rs"],
        adapters: [makeAdapter({ name: "eng-a", language: "elixir", canonicalLeg: "linux-arm64" })],
        gateDeclarations: [
          {
            gate: "G6",
            engine: "eng-a",
            stage: "ci",
            leg: "linux-x64",
            status: "n/a",
            delegatedTo: "linux-arm64",
            reason: "arm only",
          } as unknown as GateStatusDeclaration,
          {
            gate: "G6",
            engine: "eng-unreg",
            stage: "ci",
            leg: "linux-x64",
            status: "n/a",
            delegatedTo: "linux-arm64",
            reason: "arm only",
          } as unknown as GateStatusDeclaration,
          { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "all delegated" },
        ],
        mutationEngines: [
          { language: "elixir", tool: "eng-a", scope: ["lib/**/*.ex"], options: [], leg: "linux-arm64" },
          { language: "rust", tool: "eng-unreg", scope: ["src/**/*.rs"], options: [], leg: "linux-arm64" },
        ],
      }),
    );
  }

  test("delegated registered non-Stryker engine records its adapter selectionRule", async () => {
    const res = await runDelegatedSelectionRuleFixture();
    expect(res.result).toMatchObject({ gate: "G6", status: "n/a" });
    const subs = res.result.engines as { engine: string; selectionRule: string }[];
    expect(subs.find((s) => s.engine === "eng-a")?.selectionRule).toBe("eng-a-rule");
  });

  test("delegated unregistered non-Stryker engine records unregistered selectionRule", async () => {
    const res = await runDelegatedSelectionRuleFixture();
    const subs = res.result.engines as { engine: string; selectionRule: string }[];
    expect(subs.find((s) => s.engine === "eng-unreg")?.selectionRule).toBe("unregistered");
  });

  function makeLegacyStageCtx(dir: string, overrides: Record<string, unknown> = {}): StageMutationContext {
    return {
      root: dir,
      scanRoot: dir,
      stage: "ci",
      leg: "linux-x64",
      branch: "ticket/sample-01",
      baseSha: SHA_BASE,
      headSha: SHA_EVAL,
      testedMergeSha: SHA_EVAL,
      evaluatedSha: SHA_EVAL,
      baseFiles: ["src/a.ts", "stryker.config.json"],
      candidateFiles: ["src/a.ts", "stryker.config.json"],
      changedFiles: ["src/a.ts"],
      policyInputs: ["stryker.config.json"],
      hasDeclaredPolicyInputs: true,
      tools: { stryker: "10.1.1", typescript: "5.9.3" },
      mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
      gateDeclarations: [{ gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "declared" }],
      env: {},
      now: () => new Date("2026-12-16T00:00:00Z"),
      readGitBlob: async () => undefined,
      readUnifiedDiff: async () => "@@ -1,1 +1,1 @@\n+export const x = 1;\n",
      ...overrides,
    } as unknown as StageMutationContext;
  }

  test("legacy Stryker path defaults missing tool version to 10.1.1", async () => {
    const dir = makeTempDir();
    writeText(dir, "src/a.ts", "export const x = 1;\n");
    const outcome = await executeStageG6(makeLegacyStageCtx(dir, { tools: {} }));
    expect(outcome.result).toMatchObject({ version: "10.1.1" });
  });

  test("legacy Stryker path records whole-scope selectionRule for risk-affected policy", async () => {
    const dir = makeTempDir();
    writeText(dir, "src/a.ts", "export const x = 1;\n");
    const riskAffected = await executeStageG6(
      makeLegacyStageCtx(dir, {
        mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "risk-affected", budget: 40, critical: [] },
      }),
    );
    expect(riskAffected.result).toMatchObject({ selectionRule: "whole-scope" });
  });

  test("legacy Stryker path records whole-scope selection rule in broad lane", async () => {
    const dir = makeTempDir();
    writeText(dir, "src/a.ts", "export const x = 1;\n");
    const broad = await executeStageG6(makeLegacyStageCtx(dir, { broadAudit: true }));
    expect(broad.result).toMatchObject({ selectionRule: "whole-scope" });
  });

  test("executeStageG6 routes nightly stage with declared engines to corpus lane without normalLane", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const res = await executeStageG6(
      makeLegacyStageCtx(dir, {
        stage: "nightly",
        leg: "linux-arm64",
        baseFiles: ["mix.exs", "lib/a.ex"],
        candidateFiles: ["mix.exs", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        lockTools: { "eng-a": "1.0.0" },
        mutationAdapters: [makeAdapter({})],
        mutationEngines: [{ language: "elixir", tool: "eng-a", scope: ["lib/**/*.ex"], options: [] }],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
  });

  test.each([
    { label: "malformed JSON dispositions file", content: "{bad" },
    {
      label: "invalid engine disposition entry",
      content: JSON.stringify({ version: 1, dispositions: [{ engine: "eng-a" }] }),
    },
  ])("executeStageG6 refuses $label before running engines", async ({ content }) => {
    const dir = makeTempDir();
    setupElixir(dir);
    writeText(dir, ".superman/ci/mutation-dispositions.json", content);
    const res = await executeStageG6(
      makeLegacyStageCtx(dir, {
        leg: "linux-arm64",
        baseFiles: ["mix.exs", "lib/a.ex"],
        candidateFiles: ["mix.exs", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        lockTools: { "eng-a": "1.0.0" },
        mutationAdapters: [makeAdapter({})],
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  });
});

describe("ratchet read-back, refresh, and whole-scope enforcement", () => {
  test("ratchet pre-run check fails closed when base profile read-back detects tampered source hash", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const baseText = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: "defmodule Tampered do end\n",
          killed: 1,
          survived: 0,
        }),
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        readGitBlob: async (_sha: string, path: string) => {
          if (path === "superman.ratchet.json") return baseText;
          if (path === "lib/a.ex") return "defmodule A do end\n";
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain("invalid base profile");
  });

  test("ratchet pre-run check fails closed when candidate profile read-back detects tampered source hash", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const baseText = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 1,
          survived: 0,
        }),
      },
    });
    const badCandText = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: "defmodule Tampered do end\n",
          killed: 1,
          survived: 0,
        }),
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return src;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseText : badCandText;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain("invalid candidate profile");
  });

  test("ratchet pre-run check rejects lowering candidate baseline even when measured meets base", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const baseText = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const loweredCand = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 3,
          survived: 2,
        }),
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return src;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseText : loweredCand;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain("cannot lower baseline");
  });

  test("ratchet refresh on changed qualityInputsHash passes on spec branch with decision and matching score", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const baseText = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const refreshedProf = {
      ...makeProfile({ profile: "product", engine: "eng-a", file: "lib/a.ex", content: src, killed: 1, survived: 0 }),
      qualityInputsHash: "b".repeat(64),
    };
    const candText = JSON.stringify({
      version: 1,
      decision: "gate1.md#2",
      profiles: { "product:eng-a": refreshedProf },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        branch: "spec/refresh-eng",
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return src;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseText : candText;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 100 });
  });

  test.each([
    { label: "non-spec branch", branch: "ticket/sample-01", decision: "gate1.md#2", expected: "spec-kind branch" },
    {
      label: "missing decision citation",
      branch: "spec/refresh-eng",
      decision: undefined,
      expected: "decision citation",
    },
  ])("ratchet refresh on changed qualityInputsHash refuses $label", async ({ branch, decision, expected }) => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const baseText = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const refreshedProf = {
      ...makeProfile({ profile: "product", engine: "eng-a", file: "lib/a.ex", content: src, killed: 1, survived: 0 }),
      qualityInputsHash: "b".repeat(64),
    };
    const candText = JSON.stringify({
      version: 1,
      ...(decision ? { decision } : {}),
      profiles: { "product:eng-a": refreshedProf },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        branch,
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return src;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseText : candText;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain(expected);
  });

  test("candidate ratchet tightening in PR normal lane runs changed-lines guard and whole-scope verification", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const srcA = "defmodule A do end\n";
    const srcB = "defmodule B do end\n";
    writeText(dir, "lib/b.ex", srcB);
    const baseText = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const tightenedText = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 9,
          survived: 1,
        }),
      },
    });
    const observedRunModes: string[] = [];
    const adapter = makeAdapter({
      onCount: ({ run }) => {
        observedRunModes.push(run.mode);
        return { ok: true, mode: "measured", expectedCount: 1, testableCount: 1, equivalentCount: 0, budgetCount: 1 };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        baseFiles: ["mix.exs", "lib/a.ex", "lib/b.ex"],
        candidateFiles: ["mix.exs", "lib/a.ex", "lib/b.ex"],
        changedFiles: ["lib/a.ex"],
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return srcA;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseText : tightenedText;
          return undefined;
        },
      }),
    );
    expect(observedRunModes).toEqual(["changed-lines", "whole-scope"]);
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 100 });
  });
});

describe("only-equivalents and symlink containment verification", () => {
  test.each([
    { label: "zero expectedCount", expectedCount: 0, equivalentCount: 0, expectedReason: "expectedCount >= 1" },
    {
      label: "fractional expectedCount",
      expectedCount: 1.5,
      equivalentCount: 1.5,
      expectedReason: "expectedCount >= 1",
    },
    {
      label: "mismatched equivalentCount",
      expectedCount: 2,
      equivalentCount: 1,
      expectedReason: "does not match expectedCount",
    },
  ])(
    "only-equivalents report validation rejects $label",
    async ({ expectedCount, equivalentCount, expectedReason }) => {
      const dir = makeTempDir();
      setupElixir(dir);
      const adapter = makeAdapter({
        onCount: ({ outputPath }) => {
          writeFileSync(
            outputPath,
            JSON.stringify({ partial: false, controlPassed: true, mutants: [makeMutant("m1", "lib/a.ex", "equiv")] }),
            "utf8",
          );
          return {
            ok: true,
            mode: "only-equivalents",
            expectedCount,
            testableCount: 0,
            equivalentCount,
            budgetCount: 0,
            outputPath,
          };
        },
      });
      const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
      expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
      expect(res.result.reason).toContain(expectedReason);
    },
  );

  test.each([
    { label: "path traversal file", mutant: makeMutant("m1", "../outside.ex", "equiv") },
    { label: "missing source file", mutant: makeMutant("m1", "lib/missing.ex", "equiv") },
    { label: "non-positive line", mutant: makeMutant("m1", "lib/a.ex", "equiv", { line: 0 }) },
    { label: "invalid span", mutant: makeMutant("m1", "lib/a.ex", "equiv", { span: { startLine: 2, endLine: 1 } }) },
    { label: "empty mutation map", mutant: makeMutant("m1", "lib/a.ex", "equiv", { mutation: {} }) },
  ])("only-equivalents report validation rejects mutant with $label", async ({ mutant }) => {
    const dir = makeTempDir();
    setupElixir(dir);
    const adapter = makeAdapter({
      onCount: ({ outputPath }) => {
        writeFileSync(outputPath, JSON.stringify({ partial: false, controlPassed: true, mutants: [mutant] }), "utf8");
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
    });
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  });

  test("measured report rejects mutant referencing symlink escaping scanRoot", async () => {
    const dir = makeTempDir();
    const outside = makeTempDir();
    setupElixir(dir);
    writeText(outside, "secret.ex", "defmodule Secret do end\n");
    symlinkSync(join(outside, "secret.ex"), join(dir, "lib", "escape.ex"));
    const adapter = makeAdapter({
      onMeasure: ({ outputPath }) => {
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            mutants: [makeMutant("m1", "lib/escape.ex", "missed")],
          }),
          "utf8",
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(res.result.reason).toContain("missing source file");
  });
});

describe("Stryker seam deferral, pins, and scope preservation", () => {
  test("Stryker deferring through mutation engines seam names g6-slow instead of g6-slow (stryker)", async () => {
    const dir = makeTempDir();
    writeText(dir, "package.json", JSON.stringify({ devDependencies: { "@stryker-mutator/core": "10.1.1" } }));
    writeText(dir, "node_modules/@stryker-mutator/core/package.json", JSON.stringify({ version: "10.1.1" }));
    writeText(dir, "src/a.ts", "export const x = 1;\n");
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        leg: "linux-x64",
        baseFiles: ["package.json", "src/a.ts"],
        candidateFiles: ["package.json", "src/a.ts"],
        changedFiles: ["src/a.ts"],
        mutationEngines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
        adapters: [],
        runStrykerEngine: async () => ({
          result: { gate: "G6", status: "deferred", kind: "slow-lane-required", reason: "over budget" },
        }),
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "deferred", kind: "slow-lane-required" });
    expect(res.result.reason).toBe("slow lane: g6-slow carries the verdict");
  });

  test("Stryker through seam fails when pinned vitest-runner package is missing", async () => {
    const dir = makeTempDir();
    writeText(
      dir,
      "package.json",
      JSON.stringify({
        devDependencies: { "@stryker-mutator/core": "10.1.1", "@stryker-mutator/vitest-runner": "10.1.1" },
      }),
    );
    writeText(dir, "node_modules/@stryker-mutator/core/package.json", JSON.stringify({ version: "10.1.1" }));
    writeText(dir, "src/a.ts", "export const x = 1;\n");
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        leg: "linux-x64",
        baseFiles: ["package.json", "src/a.ts"],
        candidateFiles: ["package.json", "src/a.ts"],
        changedFiles: ["src/a.ts"],
        mutationEngines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
        adapters: [],
        runStrykerEngine: async () => ({ result: { gate: "G6", status: "pass", score: 100 } }),
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "missing-tool" });
    expect(res.result.reason).toContain("@stryker-mutator/vitest-runner");
  });

  test("single-engine Stryker seam preserves evidence scope on returned receipt result", async () => {
    const dir = makeTempDir();
    writeText(dir, "package.json", JSON.stringify({ devDependencies: { "@stryker-mutator/core": "10.1.1" } }));
    writeText(dir, "node_modules/@stryker-mutator/core/package.json", JSON.stringify({ version: "10.1.1" }));
    writeText(dir, "src/a.ts", "export const x = 1;\n");
    const scope = { mode: "full" as const, reason: "policy" };
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        leg: "linux-x64",
        baseFiles: ["package.json", "src/a.ts"],
        candidateFiles: ["package.json", "src/a.ts"],
        changedFiles: ["src/a.ts"],
        mutationEngines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
        adapters: [],
        runStrykerEngine: async () => ({
          result: { gate: "G6", status: "pass", score: 100, evidence: { scope } },
        }),
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", engine: "stryker", evidence: { scope } });
  });

  test("single-engine Stryker seam omits evidence key when delegate returns no evidence", async () => {
    const dir = makeTempDir();
    writeText(dir, "package.json", JSON.stringify({ devDependencies: { "@stryker-mutator/core": "10.1.1" } }));
    writeText(dir, "node_modules/@stryker-mutator/core/package.json", JSON.stringify({ version: "10.1.1" }));
    writeText(dir, "src/a.ts", "export const x = 1;\n");
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        leg: "linux-x64",
        baseFiles: ["package.json", "src/a.ts"],
        candidateFiles: ["package.json", "src/a.ts"],
        changedFiles: ["src/a.ts"],
        mutationEngines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
        adapters: [],
        runStrykerEngine: async () => ({ result: { gate: "G6", status: "pass", score: 100 } }),
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", engine: "stryker" });
    expect(Object.hasOwn(res.result, "evidence")).toBe(false);
  });

  test("single-engine Stryker seam preserves metrics on returned receipt result", async () => {
    const dir = makeTempDir();
    writeText(dir, "package.json", JSON.stringify({ devDependencies: { "@stryker-mutator/core": "10.1.1" } }));
    writeText(dir, "node_modules/@stryker-mutator/core/package.json", JSON.stringify({ version: "10.1.1" }));
    writeText(dir, "src/a.ts", "export const x = 1;\n");
    const metrics = { killed: 10, total: 10 };
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        leg: "linux-x64",
        baseFiles: ["package.json", "src/a.ts"],
        candidateFiles: ["package.json", "src/a.ts"],
        changedFiles: ["src/a.ts"],
        mutationEngines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
        adapters: [],
        runStrykerEngine: async () => ({
          result: { gate: "G6", status: "pass", score: 100, metrics },
        }),
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", engine: "stryker", metrics });
  });

  test("single-engine Stryker seam omits metrics key when delegate returns no metrics", async () => {
    const dir = makeTempDir();
    writeText(dir, "package.json", JSON.stringify({ devDependencies: { "@stryker-mutator/core": "10.1.1" } }));
    writeText(dir, "node_modules/@stryker-mutator/core/package.json", JSON.stringify({ version: "10.1.1" }));
    writeText(dir, "src/a.ts", "export const x = 1;\n");
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        leg: "linux-x64",
        baseFiles: ["package.json", "src/a.ts"],
        candidateFiles: ["package.json", "src/a.ts"],
        changedFiles: ["src/a.ts"],
        mutationEngines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
        adapters: [],
        runStrykerEngine: async () => ({ result: { gate: "G6", status: "pass", score: 100 } }),
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", engine: "stryker" });
    expect(Object.hasOwn(res.result, "metrics")).toBe(false);
  });
});

describe("slow-lane target resolution", () => {
  test("slow lane without mutationEngine selects Stryker when Stryker is declared alongside another engine", async () => {
    const dir = makeTempDir();
    writeText(dir, "package.json", JSON.stringify({ devDependencies: { "@stryker-mutator/core": "10.1.1" } }));
    writeText(dir, "node_modules/@stryker-mutator/core/package.json", JSON.stringify({ version: "10.1.1" }));
    writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
    writeText(dir, "src/a.ts", "export const x = 1;\n");
    writeText(dir, "lib/a.ex", "defmodule A do end\n");
    let strykerRan = false;
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "slow",
        leg: "linux-x64",
        baseFiles: ["package.json", "mix.exs", "src/a.ts", "lib/a.ex"],
        candidateFiles: ["package.json", "mix.exs", "src/a.ts", "lib/a.ex"],
        changedFiles: ["src/a.ts", "lib/a.ex"],
        mutationEngines: [
          { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] },
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        adapters: [makeAdapter({})],
        runStrykerEngine: async () => {
          strykerRan = true;
          return { result: { gate: "G6", status: "pass", score: 100 } };
        },
      }),
    );
    expect(strykerRan).toBe(true);
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", engine: "stryker" });
  });

  test("slow lane without mutationEngine selects sole non-Stryker engine unambiguously", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const res = await executeMutationEngineSeam(makeCtx(dir, { lane: "slow" }));
    expect(res.result).toMatchObject({ gate: "G6", status: "n/a", engine: "eng-a" });
  });
});

describe("ratchet blob read-back, policy transitions, and PR whole-scope routing", () => {
  test("ratchet pre-run check refuses stale profile disposition assumption when git blob differs", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const baseProf = {
      ...makeProfile({ profile: "product", engine: "eng-a", file: "lib/a.ex", content: src, killed: 1, survived: 1 }),
      dispositions: [
        {
          file: "lib/a.ex",
          identity: "id-1",
          kind: "equivalent" as const,
          status: "Survived" as const,
          approved: "2026-12-16",
          behaviour: "id",
          domain: "int",
          argument: "equiv",
          evidence: "proof",
          assumptions: [{ path: "lib/dep.ex", sha256: createHash("sha256").update("expected").digest("hex") }],
        },
      ],
    };
    const doc = JSON.stringify({ version: 1, decision: "gate1.md#1", profiles: { "product:eng-a": baseProf } });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        readGitBlob: async (_sha: string, path: string) => {
          if (path === "superman.ratchet.json") return doc;
          if (path === "lib/a.ex") return src;
          if (path === "lib/dep.ex") return "stale-dep";
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain("stale disposition");
  });

  test("ratchet pre-run check passes when profile disposition assumption file matches git blob", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const baseProf = {
      ...makeProfile({ profile: "product", engine: "eng-a", file: "lib/a.ex", content: src, killed: 1, survived: 1 }),
      dispositions: [
        {
          file: "lib/a.ex",
          identity: "id-1",
          kind: "equivalent" as const,
          status: "Survived" as const,
          approved: "2026-12-16",
          behaviour: "id",
          domain: "int",
          argument: "equiv",
          evidence: "proof",
          assumptions: [{ path: "lib/dep.ex", sha256: createHash("sha256").update("expected").digest("hex") }],
        },
      ],
    };
    const doc = JSON.stringify({ version: 1, decision: "gate1.md#1", profiles: { "product:eng-a": baseProf } });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        readGitBlob: async (_sha: string, path: string) => {
          if (path === "superman.ratchet.json") return doc;
          if (path === "lib/a.ex") return src;
          if (path === "lib/dep.ex") return "expected";
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
  });

  test("ratchet pre-run read-back passes when base and candidate profile blobs match baseSha and evaluatedSha", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const baseSrc = "defmodule A do def v, do: 1 end\n";
    const candSrc = "defmodule A do def v, do: 2 end\n";
    writeText(dir, "lib/a.ex", candSrc);
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: baseSrc,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: candSrc,
          killed: 5,
          survived: 0,
        }),
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        readGitBlob: async (sha: string, path: string) => {
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          if (path === "lib/a.ex") return sha === SHA_BASE ? baseSrc : candSrc;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
  });

  test("ratchet base profile read-back refuses missing git blob without falling back to disk", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const doc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 1,
          survived: 0,
        }),
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        readGitBlob: async (_sha: string, path: string) => (path === "superman.ratchet.json" ? doc : undefined),
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain("invalid base profile");
  });

  test("ratchet candidate profile read-back refuses untracked disk file omitted from candidateFiles", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    writeText(dir, "lib/untracked.ex", src);
    const doc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/untracked.ex",
          content: src,
          killed: 1,
          survived: 0,
        }),
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        branch: "spec/init-untracked",
        readGitBlob: async (sha: string, path: string) =>
          sha === SHA_EVAL && path === "superman.ratchet.json" ? doc : undefined,
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain("invalid candidate profile");
  });

  test("ratchet profile initialization in PR normal lane forces whole-scope selection", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    writeText(dir, "lib/b.ex", "defmodule B do end\n");
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 1,
          survived: 0,
        }),
      },
    });
    const observedModes: string[] = [];
    const adapter = makeAdapter({
      onCount: ({ run }) => {
        observedModes.push(run.mode);
        return { ok: true, mode: "measured", expectedCount: 1, testableCount: 1, equivalentCount: 0, budgetCount: 1 };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        branch: "spec/init-normal",
        baseFiles: ["mix.exs", "lib/a.ex", "lib/b.ex"],
        candidateFiles: ["mix.exs", "lib/a.ex", "lib/b.ex"],
        changedFiles: ["lib/a.ex"],
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) =>
          sha === SHA_EVAL && path === "superman.ratchet.json" ? candDoc : undefined,
      }),
    );
    expect(observedModes).toEqual(["whole-scope"]);
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
  });

  test("ratchet refresh lowering baseline on changed qualityInputsHash forces whole-scope and passes when measured matches", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const srcSha = createHash("sha256").update(src).digest("hex");
    writeText(dir, "lib/b.ex", "defmodule B do end\n");
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#2",
      profiles: {
        "product:eng-a": {
          ...makeProfile({
            profile: "product",
            engine: "eng-a",
            file: "lib/a.ex",
            content: src,
            killed: 1,
            survived: 1,
          }),
          qualityInputsHash: "b".repeat(64),
        },
      },
    });
    const observedModes: string[] = [];
    const adapter = makeAdapter({
      onCount: ({ run }) => {
        observedModes.push(run.mode);
        return { ok: true, mode: "measured", expectedCount: 2, testableCount: 2, equivalentCount: 0, budgetCount: 2 };
      },
      onMeasure: ({ outputPath }) => {
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            mutants: [makeMutant("m1", "lib/a.ex", "caught"), makeMutant("eq1", "lib/a.ex", "equiv")],
          }),
          "utf8",
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        branch: "spec/refresh-lower",
        baseFiles: ["mix.exs", "lib/a.ex", "lib/b.ex"],
        candidateFiles: ["mix.exs", "lib/a.ex", "lib/b.ex"],
        changedFiles: ["lib/a.ex"],
        adapters: [adapter],
        dispositions: [
          {
            engine: "eng-a",
            version: "1.0.0",
            file: "lib/a.ex",
            fileSha256: srcSha,
            line: 1,
            span: { startLine: 1, endLine: 1 },
            mutation: { op: "eq1" },
            kind: "equivalent",
            approved: "2026-12-16",
            behaviour: "id",
            domain: "int",
            argument: "equiv",
            evidence: "proof",
            assumptions: [],
          },
        ],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return src;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(observedModes).toEqual(["whole-scope"]);
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 50 });
  });

  test("ratchet refresh fails when measured score drifts from refreshed candidate mutationScore", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#2",
      profiles: {
        "product:eng-a": {
          ...makeProfile({
            profile: "product",
            engine: "eng-a",
            file: "lib/a.ex",
            content: src,
            killed: 1,
            survived: 1,
          }),
          qualityInputsHash: "b".repeat(64),
        },
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        branch: "spec/refresh-drift",
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return src;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain("does not match measured");
  });

  test("broad lane tightening preserves broad lane argument passed to adapter planRuns", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "broad:eng-a": makeProfile({
          profile: "broad",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "broad:eng-a": makeProfile({
          profile: "broad",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 5,
          survived: 0,
        }),
      },
    });
    const seenLanes: string[] = [];
    const adapter = makeAdapter({
      planRuns: (sel: { readonly wholeFiles: readonly string[] }, lane: string) => {
        seenLanes.push(lane);
        return [{ id: "whole", mode: "whole-scope", files: [...sel.wholeFiles] }];
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "broad",
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return src;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(seenLanes).toEqual(["broad"]);
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
  });

  test("unchanged superman.ratchet.json passes ticket PR using changed-lines when evaluatedSha modifies bound source bytes", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const baseSrc = "defmodule A do def v, do: 1 end\n";
    const evalSrc = "defmodule A do def v, do: 2 end\n";
    writeText(dir, "lib/a.ex", evalSrc);
    writeText(dir, "lib/b.ex", "defmodule B do end\n");
    const unchangedDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: baseSrc,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const observedModes: string[] = [];
    const adapter = makeAdapter({
      onCount: ({ run }) => {
        observedModes.push(run.mode);
        return { ok: true, mode: "measured", expectedCount: 1, testableCount: 1, equivalentCount: 0, budgetCount: 1 };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        branch: "ticket/edit-source",
        baseFiles: ["mix.exs", "lib/a.ex", "lib/b.ex"],
        candidateFiles: ["mix.exs", "lib/a.ex", "lib/b.ex"],
        changedFiles: ["lib/a.ex"],
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "superman.ratchet.json") return unchangedDoc;
          if (path === "lib/a.ex") return sha === SHA_BASE ? baseSrc : evalSrc;
          return undefined;
        },
      }),
    );
    expect(observedModes).toEqual(["changed-lines"]);
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
  });

  test("candidate ratchet ignores symlinked superman.ratchet.json on disk even when tracked in candidateFiles", async () => {
    const dir = makeTempDir();
    const outside = makeTempDir();
    setupElixir(dir);
    writeText(outside, "secret-ratchet.json", "{bad-json");
    symlinkSync(join(outside, "secret-ratchet.json"), join(dir, "superman.ratchet.json"));
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        candidateFiles: ["mix.exs", "lib/a.ex", "superman.ratchet.json"],
        readGitBlob: async () => undefined,
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
  });

  test.each([
    {
      label: "changed scope",
      mutate: (base: QualityProfileRecord) => ({ ...base, scope: "lib/other.ex" }),
      expected: "cannot change immutable fields",
    },
    {
      label: "changed lane",
      mutate: (base: QualityProfileRecord) => ({ ...base, lane: "broad" }),
      expected: "cannot change immutable fields",
    },
    {
      label: "changed decision",
      mutate: (base: QualityProfileRecord) => ({ ...base, decision: "gate1.md#2" }),
      expected: "cannot change immutable fields",
    },
    {
      label: "changed dispositions",
      mutate: (base: QualityProfileRecord, src: string) => ({
        ...base,
        dispositions: [
          {
            file: "lib/a.ex",
            identity: "id-1",
            kind: "equivalent" as const,
            status: "Survived" as const,
            approved: "2026-12-16",
            behaviour: "id",
            domain: "int",
            argument: "equiv",
            evidence: "proof",
            assumptions: [{ path: "lib/a.ex", sha256: sha256Hex(src) }],
          },
        ],
      }),
      expected: "cannot change dispositions",
    },
    {
      label: "dropped bound file",
      mutate: (base: QualityProfileRecord, src: string) => {
        const files = { "lib/a.ex": sha256Hex(src) };
        return { ...base, files, sourceDigest: computeSourceDigest(files) };
      },
      expected: "cannot drop bound files",
    },
    {
      label: "non-tightening edit",
      mutate: (base: QualityProfileRecord) => ({ ...base, evaluatedSha: SHA_EVAL }),
      expected: "non-tightening edit requires a spec-kind branch",
    },
  ])("ratchet pre-run check rejects candidate profile with $label on non-spec branch", async ({ mutate, expected }) => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    writeText(dir, "lib/b.ex", src);
    const baseFilesMap = { "lib/a.ex": sha256Hex(src), "lib/b.ex": sha256Hex(src) };
    const baseProf: QualityProfileRecord = {
      ...makeProfile({
        profile: "product",
        engine: "eng-a",
        file: "lib/a.ex",
        content: src,
        killed: 4,
        survived: 1,
        decision: "gate1.md#1",
      }),
      files: baseFilesMap,
      sourceDigest: computeSourceDigest(baseFilesMap),
    };
    const candProf = mutate(baseProf, src);
    const baseDoc = JSON.stringify({ version: 1, decision: "gate1.md#1", profiles: { "product:eng-a": baseProf } });
    const candDoc = JSON.stringify({ version: 1, decision: "gate1.md#1", profiles: { "product:eng-a": candProf } });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        branch: "ticket/sample-01",
        readGitBlob: async (sha: string, path: string) => {
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          if (path === "lib/a.ex" || path === "lib/b.ex") return src;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain(expected);
  });

  test("ratchet pre-run check rejects spec branch profile update missing decision citation on unchanged inputs", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const baseProf = makeProfile({
      profile: "product",
      engine: "eng-a",
      file: "lib/a.ex",
      content: src,
      killed: 4,
      survived: 1,
    });
    const candProf = { ...baseProf, evaluatedSha: SHA_EVAL };
    const baseDoc = JSON.stringify({ version: 1, profiles: { "product:eng-a": baseProf } });
    const candDoc = JSON.stringify({ version: 1, profiles: { "product:eng-a": candProf } });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        branch: "spec/update-no-decision",
        readGitBlob: async (sha: string, path: string) => {
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          if (path === "lib/a.ex") return src;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain("update requires a decision citation");
  });

  test("ratchet pre-run check passes spec branch profile update with decision citation on unchanged inputs", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const baseProf = makeProfile({
      profile: "product",
      engine: "eng-a",
      file: "lib/a.ex",
      content: src,
      killed: 4,
      survived: 1,
    });
    const candProf = { ...baseProf, evaluatedSha: SHA_EVAL, decision: "gate1.md#2" };
    const baseDoc = JSON.stringify({ version: 1, profiles: { "product:eng-a": baseProf } });
    const candDoc = JSON.stringify({ version: 1, profiles: { "product:eng-a": candProf } });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        branch: "spec/update-with-decision",
        readGitBlob: async (sha: string, path: string) => {
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          if (path === "lib/a.ex") return src;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass" });
  });

  test("PR normal lane ratchet refresh uses corpus outcome semantics, corpus timeout cap, and corpus required flags", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#2",
      profiles: {
        "product:eng-a": {
          ...makeProfile({
            profile: "product",
            engine: "eng-a",
            file: "lib/a.ex",
            content: src,
            killed: 4,
            survived: 1,
          }),
          qualityInputsHash: "b".repeat(64),
        },
      },
    });
    const seenFlagLanes: { mode: string; lane: string }[] = [];
    const seenTimeouts: number[] = [];
    const adapter = makeAdapter({
      onControl: ({ timeoutMs }) => {
        seenTimeouts.push(timeoutMs);
        return { ok: true };
      },
      onBuildFlags: ({ mode, lane }) => {
        seenFlagLanes.push({ mode, lane });
      },
      onCount: ({ timeoutMs }) => {
        seenTimeouts.push(timeoutMs);
        return { ok: true, mode: "measured", expectedCount: 5, testableCount: 5, equivalentCount: 0, budgetCount: 5 };
      },
      onMeasure: ({ outputPath, timeoutMs }) => {
        seenTimeouts.push(timeoutMs);
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            mutants: [
              makeMutant("m1", "lib/a.ex", "caught"),
              makeMutant("m2", "lib/a.ex", "caught"),
              makeMutant("m3", "lib/a.ex", "caught"),
              makeMutant("m4", "lib/a.ex", "caught"),
              makeMutant("m5", "lib/a.ex", "missed"),
            ],
          }),
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        branch: "spec/refresh-sub100",
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return src;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(seenFlagLanes).toEqual([
      { mode: "count", lane: "corpus" },
      { mode: "measure", lane: "corpus" },
    ]);
    expect(seenTimeouts).toEqual([3_600_000, 3_600_000, 3_600_000]);
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 80 });
  });

  test("PR normal lane ratchet refresh validates sibling only-equivalents run under corpus semantics without blocking", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    writeText(dir, "lib/b.ex", src);
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#2",
      profiles: {
        "product:eng-a": {
          ...makeProfile({
            profile: "product",
            engine: "eng-a",
            file: "lib/a.ex",
            content: src,
            killed: 1,
            survived: 1,
          }),
          qualityInputsHash: "b".repeat(64),
        },
      },
    });
    const adapter = makeAdapter({
      planRuns: () => [
        { id: "eq-part", mode: "whole-scope", files: ["lib/b.ex"] },
        { id: "meas-part", mode: "whole-scope", files: ["lib/a.ex"] },
      ],
      onCount: ({ run, outputPath }) => {
        if (run.id === "eq-part") {
          writeFileSync(
            outputPath,
            JSON.stringify({
              partial: false,
              controlPassed: true,
              mutants: [makeMutant("eq1", "lib/b.ex", "equiv")],
            }),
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
        }
        return { ok: true, mode: "measured", expectedCount: 1, testableCount: 1, equivalentCount: 0, budgetCount: 1 };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        branch: "spec/refresh-only-eq",
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return src;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 50 });
  });

  test("PR normal lane ratchet refresh reports corpus lane deadline reason on timeout", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 1,
          survived: 0,
        }),
      },
    });
    let nowMs = 1_000;
    const adapter = makeAdapter({
      onControl: () => {
        nowMs = 1_000 + 3_600_000;
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        branch: "spec/init-deadline",
        adapters: [adapter],
        now: () => new Date(nowMs),
        readGitBlob: async (sha: string, path: string) =>
          sha === SHA_EVAL && path === "superman.ratchet.json" ? candDoc : undefined,
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "deadline-exceeded" });
    expect(res.result.reason).toContain("reached corpus lane deadline");
  });

  test("PR normal lane over-budget whole-scope refresh fails as slow-lane-required and defers in CI", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const adapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "measured",
        expectedCount: 5,
        testableCount: 5,
        equivalentCount: 0,
        budgetCount: 5,
      }),
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "normal",
        branch: "spec/init-over-budget",
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 2, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) =>
          sha === SHA_EVAL && path === "superman.ratchet.json" ? candDoc : undefined,
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "deferred", kind: "slow-lane-required" });
    expect(res.result.reason).toContain("g6-slow (eng-a)");
  });

  test("slow lane over-budget whole-scope refresh executes under corpus outcome semantics and 50-minute cap", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const seenFlagLanes: { mode: string; lane: string }[] = [];
    const seenTimeouts: number[] = [];
    const adapter = makeAdapter({
      onControl: ({ timeoutMs }) => {
        seenTimeouts.push(timeoutMs);
        return { ok: true };
      },
      onBuildFlags: ({ mode, lane }) => {
        seenFlagLanes.push({ mode, lane });
      },
      onCount: ({ timeoutMs }) => {
        seenTimeouts.push(timeoutMs);
        return { ok: true, mode: "measured", expectedCount: 5, testableCount: 5, equivalentCount: 0, budgetCount: 5 };
      },
      onMeasure: ({ outputPath, timeoutMs }) => {
        seenTimeouts.push(timeoutMs);
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            mutants: [
              makeMutant("m1", "lib/a.ex", "caught"),
              makeMutant("m2", "lib/a.ex", "caught"),
              makeMutant("m3", "lib/a.ex", "caught"),
              makeMutant("m4", "lib/a.ex", "caught"),
              makeMutant("m5", "lib/a.ex", "missed"),
            ],
          }),
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "slow",
        branch: "spec/init-slow-over-budget",
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 2, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) =>
          sha === SHA_EVAL && path === "superman.ratchet.json" ? candDoc : undefined,
      }),
    );
    expect(seenFlagLanes).toEqual([
      { mode: "count", lane: "corpus" },
      { mode: "measure", lane: "corpus" },
    ]);
    expect(seenTimeouts).toEqual([3_000_000, 3_000_000, 3_000_000]);
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 80 });
  });

  test("slow lane whole-scope refresh enforces 50-minute slow lane cap and reports slow lane deadline on pre-run timeout", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 1,
          survived: 0,
        }),
      },
    });
    let nowMs = 1_000;
    const adapter = makeAdapter({
      onControl: () => {
        nowMs = 1_000 + 3_000_000;
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "slow",
        branch: "spec/slow-pre-run-deadline",
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 2, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        adapters: [adapter],
        now: () => new Date(nowMs),
        readGitBlob: async (sha: string, path: string) =>
          sha === SHA_EVAL && path === "superman.ratchet.json" ? candDoc : undefined,
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "deadline-exceeded" });
    expect(res.result.reason).toContain("reached slow lane deadline");
  });

  test("slow lane whole-scope refresh reports slow lane deadline when measured run reaches 50-minute cap", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 1,
          survived: 0,
        }),
      },
    });
    let nowMs = 1_000;
    const adapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "measured",
        expectedCount: 1,
        testableCount: 1,
        equivalentCount: 0,
        budgetCount: 5,
      }),
      onMeasure: ({ outputPath }) => {
        nowMs = 1_000 + 3_000_000;
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            mutants: [makeMutant("m1", "lib/a.ex", "caught")],
          }),
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "slow",
        branch: "spec/slow-measured-deadline",
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 2, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        adapters: [adapter],
        now: () => new Date(nowMs),
        readGitBlob: async (sha: string, path: string) =>
          sha === SHA_EVAL && path === "superman.ratchet.json" ? candDoc : undefined,
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "deadline-exceeded" });
    expect(res.result.reason).toContain("reached slow lane deadline");
  });

  test("slow lane over-budget whole-scope ratchet init with only compiler-rejected mutants fails as policy-refusal", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 1,
          survived: 0,
        }),
      },
    });
    const adapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "measured",
        expectedCount: 1,
        testableCount: 1,
        equivalentCount: 0,
        budgetCount: 5,
      }),
      onMeasure: ({ outputPath }) => {
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            mutants: [makeMutant("m1", "lib/a.ex", "unviable")],
          }),
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "slow",
        branch: "spec/init-slow-compiler-rejected",
        gateDeclarations: [
          { gate: "G6", engine: "eng-a", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "declared empty" },
        ],
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 2, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) =>
          sha === SHA_EVAL && path === "superman.ratchet.json" ? candDoc : undefined,
      }),
    );
    expect(res.result).toMatchObject({
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      rawCounts: { unviable: 1 },
    });
    expect(res.result.reason).toContain('empty selection cannot verify ratchet profile "product:eng-a"');
  });

  test("normal lane ratchet init with zero in-scope files fails as policy-refusal even when G6 n/a is declared", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 1,
          survived: 0,
        }),
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "normal",
        branch: "spec/init-empty-files",
        baseFiles: ["mix.exs"],
        candidateFiles: ["mix.exs"],
        changedFiles: [],
        gateDeclarations: [
          { gate: "G6", engine: "eng-a", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "declared empty" },
        ],
        readGitBlob: async (sha: string, path: string) => {
          if (sha === SHA_EVAL && path === "superman.ratchet.json") return candDoc;
          if (sha === SHA_EVAL && path === "lib/a.ex") return src;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain('empty selection cannot verify ratchet profile "product:eng-a"');
    expect(Object.hasOwn(res.result, "rawCounts")).toBe(false);
  });

  test("corpus lane ratchet init with pre-run empty mode fails as policy-refusal even when G6 n/a is declared", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 1,
          survived: 0,
        }),
      },
    });
    const adapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "empty",
        expectedCount: 0,
        testableCount: 0,
        equivalentCount: 0,
        budgetCount: 0,
        reason: "no mutable ast",
      }),
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "corpus",
        branch: "spec/init-corpus-empty",
        gateDeclarations: [
          { gate: "G6", engine: "eng-a", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "declared empty" },
        ],
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) =>
          sha === SHA_EVAL && path === "superman.ratchet.json" ? candDoc : undefined,
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain('empty selection cannot verify ratchet profile "product:eng-a"');
    expect(Object.hasOwn(res.result, "rawCounts")).toBe(false);
  });

  test("slow lane ratchet init with zero in-scope files reports n/a without starting control", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const src = "defmodule A do end\n";
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: src,
          killed: 1,
          survived: 0,
        }),
      },
    });
    let controlRan = false;
    const adapter = makeAdapter({
      onControl: () => {
        controlRan = true;
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "slow",
        branch: "spec/init-slow-no-files",
        baseFiles: ["mix.exs"],
        candidateFiles: ["mix.exs"],
        changedFiles: [],
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (sha === SHA_EVAL && path === "superman.ratchet.json") return candDoc;
          if (sha === SHA_EVAL && path === "lib/a.ex") return src;
          return undefined;
        },
      }),
    );
    expect(controlRan).toBe(false);
    expect(res.result).toMatchObject({ gate: "G6", status: "n/a" });
    expect(res.result.reason).toContain("g6-slow (eng-a): no in-scope files selected");
  });

  test("ticket PR ratchet tightening fails when changed line leaves an unresolved survivor despite improved whole-scope score", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const srcA = "defmodule A do end\n";
    writeText(dir, "lib/b.ex", "defmodule B do end\n");
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 9,
          survived: 1,
        }),
      },
    });
    const measuredModes: string[] = [];
    const adapter = makeAdapter({
      onMeasure: ({ run, outputPath }) => {
        measuredModes.push(run.mode);
        const mutants =
          run.mode === "changed-lines"
            ? [makeMutant("m1", "lib/a.ex", "missed")]
            : [makeMutant("w1", "lib/a.ex", "caught")];
        writeFileSync(outputPath, JSON.stringify({ partial: false, controlPassed: true, mutants }));
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        branch: "ticket/tighten-changed-survivor",
        baseFiles: ["mix.exs", "lib/a.ex", "lib/b.ex"],
        candidateFiles: ["mix.exs", "lib/a.ex", "lib/b.ex"],
        changedFiles: ["lib/a.ex"],
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return srcA;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(measuredModes).toEqual(["changed-lines"]);
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
  });

  test("ticket PR ratchet tightening fails when new source file leaves an unresolved survivor despite improved whole-scope score", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const srcA = "defmodule A do end\n";
    writeText(dir, "lib/new.ex", "defmodule New do end\n");
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 9,
          survived: 1,
        }),
      },
    });
    const measuredModes: string[] = [];
    const adapter = makeAdapter({
      onMeasure: ({ run, outputPath }) => {
        measuredModes.push(run.mode);
        const mutants =
          run.mode === "new-files"
            ? [makeMutant("n1", "lib/new.ex", "missed")]
            : [makeMutant("w1", "lib/a.ex", "caught")];
        writeFileSync(outputPath, JSON.stringify({ partial: false, controlPassed: true, mutants }));
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        branch: "ticket/tighten-new-survivor",
        baseFiles: ["mix.exs", "lib/a.ex"],
        candidateFiles: ["mix.exs", "lib/a.ex", "lib/new.ex"],
        changedFiles: ["lib/new.ex"],
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return srcA;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(measuredModes).toEqual(["new-files"]);
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
  });

  test("ticket PR ratchet tightening passes when changed lines are killed and whole-scope improves with legacy survivors", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const srcA = "defmodule A do end\n";
    writeText(dir, "lib/b.ex", "defmodule B do end\n");
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 9,
          survived: 1,
        }),
      },
    });
    const measuredModes: string[] = [];
    const adapter = makeAdapter({
      onCount: ({ run }) => {
        const count = run.mode === "changed-lines" ? 1 : 10;
        return {
          ok: true,
          mode: "measured",
          expectedCount: count,
          testableCount: count,
          equivalentCount: 0,
          budgetCount: count,
        };
      },
      onMeasure: ({ run, outputPath }) => {
        measuredModes.push(run.mode);
        const mutants =
          run.mode === "changed-lines"
            ? [makeMutant("c1", "lib/a.ex", "caught")]
            : [
                ...Array.from({ length: 9 }, (_, i) => makeMutant(`w${i}`, "lib/a.ex", "caught")),
                makeMutant("legacy", "lib/b.ex", "missed"),
              ];
        writeFileSync(outputPath, JSON.stringify({ partial: false, controlPassed: true, mutants }));
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        branch: "ticket/tighten-clean",
        baseFiles: ["mix.exs", "lib/a.ex", "lib/b.ex"],
        candidateFiles: ["mix.exs", "lib/a.ex", "lib/b.ex"],
        changedFiles: ["lib/a.ex"],
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return srcA;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(measuredModes).toEqual(["changed-lines", "whole-scope"]);
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 90 });
  });

  test("test-only ticket PR ratchet tightening runs whole-scope alone and passes when tightened floor is met", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const srcA = "defmodule A do end\n";
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 9,
          survived: 1,
        }),
      },
    });
    const observedRunModes: string[] = [];
    const adapter = makeAdapter({
      onCount: ({ run }) => {
        observedRunModes.push(run.mode);
        return {
          ok: true,
          mode: "measured",
          expectedCount: 10,
          testableCount: 10,
          equivalentCount: 0,
          budgetCount: 10,
        };
      },
      onMeasure: ({ outputPath }) => {
        const mutants = [
          ...Array.from({ length: 9 }, (_, i) => makeMutant(`w${i}`, "lib/a.ex", "caught")),
          makeMutant("legacy", "lib/a.ex", "missed"),
        ];
        writeFileSync(outputPath, JSON.stringify({ partial: false, controlPassed: true, mutants }));
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        branch: "ticket/tighten-tests-only",
        baseFiles: ["mix.exs", "lib/a.ex"],
        candidateFiles: ["mix.exs", "lib/a.ex", "test/a_test.exs"],
        changedFiles: ["test/a_test.exs"],
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return srcA;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(observedRunModes).toEqual(["whole-scope"]);
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 90 });
  });

  test("over-budget ticket PR ratchet tightening sums PR and whole-scope counts and defers on normal lane in CI", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const srcA = "defmodule A do end\n";
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 9,
          survived: 1,
        }),
      },
    });
    const adapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "measured",
        expectedCount: 3,
        testableCount: 3,
        equivalentCount: 0,
        budgetCount: 3,
      }),
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "normal",
        branch: "ticket/tighten-over-budget",
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 5, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return srcA;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "deferred", kind: "slow-lane-required" });
    expect(res.result.engines?.[0]).toMatchObject({
      reason: "G6: eng-a mutant count 6 exceeds normalLane.budget 5",
    });
  });

  test("over-budget ticket PR ratchet tightening runs both phases on slow lane under 50-minute cap and shared clock", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const srcA = "defmodule A do end\n";
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 9,
          survived: 1,
        }),
      },
    });
    let nowMs = 1_000;
    const seenFlagLanes: { mode: string; lane: string }[] = [];
    const seenMeasureTimeouts: number[] = [];
    const adapter = makeAdapter({
      planRuns: (_sel: { readonly wholeFiles: readonly string[] }, lane: string) => [
        { id: "shared", mode: lane === "corpus" ? "whole-scope" : "changed-lines", files: ["lib/a.ex"] },
      ],
      onBuildFlags: ({ mode, lane }) => {
        seenFlagLanes.push({ mode, lane });
      },
      onCount: ({ run }) => {
        const count = run.mode === "changed-lines" ? 3 : 10;
        return {
          ok: true,
          mode: "measured",
          expectedCount: count,
          testableCount: count,
          equivalentCount: 0,
          budgetCount: 3,
        };
      },
      onMeasure: ({ run, outputPath, timeoutMs }) => {
        seenMeasureTimeouts.push(timeoutMs);
        if (run.mode === "changed-lines") {
          nowMs += 100_000;
          writeFileSync(
            outputPath,
            JSON.stringify({
              partial: false,
              controlPassed: true,
              mutants: Array.from({ length: 3 }, (_, i) => makeMutant(`c${i}`, "lib/a.ex", "caught")),
            }),
          );
        } else {
          writeFileSync(
            outputPath,
            JSON.stringify({
              partial: false,
              controlPassed: true,
              mutants: [
                ...Array.from({ length: 9 }, (_, i) => makeMutant(`w${i}`, "lib/a.ex", "caught")),
                makeMutant("legacy", "lib/a.ex", "missed"),
              ],
            }),
          );
        }
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "slow",
        branch: "ticket/tighten-slow-dual",
        now: () => new Date(nowMs),
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 5, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return srcA;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(seenFlagLanes).toEqual([
      { mode: "count", lane: "slow" },
      { mode: "count", lane: "corpus" },
      { mode: "measure", lane: "slow" },
      { mode: "measure", lane: "corpus" },
    ]);
    expect(seenMeasureTimeouts).toEqual([3_000_000, 2_900_000]);
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 90 });
  });

  test("ticket PR ratchet tightening fails before over-budget deferral when PR only-equivalents run is unresolved", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const srcA = "defmodule A do end\n";
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 9,
          survived: 1,
        }),
      },
    });
    const adapter = makeAdapter({
      onCount: ({ run, outputPath }) => {
        if (run.mode === "changed-lines") {
          writeFileSync(
            outputPath,
            JSON.stringify({
              partial: false,
              controlPassed: true,
              mutants: [makeMutant("eq1", "lib/a.ex", "equiv")],
            }),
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
        }
        return { ok: true, mode: "measured", expectedCount: 5, testableCount: 5, equivalentCount: 0, budgetCount: 5 };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "normal",
        branch: "ticket/tighten-pr-equiv-block",
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 2, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return srcA;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
  });

  test("ticket PR ratchet tightening fails when PR guard measured run returns failed-command", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const srcA = "defmodule A do end\n";
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 9,
          survived: 1,
        }),
      },
    });
    const adapter = makeAdapter({
      onMeasure: ({ run }) =>
        run.mode === "changed-lines" ? { ok: false, kind: "failed-command", reason: "guard crashed" } : { ok: true },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        branch: "ticket/tighten-guard-fail",
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return srcA;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command", reason: "guard crashed" });
  });

  test("ticket PR ratchet tightening fails when PR guard measured report contains unknown outcome", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const srcA = "defmodule A do end\n";
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 9,
          survived: 1,
        }),
      },
    });
    const adapter = makeAdapter({
      onMeasure: ({ run, outputPath }) => {
        const rawOutcome = run.mode === "changed-lines" ? "mystery" : "caught";
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            mutants: [makeMutant("m1", "lib/a.ex", rawOutcome)],
          }),
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        branch: "ticket/tighten-guard-unknown",
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return srcA;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(res.result.reason).toContain('unknown outcome "mystery"');
  });

  test("spec branch same-input profile update on PR normal lane runs whole-scope alone under corpus semantics", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const srcA = "defmodule A do end\n";
    const baseProf = makeProfile({
      profile: "product",
      engine: "eng-a",
      file: "lib/a.ex",
      content: srcA,
      killed: 4,
      survived: 1,
    });
    const candProf = { ...baseProf, evaluatedSha: SHA_EVAL, decision: "gate1.md#2" };
    const baseDoc = JSON.stringify({ version: 1, decision: "gate1.md#1", profiles: { "product:eng-a": baseProf } });
    const candDoc = JSON.stringify({ version: 1, decision: "gate1.md#2", profiles: { "product:eng-a": candProf } });
    const observedRunModes: string[] = [];
    const adapter = makeAdapter({
      onCount: ({ run }) => {
        observedRunModes.push(run.mode);
        return { ok: true, mode: "measured", expectedCount: 5, testableCount: 5, equivalentCount: 0, budgetCount: 5 };
      },
      onMeasure: ({ outputPath }) => {
        writeFileSync(
          outputPath,
          JSON.stringify({
            partial: false,
            controlPassed: true,
            mutants: [
              makeMutant("m1", "lib/a.ex", "caught"),
              makeMutant("m2", "lib/a.ex", "caught"),
              makeMutant("m3", "lib/a.ex", "caught"),
              makeMutant("m4", "lib/a.ex", "caught"),
              makeMutant("m5", "lib/a.ex", "missed"),
            ],
          }),
        );
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        branch: "spec/same-input-update",
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return srcA;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(observedRunModes).toEqual(["whole-scope"]);
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 80 });
  });

  test("corpus lane ratchet tightening runs whole-scope once without planning a PR guard phase", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const srcA = "defmodule A do end\n";
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 9,
          survived: 1,
        }),
      },
    });
    const observedRunModes: string[] = [];
    const adapter = makeAdapter({
      onCount: ({ run }) => {
        observedRunModes.push(run.mode);
        return { ok: true, mode: "measured", expectedCount: 1, testableCount: 1, equivalentCount: 0, budgetCount: 1 };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "corpus",
        branch: "ticket/tighten-corpus",
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return srcA;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(observedRunModes).toEqual(["whole-scope"]);
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 100 });
  });

  test("ticket PR ratchet tightening with empty PR pre-run count still verifies whole-scope floor", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const srcA = "defmodule A do end\n";
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 9,
          survived: 1,
        }),
      },
    });
    const adapter = makeAdapter({
      onCount: ({ run }) =>
        run.mode === "changed-lines"
          ? {
              ok: true,
              mode: "empty",
              expectedCount: 0,
              testableCount: 0,
              equivalentCount: 0,
              budgetCount: 0,
              reason: "no mutable lines",
            }
          : { ok: true, mode: "measured", expectedCount: 1, testableCount: 1, equivalentCount: 0, budgetCount: 1 },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        branch: "ticket/tighten-pr-empty",
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return srcA;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 100 });
  });

  test("ticket PR ratchet tightening fails as policy-refusal when whole-scope pre-run count is empty", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const srcA = "defmodule A do end\n";
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 9,
          survived: 1,
        }),
      },
    });
    const adapter = makeAdapter({
      onCount: ({ run }) =>
        run.mode === "changed-lines"
          ? { ok: true, mode: "measured", expectedCount: 1, testableCount: 1, equivalentCount: 0, budgetCount: 1 }
          : {
              ok: true,
              mode: "empty",
              expectedCount: 0,
              testableCount: 0,
              equivalentCount: 0,
              budgetCount: 0,
              reason: "no whole-scope mutants",
            },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        lane: "normal",
        branch: "ticket/tighten-whole-empty",
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return srcA;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(res.result.reason).toContain('empty selection cannot verify ratchet profile "product:eng-a"');
  });

  test("over-budget test-only ticket PR ratchet tightening runs whole-scope on slow lane", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    const srcA = "defmodule A do end\n";
    const baseDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 4,
          survived: 1,
        }),
      },
    });
    const candDoc = JSON.stringify({
      version: 1,
      decision: "gate1.md#1",
      profiles: {
        "product:eng-a": makeProfile({
          profile: "product",
          engine: "eng-a",
          file: "lib/a.ex",
          content: srcA,
          killed: 9,
          survived: 1,
        }),
      },
    });
    const adapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "measured",
        expectedCount: 10,
        testableCount: 10,
        equivalentCount: 0,
        budgetCount: 10,
      }),
      onMeasure: ({ outputPath }) => {
        const mutants = [
          ...Array.from({ length: 9 }, (_, i) => makeMutant(`w${i}`, "lib/a.ex", "caught")),
          makeMutant("legacy", "lib/a.ex", "missed"),
        ];
        writeFileSync(outputPath, JSON.stringify({ partial: false, controlPassed: true, mutants }));
        return { ok: true };
      },
    });
    const res = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "slow",
        branch: "ticket/tighten-slow-tests-only",
        baseFiles: ["mix.exs", "lib/a.ex"],
        candidateFiles: ["mix.exs", "lib/a.ex", "test/a_test.exs"],
        changedFiles: ["test/a_test.exs"],
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 2, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        adapters: [adapter],
        readGitBlob: async (sha: string, path: string) => {
          if (path === "lib/a.ex") return srcA;
          if (path === "superman.ratchet.json") return sha === SHA_BASE ? baseDoc : candDoc;
          return undefined;
        },
      }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 90 });
  });

  test("ticket 153: slow-lane per-engine n/a requires declaration and evaluates exactly once without inline aggregate re-evaluation", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    writeText(dir, "lib/a.ex", "defmodule A do end\n");
    const adapter = makeAdapter({
      onCount: () => ({
        ok: true,
        mode: "measured",
        expectedCount: 2,
        testableCount: 2,
        equivalentCount: 0,
        budgetCount: 2,
      }),
    });

    const undeclaredNoFiles = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "slow",
        baseFiles: ["mix.exs"],
        candidateFiles: ["mix.exs"],
        changedFiles: [],
        adapters: [adapter],
        gateDeclarations: [],
      }),
    );
    expect(undeclaredNoFiles.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(undeclaredNoFiles.result.reason).toContain("undeclared n/a");

    const undeclaredWithinBudget = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "slow",
        baseFiles: ["mix.exs", "lib/a.ex"],
        candidateFiles: ["mix.exs", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        adapters: [adapter],
        gateDeclarations: [],
      }),
    );
    expect(undeclaredWithinBudget.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(undeclaredWithinBudget.result.reason).toContain("undeclared n/a");

    const decls = [
      { gate: "G6", engine: "eng-a", stage: "ci" as const, leg: "linux-arm64", status: "n/a" as const, reason: "ok" },
    ];
    let evalCount = 0;
    const origFind = decls.find.bind(decls);
    decls.find = ((...args: Parameters<typeof origFind>) => {
      evalCount += 1;
      return origFind(...args);
    }) as typeof decls.find;

    const declaredWithinBudget = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "slow",
        baseFiles: ["mix.exs", "lib/a.ex"],
        candidateFiles: ["mix.exs", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        mutationEngines: [
          {
            language: "elixir",
            tool: "eng-a",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
        adapters: [adapter],
        gateDeclarations: decls,
      }),
    );
    expect(declaredWithinBudget.result).toMatchObject({ gate: "G6", status: "n/a" });
    expect(declaredWithinBudget.result.reason).toContain("within normalLane.budget 10");
    expect(evalCount).toBe(1);

    const onlyEquivAdapter = makeAdapter({
      onCount: ({ outputPath }) => {
        writeFileSync(
          outputPath,
          JSON.stringify({ partial: false, controlPassed: true, mutants: [makeMutant("m1", "lib/a.ex", "equiv")] }),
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
    });
    const undeclaredNoMeasured = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        lane: "slow",
        baseFiles: ["mix.exs", "lib/a.ex"],
        candidateFiles: ["mix.exs", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        adapters: [onlyEquivAdapter],
        gateDeclarations: [],
      }),
    );
    expect(undeclaredNoMeasured.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(undeclaredNoMeasured.result.reason).toContain("undeclared n/a");
  });

  test("ticket 153: all-delegated aggregate performs zero inline aggregate evaluations and empty engines fails closed", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    writeText(dir, "lib/a.ex", "defmodule A do end\n");
    const adapter = makeAdapter({ canonicalLeg: "linux-arm64" });
    const engineDecl = {
      gate: "G6",
      engine: "eng-a",
      stage: "ci" as const,
      leg: "macos-arm64",
      status: "n/a" as const,
      delegatedTo: "linux-arm64",
      reason: "runs on linux-arm64",
    };
    const decls = [engineDecl];
    let evalCount = 0;
    const origFind = decls.find.bind(decls);
    decls.find = ((...args: Parameters<typeof origFind>) => {
      evalCount += 1;
      return origFind(...args);
    }) as typeof decls.find;

    const delegated = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        leg: "macos-arm64",
        baseFiles: ["mix.exs", "lib/a.ex"],
        candidateFiles: ["mix.exs", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        adapters: [adapter],
        gateDeclarations: decls,
      }),
    );
    expect(delegated.result).toMatchObject({
      gate: "G6",
      status: "n/a",
      reason: "all declared mutation engines delegated on this leg",
    });
    expect(evalCount).toBe(1);

    const emptyRes = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        baseFiles: [],
        candidateFiles: [],
        changedFiles: [],
        mutationEngines: [],
        detectedLanguages: [],
        adapters: [],
        gateDeclarations: [{ gate: "G6", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "unmeasured" }],
      }),
    );
    expect(emptyRes.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(emptyRes.result.reason).toContain("at least one N/A engine entry");

    const directDecls = [
      { gate: "G6", stage: "ci" as const, leg: "linux-arm64", status: "n/a" as const, reason: "declared (gate1.md#1)" },
    ];
    let directEvalCount = 0;
    const origDirectFind = directDecls.find.bind(directDecls);
    directDecls.find = ((...args: Parameters<typeof origDirectFind>) => {
      directEvalCount += 1;
      return origDirectFind(...args);
    }) as typeof directDecls.find;

    const directNaRes = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        baseFiles: ["pyproject.toml"],
        candidateFiles: ["pyproject.toml"],
        changedFiles: [],
        mutationEnabled: false,
        mutationEngines: [{ language: "python", status: "n/a", reason: "no python mutation engine" }],
        detectedLanguages: ["python"],
        adapters: [],
        gateDeclarations: directDecls,
      }),
    );
    expect(directNaRes.result).toMatchObject({
      gate: "G6",
      status: "n/a",
      reason: "python: no python mutation engine",
      engines: [],
    });
    expect(directEvalCount).toBe(0);

    const enabledNaRes = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        baseFiles: ["src/a.ts"],
        candidateFiles: ["src/a.ts"],
        changedFiles: ["src/a.ts"],
        mutationEnabled: true,
        mutationEngines: [{ language: "ts", status: "n/a", reason: "Deno-only repo without active TS engine" }],
        detectedLanguages: ["ts"],
        adapters: [],
        gateDeclarations: directDecls,
      }),
    );
    expect(enabledNaRes.result).toMatchObject({
      gate: "G6",
      status: "n/a",
      reason: "ts: Deno-only repo without active TS engine",
      engines: [],
    });

    const enabledNaMissingLang = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        baseFiles: ["src/a.ts", "Cargo.toml"],
        candidateFiles: ["src/a.ts", "Cargo.toml"],
        changedFiles: ["src/a.ts"],
        mutationEnabled: true,
        mutationEngines: [{ language: "ts", status: "n/a", reason: "no TS engine" }],
        detectedLanguages: ["ts", "rust"],
        adapters: [],
        gateDeclarations: directDecls,
      }),
    );
    expect(enabledNaMissingLang.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(enabledNaMissingLang.result.reason).toContain("rust");

    const enabledEmptyRes = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        baseFiles: [],
        candidateFiles: [],
        changedFiles: [],
        mutationEnabled: true,
        mutationEngines: [],
        detectedLanguages: [],
        adapters: [],
        gateDeclarations: directDecls,
      }),
    );
    expect(enabledEmptyRes.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(enabledEmptyRes.result.reason).toContain("/gates/mutation/engines");
    expect(enabledEmptyRes.result.reason).toContain("requires at least one engine entry");

    const disabledMixedRes = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        baseFiles: ["src/a.ts"],
        candidateFiles: ["src/a.ts"],
        changedFiles: [],
        mutationEnabled: false,
        mutationEngines: [
          { language: "python", status: "n/a", reason: "no python engine" },
          { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] },
        ],
        detectedLanguages: ["ts"],
        adapters: [],
        gateDeclarations: directDecls,
      }),
    );
    expect(disabledMixedRes.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(disabledMixedRes.result.reason).toContain("active engine declarations are not allowed");

    const enabledNaWithRatchet = await executeMutationEngineSeam(
      makeCtx(dir, {
        stage: "ci",
        baseFiles: ["src/a.ts"],
        candidateFiles: ["src/a.ts", "superman.ratchet.json"],
        changedFiles: ["src/a.ts"],
        mutationEnabled: true,
        mutationEngines: [{ language: "ts", status: "n/a", reason: "no TS engine" }],
        detectedLanguages: ["ts"],
        adapters: [],
        gateDeclarations: directDecls,
        readGitBlob: async (_sha, path) => (path === "superman.ratchet.json" ? "{}" : undefined),
      }),
    );
    expect(enabledNaWithRatchet.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(enabledNaWithRatchet.result.reason).toContain("forbids superman.ratchet.json");
  });

  test("ticket 153: mixed measured plus n/a aggregate evaluates n/a engine once and fails when undeclared", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    writeText(dir, "lib/a.ex", "defmodule A do end\n");
    writeText(dir, "Cargo.toml", '[package]\nname = "demo"\nversion = "0.1.0"\n');
    writeText(dir, "src/lib.rs", "pub fn f() {}\n");
    const exAdapter = makeAdapter({ name: "eng-ex", language: "elixir", canonicalLeg: "linux-arm64" });
    const rsAdapter = makeAdapter({ name: "eng-rs", language: "rust", canonicalLeg: "linux-arm64" });
    const shared = {
      stage: "ci" as const,
      leg: "linux-arm64",
      baseFiles: ["mix.exs", "lib/a.ex", "Cargo.toml", "src/lib.rs"],
      candidateFiles: ["mix.exs", "lib/a.ex", "Cargo.toml", "src/lib.rs"],
      changedFiles: ["lib/a.ex"],
      lockTools: { "eng-ex": "1.0.0", "eng-rs": "1.0.0" },
      mutationEngines: [
        {
          language: "elixir" as const,
          tool: "eng-ex",
          scope: ["lib/**/*.ex"],
          options: [],
          leg: "linux-arm64" as const,
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
        {
          language: "rust" as const,
          tool: "eng-rs",
          scope: ["src/**/*.rs"],
          options: [],
          leg: "linux-arm64" as const,
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
      adapters: [exAdapter, rsAdapter],
    };

    const undeclared = await executeMutationEngineSeam(makeCtx(dir, { ...shared, gateDeclarations: [] }));
    expect(undeclared.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(undeclared.result.reason).toContain("undeclared n/a");

    const decls = [
      {
        gate: "G6",
        engine: "eng-rs",
        stage: "ci" as const,
        leg: "linux-arm64",
        status: "n/a" as const,
        reason: "unchanged rust scope",
      },
    ];
    let evalCount = 0;
    const origFind = decls.find.bind(decls);
    decls.find = ((...args: Parameters<typeof origFind>) => {
      evalCount += 1;
      return origFind(...args);
    }) as typeof decls.find;

    const declared = await executeMutationEngineSeam(makeCtx(dir, { ...shared, gateDeclarations: decls }));
    expect(declared.result).toMatchObject({ gate: "G6", status: "pass" });
    expect(evalCount).toBe(1);
    const subs = declared.result.engines as { engine: string; status: string }[];
    expect(subs.find((s) => s.engine === "eng-ex")?.status).toBe("pass");
    expect(subs.find((s) => s.engine === "eng-rs")?.status).toBe("n/a");
  });

  test("ticket 153: Stryker per-engine n/a inside mixed leg fails when undeclared and uses declared reason when declared", async () => {
    const dir = makeTempDir();
    setupElixir(dir);
    writeText(dir, "package.json", JSON.stringify({ devDependencies: { "@stryker-mutator/core": "10.1.1" } }));
    writeText(dir, "node_modules/@stryker-mutator/core/package.json", JSON.stringify({ version: "10.1.1" }));
    writeText(dir, "src/a.ts", "export const x = 1;\n");
    const shared = {
      baseFiles: ["mix.exs", "lib/a.ex", "package.json", "src/a.ts"],
      candidateFiles: ["mix.exs", "lib/a.ex", "package.json", "src/a.ts"],
      changedFiles: ["lib/a.ex"],
      mutationEngines: [
        { language: "ts" as const, tool: "stryker", scope: ["src/**/*.ts"], options: [] },
        {
          language: "elixir" as const,
          tool: "eng-a",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
      runStrykerEngine: async () => ({
        result: { gate: "G6", status: "n/a" as const },
      }),
    };

    const undeclared = await executeMutationEngineSeam(makeCtx(dir, { ...shared, gateDeclarations: [] }));
    expect(undeclared.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(undeclared.result.reason).toContain("no Stryker mutation scope");

    const declared = await executeMutationEngineSeam(
      makeCtx(dir, {
        ...shared,
        gateDeclarations: [
          { gate: "G6", engine: "stryker", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "declared ts na" },
        ],
      }),
    );
    expect(declared.result).toMatchObject({ gate: "G6", status: "pass" });
    const subs = declared.result.engines as { engine: string; status: string; reason?: string }[];
    expect(subs.find((s) => s.engine === "stryker")).toMatchObject({ status: "n/a", reason: "declared ts na" });

    const invalidEnabled = await executeMutationEngineSeam(
      makeCtx(dir, {
        ...shared,
        mutationEnabled: false,
      }),
    );
    expect(invalidEnabled.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });

    writeText(dir, "superman.ratchet.json", "{}");
    const diskRatchet = await executeMutationEngineSeam(
      makeCtx(dir, {
        baseFiles: ["pyproject.toml"],
        candidateFiles: ["pyproject.toml", "superman.ratchet.json"],
        changedFiles: [],
        mutationEngines: [{ language: "python", status: "n/a", reason: "unmeasured" }],
        detectedLanguages: ["python"],
        adapters: [],
      }),
    );
    expect(diskRatchet.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(diskRatchet.result.reason).toContain("superman.ratchet.json");

    const ticketTransition = await executeMutationEngineSeam(
      makeCtx(dir, {
        branch: "ticket/sample-01",
        baseFiles: ["pyproject.toml"],
        candidateFiles: ["pyproject.toml", "superman.config.json"],
        changedFiles: ["superman.config.json"],
        mutationEngines: [{ language: "python", status: "n/a", reason: "unmeasured" }],
        detectedLanguages: ["python"],
        adapters: [],
        readGitBlob: async (sha: string, path: string) =>
          sha === SHA_EVAL && path === "superman.config.json"
            ? JSON.stringify({
                gates: { mutation: { enabled: false, engines: [{ language: "python", status: "n/a", reason: "u" }] } },
              })
            : undefined,
      }),
    );
    expect(ticketTransition.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(ticketTransition.result.reason).toContain("spec-kind PR");
  });
});
