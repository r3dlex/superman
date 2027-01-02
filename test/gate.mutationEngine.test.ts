import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { sha256Hex } from "../src/core/hash.ts";
import type { ExecHost } from "../src/exec.ts";
import { validatePolicyInventories } from "../src/gates/inventories.ts";
import { validateReviewedDispositions } from "../src/gates/mutation.ts";
import {
  computeEngineMutantIdentity,
  type EngineMutantRecord,
  type EnginePreRunCountResult,
  type EngineReviewedDisposition,
  type G6OutcomeClass,
  type MutationEngineAdapter,
  type MutationEngineConfigEntry,
  validateEngineOptions,
} from "../src/gates/mutationEngine.ts";
import { evaluateGateStatus, type GateStatusDeclaration } from "../src/gates/qualityPolicy.ts";
import * as qualityRecord from "../src/gates/qualityRecord.ts";
import {
  compareQualityRecordTransition,
  computeSourceDigest,
  type QualityProfileRecord,
  readQualityRecord,
} from "../src/gates/qualityRecord.ts";
import { validateRatchetChange } from "../src/gates/ratchetPolicy.ts";
import { executeStageG6, inspectQualityRatchet, type StageMutationContext } from "../src/gates/stageMutation.ts";
import { readStrykerInstalledVersion, readStrykerPin, STRYKER_ENGINE_DESCRIPTOR } from "../src/gates/strykerEngine.ts";
import { createReceipt, writeReceipt } from "../src/receipt.ts";
import { responderHost } from "./support/execHost.ts";
import { liveRepoFileReader } from "./support/strykerInPlaceOriginals.ts";

vi.setConfig({ testTimeout: 3_660_000, hookTimeout: 3_660_000 });

const lookupEngineQualityProfile = (
  qualityRecord as unknown as {
    lookupEngineQualityProfile: (
      record: unknown,
      profile: "product" | "broad",
      engine: string,
    ) => { status: "present"; profile: QualityProfileRecord } | { status: "uninitialized" };
  }
).lookupEngineQualityProfile;

const SHA_BASE = "1".repeat(40);
const SHA_HEAD = "2".repeat(40);
const SHA_MERGE = "3".repeat(40);
const SHA_HASH = "a".repeat(64);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "superman-eng-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeText(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function validBaseConfig(mutationEngines?: MutationEngineConfigEntry[]): Record<string, unknown> {
  const base = JSON.parse(readFileSync(join(process.cwd(), "test/fixtures/config.valid.json"), "utf8")) as Record<
    string,
    unknown
  >;
  const gates = { ...(base.gates as Record<string, unknown>) };
  if (mutationEngines !== undefined) {
    gates.mutation = { enabled: true, engines: mutationEngines };
  }
  return { ...base, gates };
}

function makeStrykerFixtureHost(
  dir: string,
  mutantsByFile: Record<string, Record<string, unknown>[]>,
  dryRunMutants: number,
  seenCalls?: string[][],
): ExecHost {
  const { host } = responderHost([
    [
      ({ args }) => args.includes("--dryRunOnly"),
      (call) => {
        seenCalls?.push([call.program, ...call.args]);
        return {
          status: 0,
          stdout: `Instrumented ${Object.keys(mutantsByFile).length} source file(s) with ${dryRunMutants} mutant(s)\n`,
        };
      },
    ],
    [
      ({ args }) => args.includes("stryker") && args.includes("run"),
      (call) => {
        seenCalls?.push([call.program, ...call.args]);
        const cwd = call.cwd ?? dir;
        const mutateIdx = call.args.indexOf("--mutate");
        const selectors = mutateIdx >= 0 ? (call.args[mutateIdx + 1] as string).split(",") : [];
        const files: Record<string, unknown> = {};
        for (const [file, mutants] of Object.entries(mutantsByFile)) {
          files[file] = {
            language: "typescript",
            source: readFileSync(join(cwd, file), "utf8"),
            mutants,
          };
        }
        const report = {
          schemaVersion: "1.0",
          thresholds: { high: 80, low: 60, break: null },
          projectRoot: realpathSync(cwd),
          framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
          config: {
            inPlace: true,
            force: true,
            incremental: false,
            dryRunOnly: false,
            testRunner: "vitest",
            mutate: selectors,
            mutator: { excludedMutations: [] },
          },
          testFiles: {
            "test/a.test.ts": { tests: [{ id: "t1", name: "kills" }] },
          },
          files,
        };
        writeText(cwd, ".superman-ci/mutation.json", JSON.stringify(report));
        return { status: 0, stdout: "ok\n" };
      },
    ],
  ]);
  return host;
}

function makeStrykerMutant(id: string, status: string): Record<string, unknown> {
  return {
    id,
    mutatorName: "ArithmeticOperator",
    replacement: "-",
    location: { start: { line: 1, column: 22 }, end: { line: 1, column: 23 } },
    status,
    ...(status === "Killed" ? { killedBy: ["t1"], coveredBy: ["t1"], testsCompleted: 1 } : {}),
    ...(status === "Survived" ? { coveredBy: ["t1"], testsCompleted: 1 } : {}),
  };
}

function setupStrykerRepo(dir: string): void {
  writeText(dir, "src/a.ts", "export const add = (a: number, b: number) => a + b;\n");
  writeText(
    dir,
    "stryker.config.json",
    JSON.stringify({ testRunner: "vitest", thresholds: { break: null }, mutator: { excludedMutations: [] } }),
  );
  writeText(
    dir,
    "package.json",
    JSON.stringify({ name: "fixture", devDependencies: { "@stryker-mutator/core": "10.1.1" } }),
  );
  writeText(dir, "node_modules/@stryker-mutator/core/package.json", JSON.stringify({ version: "10.1.1" }));
}

function makeBaseStageCtx(dir: string, overrides: Record<string, unknown> = {}): StageMutationContext {
  const defaultDecls: GateStatusDeclaration[] = [
    { gate: "G6", stage: "pre-pr", leg: "linux-x64", status: "n/a", reason: "declared pre-pr n/a" },
    { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "declared ci n/a" },
    { gate: "G6", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "declared arm64 n/a" },
  ];
  return {
    root: dir,
    scanRoot: dir,
    stage: "ci",
    leg: "linux-x64",
    branch: "ticket/sample-01",
    baseSha: SHA_BASE,
    headSha: SHA_HEAD,
    testedMergeSha: SHA_MERGE,
    evaluatedSha: SHA_MERGE,
    baseFiles: ["src/a.ts", "stryker.config.json"],
    candidateFiles: ["src/a.ts", "stryker.config.json"],
    changedFiles: ["src/a.ts"],
    policyInputs: ["stryker.config.json"],
    hasDeclaredPolicyInputs: true,
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
    gateDeclarations: defaultDecls,
    env: {},
    now: () => new Date("2026-12-16T00:00:00Z"),
    readGitBlob: async () => undefined,
    readUnifiedDiff: async () => "@@ -1,1 +1,1 @@\n+export const add = (a: number, b: number) => a + b;\n",
    ...overrides,
  } as unknown as StageMutationContext;
}

