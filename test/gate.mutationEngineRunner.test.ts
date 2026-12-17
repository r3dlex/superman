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
import { afterEach, expect, test } from "vitest";
import { loadConfig } from "../src/config.ts";
import type {
  EngineMutantRecord,
  EnginePreRunCountResult,
  EngineRunSpec,
  MutationEngineAdapter,
  MutationEngineConfigEntry,
} from "../src/gates/mutationEngine.ts";
import {
  detectRepositoryLanguages,
  executeMutationEngineSeam,
  type MutationEngineSeamContext,
  readDiskBytes,
} from "../src/gates/mutationEngineRunner.ts";
import type { GateStatusDeclaration } from "../src/gates/qualityPolicy.ts";
import { computeSourceDigest, type QualityProfileRecord, sha256Hex } from "../src/gates/qualityRecord.ts";
import { executeStageG6, type StageMutationContext } from "../src/gates/stageMutation.ts";
import { evaluateFullStageQuality } from "../src/gates/stageQuality.ts";
import { configTemplate } from "../src/templates/config.ts";
import { nodeHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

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
  onControl?: () => { ok: true } | { ok: false; kind: "failed-command"; reason: string };
  planRuns?: MutationEngineAdapter["planRuns"];
  onCount?: (ctx: { run: EngineRunSpec; outputPath: string; argv: readonly string[] }) => EnginePreRunCountResult;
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
    runControl: async () => (options.onControl ? options.onControl() : { ok: true }),
    ...(options.planRuns ? { planRuns: options.planRuns } : {}),
    buildRequiredFlags: ({
      mode,
      run,
      outputPath,
    }: {
      mode: "count" | "measure";
      run: EngineRunSpec;
      outputPath: string;
    }) => ["--mode", mode, "--run", run.id, "--out", outputPath],
    runPreRunCount: async ({
      run,
      outputPath,
      argv,
    }: {
      run: EngineRunSpec;
      outputPath: string;
      argv: readonly string[];
    }) => {
      if (options.onCount) return options.onCount({ run, outputPath, argv });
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
        makeMutant(`m${i}`, "lib/a.ex", "missed", withCritical && i === 0 ? { critical: "critical-path" } : undefined),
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
      return { ok: true, mode: "measured", expectedCount: 50, testableCount: 50, equivalentCount: 0, budgetCount: 50 };
    },
  });
  const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
  expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
  expect(res.result.reason).toContain("only-equivalent");
});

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

