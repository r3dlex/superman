import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type {
  EngineMutantRecord,
  EnginePreRunCountResult,
  EngineReviewedDisposition,
  EngineRunSpec,
  MutationEngineAdapter,
  MutationEngineConfigEntry,
} from "../src/gates/mutationEngine.ts";
import type { GateStatusDeclaration } from "../src/gates/qualityPolicy.ts";
import { executeStageG6, type StageMutationContext } from "../src/gates/stageMutation.ts";

vi.setConfig({ testTimeout: 3_660_000, hookTimeout: 3_660_000 });

const SHA_BASE = "1".repeat(40);
const SHA_HEAD = "2".repeat(40);
const SHA_MERGE = "3".repeat(40);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "superman-route-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeText(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function asDecl(decl: Record<string, unknown>): GateStatusDeclaration {
  return decl as unknown as GateStatusDeclaration;
}

function makeStageCtx(dir: string, overrides: Record<string, unknown> = {}): StageMutationContext {
  return {
    root: dir,
    scanRoot: dir,
    stage: "ci",
    leg: "linux-arm64",
    branch: "ticket/sample-01",
    baseSha: SHA_BASE,
    headSha: SHA_HEAD,
    testedMergeSha: SHA_MERGE,
    evaluatedSha: SHA_MERGE,
    baseFiles: ["mix.exs", "lib/a.ex"],
    candidateFiles: ["mix.exs", "lib/a.ex"],
    changedFiles: ["lib/a.ex"],
    policyInputs: [],
    hasDeclaredPolicyInputs: true,
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
    gateDeclarations: [
      { gate: "G6", stage: "ci", leg: "linux-arm64", status: "n/a", reason: "declared arm64 n/a" },
      { gate: "G6", stage: "pre-pr", leg: "linux-arm64", status: "n/a", reason: "declared pre-pr n/a" },
    ],
    env: {},
    now: () => new Date("2026-12-16T00:00:00Z"),
    readGitBlob: async () => undefined,
    readUnifiedDiff: async () => "@@ -1,1 +1,1 @@\n+defmodule A do end\n",
    ...overrides,
  } as unknown as StageMutationContext;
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

function makeRoutingAdapter(options: {
  name: string;
  language?: "elixir" | "rust";
  canonicalLeg?: MutationEngineAdapter["canonicalLeg"];
  installedVersion?: string | { kind: "missing-tool"; reason: string };
  planRuns?: MutationEngineAdapter["planRuns"];
  onControl?: () => { ok: true } | { ok: false; kind: "failed-command"; reason: string };
  onCount?: (ctx: { run: EngineRunSpec; outputPath: string; argv: readonly string[] }) => EnginePreRunCountResult;
  onMeasure?: (ctx: {
    run: EngineRunSpec;
    outputPath: string;
    argv: readonly string[];
    timeoutMs: number;
  }) => { ok: true } | { ok: false; kind: "deadline-exceeded" | "failed-command"; reason: string };
  measureCalled?: { count: number };
  timeoutObserved?: number[];
}): MutationEngineAdapter {
  const { name } = options;
  return {
    name,
    languages: [options.language ?? "elixir"],
    canonicalLeg: options.canonicalLeg ?? "linux-arm64",
    selectionRule: `${name}-line-rule`,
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
    readPin: ({ lockTools }: { lockTools: Readonly<Record<string, string>> }) => lockTools[name],
    readInstalledVersion: async () =>
      typeof options.installedVersion === "object"
        ? { ok: false, ...options.installedVersion }
        : { ok: true, version: options.installedVersion ?? "1.0.0" },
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
      argv,
      timeoutMs,
    }: {
      run: EngineRunSpec;
      outputPath: string;
      argv: readonly string[];
      timeoutMs: number;
    }) => {
      if (options.measureCalled) options.measureCalled.count += 1;
      options.timeoutObserved?.push(timeoutMs);
      if (options.onMeasure) return options.onMeasure({ run, outputPath, argv, timeoutMs });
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
    parseReport: ({ outputPath }: { outputPath: string }) => {
      const parsed = JSON.parse(readFileSync(outputPath, "utf8")) as {
        partial: boolean;
        controlPassed: boolean;
        stale?: boolean;
        evaluatedSha?: string;
        mutants: EngineMutantRecord[];
      };
      return { ok: true, ...parsed };
    },
  };
}

function makeTwoLegDelegationCtx(): StageMutationContext {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "Cargo.toml", '[package]\nname = "demo"\n');
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  writeText(dir, "src/lib.rs", "pub fn f() {}\n");

  const armAdapter = makeRoutingAdapter({ name: "eng-arm", language: "elixir", canonicalLeg: "linux-arm64" });
  const x64Adapter = makeRoutingAdapter({ name: "eng-x64", language: "rust", canonicalLeg: "linux-x64" });
  const engines: MutationEngineConfigEntry[] = [
    {
      language: "elixir",
      tool: "eng-arm",
      scope: ["lib/**/*.ex"],
      options: [],
      leg: "linux-arm64",
      normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
    },
    {
      language: "rust",
      tool: "eng-x64",
      scope: ["src/**/*.rs"],
      options: [],
      leg: "linux-x64",
      normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
    },
  ];
  return makeStageCtx(dir, {
    leg: "linux-x64",
    baseFiles: ["mix.exs", "Cargo.toml", "lib/a.ex", "src/lib.rs"],
    candidateFiles: ["mix.exs", "Cargo.toml", "lib/a.ex", "src/lib.rs"],
    changedFiles: ["lib/a.ex", "src/lib.rs"],
    lockTools: { "eng-arm": "1.0.0", "eng-x64": "1.0.0" },
    mutationAdapters: [armAdapter, x64Adapter],
    mutationEngines: engines,
  });
}