function makeFakeAdapter(options: {
  name?: string;
  languages?: MutationEngineAdapter["languages"];
  canonicalLeg?: MutationEngineAdapter["canonicalLeg"];
  selectionRule?: string;
  builtInOmissions?: string[];
  measureNewSource?: boolean;
  installedVersion?: string | { kind: "missing-tool" | "failed-command" | "policy-refusal"; reason: string };
  outcomeTable?: Record<string, G6OutcomeClass>;
  preRunCount?: (argv: readonly string[], outputPath: string, runId: string) => EnginePreRunCountResult;
  onMeasure?: (argv: readonly string[], outputPath: string, runId: string) => EngineMutantRecord[];
  onControl?: () => { ok: true } | { ok: false; kind: "failed-command"; reason: string };
  observedArgvs?: string[][];
  observedSelectionFiles?: { changedLines: string[]; newFiles: string[] }[];
}): MutationEngineAdapter {
  const name = options.name ?? "fake-mutator";
  return {
    name,
    languages: options.languages ?? ["elixir"],
    canonicalLeg: options.canonicalLeg ?? "linux-arm64",
    selectionRule: options.selectionRule ?? "fake-line-selection",
    builtInOmissions: options.builtInOmissions ?? ["builtin-skip"],
    optionsAllowlist: [
      { flag: "--jobs", kind: "value", aliases: ["-j"] },
      { flag: "--preset", kind: "value", omission: true },
      { flag: "--fast-flag", kind: "boolean" },
      { flag: "--omit-flag", kind: "boolean", omission: true },
    ],
    outcomeTable: options.outcomeTable ?? {
      caught: "killed",
      missed: "survived",
      timed_out: "timeout",
      equiv: "equivalent",
      unviable: "compiler-rejected",
      broken: "invalid",
    },
    measureNewSource: options.measureNewSource ?? true,
    readPin: ({
      lockTools,
      policyTools,
    }: {
      lockTools: Readonly<Record<string, string>>;
      policyTools: Readonly<Record<string, string>>;
    }) => lockTools[name] ?? policyTools[name],
    readInstalledVersion: async () => {
      if (typeof options.installedVersion === "object") {
        return { ok: false, ...options.installedVersion };
      }
      return { ok: true, version: options.installedVersion ?? "1.2.3" };
    },
    runControl: async () => (options.onControl ? options.onControl() : { ok: true }),
    buildRequiredFlags: ({
      mode,
      outputPath,
      selection,
      run,
    }: {
      mode: "count" | "measure";
      outputPath: string;
      selection: { changedLineFiles: readonly string[]; newFiles: readonly string[] };
      run: { id: string };
    }) => {
      if (mode === "count") {
        options.observedSelectionFiles?.push({
          changedLines: [...selection.changedLineFiles],
          newFiles: [...selection.newFiles],
        });
      }
      return ["--required-mode", mode, "--run", run.id, "--output", outputPath];
    },
    runPreRunCount: async ({
      argv,
      outputPath,
      run,
    }: {
      argv: readonly string[];
      outputPath: string;
      run: { id: string };
    }) => {
      options.observedArgvs?.push([...argv]);
      if (options.preRunCount) return options.preRunCount(argv, outputPath, run.id);
      return { ok: true, mode: "measured", expectedCount: 1, testableCount: 1, equivalentCount: 0, budgetCount: 1 };
    },
    runMeasured: async ({
      argv,
      outputPath,
      run,
    }: {
      argv: readonly string[];
      outputPath: string;
      run: { id: string; files: readonly string[] };
    }) => {
      options.observedArgvs?.push([...argv]);
      const mutants = options.onMeasure
        ? options.onMeasure(argv, outputPath, run.id)
        : [
            {
              id: "m1",
              file: run.files[0] as string,
              line: 1,
              span: { startLine: 1, endLine: 1 },
              rawOutcome: "caught",
              mutation: { op: "add-to-sub" },
            },
          ];
      writeFileSync(outputPath, JSON.stringify({ partial: false, controlPassed: true, mutants }), "utf8");
      return { ok: true };
    },
    parseReport: ({ outputPath }: { outputPath: string }) => {
      const parsed = JSON.parse(readFileSync(outputPath, "utf8")) as {
        partial: boolean;
        controlPassed: boolean;
        mutants: EngineMutantRecord[];
      };
      return { ok: true, ...parsed };
    },
  };
}

function makeProfile(params: {
  profile: "product" | "broad";
  engine: string;
  file: string;
  content: string;
  killed: number;
  survived: number;
  equivalent?: number;
  compilerRejected?: number;
  decision?: string;
}): QualityProfileRecord {
  const digest = sha256Hex(params.content);
  const files = { [params.file]: digest };
  const total = params.killed + params.survived + (params.equivalent ?? 0);
  return {
    profile: params.profile,
    engine: params.engine,
    scope: params.file,
    lane: params.profile === "broad" ? "broad" : "corpus",
    qualityInputsHash: SHA_HASH,
    sourceDigest: computeSourceDigest(files),
    files,
    mutationScore: (params.killed / total) * 100,
    counts: {
      Killed: params.killed,
      Survived: params.survived,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      ...(params.equivalent !== undefined ? { Equivalent: params.equivalent } : {}),
      ...(params.compilerRejected !== undefined ? { CompilerRejected: params.compilerRejected } : {}),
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

test("Stryker receipt records engine identity and version through receipt schema", async () => {
  const dir = makeTempDir();
  setupStrykerRepo(dir);
  const host = makeStrykerFixtureHost(dir, { "src/a.ts": [makeStrykerMutant("1", "Killed")] }, 1);
  const outcome = await executeStageG6(makeBaseStageCtx(dir, { host }));
  expect(outcome.result.reason).toBeUndefined();
  expect(outcome.result).toMatchObject({
    gate: "G6",
    status: "pass",
    engine: "stryker",
    version: "10.1.1",
    leg: "linux-x64",
    selectionRule: "changed-line (D15)",
  });
  const receiptPath = join(dir, ".superman-ci/receipt.json");
  const written = writeReceipt(receiptPath, {
    kind: "gate.ci",
    baseSha: SHA_BASE,
    headSha: SHA_HEAD,
    testedMergeSha: SHA_MERGE,
    evaluatedSha: SHA_MERGE,
    results: [outcome.result],
    startedAt: "2026-12-16T00:00:00Z",
    durationMs: 12,
  });
  expect(written.results[0]).toMatchObject({ engine: "stryker", version: "10.1.1", leg: "linux-x64" });
});

test("Stryker executes through declared engines seam with allowlisted options placed before required flags", async () => {
  const dir = makeTempDir();
  setupStrykerRepo(dir);
  const seenCalls: string[][] = [];
  const host = makeStrykerFixtureHost(dir, { "src/a.ts": [makeStrykerMutant("1", "Killed")] }, 1, seenCalls);
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      host,
      mutationEngines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: ["--timeoutFactor=3"] }],
    }),
  );
  expect(outcome.result).toMatchObject({
    gate: "G6",
    status: "pass",
    engine: "stryker",
    version: "10.1.1",
    leg: "linux-x64",
  });
  const measureCall = seenCalls.find((argv) => argv.includes("stryker") && !argv.includes("--dryRunOnly")) as string[];
  expect(measureCall.indexOf("--timeoutFactor")).toBeGreaterThan(-1);
  expect(measureCall.indexOf("--timeoutFactor")).toBeLessThan(measureCall.indexOf("--inPlace"));
  expect(measureCall.indexOf("--mutate")).toBeGreaterThan(measureCall.indexOf("--timeoutFactor"));
});

test("polyglot repo with detected Elixir and no declared engine fails and names the language", async () => {
  const dir = makeTempDir();
  setupStrykerRepo(dir);
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/demo.ex", "defmodule Demo do end\n");
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      baseFiles: ["src/a.ts", "stryker.config.json", "mix.exs", "lib/demo.ex"],
      candidateFiles: ["src/a.ts", "stryker.config.json", "mix.exs", "lib/demo.ex"],
      mutationEngines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(outcome.result.reason).toContain("elixir");
});

test("legacy config without engines block fails when Elixir is detected and names the language", async () => {
  const dir = makeTempDir();
  setupStrykerRepo(dir);
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      baseFiles: ["src/a.ts", "stryker.config.json", "mix.exs"],
      candidateFiles: ["src/a.ts", "stryker.config.json", "mix.exs"],
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(outcome.result.reason).toContain("elixir");
});

test("declaring detected Elixir as n/a with non-empty reason satisfies language scope declaration", async () => {
  const dir = makeTempDir();
  setupStrykerRepo(dir);
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  const host = makeStrykerFixtureHost(dir, { "src/a.ts": [makeStrykerMutant("1", "Killed")] }, 1);
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      host,
      baseFiles: ["src/a.ts", "stryker.config.json", "mix.exs"],
      candidateFiles: ["src/a.ts", "stryker.config.json", "mix.exs"],
      mutationEngines: [
        { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] },
        { language: "elixir", status: "n/a", reason: "umbrella has no Elixir mutation suite yet" },
      ],
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "pass", engine: "stryker", version: "10.1.1" });
});