test("empty mutationEngines with no detected languages reports fallback n/a reason", async () => {
  const dir = makeTempDir();
  const res = await executeMutationEngineSeam(
    makeCtx(dir, {
      baseFiles: [],
      candidateFiles: [],
      changedFiles: [],
      mutationEngines: [],
    }),
  );
  expect(res.result).toMatchObject({ gate: "G6", status: "n/a", reason: "all detected languages declared n/a" });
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

test.each([
  { label: "zero expectedCount", expectedCount: 0, testableCount: 1 },
  { label: "fractional expectedCount", expectedCount: 1.5, testableCount: 1 },
  { label: "zero testableCount", expectedCount: 1, testableCount: 0 },
  { label: "fractional testableCount", expectedCount: 1, testableCount: 1.5 },
])("pre-run count refuses measured mode with $label", async ({ expectedCount, testableCount }) => {
  const dir = makeTempDir();
  setupElixir(dir);
  const adapter = makeAdapter({
    onCount: () => ({
      ok: true,
      mode: "measured",
      expectedCount,
      testableCount,
      equivalentCount: 0,
      budgetCount: 0,
    }),
  });
  const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
  expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(res.result.reason).toContain("expectedCount >= 1 and testableCount >= 1");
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

function makeStageQualityFixture(options: {
  engines?: MutationEngineConfigEntry[];
  delegationsContent?: string;
  lockContent?: string;
}): { root: string; baseSha: string; headSha: string } {
  const root = initRepo("superman-sq-eng-");
  tempDirs.push(root);
  const cfg = JSON.parse(
    configTemplate({
      repo: "acme/poly",
      approver: "alice",
      appId: 123456,
      appSlug: "acme-bot",
      repoKind: "polyglot",
      requiredChecks: [
        { workflow: ".github/workflows/superman.yml", job: "gates (ubuntu-24.04)", app: "github-actions" },
      ],
      mutationEngines: options.engines,
    } as unknown as Parameters<typeof configTemplate>[0]),
  ) as { gates: Record<string, unknown> };
  cfg.gates.typecheck = ["true"];
  cfg.gates.lint = ["true"];
  cfg.gates.test = ["true"];
  writeText(root, "superman.config.json", `${JSON.stringify(cfg, null, 2)}\n`);
  writeText(
    root,
    ".superman/ci/bootstrap.json",
    JSON.stringify({
      version: 1,
      tools: {},
      declarations: [{ gate: "G6", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "bootstrap na" }],
      stages: {
        "pre-pr": ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
        ci: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
        nightly: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
      },
    }),
  );
  if (options.delegationsContent !== undefined) {
    writeText(root, ".superman/ci/mutation-delegations.json", options.delegationsContent);
  }
  if (options.lockContent !== undefined) {
    writeText(root, "superman.lock.json", options.lockContent);
  }
  writeText(
    root,
    ".superman/ci/tool-assets.json",
    JSON.stringify({
      deno: {
        version: "2.9.8",
        "linux-arm64": {
          url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-aarch64-unknown-linux-gnu.zip",
          sha256: SHA_HASH,
          status: "accepted",
          approval: "gate1.md#1",
        },
      },
    }),
  );
  writeText(root, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(root, "lib/a.ex", "defmodule A do def f, do: 1 end\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const baseSha = git(root, "rev-parse", "HEAD");
  writeText(root, "lib/a.ex", "defmodule A do def f, do: 2 end\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "head");
  const headSha = git(root, "rev-parse", "HEAD");
  return { root, baseSha, headSha };
}

test.each([
  { label: "malformed delegations JSON", content: "{bad", expected: "mutation-delegations.json" },
  {
    label: "invalid delegation entry",
    content: JSON.stringify({ version: 1, declarations: [{ gate: "BAD" }] }),
    expected: "GC01:",
  },
])("stageQuality refuses $label", async ({ content, expected }) => {
  const { root, baseSha, headSha } = makeStageQualityFixture({ delegationsContent: content });
  const loaded = loadConfig(root);
  const res = await evaluateFullStageQuality({
    root,
    stage: "ci",
    gate: "G6",
    baseSha,
    evaluatedSha: headSha,
    branch: "ticket/sample-01",
    leg: "linux-arm64",
    config: loaded.config,
    host: nodeHost(),
    env: {},
    now: () => new Date("2026-12-16T00:00:00Z"),
  });
  expect(res.code).toBe(1);
  expect(res.results[0]?.reason).toContain(expected);
});

function makeTwoEngineStageQualityRepo(): { root: string; baseSha: string; headSha: string } {
  const engines: MutationEngineConfigEntry[] = [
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
  ];
  return makeStageQualityFixture({
    engines,
    delegationsContent: JSON.stringify({
      version: 1,
      declarations: [
        {
          gate: "G6",
          engine: "eng-rs",
          stage: "ci",
          leg: "linux-arm64",
          status: "n/a",
          delegatedTo: "linux-x64",
          reason: "rust runs on x64",
        },
      ],
    }),
    lockContent: JSON.stringify({
      version: 1,
      pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
      overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
      tools: { "eng-a": "1.0.0", "eng-rs": "2.0.0" },
    }),
  });
}

test("stageQuality collects multi-engine tool versions and omits delegated engines without versions", async () => {
  const { root, baseSha, headSha } = makeTwoEngineStageQualityRepo();
  const loaded = loadConfig(root);
  const multiRes = await evaluateFullStageQuality({
    root,
    stage: "ci",
    gate: "G6",
    baseSha,
    evaluatedSha: headSha,
    branch: "ticket/sample-01",
    leg: "linux-arm64",
    config: loaded.config,
    mutationAdapters: [
      makeAdapter({ name: "eng-a", language: "elixir" }),
      makeAdapter({ name: "eng-rs", language: "rust", canonicalLeg: "linux-x64" }),
    ],
    host: nodeHost(),
    env: {},
    now: () => new Date("2026-12-16T00:00:00Z"),
  } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
  expect(multiRes.code).toBe(0);
  expect(multiRes.tools["eng-a"]).toBe("1.0.0");
  expect(Object.hasOwn(multiRes.tools, "eng-rs")).toBe(false);
});

test("stageQuality collects single legacy Stryker engine version when engines array is absent", async () => {
  const root = initRepo("superman-sq-stryker-");
  tempDirs.push(root);
  writeText(
    root,
    "superman.config.json",
    configTemplate({
      repo: "acme/ts",
      approver: "alice",
      appId: 123456,
      appSlug: "acme-bot",
      repoKind: "ts",
      requiredChecks: [
        { workflow: ".github/workflows/superman.yml", job: "gates (ubuntu-24.04)", app: "github-actions" },
      ],
    }),
  );
  writeText(
    root,
    ".superman/ci/bootstrap.json",
    JSON.stringify({
      version: 1,
      tools: {},
      declarations: [{ gate: "G6", stage: "pre-pr", leg: "linux-x64", status: "n/a", reason: "empty" }],
      stages: {
        "pre-pr": ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
        ci: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
        nightly: ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"],
      },
    }),
  );
  writeText(root, "src/a.ts", "export const a = 1;\n");
  writeText(root, "stryker.config.json", JSON.stringify({ testRunner: "vitest" }));
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const baseSha = git(root, "rev-parse", "HEAD");
  writeText(root, "src/a.ts", "export const a = 2;\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "head");
  const headSha = git(root, "rev-parse", "HEAD");
  const loaded = loadConfig(root);
  const res = await evaluateFullStageQuality({
    root,
    stage: "pre-pr",
    gate: "G6",
    baseSha,
    evaluatedSha: headSha,
    branch: "ticket/sample-01",
    leg: "linux-x64",
    config: loaded.config,
    host: nodeHost(),
    env: {},
    now: () => new Date("2026-12-16T00:00:00Z"),
  });
  const firstResult = res.results[0] as Record<string, unknown> | undefined;
  expect(firstResult?.engine).toBe("stryker");
  expect(res.results[0]?.toolVersion).toBeUndefined();
  expect(firstResult?.engines).toBeUndefined();
  expect(res.tools.stryker).toBe("10.1.1");
});

test("stageQuality uses SUPERMAN_MUTATION_ENGINE fallback in slow lane and records single engine version", async () => {
  const { root, baseSha, headSha } = makeTwoEngineStageQualityRepo();
  const loaded = loadConfig(root);
  const slowEnvRes = await evaluateFullStageQuality({
    root,
    stage: "ci",
    gate: "G6",
    mutationLane: "slow",
    baseSha,
    evaluatedSha: headSha,
    branch: "ticket/sample-01",
    leg: "linux-arm64",
    config: loaded.config,
    mutationAdapters: [makeAdapter({ name: "eng-a", language: "elixir" })],
    host: nodeHost(),
    env: { SUPERMAN_MUTATION_ENGINE: "eng-a" },
    now: () => new Date("2026-12-16T00:00:00Z"),
  } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
  expect(slowEnvRes.code).toBe(0);
  expect(slowEnvRes.results[0]).toMatchObject({ gate: "G6", status: "n/a", engine: "eng-a" });
  expect(slowEnvRes.tools["eng-a"]).toBe("1.0.0");
});

test("stageQuality forwards affectedModel provider ids to mutation engine language checks", async () => {
  const { root, baseSha, headSha } = makeTwoEngineStageQualityRepo();
  const loaded = loadConfig(root);
  const csharpFail = await evaluateFullStageQuality({
    root,
    stage: "ci",
    gate: "G6",
    baseSha,
    evaluatedSha: headSha,
    branch: "ticket/sample-01",
    leg: "linux-arm64",
    config: loaded.config,
    mutationAdapters: [makeAdapter({ name: "eng-a", language: "elixir" })],
    affectedModel: {
      mode: "affected",
      providers: [{ id: "csharp", detected: true, status: "ok", targets: [] }],
      criticalAcceptance: { cases: [] },
      execution: { cacheReuseAllowed: false, freshOnlyGates: [] },
      targets: [],
      changedFiles: [],
      ignoredFiles: [],
      forceFull: null,
      typecheckFallback: null,
      snapshotHash: `sha256-${SHA_HASH}`,
    },
    host: nodeHost(),
    env: {},
    now: () => new Date("2026-12-16T00:00:00Z"),
  } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
  expect(csharpFail.code).toBe(1);
  expect(csharpFail.results[0]?.reason).toContain("csharp");
});

test("stageQuality fails G6 with missing version pin when superman.lock.json is malformed", async () => {
  const { root, baseSha, headSha } = makeStageQualityFixture({
    engines: [
      {
        language: "elixir",
        tool: "eng-a",
        scope: ["lib/**/*.ex"],
        options: [],
        normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
      },
    ],
    lockContent: "{bad-lock",
  });
  const loaded = loadConfig(root);
  const res = await evaluateFullStageQuality({
    root,
    stage: "ci",
    gate: "G6",
    baseSha,
    evaluatedSha: headSha,
    branch: "ticket/sample-01",
    leg: "linux-arm64",
    config: loaded.config,
    mutationAdapters: [makeAdapter({ name: "eng-a", language: "elixir" })],
    host: nodeHost(),
    env: {},
    now: () => new Date("2026-12-16T00:00:00Z"),
  } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
  expect(res.code).toBe(1);
  expect(res.results[0]?.reason).toContain("missing version pin");
  expect(Object.hasOwn(res.tools, "eng-a")).toBe(false);
});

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
  const candText = JSON.stringify({ version: 1, decision: "gate1.md#2", profiles: { "product:eng-a": refreshedProf } });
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

test("candidate ratchet tightening in PR normal lane switches to whole-scope and verifies tightened floor", async () => {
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
  expect(observedRunModes).toEqual(["whole-scope"]);
  expect(res.result).toMatchObject({ gate: "G6", status: "pass", score: 100 });
});

test("stageQuality base ratchet read-back rejects tampered engine-scoped product profile", async () => {
  const { root, baseSha, headSha } = makeStageQualityFixture({
    engines: [
      {
        language: "elixir",
        tool: "eng-a",
        scope: ["lib/**/*.ex"],
        options: [],
        normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
      },
    ],
  });
  const badBaseRatchet = JSON.stringify({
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
  writeText(root, "superman.ratchet.json", badBaseRatchet);
  git(root, "add", "superman.ratchet.json");
  git(root, "commit", "-qm", "tampered ratchet");
  const tamperedSha = git(root, "rev-parse", "HEAD");
  const loaded = loadConfig(root);
  const res = await evaluateFullStageQuality({
    root,
    stage: "ci",
    gate: "G6",
    baseSha: tamperedSha,
    evaluatedSha: headSha,
    branch: "ticket/sample-01",
    leg: "linux-arm64",
    config: loaded.config,
    mutationAdapters: [makeAdapter({ name: "eng-a", language: "elixir" })],
    host: nodeHost(),
    env: {},
    now: () => new Date("2026-12-16T00:00:00Z"),
  } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
  expect(res.code).toBe(1);
  expect(res.results[0]?.reason).toContain("invalid base superman.ratchet.json product:eng-a profile");
  expect(baseSha).not.toBe(tamperedSha);
});

test.each([
  { label: "zero expectedCount", expectedCount: 0, equivalentCount: 0, expectedReason: "expectedCount >= 1" },
  { label: "fractional expectedCount", expectedCount: 1.5, equivalentCount: 1.5, expectedReason: "expectedCount >= 1" },
  {
    label: "mismatched equivalentCount",
    expectedCount: 2,
    equivalentCount: 1,
    expectedReason: "does not match expectedCount",
  },
])("only-equivalents report validation rejects $label", async ({ expectedCount, equivalentCount, expectedReason }) => {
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
});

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
        JSON.stringify({ partial: false, controlPassed: true, mutants: [makeMutant("m1", "lib/escape.ex", "missed")] }),
        "utf8",
      );
      return { ok: true };
    },
  });
  const res = await executeMutationEngineSeam(makeCtx(dir, { adapters: [adapter] }));
  expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(res.result.reason).toContain("missing source file");
});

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

test("readDiskBytes refuses unsafe relative paths with traversal", () => {
  const dir = makeTempDir();
  setupElixir(dir);
  expect(readDiskBytes(dir, "../escape.ex")).toBeUndefined();
});

test("readDiskBytes refuses non-canonical parent-segment path resolving inside scanRoot", () => {
  const dir = makeTempDir();
  setupElixir(dir);
  expect(readDiskBytes(dir, "lib/../lib/a.ex")).toBeUndefined();
});

test("readDiskBytes refuses file symlink even when target lies inside scanRoot", () => {
  const dir = makeTempDir();
  setupElixir(dir);
  symlinkSync(join(dir, "lib", "a.ex"), join(dir, "lib", "link.ex"));
  expect(readDiskBytes(dir, "lib/link.ex")).toBeUndefined();
});

test("readDiskBytes refuses regular file accessed through symlinked parent directory escaping scanRoot", () => {
  const dir = makeTempDir();
  const outside = makeTempDir();
  setupElixir(dir);
  writeText(outside, "secret.ex", "defmodule Secret do end\n");
  symlinkSync(outside, join(dir, "lib", "ext"));
  expect(readDiskBytes(dir, "lib/ext/secret.ex")).toBeUndefined();
});

test("ratchet pre-run check validates profile disposition assumption files from git blobs", async () => {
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

test("ratchet pre-run read-back reads base profile blobs from baseSha and candidate blobs from evaluatedSha", async () => {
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
        killed: 1,
        survived: 0,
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
        killed: 1,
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

test("stageQuality base ratchet read-back rejects tampered engine-scoped broad profile", async () => {
  const { root, headSha } = makeStageQualityFixture({
    engines: [
      {
        language: "elixir",
        tool: "eng-a",
        scope: ["lib/**/*.ex"],
        options: [],
        normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
      },
    ],
  });
  const badBroadRatchet = JSON.stringify({
    version: 1,
    decision: "gate1.md#1",
    profiles: {
      "broad:eng-a": makeProfile({
        profile: "broad",
        engine: "eng-a",
        file: "lib/a.ex",
        content: "defmodule Tampered do end\n",
        killed: 1,
        survived: 0,
      }),
    },
  });
  writeText(root, "superman.ratchet.json", badBroadRatchet);
  git(root, "add", "superman.ratchet.json");
  git(root, "commit", "-qm", "tampered broad ratchet");
  const tamperedSha = git(root, "rev-parse", "HEAD");
  const loaded = loadConfig(root);
  const res = await evaluateFullStageQuality({
    root,
    stage: "ci",
    gate: "G6",
    baseSha: tamperedSha,
    evaluatedSha: headSha,
    branch: "ticket/sample-01",
    leg: "linux-arm64",
    config: loaded.config,
    mutationAdapters: [makeAdapter({ name: "eng-a", language: "elixir" })],
    host: nodeHost(),
    env: {},
    now: () => new Date("2026-12-16T00:00:00Z"),
  } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
  expect(res.code).toBe(1);
  expect(res.results[0]?.reason).toContain("invalid base superman.ratchet.json broad:eng-a profile");
});

test("stageQuality base ratchet read-back validates engine profiles in sorted key order", async () => {
  const { root, headSha } = makeStageQualityFixture({
    engines: [
      {
        language: "elixir",
        tool: "eng-a",
        scope: ["lib/**/*.ex"],
        options: [],
        normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
      },
    ],
  });
  const multiTampered = JSON.stringify({
    version: 1,
    decision: "gate1.md#1",
    profiles: {
      "product:z-eng": makeProfile({
        profile: "product",
        engine: "z-eng",
        file: "lib/a.ex",
        content: "tampered-z\n",
        killed: 1,
        survived: 0,
      }),
      "product:a-eng": makeProfile({
        profile: "product",
        engine: "a-eng",
        file: "lib/a.ex",
        content: "tampered-a\n",
        killed: 1,
        survived: 0,
      }),
    },
  });
  writeText(root, "superman.ratchet.json", multiTampered);
  git(root, "add", "superman.ratchet.json");
  git(root, "commit", "-qm", "unsorted tampered ratchets");
  const tamperedSha = git(root, "rev-parse", "HEAD");
  const loaded = loadConfig(root);
  const res = await evaluateFullStageQuality({
    root,
    stage: "ci",
    gate: "G6",
    baseSha: tamperedSha,
    evaluatedSha: headSha,
    branch: "ticket/sample-01",
    leg: "linux-arm64",
    config: loaded.config,
    mutationAdapters: [makeAdapter({ name: "eng-a", language: "elixir" })],
    host: nodeHost(),
    env: {},
    now: () => new Date("2026-12-16T00:00:00Z"),
  } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
  expect(res.code).toBe(1);
  expect(res.results[0]?.reason).toContain("invalid base superman.ratchet.json product:a-eng profile");
});

test("stageQuality base ratchet read-back skips bounded profiles while validating engine profiles", async () => {
  const { root } = makeStageQualityFixture({
    engines: [
      {
        language: "elixir",
        tool: "eng-a",
        scope: ["lib/**/*.ex"],
        options: [],
        normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
      },
    ],
    lockContent: JSON.stringify({
      version: 1,
      pocock: { repo: "mattpocock/skills", sha: "0".repeat(40), files: {} },
      overlay: { repo: "r3dlex/superman", version: "0.1.0", files: {} },
      tools: { "eng-a": "1.0.0" },
    }),
  });
  const srcA = readFileSync(join(root, "lib/a.ex"), "utf8");
  const ratchetWithBounded = JSON.stringify({
    version: 1,
    decision: "gate1.md#1",
    profiles: {
      bounded: {
        ...makeProfile({
          profile: "product",
          engine: "stryker",
          file: "src/nonexistent.ts",
          content: "ghost\n",
          killed: 1,
          survived: 0,
        }),
        profile: "bounded",
        lane: "bounded",
      },
      "product:eng-a": makeProfile({
        profile: "product",
        engine: "eng-a",
        file: "lib/a.ex",
        content: srcA,
        killed: 1,
        survived: 0,
      }),
    },
  });
  writeText(root, "superman.ratchet.json", ratchetWithBounded);
  git(root, "add", "superman.ratchet.json");
  git(root, "commit", "-qm", "bounded + valid engine profile");
  const commitSha = git(root, "rev-parse", "HEAD");
  const loaded = loadConfig(root);
  const res = await evaluateFullStageQuality({
    root,
    stage: "ci",
    gate: "G6",
    baseSha: commitSha,
    evaluatedSha: commitSha,
    branch: "ticket/sample-01",
    leg: "linux-arm64",
    config: loaded.config,
    mutationAdapters: [makeAdapter({ name: "eng-a", language: "elixir" })],
    host: nodeHost(),
    env: {},
    now: () => new Date("2026-12-16T00:00:00Z"),
  } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
  expect(res.code).toBe(0);
});