test("engine running on linux-arm64 fails on linux-x64 when delegation is undeclared", async () => {
  const undeclared = await executeStageG6({ ...makeTwoLegDelegationCtx(), gateDeclarations: [] });
  expect(undeclared.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(undeclared.result.reason).toContain("eng-arm");
});

test("engine running on linux-arm64 reports n/a on linux-x64 when engine delegation is declared", async () => {
  const declared = await executeStageG6({
    ...makeTwoLegDelegationCtx(),
    gateDeclarations: [
      asDecl({
        gate: "G6",
        engine: "eng-arm",
        stage: "ci",
        leg: "linux-x64",
        status: "n/a",
        delegatedTo: "linux-arm64",
        reason: "eng-arm runs on linux-arm64",
      }),
    ],
  });
  expect(declared.result).toMatchObject({ gate: "G6", status: "pass" });
  const subs = (declared.result as Record<string, unknown>).engines as {
    engine: string;
    status: string;
    leg: string;
    delegatedTo?: string;
  }[];
  expect(subs.find((s) => s.engine === "eng-arm")).toMatchObject({
    status: "n/a",
    leg: "linux-arm64",
    delegatedTo: "linux-arm64",
  });
  expect(subs.find((s) => s.engine === "eng-x64")).toMatchObject({ status: "pass", leg: "linux-x64" });
});

function makeAllDelegatedLegFixture(): { baseCtx: StageMutationContext; engineDecl: GateStatusDeclaration } {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  const armAdapter = makeRoutingAdapter({ name: "eng-arm", language: "elixir", canonicalLeg: "linux-arm64" });
  const engineDecl = asDecl({
    gate: "G6",
    engine: "eng-arm",
    stage: "ci",
    leg: "macos-arm64",
    status: "n/a",
    delegatedTo: "linux-arm64",
    reason: "eng-arm runs on linux-arm64",
  });
  const baseCtx = makeStageCtx(dir, {
    leg: "macos-arm64",
    lockTools: { "eng-arm": "1.0.0" },
    mutationAdapters: [armAdapter],
    mutationEngines: [
      {
        language: "elixir",
        tool: "eng-arm",
        scope: ["lib/**/*.ex"],
        options: [],
        leg: "linux-arm64",
        normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
      },
    ],
  });
  return { baseCtx, engineDecl };
}

test("leg where every engine is delegated emits raw aggregate n/a without inline aggregate evaluation", async () => {
  const { baseCtx, engineDecl } = makeAllDelegatedLegFixture();
  const decls = [engineDecl];
  let evalCount = 0;
  const origFind = decls.find.bind(decls);
  decls.find = ((...args: Parameters<typeof origFind>) => {
    evalCount += 1;
    return origFind(...args);
  }) as typeof decls.find;
  const withoutGateDecl = await executeStageG6({ ...baseCtx, gateDeclarations: decls });
  expect(withoutGateDecl.result).toMatchObject({
    gate: "G6",
    status: "n/a",
    reason: "all declared mutation engines delegated on this leg",
  });
  expect(evalCount).toBe(1);
});

test("leg where every engine is delegated preserves single-engine delegation metadata for wrapper accounting", async () => {
  const { baseCtx, engineDecl } = makeAllDelegatedLegFixture();
  const withGateDecl = await executeStageG6({
    ...baseCtx,
    gateDeclarations: [
      engineDecl,
      { gate: "G6", stage: "ci", leg: "macos-arm64", status: "n/a", reason: "all engines delegated from macos-arm64" },
    ],
  });
  expect(withGateDecl.result).toMatchObject({
    gate: "G6",
    status: "n/a",
    reason: "all declared mutation engines delegated on this leg",
  });
});

test("local pre-pr runs every declared engine on the host and blocks when an engine is missing", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  const missingArmAdapter = makeRoutingAdapter({
    name: "eng-arm",
    language: "elixir",
    canonicalLeg: "linux-arm64",
    installedVersion: { kind: "missing-tool", reason: "eng-arm is not installed" },
  });
  const outcome = await executeStageG6(
    makeStageCtx(dir, {
      stage: "pre-pr",
      leg: "macos-arm64",
      lockTools: { "eng-arm": "1.0.0" },
      mutationAdapters: [missingArmAdapter],
      gateDeclarations: [
        asDecl({
          gate: "G6",
          engine: "eng-arm",
          stage: "pre-pr",
          leg: "macos-arm64",
          status: "n/a",
          delegatedTo: "linux-arm64",
          reason: "delegation must not apply locally",
        }),
      ],
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-arm",
          scope: ["lib/**/*.ex"],
          options: [],
          leg: "linux-arm64",
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "missing-tool" });
});

test("failed unmutated control blocks before pre-run count or measured run", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  const measureCalled = { count: 0 };
  const adapter = makeRoutingAdapter({
    name: "eng-ctrl",
    measureCalled,
    onControl: () => ({ ok: false, kind: "failed-command", reason: "G6: unmutated test suite failed" }),
  });
  const outcome = await executeStageG6(
    makeStageCtx(dir, {
      lockTools: { "eng-ctrl": "1.0.0" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-ctrl",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(measureCalled.count).toBe(0);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
});

test("zero-count empty selection skips measured run, expects no report, and never routes to slow job", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  const measureCalled = { count: 0 };
  const adapter = makeRoutingAdapter({
    name: "eng-empty",
    measureCalled,
    onCount: () => ({
      ok: true,
      mode: "empty",
      expectedCount: 0,
      testableCount: 0,
      equivalentCount: 0,
      budgetCount: 0,
      reason: "no mutants generated",
    }),
  });
  const outcome = await executeStageG6(
    makeStageCtx(dir, {
      lockTools: { "eng-empty": "1.0.0" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-empty",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 1, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(measureCalled.count).toBe(0);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a" });
});

function makeOnlyEquivalentsFixture(): {
  dir: string;
  fileSha: string;
  measureCalled: { count: number };
  baseParams: Record<string, unknown>;
} {
  const dir = makeTempDir();
  const source = "defmodule A do def f(x), do: x + 0 end\n";
  const fileSha = createHash("sha256").update(source).digest("hex");
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", source);
  const measureCalled = { count: 0 };
  const adapter = makeRoutingAdapter({
    name: "eng-eq",
    measureCalled,
    onCount: ({ outputPath }) => {
      writeFileSync(
        outputPath,
        JSON.stringify({
          partial: false,
          controlPassed: true,
          mutants: [makeMutant("eq1", "lib/a.ex", "equiv"), makeMutant("eq2", "lib/a.ex", "equiv")],
        }),
        "utf8",
      );
      return {
        ok: true,
        mode: "only-equivalents",
        expectedCount: 2,
        testableCount: 0,
        equivalentCount: 2,
        budgetCount: 0,
        outputPath,
      };
    },
  });
  return {
    dir,
    fileSha,
    measureCalled,
    baseParams: {
      lockTools: { "eng-eq": "1.0.0" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-eq",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 1, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    },
  };
}

test("only-equivalents selection skips measured run and blocks PR until dispositioned", async () => {
  const { dir, measureCalled, baseParams } = makeOnlyEquivalentsFixture();
  const blocked = await executeStageG6(makeStageCtx(dir, baseParams));
  expect(measureCalled.count).toBe(0);
  expect(blocked.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
});

test("only-equivalents selection skips measured run and scores zero in corpus lane", async () => {
  const { dir, measureCalled, baseParams } = makeOnlyEquivalentsFixture();
  const nonPrScore = await executeStageG6(makeStageCtx(dir, { ...baseParams, corpusLane: true }));
  expect(measureCalled.count).toBe(0);
  expect(nonPrScore.result).toMatchObject({ gate: "G6", status: "pass", score: 0, rawCounts: { equiv: 2 } });
});

test("only-equivalents selection passes PR once all equivalents carry reviewed dispositions", async () => {
  const { dir, fileSha, baseParams } = makeOnlyEquivalentsFixture();
  const dispositions: EngineReviewedDisposition[] = ["eq1", "eq2"].map((op) => ({
    engine: "eng-eq",
    version: "1.0.0",
    file: "lib/a.ex",
    fileSha256: fileSha,
    line: 1,
    span: { startLine: 1, endLine: 1 },
    mutation: { op },
    kind: "equivalent",
    approved: "2026-12-16",
    behaviour: "identity",
    domain: "int",
    argument: "equivalent",
    evidence: "proof",
    assumptions: [{ path: "lib/a.ex", sha256: fileSha }],
  }));
  writeText(dir, ".superman/ci/mutation-dispositions.json", JSON.stringify({ version: 1, dispositions }));
  const resolved = await executeStageG6(makeStageCtx(dir, baseParams));
  expect(resolved.result).toMatchObject({ gate: "G6", status: "pass", score: 0, rawCounts: { equiv: 2 } });
});

test.each([
  {
    label: "missing report after zero exit",
    expectedKind: "incomplete-report" as const,
    writeReport: () => {},
  },
  {
    label: "stale backdated report",
    expectedKind: "stale-report" as const,
    writeReport: (outputPath: string) => {
      writeFileSync(
        outputPath,
        JSON.stringify({ partial: false, controlPassed: true, mutants: [makeMutant("m1", "lib/a.ex", "caught")] }),
        "utf8",
      );
      const old = new Date("2020-01-01T00:00:00Z");
      utimesSync(outputPath, old, old);
    },
  },
  {
    label: "symlink report path",
    expectedKind: "stale-report" as const,
    writeReport: (outputPath: string, dir: string) => {
      const external = join(dir, "external-report.json");
      writeFileSync(
        external,
        JSON.stringify({ partial: false, controlPassed: true, mutants: [makeMutant("m1", "lib/a.ex", "caught")] }),
        "utf8",
      );
      symlinkSync(external, outputPath);
    },
  },
  {
    label: "partial report flag",
    expectedKind: "incomplete-report" as const,
    writeReport: (outputPath: string) => {
      writeFileSync(
        outputPath,
        JSON.stringify({ partial: true, controlPassed: true, mutants: [makeMutant("m1", "lib/a.ex", "caught")] }),
        "utf8",
      );
    },
  },
  {
    label: "report count mismatch",
    expectedKind: "incomplete-report" as const,
    writeReport: (outputPath: string) => {
      writeFileSync(outputPath, JSON.stringify({ partial: false, controlPassed: true, mutants: [] }), "utf8");
    },
  },
  {
    label: "report controlPassed false",
    expectedKind: "incomplete-report" as const,
    writeReport: (outputPath: string) => {
      writeFileSync(
        outputPath,
        JSON.stringify({ partial: false, controlPassed: false, mutants: [makeMutant("m1", "lib/a.ex", "caught")] }),
        "utf8",
      );
    },
  },
])("evidence integrity rejects $label", async ({ expectedKind, writeReport }) => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  const adapter = makeRoutingAdapter({
    name: "eng-ev",
    onMeasure: ({ outputPath }) => {
      writeReport(outputPath, dir);
      return { ok: true };
    },
  });
  const outcome = await executeStageG6(
    makeStageCtx(dir, {
      lockTools: { "eng-ev": "1.0.0" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-ev",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: expectedKind });
});

test.each([
  { label: "PR normal lane", extra: {} },
  { label: "PR slow lane", extra: { mutationLane: "slow" as const, mutationEngine: "eng-nl" } },
])("absent normalLane fails with policy refusal in $label", async ({ extra }) => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  const adapter = makeRoutingAdapter({ name: "eng-nl" });
  const outcome = await executeStageG6(
    makeStageCtx(dir, {
      lockTools: { "eng-nl": "1.0.0" },
      mutationAdapters: [adapter],
      mutationEngines: [{ language: "elixir", tool: "eng-nl", scope: ["lib/**/*.ex"], options: [] }],
      ...extra,
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
});

test.each([
  { label: "corpus lane", extra: { corpusLane: true } },
  { label: "broad lane", extra: { broadAudit: true } },
])("absent normalLane passes in $label", async ({ extra }) => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  const adapter = makeRoutingAdapter({ name: "eng-nl" });
  const outcome = await executeStageG6(
    makeStageCtx(dir, {
      lockTools: { "eng-nl": "1.0.0" },
      mutationAdapters: [adapter],
      mutationEngines: [{ language: "elixir", tool: "eng-nl", scope: ["lib/**/*.ex"], options: [] }],
      ...extra,
    }),
  );
  expect(outcome.result.status).toBe("pass");
});

test("leg hardSeconds sum plus Stryker overhead rejects totals over 75 minutes", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "Cargo.toml", '[package]\nname = "demo"\n');
  writeText(dir, "package.json", JSON.stringify({ devDependencies: { "@stryker-mutator/core": "10.1.1" } }));
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  writeText(dir, "src/lib.rs", "pub fn f() {}\n");
  writeText(dir, "src/a.ts", "export const x = 1;\n");

  const exAdapter = makeRoutingAdapter({ name: "eng-ex", language: "elixir", canonicalLeg: "linux-arm64" });
  const rsAdapter = makeRoutingAdapter({ name: "eng-rs", language: "rust", canonicalLeg: "linux-arm64" });
  const outcome = await executeStageG6(
    makeStageCtx(dir, {
      leg: "linux-arm64",
      baseFiles: ["mix.exs", "Cargo.toml", "package.json", "lib/a.ex", "src/lib.rs", "src/a.ts"],
      candidateFiles: ["mix.exs", "Cargo.toml", "package.json", "lib/a.ex", "src/lib.rs", "src/a.ts"],
      changedFiles: ["lib/a.ex", "src/lib.rs", "src/a.ts"],
      lockTools: { "eng-ex": "1.0.0", "eng-rs": "1.0.0" },
      mutationAdapters: [exAdapter, rsAdapter],
      mutationEngines: [
        { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] },
        {
          language: "elixir",
          tool: "eng-ex",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 100, hardSeconds: 2221 },
        },
        {
          language: "rust",
          tool: "eng-rs",
          scope: ["src/**/*.rs"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 100, hardSeconds: 2220 },
        },
      ],
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(outcome.result.reason).toContain("4501");
});

function makeTwoEngineBudgetFixture(): {
  dir: string;
  exMeasure: { count: number };
  shared: Record<string, unknown>;
} {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "Cargo.toml", '[package]\nname = "demo"\n');
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  writeText(dir, "src/lib.rs", "pub fn f() {}\n");
  const exMeasure = { count: 0 };
  const exAdapter = makeRoutingAdapter({
    name: "eng-ex",
    language: "elixir",
    measureCalled: exMeasure,
    onCount: () => ({
      ok: true,
      mode: "measured",
      expectedCount: 11,
      testableCount: 11,
      equivalentCount: 0,
      budgetCount: 11,
    }),
    onMeasure: ({ outputPath }) => {
      const mutants = Array.from({ length: 11 }, (_, idx) => makeMutant(`m${idx}`, "lib/a.ex", "caught"));
      writeFileSync(outputPath, JSON.stringify({ partial: false, controlPassed: true, mutants }), "utf8");
      return { ok: true };
    },
  });
  const rsAdapter = makeRoutingAdapter({
    name: "eng-rs",
    language: "rust",
    onCount: () => ({
      ok: true,
      mode: "measured",
      expectedCount: 10,
      testableCount: 10,
      equivalentCount: 0,
      budgetCount: 10,
    }),
    onMeasure: ({ outputPath }) => {
      const mutants = Array.from({ length: 10 }, (_, idx) => makeMutant(`r${idx}`, "src/lib.rs", "caught"));
      writeFileSync(outputPath, JSON.stringify({ partial: false, controlPassed: true, mutants }), "utf8");
      return { ok: true };
    },
  });
  return {
    dir,
    exMeasure,
    shared: {
      leg: "linux-arm64",
      baseFiles: ["mix.exs", "Cargo.toml", "lib/a.ex", "src/lib.rs"],
      candidateFiles: ["mix.exs", "Cargo.toml", "lib/a.ex", "src/lib.rs"],
      changedFiles: ["lib/a.ex", "src/lib.rs"],
      lockTools: { "eng-ex": "1.0.0", "eng-rs": "1.0.0" },
      mutationAdapters: [exAdapter, rsAdapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-ex",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
        {
          language: "rust",
          tool: "eng-rs",
          scope: ["src/**/*.rs"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    },
  };
}

test("two-engine CI leg defers when one engine exceeds budget while the other stays pass", async () => {
  const { dir, exMeasure, shared } = makeTwoEngineBudgetFixture();
  const ciOutcome = await executeStageG6(makeStageCtx(dir, { ...shared, stage: "ci" }));
  expect(exMeasure.count).toBe(0);
  expect(ciOutcome.result).toMatchObject({ gate: "G6", status: "deferred", kind: "slow-lane-required" });
  const ciEngines = (ciOutcome.result as Record<string, unknown>).engines as {
    engine: string;
    status: string;
    kind?: string;
  }[];
  expect(ciEngines.find((e) => e.engine === "eng-ex")).toMatchObject({ status: "fail", kind: "slow-lane-required" });
  expect(ciEngines.find((e) => e.engine === "eng-rs")).toMatchObject({ status: "pass" });
});

test("two-engine local pre-pr leg stays fail when one engine exceeds budget", async () => {
  const { dir, shared } = makeTwoEngineBudgetFixture();
  const localOutcome = await executeStageG6(makeStageCtx(dir, { ...shared, stage: "pre-pr" }));
  expect(localOutcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "slow-lane-required" });
});

test("engine slow job measures selection exceeding normalLane.budget", async () => {
  const { dir, exMeasure, shared } = makeTwoEngineBudgetFixture();
  const slowEx = await executeStageG6(
    makeStageCtx(dir, { ...shared, stage: "ci", mutationLane: "slow", mutationEngine: "eng-ex" }),
  );
  expect(exMeasure.count).toBe(1);
  expect(slowEx.result).toMatchObject({ gate: "G6", status: "pass", engine: "eng-ex" });
});

test("engine slow job reports n/a with reason when mutant count equals normalLane.budget", async () => {
  const { dir, shared } = makeTwoEngineBudgetFixture();
  const slowRs = await executeStageG6(
    makeStageCtx(dir, { ...shared, stage: "ci", mutationLane: "slow", mutationEngine: "eng-rs" }),
  );
  expect(slowRs.result).toMatchObject({ gate: "G6", status: "n/a", engine: "eng-rs" });
  expect(slowRs.result.reason).toContain("within normalLane.budget");
});

test("same-engine only-equivalents report failure prevents deferred verdict on over-budget sibling run", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "Cargo.toml", '[package]\nname = "demo"\n');
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  writeText(dir, "lib/b.ex", "defmodule B do end\n");
  writeText(dir, "src/lib.rs", "pub fn f() {}\n");

  const exAdapter = makeRoutingAdapter({
    name: "eng-ex",
    language: "elixir",
    planRuns: () => [
      { id: "changed-lines", mode: "changed-lines", files: ["lib/a.ex"] },
      { id: "new-files", mode: "new-files", files: ["lib/b.ex"] },
    ],
    onCount: ({ run, outputPath }) => {
      if (run.id === "changed-lines") {
        return {
          ok: true,
          mode: "only-equivalents",
          expectedCount: 2,
          testableCount: 0,
          equivalentCount: 2,
          budgetCount: 0,
          outputPath,
        };
      }
      return { ok: true, mode: "measured", expectedCount: 25, testableCount: 25, equivalentCount: 0, budgetCount: 25 };
    },
  });
  const rsAdapter = makeRoutingAdapter({ name: "eng-rs", language: "rust" });

  const sameEngineSiblingFail = await executeStageG6(
    makeStageCtx(dir, {
      stage: "ci",
      leg: "linux-arm64",
      baseFiles: ["mix.exs", "Cargo.toml", "lib/a.ex", "src/lib.rs"],
      candidateFiles: ["mix.exs", "Cargo.toml", "lib/a.ex", "lib/b.ex", "src/lib.rs"],
      changedFiles: ["lib/a.ex", "lib/b.ex", "src/lib.rs"],
      lockTools: { "eng-ex": "1.0.0", "eng-rs": "1.0.0" },
      mutationAdapters: [exAdapter, rsAdapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-ex",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
        {
          language: "rust",
          tool: "eng-rs",
          scope: ["src/**/*.rs"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(sameEngineSiblingFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
});

test("sibling engine non-budget failure prevents deferred verdict in CI", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "Cargo.toml", '[package]\nname = "demo"\n');
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  writeText(dir, "src/lib.rs", "pub fn f() {}\n");

  const overBudgetEx = makeRoutingAdapter({
    name: "eng-ex",
    language: "elixir",
    onCount: () => ({
      ok: true,
      mode: "measured",
      expectedCount: 25,
      testableCount: 25,
      equivalentCount: 0,
      budgetCount: 25,
    }),
  });
  const failingRs = makeRoutingAdapter({
    name: "eng-rs",
    language: "rust",
    onMeasure: ({ outputPath }) => {
      writeFileSync(
        outputPath,
        JSON.stringify({ partial: false, controlPassed: true, mutants: [makeMutant("s1", "src/lib.rs", "missed")] }),
        "utf8",
      );
      return { ok: true };
    },
  });
  const otherEngineFail = await executeStageG6(
    makeStageCtx(dir, {
      stage: "ci",
      leg: "linux-arm64",
      baseFiles: ["mix.exs", "Cargo.toml", "lib/a.ex", "src/lib.rs"],
      candidateFiles: ["mix.exs", "Cargo.toml", "lib/a.ex", "src/lib.rs"],
      changedFiles: ["lib/a.ex", "src/lib.rs"],
      lockTools: { "eng-ex": "1.0.0", "eng-rs": "1.0.0" },
      mutationAdapters: [overBudgetEx, failingRs],
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-ex",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
        {
          language: "rust",
          tool: "eng-rs",
          scope: ["src/**/*.rs"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(otherEngineFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
});

function makeDeadlineFixture(): {
  dir: string;
  timeoutObserved: number[];
  shared: Record<string, unknown>;
  clock: () => Date;
} {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  let nowMs = 0;
  const timeoutObserved: number[] = [];
  const adapter = makeRoutingAdapter({
    name: "eng-dl",
    timeoutObserved,
    onCount: () => ({
      ok: true,
      mode: "measured",
      expectedCount: 15,
      testableCount: 15,
      equivalentCount: 0,
      budgetCount: 15,
    }),
    onMeasure: ({ outputPath }) => {
      nowMs += 31_000;
      const mutants = Array.from({ length: 15 }, (_, idx) => makeMutant(`d${idx}`, "lib/a.ex", "caught"));
      writeFileSync(outputPath, JSON.stringify({ partial: false, controlPassed: true, mutants }), "utf8");
      return { ok: true };
    },
  });
  return {
    dir,
    timeoutObserved,
    clock: () => new Date(nowMs),
    shared: {
      lockTools: { "eng-dl": "1.0.0" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-dl",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 20, p95TargetSeconds: 15, hardSeconds: 30 },
        },
      ],
    },
  };
}

test("reaching hardSeconds fails PR normal run with deadline reason", async () => {
  const { dir, timeoutObserved, shared, clock } = makeDeadlineFixture();
  const normalDeadline = await executeStageG6(makeStageCtx(dir, { ...shared, now: clock }));
  expect(normalDeadline.result).toMatchObject({ gate: "G6", status: "fail", kind: "deadline-exceeded" });
  expect(normalDeadline.result.reason).toContain("deadline");
  expect(timeoutObserved[0]).toBe(30_000);
});

test("slow lane enforces 50-minute cap instead of normalLane.hardSeconds", async () => {
  const { dir, timeoutObserved, shared, clock } = makeDeadlineFixture();
  const slowOk = await executeStageG6(
    makeStageCtx(dir, {
      ...shared,
      mutationLane: "slow",
      mutationEngine: "eng-dl",
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-dl",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 15, hardSeconds: 30 },
        },
      ],
      now: clock,
    }),
  );
  expect(slowOk.result).toMatchObject({ gate: "G6", status: "pass" });
  expect(timeoutObserved[0]).toBe(3_000_000);
});

test("corpus lane enforces 60-minute cap instead of normalLane.hardSeconds", async () => {
  const { dir, timeoutObserved, shared, clock } = makeDeadlineFixture();
  const corpusOk = await executeStageG6(makeStageCtx(dir, { ...shared, corpusLane: true, now: clock }));
  expect(corpusOk.result).toMatchObject({ gate: "G6", status: "pass" });
  expect(timeoutObserved[0]).toBe(3_600_000);
});

test("slow job reports n/a with reason when pre-run count starts no measured run", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  const adapter = makeRoutingAdapter({
    name: "eng-slow-na",
    onCount: ({ outputPath }) => ({
      ok: true,
      mode: "only-equivalents",
      expectedCount: 3,
      testableCount: 0,
      equivalentCount: 3,
      budgetCount: 0,
      outputPath,
    }),
  });
  const outcome = await executeStageG6(
    makeStageCtx(dir, {
      stage: "ci",
      mutationLane: "slow",
      mutationEngine: "eng-slow-na",
      lockTools: { "eng-slow-na": "1.0.0" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-slow-na",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 1, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a", engine: "eng-slow-na" });
  expect(outcome.result.reason).toContain("started no measured run");
});

test("slow job proceeding over budget validates sibling only-equivalents and includes them in score and rawCounts", async () => {
  const dir = makeTempDir();
  const srcA = "defmodule A do def f(x), do: x + 0 end\n";
  const srcB = "defmodule B do def g(x), do: x + 1 end\n";
  const shaA = createHash("sha256").update(srcA).digest("hex");
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", srcA);
  writeText(dir, "lib/b.ex", srcB);
  writeText(
    dir,
    ".superman/ci/mutation-dispositions.json",
    JSON.stringify({
      version: 1,
      dispositions: [
        {
          engine: "eng-slow-eq",
          version: "1.0.0",
          file: "lib/a.ex",
          fileSha256: shaA,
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
    }),
  );
  const adapter = makeRoutingAdapter({
    name: "eng-slow-eq",
    planRuns: () => [
      { id: "r-eq", mode: "changed-lines", files: ["lib/a.ex"] },
      { id: "r-meas", mode: "new-files", files: ["lib/b.ex"] },
    ],
    onCount: ({ run, outputPath }) => {
      if (run.id === "r-eq") {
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
      return { ok: true, mode: "measured", expectedCount: 3, testableCount: 3, equivalentCount: 0, budgetCount: 3 };
    },
    onMeasure: ({ outputPath }) => {
      const mutants = [
        makeMutant("m1", "lib/b.ex", "caught"),
        makeMutant("m2", "lib/b.ex", "caught"),
        makeMutant("m3", "lib/b.ex", "caught"),
      ];
      writeFileSync(outputPath, JSON.stringify({ partial: false, controlPassed: true, mutants }), "utf8");
      return { ok: true };
    },
  });
  const outcome = await executeStageG6(
    makeStageCtx(dir, {
      stage: "ci",
      mutationLane: "slow",
      mutationEngine: "eng-slow-eq",
      baseFiles: ["mix.exs", "lib/a.ex"],
      candidateFiles: ["mix.exs", "lib/a.ex", "lib/b.ex"],
      changedFiles: ["lib/a.ex", "lib/b.ex"],
      lockTools: { "eng-slow-eq": "1.0.0" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-slow-eq",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 2, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(outcome.result).toMatchObject({
    gate: "G6",
    status: "pass",
    score: 75,
    rawCounts: { equiv: 1, caught: 3 },
  });
});

test("slow job proceeding over budget fails closed when sibling only-equivalents report is missing", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  writeText(dir, "lib/b.ex", "defmodule B do end\n");
  const adapter = makeRoutingAdapter({
    name: "eng-slow-bad",
    planRuns: () => [
      { id: "r-eq", mode: "changed-lines", files: ["lib/a.ex"] },
      { id: "r-meas", mode: "new-files", files: ["lib/b.ex"] },
    ],
    onCount: ({ run, outputPath }) =>
      run.id === "r-eq"
        ? {
            ok: true,
            mode: "only-equivalents",
            expectedCount: 1,
            testableCount: 0,
            equivalentCount: 1,
            budgetCount: 0,
            outputPath,
          }
        : { ok: true, mode: "measured", expectedCount: 3, testableCount: 3, equivalentCount: 0, budgetCount: 3 },
  });
  const outcome = await executeStageG6(
    makeStageCtx(dir, {
      stage: "ci",
      mutationLane: "slow",
      mutationEngine: "eng-slow-bad",
      baseFiles: ["mix.exs", "lib/a.ex"],
      candidateFiles: ["mix.exs", "lib/a.ex", "lib/b.ex"],
      changedFiles: ["lib/a.ex", "lib/b.ex"],
      lockTools: { "eng-slow-bad": "1.0.0" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-slow-bad",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 2, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
});

test("control and pre-run count elapsed time is deducted from aggregate hardSeconds deadline", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  let nowMs = 0;
  const timeoutObserved: number[] = [];
  const adapter = makeRoutingAdapter({
    name: "eng-agg",
    timeoutObserved,
    onControl: () => {
      nowMs += 10_000;
      return { ok: true };
    },
    onCount: () => {
      nowMs += 5_000;
      return { ok: true, mode: "measured", expectedCount: 1, testableCount: 1, equivalentCount: 0, budgetCount: 1 };
    },
  });
  const outcome = await executeStageG6(
    makeStageCtx(dir, {
      lockTools: { "eng-agg": "1.0.0" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-agg",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 20, p95TargetSeconds: 15, hardSeconds: 30 },
        },
      ],
      now: () => new Date(nowMs),
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "pass" });
  expect(timeoutObserved).toEqual([15_000]);
});

test("exceeding hardSeconds during unmutated control fails closed before pre-run count starts", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  let nowMs = 0;
  let countStarted = false;
  const adapter = makeRoutingAdapter({
    name: "eng-ctrl-dl",
    onControl: () => {
      nowMs += 30_000;
      return { ok: true };
    },
    onCount: () => {
      countStarted = true;
      return { ok: true, mode: "measured", expectedCount: 1, testableCount: 1, equivalentCount: 0, budgetCount: 1 };
    },
  });
  const outcome = await executeStageG6(
    makeStageCtx(dir, {
      lockTools: { "eng-ctrl-dl": "1.0.0" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-ctrl-dl",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 20, p95TargetSeconds: 15, hardSeconds: 30 },
        },
      ],
      now: () => new Date(nowMs),
    }),
  );
  expect(countStarted).toBe(false);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "deadline-exceeded" });
});

test("exceeding hardSeconds during pre-run count fails closed before measured run starts", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  let nowMs = 0;
  const measureCalled = { count: 0 };
  const adapter = makeRoutingAdapter({
    name: "eng-cnt-dl",
    measureCalled,
    onCount: () => {
      nowMs += 30_000;
      return { ok: true, mode: "measured", expectedCount: 1, testableCount: 1, equivalentCount: 0, budgetCount: 1 };
    },
  });
  const outcome = await executeStageG6(
    makeStageCtx(dir, {
      lockTools: { "eng-cnt-dl": "1.0.0" },
      mutationAdapters: [adapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-cnt-dl",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 20, p95TargetSeconds: 15, hardSeconds: 30 },
        },
      ],
      now: () => new Date(nowMs),
    }),
  );
  expect(measureCalled.count).toBe(0);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "deadline-exceeded" });
});

test("disallowed option on second engine fails before first engine starts", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "Cargo.toml", '[package]\nname = "demo"\n');
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  writeText(dir, "src/lib.rs", "pub fn f() {}\n");
  let firstStarted = false;
  const exAdapter = makeRoutingAdapter({
    name: "eng-first",
    language: "elixir",
    onControl: () => {
      firstStarted = true;
      return { ok: true };
    },
  });
  const rsAdapter = makeRoutingAdapter({ name: "eng-second", language: "rust" });
  const outcome = await executeStageG6(
    makeStageCtx(dir, {
      baseFiles: ["mix.exs", "Cargo.toml", "lib/a.ex", "src/lib.rs"],
      candidateFiles: ["mix.exs", "Cargo.toml", "lib/a.ex", "src/lib.rs"],
      changedFiles: ["lib/a.ex", "src/lib.rs"],
      lockTools: { "eng-first": "1.0.0", "eng-second": "1.0.0" },
      mutationAdapters: [exAdapter, rsAdapter],
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-first",
          scope: ["lib/**/*.ex"],
          options: ["--jobs=2"],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
        {
          language: "rust",
          tool: "eng-second",
          scope: ["src/**/*.rs"],
          options: ["--forbidden"],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(firstStarted).toBe(false);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
});

test("single delegated engine propagates delegatedTo onto top-level receipt result", async () => {
  const { baseCtx, engineDecl } = makeAllDelegatedLegFixture();
  const outcome = await executeStageG6({
    ...baseCtx,
    gateDeclarations: [
      engineDecl,
      { gate: "G6", stage: "ci", leg: "macos-arm64", status: "n/a", reason: "all engines delegated from macos-arm64" },
    ],
  });
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a", delegatedTo: "linux-arm64" });
});

test("slow lane rejects unknown mutationEngine even when all languages are declared n/a", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  const outcome = await executeStageG6(
    makeStageCtx(dir, {
      mutationLane: "slow",
      mutationEngine: "nonexistent",
      mutationEngines: [{ language: "elixir", status: "n/a", reason: "no tests yet" }],
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(outcome.result.reason).toContain("nonexistent");
});

test("slow lane without mutationEngine refuses ambiguous multi-engine non-Stryker configuration", async () => {
  const dir = makeTempDir();
  writeText(dir, "mix.exs", "defmodule Demo.MixProject do end\n");
  writeText(dir, "Cargo.toml", '[package]\nname = "demo"\n');
  writeText(dir, "lib/a.ex", "defmodule A do end\n");
  writeText(dir, "src/lib.rs", "pub fn f() {}\n");
  const outcome = await executeStageG6(
    makeStageCtx(dir, {
      mutationLane: "slow",
      baseFiles: ["mix.exs", "Cargo.toml", "lib/a.ex", "src/lib.rs"],
      candidateFiles: ["mix.exs", "Cargo.toml", "lib/a.ex", "src/lib.rs"],
      changedFiles: ["lib/a.ex", "src/lib.rs"],
      lockTools: { "eng-ex": "1.0.0", "eng-rs": "1.0.0" },
      mutationAdapters: [
        makeRoutingAdapter({ name: "eng-ex", language: "elixir" }),
        makeRoutingAdapter({ name: "eng-rs", language: "rust" }),
      ],
      mutationEngines: [
        {
          language: "elixir",
          tool: "eng-ex",
          scope: ["lib/**/*.ex"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
        {
          language: "rust",
          tool: "eng-rs",
          scope: ["src/**/*.rs"],
          options: [],
          normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 30 },
        },
      ],
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(outcome.result.reason).toContain("requires --mutation-engine");
});