test("language declaration with only reasoned n/a entries reports n/a without running engines", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      baseFiles: ["mix.exs"],
      candidateFiles: ["mix.exs"],
      changedFiles: ["mix.exs"],
      mutationEngines: [{ language: "elixir", status: "n/a", reason: "bootstrap phase" }],
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(outcome.result.reason).toContain("bootstrap phase");
});

test.each([
  { label: "empty n/a reason", entries: [{ language: "elixir" as const, status: "n/a" as const, reason: "" }] },
  { label: "whitespace n/a reason", entries: [{ language: "elixir" as const, status: "n/a" as const, reason: "   " }] },
  {
    label: "duplicate language entries",
    entries: [
      { language: "elixir" as const, status: "n/a" as const, reason: "first" },
      { language: "elixir" as const, status: "n/a" as const, reason: "second" },
    ],
  },
  {
    label: "duplicate tool entries",
    entries: [
      { language: "elixir" as const, tool: "same-tool", scope: ["lib/**/*.ex"], options: [] },
      { language: "rust" as const, tool: "same-tool", scope: ["src/**/*.rs"], options: [] },
    ],
  },
  {
    label: "stryker carrying normalLane",
    entries: [
      {
        language: "ts" as const,
        tool: "stryker",
        scope: ["src/**/*.ts"],
        options: [],
        normalLane: { budget: 40, p95TargetSeconds: 15, hardSeconds: 30 },
      },
    ],
  },
  {
    label: "p95 above hardSeconds",
    entries: [
      {
        language: "elixir" as const,
        tool: "muex",
        scope: ["lib/**/*.ex"],
        options: [],
        normalLane: { budget: 20, p95TargetSeconds: 120, hardSeconds: 60 },
      },
    ],
  },
])("strict config validation rejects $label", ({ entries }) => {
  const dir = makeTempDir();
  writeText(dir, "superman.config.json", JSON.stringify(validBaseConfig(entries)));
  const loaded = loadConfig(dir);
  expect(loaded.config).toBeUndefined();
  expect(loaded.errors.length).toBeGreaterThan(0);
});

test("mutation gate fails with policy refusal when provider-reported csharp language has no declared engine", async () => {
  const dir = makeTempDir();
  writeText(dir, "App.csproj", "<Project />\n");
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      baseFiles: ["App.csproj"],
      candidateFiles: ["App.csproj"],
      changedFiles: ["App.csproj"],
      affectedProviders: ["csharp"],
      mutationEngines: [],
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(outcome.result.reason).toContain("csharp");
});

test("engine whose installed version differs from lock pin fails the mutation gate", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  const adapter = makeFakeAdapter({ installedVersion: "9.9.9" });
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      leg: "linux-arm64",
      baseFiles: ["mix.exs", "lib/a.ex"],
      candidateFiles: ["mix.exs", "lib/a.ex"],
      changedFiles: ["lib/a.ex"],
      lockTools: { "fake-mutator": "1.2.3" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "fake-mutator",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(outcome.result.reason).toContain("9.9.9");
  expect(outcome.result.reason).toContain("1.2.3");
});

test("declared engine missing from PATH fails as missing-tool and never n/a", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  const adapter = makeFakeAdapter({
    installedVersion: { kind: "missing-tool", reason: "fake-mutator is not installed" },
  });
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      leg: "linux-arm64",
      baseFiles: ["mix.exs", "lib/a.ex"],
      candidateFiles: ["mix.exs", "lib/a.ex"],
      changedFiles: ["lib/a.ex"],
      lockTools: { "fake-mutator": "1.2.3" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "fake-mutator",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "missing-tool" });
});

test("Stryker installed version reports missing-tool when absent from node_modules and PATH", async () => {
  const dir = makeTempDir();
  const enoentHost = responderHost([[({ program }) => program === "stryker", { throwNotFound: true }]]).host;
  const missing = await readStrykerInstalledVersion({ cwd: dir, env: {}, host: enoentHost });
  expect(missing).toEqual({ ok: false, kind: "missing-tool", reason: "stryker is not installed" });
});

test("Stryker installed version falls back to PATH probe when node_modules package is absent", async () => {
  const dir = makeTempDir();
  const okHost = responderHost([[({ program }) => program === "stryker", { status: 0, stdout: "10.1.1\n" }]]).host;
  const found = await readStrykerInstalledVersion({ cwd: dir, env: {}, host: okHost });
  expect(found).toEqual({ ok: true, version: "10.1.1" });
});

test("Stryker pin reader falls back to lockfile tools when scanRoot has no package.json pin", () => {
  const dir = makeTempDir();
  const pin = readStrykerPin({ scanRoot: dir, lockTools: { stryker: "10.1.1" }, policyTools: {} });
  expect(pin).toBe("10.1.1");
});

test("Stryker pin reader ignores root package.json when scanRoot omits package.json", () => {
  const root = makeTempDir();
  const scanRoot = makeTempDir();
  writeText(root, "package.json", JSON.stringify({ devDependencies: { "@stryker-mutator/core": "10.1.1" } }));
  const pin = readStrykerPin({ scanRoot, lockTools: {}, policyTools: {} });
  expect(pin).toBeUndefined();
});

test("Stryker descriptor classifies CompileError as an invalidating outcome", () => {
  expect(STRYKER_ENGINE_DESCRIPTOR.outcomeTable.CompileError).toBe("invalid");
});

test("two engines keep separate ratchet profiles and fail on the falling profile without combining scores", async () => {
  const dir = makeTempDir();
  const exContent = "defmodule A do def f(x), do: x + 1 end\n";
  const rsContent = "pub fn f(x: i32) -> i32 { x + 1 }\n";
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "Cargo.toml", '[package]\nname = "demo"\n');
  writeText(dir, "lib/a.ex", exContent);
  writeText(dir, "src/lib.rs", rsContent);

  const baseRatchet = JSON.stringify({
    version: 1,
    decision: "gate1.md#1",
    profiles: {
      "product:eng-ex": makeProfile({
        profile: "product",
        engine: "eng-ex",
        file: "lib/a.ex",
        content: exContent,
        killed: 4,
        survived: 1,
      }),
      "product:eng-rs": makeProfile({
        profile: "product",
        engine: "eng-rs",
        file: "src/lib.rs",
        content: rsContent,
        killed: 4,
        survived: 1,
      }),
    },
  });

  const exAdapter = makeFakeAdapter({
    name: "eng-ex",
    languages: ["elixir"],
    preRunCount: () => ({
      ok: true,
      mode: "measured",
      expectedCount: 5,
      testableCount: 5,
      equivalentCount: 0,
      budgetCount: 5,
    }),
    onMeasure: () =>
      Array.from({ length: 5 }, (_, idx) => ({
        id: `ex-${idx}`,
        file: "lib/a.ex",
        line: 1,
        span: { startLine: 1, endLine: 1 },
        rawOutcome: "caught",
        mutation: { op: `ex-${idx}` },
      })),
  });
  const rsAdapter = makeFakeAdapter({
    name: "eng-rs",
    languages: ["rust"],
    preRunCount: () => ({
      ok: true,
      mode: "measured",
      expectedCount: 5,
      testableCount: 5,
      equivalentCount: 0,
      budgetCount: 5,
    }),
    onMeasure: () => [
      ...Array.from({ length: 3 }, (_, idx) => ({
        id: `rs-k-${idx}`,
        file: "src/lib.rs",
        line: 1,
        span: { startLine: 1, endLine: 1 },
        rawOutcome: "caught",
        mutation: { op: `rs-k-${idx}` },
      })),
      ...Array.from({ length: 2 }, (_, idx) => ({
        id: `rs-m-${idx}`,
        file: "src/lib.rs",
        line: 1,
        span: { startLine: 1, endLine: 1 },
        rawOutcome: "missed",
        mutation: { op: `rs-m-${idx}` },
      })),
    ],
  });

  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      leg: "linux-arm64",
      corpusLane: true,
      baseFiles: ["mix.exs", "Cargo.toml", "lib/a.ex", "src/lib.rs"],
      candidateFiles: ["mix.exs", "Cargo.toml", "lib/a.ex", "src/lib.rs"],
      changedFiles: ["lib/a.ex", "src/lib.rs"],
      lockTools: { "eng-ex": "1.2.3", "eng-rs": "1.2.3" },
      mutationAdapters: [exAdapter, rsAdapter],
      mutationEngines: [
        { language: "elixir", tool: "eng-ex", scope: ["lib/**/*.ex"], options: [] },
        { language: "rust", tool: "eng-rs", scope: ["src/**/*.rs"], options: [] },
      ],
      readGitBlob: async (_sha: string, rel: string) => {
        if (rel === "superman.ratchet.json") return baseRatchet;
        if (rel === "lib/a.ex") return exContent;
        if (rel === "src/lib.rs") return rsContent;
        return undefined;
      },
    }),
  );

  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(outcome.result.score).toBeUndefined();
  expect(outcome.result.reason).toContain("product:eng-rs");
  expect(outcome.result.reason).toContain("below floor");
  const engines = (outcome.result as Record<string, unknown>).engines as {
    engine: string;
    status: string;
    score?: number;
  }[];
  expect(engines.find((e) => e.engine === "eng-ex")).toMatchObject({ status: "pass", score: 100 });
  expect(engines.find((e) => e.engine === "eng-rs")).toMatchObject({ status: "fail", score: 60 });
});

function makeCrossEngineRatchetDocs(): {
  baseText: string;
  tightenedText: string;
  files: Record<string, Buffer>;
} {
  const exContent = "ex";
  const rsContent = "rs";
  const baseDoc = {
    version: 1 as const,
    decision: "gate1.md#1",
    profiles: {
      "product:eng-ex": makeProfile({
        profile: "product",
        engine: "eng-ex",
        file: "lib/a.ex",
        content: exContent,
        killed: 4,
        survived: 1,
        compilerRejected: 2,
      }),
      "product:eng-rs": makeProfile({
        profile: "product",
        engine: "eng-rs",
        file: "src/lib.rs",
        content: rsContent,
        killed: 4,
        survived: 1,
      }),
    },
  };
  const tightenedDoc = {
    ...baseDoc,
    profiles: {
      "product:eng-ex": {
        ...makeProfile({
          profile: "product",
          engine: "eng-ex",
          file: "lib/a.ex",
          content: exContent,
          killed: 5,
          survived: 0,
          compilerRejected: 2,
        }),
        evaluatedSha: SHA_HEAD,
      },
      "product:eng-rs": {
        ...makeProfile({
          profile: "product",
          engine: "eng-rs",
          file: "src/lib.rs",
          content: rsContent,
          killed: 3,
          survived: 2,
        }),
        evaluatedSha: SHA_HEAD,
      },
    },
  };
  return {
    baseText: JSON.stringify(baseDoc),
    tightenedText: JSON.stringify(tightenedDoc),
    files: { "lib/a.ex": Buffer.from(exContent), "src/lib.rs": Buffer.from(rsContent) },
  };
}

test("quality record lookup resolves present and uninitialized engine profiles independently", () => {
  const { baseText } = makeCrossEngineRatchetDocs();
  const parsed = readQualityRecord(baseText);
  expect(parsed.ok).toBe(true);
  if (parsed.ok) {
    expect(lookupEngineQualityProfile(parsed.record, "product", "eng-ex").status).toBe("present");
    expect(lookupEngineQualityProfile(parsed.record, "product", "other").status).toBe("uninitialized");
  }
});

test("quality record transition rejects falling engine profile even when another engine rises", () => {
  const { baseText, tightenedText, files } = makeCrossEngineRatchetDocs();
  const transition = compareQualityRecordTransition({
    baseText,
    proposedText: tightenedText,
    prKind: "ticket",
    baseReadFile: (p) => files[p],
    proposedReadFile: (p) => files[p],
  });
  expect(transition.ok).toBe(false);
  expect(transition.errors.some((e) => e.includes("product:eng-rs"))).toBe(true);
});

test("ratchet policy rejects falling engine profile even when another engine rises", () => {
  const { baseText, tightenedText } = makeCrossEngineRatchetDocs();
  const ratchetCheck = validateRatchetChange({
    beforeText: baseText,
    afterText: tightenedText,
    prKind: "ticket",
  });
  expect(ratchetCheck.ok).toBe(false);
  expect(ratchetCheck.errors.some((e) => e.includes("product:eng-rs"))).toBe(true);
});

test("unknown outcome from fake engine invalidates the measurement", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  const adapter = makeFakeAdapter({
    onMeasure: () => [
      {
        id: "m1",
        file: "lib/a.ex",
        line: 1,
        span: { startLine: 1, endLine: 1 },
        rawOutcome: "mystery_state",
        mutation: { op: "x" },
      },
    ],
  });
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      leg: "linux-arm64",
      baseFiles: ["mix.exs", "lib/a.ex"],
      candidateFiles: ["mix.exs", "lib/a.ex"],
      changedFiles: ["lib/a.ex"],
      lockTools: { "fake-mutator": "1.2.3" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "fake-mutator",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(outcome.result.reason).toContain("mystery_state");
});

test("compiler-rejected mutants leave the denominator, appear in raw counts, and never count as killed", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  const adapter = makeFakeAdapter({
    preRunCount: () => ({
      ok: true,
      mode: "measured",
      expectedCount: 3,
      testableCount: 3,
      equivalentCount: 0,
      budgetCount: 3,
    }),
    onMeasure: () => [
      {
        id: "m1",
        file: "lib/a.ex",
        line: 1,
        span: { startLine: 1, endLine: 1 },
        rawOutcome: "caught",
        mutation: { op: "a" },
      },
      {
        id: "m2",
        file: "lib/a.ex",
        line: 1,
        span: { startLine: 1, endLine: 1 },
        rawOutcome: "missed",
        mutation: { op: "b" },
      },
      {
        id: "m3",
        file: "lib/a.ex",
        line: 1,
        span: { startLine: 1, endLine: 1 },
        rawOutcome: "unviable",
        mutation: { op: "c" },
      },
    ],
  });
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      leg: "linux-arm64",
      corpusLane: true,
      baseFiles: ["mix.exs", "lib/a.ex"],
      candidateFiles: ["mix.exs", "lib/a.ex"],
      changedFiles: ["lib/a.ex"],
      lockTools: { "fake-mutator": "1.2.3" },
      mutationAdapters: [adapter],
      mutationEngines: [{ language: "elixir", tool: "fake-mutator", scope: ["lib/**/*.ex"], options: [] }],
    }),
  );
  expect(outcome.result).toMatchObject({
    gate: "G6",
    status: "pass",
    score: 50,
    rawCounts: { caught: 1, missed: 1, unviable: 1 },
  });
});

test("selection containing only compiler-rejected mutants becomes an empty selection", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  const adapter = makeFakeAdapter({
    preRunCount: () => ({
      ok: true,
      mode: "measured",
      expectedCount: 2,
      testableCount: 2,
      equivalentCount: 0,
      budgetCount: 2,
    }),
    onMeasure: () => [
      {
        id: "m1",
        file: "lib/a.ex",
        line: 1,
        span: { startLine: 1, endLine: 1 },
        rawOutcome: "unviable",
        mutation: { op: "a" },
      },
      {
        id: "m2",
        file: "lib/a.ex",
        line: 1,
        span: { startLine: 1, endLine: 1 },
        rawOutcome: "unviable",
        mutation: { op: "b" },
      },
    ],
  });
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      leg: "linux-arm64",
      baseFiles: ["mix.exs", "lib/a.ex"],
      candidateFiles: ["mix.exs", "lib/a.ex"],
      changedFiles: ["lib/a.ex"],
      lockTools: { "fake-mutator": "1.2.3" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "fake-mutator",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(outcome.result).toMatchObject({
    gate: "G6",
    status: "n/a",
    rawCounts: { unviable: 2 },
  });
  expect(outcome.result.score).toBeUndefined();
});

test.each([
  { label: "double-dash separator", options: ["--", "--jobs", "2"] },
  { label: "positional argument", options: ["lib/a.ex"] },
  { label: "disallowed long flag", options: ["--skip-calls", "foo"] },
  { label: "disallowed equals spelling", options: ["--skip-calls=foo"] },
  { label: "disallowed short flag", options: ["-f"] },
  { label: "disallowed attached short value", options: ["-j4"] },
  { label: "missing option value", options: ["--jobs"] },
  { label: "flag where value expected", options: ["--jobs", "--fast-flag"] },
  { label: "empty inline value", options: ["--jobs="] },
  { label: "value on boolean flag", options: ["--fast-flag=true"] },
  { label: "inline dash-prefixed flag", options: ["--preset=--skip-calls"] },
  { label: "inline double-dash value", options: ["--preset=--"] },
  { label: "inline negative value", options: ["--jobs=-1"] },
  { label: "leading whitespace value", options: ["--jobs", " 2"] },
  { label: "trailing whitespace value", options: ["--jobs", "2 "] },
  { label: "inline leading whitespace value", options: ["--jobs= 2"] },
  { label: "inline trailing whitespace value", options: ["--jobs=2 "] },
  { label: "newline control char in value", options: ["--preset", "a\nb"] },
  { label: "carriage return in value", options: ["--preset", "a\rb"] },
  { label: "null byte in value", options: ["--preset", "a\0b"] },
  { label: "inline newline control char", options: ["--preset=a\nb"] },
  { label: "inline carriage return char", options: ["--preset=a\rb"] },
  { label: "inline null byte char", options: ["--preset=a\0b"] },
])("options allowlist rejects $label before engine starts", async ({ options }) => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  let engineStarted = false;
  const adapter = makeFakeAdapter({
    onControl: () => {
      engineStarted = true;
      return { ok: true };
    },
  });
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      leg: "linux-arm64",
      baseFiles: ["mix.exs", "lib/a.ex"],
      candidateFiles: ["mix.exs", "lib/a.ex"],
      changedFiles: ["lib/a.ex"],
      lockTools: { "fake-mutator": "1.2.3" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "fake-mutator",
          scope: ["lib/**/*.ex"],
          options,
          normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(engineStarted).toBe(false);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
});

test("engine option validator normalizes aliases and records omission flags", () => {
  const adapter = makeFakeAdapter({});
  const checked = validateEngineOptions(
    ["-j", "2", "--preset=phoenix", "--fast-flag", "--omit-flag"],
    adapter.optionsAllowlist,
  );
  expect(checked).toEqual({
    ok: true,
    args: ["--jobs", "2", "--preset", "phoenix", "--fast-flag", "--omit-flag"],
    omissions: ["--preset=phoenix", "--omit-flag"],
  });
});

test("allowlisted declared options precede required engine flags and record omissions", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  const observedArgvs: string[][] = [];
  const adapter = makeFakeAdapter({ observedArgvs });
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      leg: "linux-arm64",
      baseFiles: ["mix.exs", "lib/a.ex"],
      candidateFiles: ["mix.exs", "lib/a.ex"],
      changedFiles: ["lib/a.ex"],
      lockTools: { "fake-mutator": "1.2.3" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "fake-mutator",
          scope: ["lib/**/*.ex"],
          options: ["-j", "2", "--preset=phoenix", "--fast-flag"],
          normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(outcome.result).toMatchObject({
    gate: "G6",
    status: "pass",
    omissions: ["builtin-skip", "--preset=phoenix"],
  });
  for (const argv of observedArgvs) {
    expect(argv.slice(0, 5)).toEqual(["--jobs", "2", "--preset", "phoenix", "--fast-flag"]);
    expect(argv[5]).toBe("--required-mode");
  }
});

test("new file never enters line selection and appears in notMeasured when lane skips new source", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/existing.ex", "defmodule Existing do end\n");
  writeText(dir, "lib/added.ex", "defmodule Added do end\n");
  const observedSelectionFiles: { changedLines: string[]; newFiles: string[] }[] = [];
  const adapter = makeFakeAdapter({
    measureNewSource: false,
    selectionRule: "single-reported-line",
    observedSelectionFiles,
  });
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      leg: "linux-arm64",
      baseFiles: ["mix.exs", "lib/existing.ex"],
      candidateFiles: ["mix.exs", "lib/existing.ex", "lib/added.ex"],
      changedFiles: ["lib/existing.ex", "lib/added.ex"],
      lockTools: { "fake-mutator": "1.2.3" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "fake-mutator",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(outcome.result).toMatchObject({
    gate: "G6",
    status: "pass",
    selectionRule: "single-reported-line",
    notMeasured: ["lib/added.ex"],
  });
  expect(observedSelectionFiles).toEqual([{ changedLines: ["lib/existing.ex"], newFiles: ["lib/added.ex"] }]);
});

function setupReviewedDispositionFixture(): {
  dir: string;
  disposition: EngineReviewedDisposition;
  runWithVersion: (version: string) => ReturnType<typeof executeStageG6>;
} {
  const dir = makeTempDir();
  const sourceA = "defmodule A do def f(x), do: x + 0 end\n";
  const fileSha = createHash("sha256").update(sourceA).digest("hex");
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", sourceA);
  const disposition: EngineReviewedDisposition = {
    engine: "fake-mutator",
    version: "1.2.3",
    file: "lib/a.ex",
    fileSha256: fileSha,
    line: 1,
    span: { startLine: 1, startColumn: 30, endLine: 1, endColumn: 35 },
    mutation: { mutator: "arith", description: "replace + 0 with - 0" },
    kind: "equivalent",
    approved: "2026-12-16",
    behaviour: "identity addition",
    domain: "integers",
    argument: "x + 0 equals x - 0",
    evidence: "algebraic identity",
    assumptions: [{ path: "lib/a.ex", sha256: fileSha }],
  };
  writeText(
    dir,
    ".superman/ci/mutation-dispositions.json",
    JSON.stringify({ version: 1, dispositions: [disposition] }),
  );
  const twoSameIdentityMutants = (): EngineMutantRecord[] => [
    {
      id: "m1",
      file: "lib/a.ex",
      line: 1,
      span: { startLine: 1, startColumn: 30, endLine: 1, endColumn: 35 },
      rawOutcome: "missed",
      mutation: { mutator: "arith", description: "replace + 0 with - 0" },
    },
    {
      id: "m2",
      file: "lib/a.ex",
      line: 1,
      span: { startLine: 1, startColumn: 30, endLine: 1, endColumn: 35 },
      rawOutcome: "missed",
      mutation: { mutator: "arith", description: "replace + 0 with - 0" },
    },
  ];
  const runWithVersion = (version: string) =>
    executeStageG6(
      makeBaseStageCtx(dir, {
        leg: "linux-arm64",
        baseFiles: ["mix.exs", "lib/a.ex"],
        candidateFiles: ["mix.exs", "lib/a.ex"],
        changedFiles: ["lib/a.ex"],
        lockTools: { "fake-mutator": version },
        mutationAdapters: [
          makeFakeAdapter({
            installedVersion: version,
            preRunCount: () => ({
              ok: true,
              mode: "measured",
              expectedCount: 2,
              testableCount: 2,
              equivalentCount: 0,
              budgetCount: 2,
            }),
            onMeasure: twoSameIdentityMutants,
          }),
        ],
        mutationEngines: [
          {
            language: "elixir",
            tool: "fake-mutator",
            scope: ["lib/**/*.ex"],
            options: [],
            normalLane: { budget: 20, p95TargetSeconds: 10, hardSeconds: 30 },
          },
        ],
      }),
    );
  return { dir, disposition, runWithVersion };
}

test("reviewed disposition identity digest is invariant to mutation field key order", () => {
  const { disposition } = setupReviewedDispositionFixture();
  const idOne = computeEngineMutantIdentity({
    engine: disposition.engine,
    version: disposition.version,
    file: disposition.file,
    fileSha256: disposition.fileSha256,
    line: disposition.line,
    span: disposition.span,
    mutation: disposition.mutation,
  });
  const idTwo = computeEngineMutantIdentity({
    engine: disposition.engine,
    version: disposition.version,
    file: disposition.file,
    fileSha256: disposition.fileSha256,
    line: disposition.line,
    span: disposition.span,
    mutation: { description: "replace + 0 with - 0", mutator: "arith" },
  });
  expect(idOne).toBe(idTwo);
});

test("reviewed disposition resolves multiple mutants sharing one identity", async () => {
  const { runWithVersion } = setupReviewedDispositionFixture();
  const sharedPass = await runWithVersion("1.2.3");
  expect(sharedPass.result).toMatchObject({ gate: "G6", status: "pass" });
});

test("reviewed disposition reopens when engine version changes", async () => {
  const { runWithVersion } = setupReviewedDispositionFixture();
  const versionReopened = await runWithVersion("1.2.4");
  expect(versionReopened.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
  expect((versionReopened.result.survivors?.[0] as { reopened?: string } | undefined)?.reopened).toContain("version");
});

test("reviewed disposition reopens when source file bytes change", async () => {
  const { dir, runWithVersion } = setupReviewedDispositionFixture();
  writeText(dir, "lib/a.ex", "defmodule A do def f(x), do: x + 0 + 0 end\n");
  const bytesReopened = await runWithVersion("1.2.3");
  expect(bytesReopened.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
  expect((bytesReopened.result.survivors?.[0] as { reopened?: string } | undefined)?.reopened).toContain("bytes");
});

test("gate-level status check ignores engine-scoped declarations", () => {
  const engineOnly: GateStatusDeclaration[] = [
    {
      gate: "G6",
      engine: "fake-mutator",
      stage: "ci",
      leg: "linux-x64",
      status: "n/a",
      reason: "delegated",
    } as unknown as GateStatusDeclaration,
  ];
  const verdict = evaluateGateStatus({ gate: "G6", status: "n/a", reason: "delegated" }, engineOnly, {
    stage: "ci",
    leg: "linux-x64",
  });
  expect(verdict.ok).toBe(false);
});

test("receipt creator preserves engine identity field on mutation gate results", () => {
  const receipt = createReceipt({
    kind: "gate.pre-commit",
    results: [
      {
        gate: "G6",
        status: "pass",
        engine: "stryker",
        version: "10.1.1",
      } as unknown as Parameters<typeof createReceipt>[0]["results"][number],
    ],
    startedAt: "2026-12-16T00:00:00Z",
    durationMs: 1,
  });
  expect((receipt.results[0] as Record<string, unknown> | undefined)?.engine).toBe("stryker");
});

test("evaluateGateStatus matches darwin-arm64 declaration against macos-arm64 leg", () => {
  const verdict = evaluateGateStatus(
    { gate: "G6", status: "n/a", reason: "delegated" },
    [{ gate: "G6", stage: "ci", leg: "darwin-arm64", status: "n/a", reason: "delegated on macOS" }],
    { stage: "ci", leg: "macos-arm64" },
  );
  expect(verdict).toMatchObject({ ok: true, status: "n/a", reason: "delegated on macOS" });
});

function makeInventoryFiles(
  dispositions: unknown[],
  overrides: Record<string, string | undefined> = {},
): Record<string, Buffer> {
  const sourceA = "defmodule A do def f(x), do: x + 0 end\n";
  const repoRoot = process.cwd();
  const readLive = liveRepoFileReader(repoRoot);
  const baseRead = (rel: string): Buffer | undefined => {
    if (rel === ".superman/ci/mutation-dispositions.json") {
      return Buffer.from(JSON.stringify({ version: 1, dispositions }), "utf8");
    }
    if (Object.hasOwn(overrides, rel)) {
      const val = overrides[rel];
      return val === undefined ? undefined : Buffer.from(val, "utf8");
    }
    if (rel === "lib/a.ex") return Buffer.from(sourceA, "utf8");
    return readLive(rel);
  };
  return new Proxy<Record<string, Buffer>>(
    {},
    {
      get(_target, prop) {
        return typeof prop === "string" ? baseRead(prop) : undefined;
      },
    },
  );
}

function validEngineInventoryDisposition(
  sourceContent = "defmodule A do def f(x), do: x + 0 end\n",
): EngineReviewedDisposition {
  const fileSha = createHash("sha256").update(sourceContent).digest("hex");
  return {
    engine: "muex",
    version: "1.2.3",
    file: "lib/a.ex",
    fileSha256: fileSha,
    line: 1,
    span: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 10 },
    mutation: { mutator: "arith", description: "replace + 0" },
    kind: "equivalent",
    approved: "2026-12-16",
    behaviour: "identity addition",
    domain: "integers",
    argument: "x + 0 equals x - 0",
    evidence: "algebraic identity",
    assumptions: [{ path: "lib/a.ex", sha256: fileSha }],
  };
}

test("policy inventory validator accepts valid engine-scoped mutation disposition", () => {
  const files = makeInventoryFiles([validEngineInventoryDisposition()]);
  const res = validatePolicyInventories({ root: "/virtual", readFile: (rel) => files[rel] });
  expect(res).toEqual({ ok: true, errors: [] });
});

function makePureFixtureInventoryFiles(
  dispositions: unknown[],
  overrides: Record<string, string | undefined> = {},
): Record<string, Buffer> {
  const sourceA = "defmodule A do def f(x), do: x + 0 end\n";
  const denoGuard = "export function guard(x: number): boolean {\n  return x > 0;\n}\n";
  const critCase = 'import { expect, it } from "vitest";\nit("ok", () => expect(true).toBe(true));\n';
  const baseFiles: Record<string, string> = {
    ".superman/ci/bootstrap.json": JSON.stringify({
      version: 1,
      policyInputs: [
        "biome.json",
        ".superman/ci/coverage.json",
        ".superman/ci/critical-campaign.json",
        ".superman/ci/mutation-dispositions.json",
      ],
      stages: {
        "pre-commit": { feedback: "partial", scope: "staged", gates: ["G1", "G2", "G4", "G10"] },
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
          scope: ["src/**/*.ts", "!**/*.test.ts"],
          critical: [
            {
              id: "guard-decision",
              module: ".superman/deno-bootstrap/guard.ts",
              case: ".superman/deno-bootstrap/critical/guard.critical.test.ts",
              runner: "vitest",
            },
          ],
        },
      },
    }),
    ".superman/ci/coverage.json": JSON.stringify({
      version: 1,
      minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
      target: 100,
      node: [".superman/ci/**/*.ts"],
      product: ["src/**/*.ts"],
      deno: {
        root: ".superman/deno-bootstrap",
        patterns: [".superman/deno-bootstrap/**/*.ts"],
        members: [".superman/deno-bootstrap/guard.ts"],
        collector: ".superman/deno-bootstrap/guard.ts",
      },
      exclude: ["**/*.test.ts"],
      tests: [".superman/ci/*.test.ts"],
    }),
    ".superman/ci/critical-campaign.json": JSON.stringify({
      version: 1,
      root: ".superman/deno-bootstrap",
      groups: [
        {
          id: "guard-decision",
          case: ".superman/deno-bootstrap/critical/guard.critical.test.ts",
          name: "guard",
          platform: "canonical-linux-x64",
          spans: [
            {
              module: "guard.ts",
              anchor: "return x > 0;",
              faults: [
                {
                  replaced: "x > 0",
                  mutatorName: "ConditionalExpression",
                  replacement: "true",
                  case: "guard",
                },
              ],
            },
          ],
        },
      ],
    }),
    "biome.json": JSON.stringify({
      linter: {
        enabled: true,
        rules: {
          suspicious: {
            noExplicitAny: "error",
            noTsIgnore: "error",
            noImportCycles: "error",
          },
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
    ".superman/ci/mutation-dispositions.json": JSON.stringify({ version: 1, dispositions }),
    ".superman/deno-bootstrap/guard.ts": denoGuard,
    ".superman/deno-bootstrap/critical/guard.critical.test.ts": critCase,
    "lib/a.ex": sourceA,
  };
  const out: Record<string, Buffer> = {};
  for (const [key, value] of Object.entries(baseFiles)) {
    if (Object.hasOwn(overrides, key)) {
      const override = overrides[key];
      if (override !== undefined) out[key] = Buffer.from(override, "utf8");
    } else {
      out[key] = Buffer.from(value, "utf8");
    }
  }
  return out;
}

test("policy inventory validator enforces engine-scoped mutation dispositions purely on fixture files", () => {
  const validFiles = makePureFixtureInventoryFiles([validEngineInventoryDisposition()]);
  expect(validatePolicyInventories({ root: "/virtual-fixture", readFile: (rel) => validFiles[rel] })).toEqual({
    ok: true,
    errors: [],
  });

  const malformedFiles = makePureFixtureInventoryFiles([{ engine: "muex", version: "" }]);
  const malformedRes = validatePolicyInventories({ root: "/virtual-fixture", readFile: (rel) => malformedFiles[rel] });
  expect(malformedRes.ok).toBe(false);
  expect(malformedRes.errors.some((e) => e.includes("engine disposition"))).toBe(true);

  const missingFiles = makePureFixtureInventoryFiles([validEngineInventoryDisposition()], { "lib/a.ex": undefined });
  const missingRes = validatePolicyInventories({ root: "/virtual-fixture", readFile: (rel) => missingFiles[rel] });
  expect(missingRes.ok).toBe(false);
  expect(missingRes.errors.some((e) => e.includes("missing file lib/a.ex"))).toBe(true);

  const staleFiles = makePureFixtureInventoryFiles([validEngineInventoryDisposition()], {
    "lib/a.ex": "defmodule A do def f(x), do: x + 1 end\n",
  });
  const staleRes = validatePolicyInventories({ root: "/virtual-fixture", readFile: (rel) => staleFiles[rel] });
  expect(staleRes.ok).toBe(false);
  expect(staleRes.errors.some((e) => e.includes("stale fileSha256"))).toBe(true);
});

test("policy inventory validator rejects malformed engine-scoped mutation disposition", () => {
  const files = makeInventoryFiles([{ engine: "muex", version: "" }]);
  const res = validatePolicyInventories({ root: "/virtual", readFile: (rel) => files[rel] });
  expect(res.ok).toBe(false);
  expect(res.errors.some((e) => e.includes("engine disposition"))).toBe(true);
});

test("policy inventory validator rejects engine-scoped disposition referencing missing file", () => {
  const files = makeInventoryFiles([validEngineInventoryDisposition()], { "lib/a.ex": undefined });
  const res = validatePolicyInventories({ root: "/virtual", readFile: (rel) => files[rel] });
  expect(res.ok).toBe(false);
  expect(res.errors.some((e) => e.includes("missing file lib/a.ex"))).toBe(true);
});

test("policy inventory validator rejects engine-scoped disposition with stale fileSha256", () => {
  const files = makeInventoryFiles([validEngineInventoryDisposition()], {
    "lib/a.ex": "defmodule A do def f(x), do: x + 1 end\n",
  });
  const res = validatePolicyInventories({ root: "/virtual", readFile: (rel) => files[rel] });
  expect(res.ok).toBe(false);
  expect(res.errors.some((e) => e.includes("stale fileSha256"))).toBe(true);
});

test("policy inventory validator permits stale engine-scoped disposition when allowReopenedDispositions is true", () => {
  const files = makeInventoryFiles([validEngineInventoryDisposition()], {
    "lib/a.ex": "defmodule A do def f(x), do: x + 1 end\n",
  });
  const res = validatePolicyInventories({
    root: "/virtual",
    readFile: (rel) => files[rel],
    allowReopenedDispositions: true,
  });
  expect(res).toEqual({ ok: true, errors: [] });
});

test("policy inventory validator rejects engine-scoped disposition with stale separate assumption file", () => {
  const disp = validEngineInventoryDisposition();
  disp.assumptions = [{ path: "lib/dep.ex", sha256: createHash("sha256").update("original").digest("hex") }];
  const files = makeInventoryFiles([disp], { "lib/dep.ex": "modified\n" });
  const res = validatePolicyInventories({ root: "/virtual", readFile: (rel) => files[rel] });
  expect(res.ok).toBe(false);
  expect(res.errors.some((e) => e.includes("stale assumption lib/dep.ex"))).toBe(true);
});

test("legacy Stryker path rejects mismatched installed core version against package.json pin", async () => {
  const dir = makeTempDir();
  setupStrykerRepo(dir);
  writeText(dir, "node_modules/@stryker-mutator/core/package.json", JSON.stringify({ version: "10.0.0" }));
  const outcome = await executeStageG6(makeBaseStageCtx(dir));
  expect(outcome.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "policy-refusal",
    engine: "stryker",
    selectionRule: "changed-line (D15)",
  });
  expect(outcome.result.reason).toContain("10.0.0");
});

test("legacy Stryker path rejects missing pinned vitest-runner package", async () => {
  const dir = makeTempDir();
  setupStrykerRepo(dir);
  writeText(
    dir,
    "package.json",
    JSON.stringify({
      name: "fixture",
      devDependencies: { "@stryker-mutator/core": "10.1.1", "@stryker-mutator/vitest-runner": "10.1.1" },
    }),
  );
  const outcome = await executeStageG6(makeBaseStageCtx(dir));
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "missing-tool", engine: "stryker" });
  expect(outcome.result.reason).toContain("@stryker-mutator/vitest-runner is not installed");
});

test("legacy Stryker path refuses ticket PR initializing product:stryker profile in superman.ratchet.json", async () => {
  const dir = makeTempDir();
  setupStrykerRepo(dir);
  const srcA = readFileSync(join(dir, "src/a.ts"), "utf8");
  const strykerRatchet = JSON.stringify({
    version: 1,
    decision: "gate1.md#1",
    profiles: {
      "product:stryker": makeProfile({
        profile: "product",
        engine: "stryker",
        file: "src/a.ts",
        content: srcA,
        killed: 1,
        survived: 0,
      }),
    },
  });
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      branch: "ticket/sample-01",
      readGitBlob: async (sha: string, rel: string) =>
        sha === SHA_MERGE && rel === "superman.ratchet.json" ? strykerRatchet : undefined,
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(outcome.result.reason).toContain("spec-kind PR");
});

test("legacy Stryker path rejects unscoped product profile carrying non-Stryker engine", async () => {
  const dir = makeTempDir();
  setupStrykerRepo(dir);
  const srcA = readFileSync(join(dir, "src/a.ts"), "utf8");
  const badRatchet = JSON.stringify({
    version: 1,
    decision: "gate1.md#1",
    profiles: {
      product: makeProfile({
        profile: "product",
        engine: "muex",
        file: "src/a.ts",
        content: srcA,
        killed: 1,
        survived: 0,
      }),
    },
  });
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      readGitBlob: async (_sha: string, rel: string) => (rel === "superman.ratchet.json" ? badRatchet : undefined),
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(outcome.result.reason).toContain('must use engine "stryker"');
});

test("legacy Stryker path stamps whole-scope selectionRule when ratchet tightening forces whole-scope", async () => {
  const dir = makeTempDir();
  setupStrykerRepo(dir);
  const srcA = readFileSync(join(dir, "src/a.ts"), "utf8");
  const strykerCfg = readFileSync(join(dir, "stryker.config.json"), "utf8");
  const cfgBytes = Buffer.from(strykerCfg, "utf8");
  const cfgOid = createHash("sha1").update(`blob ${cfgBytes.length}\0`).update(cfgBytes).digest("hex");
  const realHash = createHash("sha256")
    .update(
      JSON.stringify({
        schema: "superman.bootstrap-quality/3",
        tools: { stryker: "10.1.1", typescript: "5.9.3" },
        policies: [["stryker.config.json", `100644 blob ${cfgOid}\tstryker.config.json\0`]],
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
  const baseRatchet = JSON.stringify({
    version: 1,
    decision: "gate1.md#1",
    profiles: {
      "product:stryker": {
        ...makeProfile({
          profile: "product",
          engine: "stryker",
          file: "src/a.ts",
          content: srcA,
          killed: 4,
          survived: 1,
        }),
        qualityInputsHash: realHash,
      },
    },
  });
  const tightenedRatchet = JSON.stringify({
    version: 1,
    decision: "gate1.md#1",
    profiles: {
      "product:stryker": {
        ...makeProfile({
          profile: "product",
          engine: "stryker",
          file: "src/a.ts",
          content: srcA,
          killed: 5,
          survived: 0,
        }),
        qualityInputsHash: realHash,
      },
    },
  });
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      host: makeStrykerFixtureHost(dir, { "src/a.ts": [makeStrykerMutant("m1", "Killed")] }, 1),
      readGitBlob: async (sha: string, rel: string) => {
        if (rel === "superman.ratchet.json") return sha === SHA_BASE ? baseRatchet : tightenedRatchet;
        if (rel === "stryker.config.json") return strykerCfg;
        return undefined;
      },
    }),
  );
  expect((outcome.result as Record<string, unknown>).selectionRule).toBe("whole-scope");
});

test("legacy quality ratchet allows spec PR initializing a non-Stryker engine profile in superman.ratchet.json", async () => {
  const dir = makeTempDir();
  setupStrykerRepo(dir);
  const srcA = readFileSync(join(dir, "src/a.ts"), "utf8");
  const muexOnly = JSON.stringify({
    version: 1,
    decision: "gate1.md#1",
    profiles: {
      "product:muex": makeProfile({
        profile: "product",
        engine: "muex",
        file: "src/a.ts",
        content: srcA,
        killed: 1,
        survived: 0,
      }),
    },
  });
  const baseCtx = makeBaseStageCtx(dir, {
    branch: "spec/init-muex",
    readGitBlob: async (sha: string, rel: string) =>
      sha === SHA_MERGE && rel === "superman.ratchet.json" ? muexOnly : undefined,
  });
  const inspected = await inspectQualityRatchet("G6", baseCtx);
  expect(inspected).toEqual({ ok: true, ratchet: { tightening: false } });
});

test("legacy quality ratchet allows adding a non-Stryker engine profile on top of an empty base profiles object", async () => {
  const dir = makeTempDir();
  setupStrykerRepo(dir);
  const srcA = readFileSync(join(dir, "src/a.ts"), "utf8");
  const emptyBase = JSON.stringify({ version: 1, profiles: {} });
  const muexOnly = JSON.stringify({
    version: 1,
    decision: "gate1.md#1",
    profiles: {
      "product:muex": makeProfile({
        profile: "product",
        engine: "muex",
        file: "src/a.ts",
        content: srcA,
        killed: 1,
        survived: 0,
      }),
    },
  });
  const baseCtx = makeBaseStageCtx(dir, {
    branch: "spec/init-muex",
    readGitBlob: async (sha: string, rel: string) =>
      rel === "superman.ratchet.json" ? (sha === SHA_BASE ? emptyBase : muexOnly) : undefined,
  });
  const inspected = await inspectQualityRatchet("G6", baseCtx);
  expect(inspected).toEqual({ ok: true, ratchet: { tightening: false } });
});

test("legacy quality ratchet refuses removing recorded Stryker profile while retaining another engine profile", async () => {
  const dir = makeTempDir();
  setupStrykerRepo(dir);
  const srcA = readFileSync(join(dir, "src/a.ts"), "utf8");
  const baseDoc = JSON.stringify({
    version: 1,
    decision: "gate1.md#1",
    profiles: {
      "product:stryker": makeProfile({
        profile: "product",
        engine: "stryker",
        file: "src/a.ts",
        content: srcA,
        killed: 1,
        survived: 0,
      }),
    },
  });
  const candDoc = JSON.stringify({
    version: 1,
    decision: "gate1.md#1",
    profiles: {
      "product:muex": makeProfile({
        profile: "product",
        engine: "muex",
        file: "src/a.ts",
        content: srcA,
        killed: 1,
        survived: 0,
      }),
    },
  });
  const inspected = await inspectQualityRatchet(
    "G6",
    makeBaseStageCtx(dir, {
      readGitBlob: async (sha: string, rel: string) =>
        rel === "superman.ratchet.json" ? (sha === SHA_BASE ? baseDoc : candDoc) : undefined,
    }),
  );
  expect(inspected.ok).toBe(false);
  if (!inspected.ok) expect(inspected.result.reason).toContain("removes recorded product baseline");
});

test("legacy quality ratchet refuses deleting superman.ratchet.json when base held only non-Stryker profile", async () => {
  const dir = makeTempDir();
  setupStrykerRepo(dir);
  const srcA = readFileSync(join(dir, "src/a.ts"), "utf8");
  const baseDoc = JSON.stringify({
    version: 1,
    decision: "gate1.md#1",
    profiles: {
      "product:muex": makeProfile({
        profile: "product",
        engine: "muex",
        file: "src/a.ts",
        content: srcA,
        killed: 1,
        survived: 0,
      }),
    },
  });
  const inspected = await inspectQualityRatchet(
    "G6",
    makeBaseStageCtx(dir, {
      readGitBlob: async (sha: string, rel: string) =>
        sha === SHA_BASE && rel === "superman.ratchet.json" ? baseDoc : undefined,
    }),
  );
  expect(inspected.ok).toBe(false);
  if (!inspected.ok) expect(inspected.result.reason).toContain("cannot be deleted once recorded");
});

test("validateReviewedDispositions rejects malformed engine-scoped entry alongside legacy dispositions", () => {
  expect(() =>
    validateReviewedDispositions(
      { version: 1, dispositions: [{ engine: "muex", version: "", file: "lib/a.ex" }] },
      () => undefined,
    ),
  ).toThrow("engine disposition");
});

test("executeStageG6 with mutationEngines refuses malformed legacy disposition entry without engine field", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do def f, do: 1 end\n");
  writeText(
    dir,
    ".superman/ci/mutation-dispositions.json",
    JSON.stringify({ version: 1, dispositions: [{ identity: "bad-legacy-only" }] }),
  );
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      leg: "linux-arm64",
      baseFiles: ["mix.exs", "lib/a.ex"],
      candidateFiles: ["mix.exs", "lib/a.ex"],
      changedFiles: ["lib/a.ex"],
      lockTools: { muex: "1.0.0" },
      mutationAdapters: [makeFakeAdapter({ name: "muex", languages: ["elixir"], canonicalLeg: "linux-arm64" })],
      mutationEngines: [
        {
          language: "elixir",
          tool: "muex",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(outcome.result.reason).toContain("disposition missing required text field");
});

test("legacy Stryker path stamps installed @stryker-mutator/core version when tool version is omitted", async () => {
  const dir = makeTempDir();
  setupStrykerRepo(dir);
  writeText(
    dir,
    "node_modules/@stryker-mutator/core/package.json",
    JSON.stringify({ name: "@stryker-mutator/core", version: "10.3.2" }),
  );
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      tools: { typescript: "5.9.3" },
      host: makeStrykerFixtureHost(dir, { "src/a.ts": [makeStrykerMutant("m1", "Killed")] }, 1),
    }),
  );
  expect((outcome.result as Record<string, unknown>).version).toBe("10.3.2");
});

test("legacy Stryker path stamps package.json Stryker pin when installed core package and tool version are omitted", async () => {
  const dir = makeTempDir();
  setupStrykerRepo(dir);
  rmSync(join(dir, "node_modules"), { recursive: true, force: true });
  writeText(
    dir,
    "package.json",
    JSON.stringify({ name: "fixture", devDependencies: { "@stryker-mutator/core": "10.4.0" } }),
  );
  const outcome = await executeStageG6(
    makeBaseStageCtx(dir, {
      tools: { typescript: "5.9.3" },
      host: makeStrykerFixtureHost(dir, { "src/a.ts": [makeStrykerMutant("m1", "Killed")] }, 1),
    }),
  );
  expect((outcome.result as Record<string, unknown>).version).toBe("10.4.0");
});
