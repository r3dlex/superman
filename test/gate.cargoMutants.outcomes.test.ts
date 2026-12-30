import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  CARGO_MUTANTS_ENGINE_NAME,
  CARGO_MUTANTS_OUTCOME_TABLE,
  createCargoMutantsAdapter,
  parseCargoMutantsOutcomes,
} from "../src/gates/cargoMutantsEngine.ts";
import { computeEngineMutantIdentity, type EngineReviewedDisposition } from "../src/gates/mutationEngine.ts";
import { executeMutationEngineSeam } from "../src/gates/mutationEngineRunner.ts";
import { CARGO_MUTANTS_FIXTURES, CARGO_MUTANTS_RECORDED_VERSION } from "./fixtures/cargo-mutants-27.1.0/index.ts";
import {
  createTempTracker,
  extractArgValue,
  makeSeamContext as makeBaseSeamContext,
  makeCargoMutantsHost,
  sha256Text,
  writeCargoMutantsOutput,
  writeSingleCrate,
} from "./support/cargoMutants.ts";

vi.setConfig({ testTimeout: 3_660_000, hookTimeout: 3_660_000 });

const makeSeamContext = (
  root: string,
  host: Parameters<typeof makeBaseSeamContext>[1],
  overrides: Record<string, unknown> = {},
) => makeBaseSeamContext(root, host, [createCargoMutantsAdapter()], overrides);

const tracker = createTempTracker();

afterEach(() => {
  tracker.cleanup();
});

const THREE_MUTANT_SRC = [
  "pub struct Token(u8);",
  "",
  "pub fn caught_clear(slot: &mut u32) {",
  "    *slot = 0;",
  "}",
  "",
  "pub fn missed_mark(slot: &mut u32) {",
  "    *slot = 1;",
  "}",
  "",
  "pub fn unviable_token(code: u8) -> Token {",
  "    Token(code)",
  "}",
  "",
].join("\n");

function makeMutantScenario(overrides: {
  name?: string;
  file?: string;
  span?: unknown;
  genre?: string;
  replacement?: unknown;
  summary?: string;
}): Record<string, unknown> {
  return {
    scenario: {
      Mutant: {
        name: overrides.name ?? "src/lib.rs:4:5: replace caught_clear with ()",
        package: "three-mutant",
        file: overrides.file ?? "src/lib.rs",
        span: overrides.span ?? { start: { line: 4, column: 5 }, end: { line: 4, column: 15 } },
        genre: overrides.genre ?? "FnValue",
        replacement: overrides.replacement ?? "()",
      },
    },
    summary: overrides.summary ?? "CaughtMutant",
    log_path: "log/test.log",
    diff_path: "diff/test.diff",
    phase_results: [],
  };
}

function makeOutcomesDoc(outcomes: unknown[], overrides: Record<string, unknown> = {}): string {
  const mutantCount = outcomes.filter(
    (entry) => typeof entry === "object" && entry !== null && (entry as { scenario?: unknown }).scenario !== "Baseline",
  ).length;
  return JSON.stringify({
    outcomes,
    total_mutants: mutantCount,
    missed: 0,
    caught: 0,
    timeout: 0,
    unviable: 0,
    success: 0,
    start_time: "2026-12-17T04:53:38.515389Z",
    end_time: "2026-12-17T04:53:40.257522Z",
    cargo_mutants_version: CARGO_MUTANTS_RECORDED_VERSION,
    ...overrides,
  });
}

describe("cargo-mutants outcome classification", () => {
  test("recorded fixtures carry explicit 27.1.0 tool version metadata and consistent mutants.json", () => {
    const manifest = JSON.parse(CARGO_MUTANTS_FIXTURES.manifest) as {
      cargo_mutants_version: string;
      fixtures: { "three-mutant": { summary: { cargo_mutants_version: string } } };
    };
    expect(CARGO_MUTANTS_RECORDED_VERSION).toBe("27.1.0");
    expect(manifest.cargo_mutants_version).toBe("cargo-mutants 27.1.0");
    expect(manifest.fixtures["three-mutant"].summary.cargo_mutants_version).toBe("27.1.0");
    const threeMutants = JSON.parse(CARGO_MUTANTS_FIXTURES.threeMutant.mutantsJson) as { name: string }[];
    const threeList = JSON.parse(CARGO_MUTANTS_FIXTURES.threeMutant.listJson) as { name: string }[];
    expect(threeMutants.map((m) => m.name)).toEqual(threeList.map((m) => m.name));
  });

  test("three-mutant recorded fixture maps caught, missed, unviable, and excludes baseline from mutant counts", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "three-mutant", THREE_MUTANT_SRC);
    const { host } = makeCargoMutantsHost({});
    const out = await executeMutationEngineSeam(makeSeamContext(root, host, { lane: "corpus" }));
    expect(out.result.status).toBe("pass");
    expect(out.result.score).toBe(50);
    expect(out.result.rawCounts).toEqual({ CaughtMutant: 1, MissedMutant: 1, Unviable: 1 });
    const sub = (out.result.engines as Record<string, unknown>[])[0];
    expect(sub?.denominator).toBe(2);
    expect(sub?.killed).toBe(1);
    expect(sub?.version).toBe("27.1.0");
  });

  test("three-mutant recorded fixture blocks pull-request lane on MissedMutant while keeping Unviable outside denominator", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "three-mutant", THREE_MUTANT_SRC);
    const { host } = makeCargoMutantsHost({});
    const out = await executeMutationEngineSeam(makeSeamContext(root, host, { lane: "normal" }));
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("mutation-survivor");
    expect(out.result.rawCounts).toEqual({ CaughtMutant: 1, MissedMutant: 1, Unviable: 1 });
    expect((out.result.engines as Record<string, unknown>[])[0]?.denominator).toBe(2);
    const survivors = out.result.survivors as {
      file: string;
      line: number;
      rawOutcome: string;
      outcomeClass: string;
    }[];
    expect(survivors).toHaveLength(1);
    expect(survivors[0]).toMatchObject({
      file: "src/lib.rs",
      line: 8,
      rawOutcome: "MissedMutant",
      outcomeClass: "survived",
    });
  });

  test("outcome table maps every cargo-mutants 27.1.0 outcome class", () => {
    expect(CARGO_MUTANTS_OUTCOME_TABLE).toEqual({
      CaughtMutant: "killed",
      MissedMutant: "survived",
      Timeout: "timeout",
      Unviable: "compiler-rejected",
      Failure: "invalid",
      Success: "invalid",
    });
  });

  test("Failure mutant outcome invalidates the measurement", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "three-mutant", THREE_MUTANT_SRC);
    const listed = JSON.stringify([JSON.parse(CARGO_MUTANTS_FIXTURES.threeMutant.listJson)[0]]);
    const outcomes = makeOutcomesDoc([
      { scenario: "Baseline", summary: "Success" },
      makeMutantScenario({ summary: "Failure" }),
    ]);
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: listed },
      measureReply: (call) => {
        writeCargoMutantsOutput(extractArgValue(call.args, "--output") as string, outcomes);
        return { status: 0 };
      },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host, { lane: "corpus" }));
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("incomplete-report");
    expect(out.result.reason).toContain('invalidating outcome "Failure"');
  });

  test("check-only Success mutant outcome invalidates the measurement", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "check-only-success", "pub fn clear(slot: &mut u32) {\n    *slot = 0;\n}\n");
    const parsedCheck = JSON.parse(CARGO_MUTANTS_FIXTURES.checkOnlySuccess.outcomesJson) as {
      outcomes: { scenario: { Mutant: Record<string, unknown> } }[];
    };
    const mutantObj = (parsedCheck.outcomes[1] as { scenario: { Mutant: Record<string, unknown> } }).scenario.Mutant;
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: JSON.stringify([mutantObj]) },
      measureReply: (call) => {
        writeCargoMutantsOutput(
          extractArgValue(call.args, "--output") as string,
          CARGO_MUTANTS_FIXTURES.checkOnlySuccess.outcomesJson,
        );
        return { status: CARGO_MUTANTS_FIXTURES.checkOnlySuccess.exitCode };
      },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host, { lane: "corpus" }));
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("incomplete-report");
    expect(out.result.reason).toContain('invalidating outcome "Success"');
  });

  test("unrecognized mutant summary invalidates the measurement", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "three-mutant", THREE_MUTANT_SRC);
    const listed = JSON.stringify([JSON.parse(CARGO_MUTANTS_FIXTURES.threeMutant.listJson)[0]]);
    const outcomes = makeOutcomesDoc([
      { scenario: "Baseline", summary: "Success" },
      makeMutantScenario({ summary: "MysteryOutcome" }),
    ]);
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: listed },
      measureReply: (call) => {
        writeCargoMutantsOutput(extractArgValue(call.args, "--output") as string, outcomes);
        return { status: 0 };
      },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host, { lane: "corpus" }));
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("incomplete-report");
    expect(out.result.reason).toContain('unknown outcome "MysteryOutcome"');
  });

  test("selection made only of Unviable mutants yields an empty selection instead of a pass", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "three-mutant", THREE_MUTANT_SRC);
    const unviableItem = JSON.parse(CARGO_MUTANTS_FIXTURES.threeMutant.listJson)[2];
    const outcomes = makeOutcomesDoc([
      { scenario: "Baseline", summary: "Success" },
      { scenario: { Mutant: unviableItem }, summary: "Unviable" },
    ]);
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: JSON.stringify([unviableItem]) },
      measureReply: (call) => {
        writeCargoMutantsOutput(extractArgValue(call.args, "--output") as string, outcomes);
        return { status: 0 };
      },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host, { lane: "normal" }));
    expect(out.result.status).toBe("n/a");
    expect(out.result.rawCounts).toEqual({ Unviable: 1 });
  });

  test("recorded baseline-failed report sets controlPassed false without failing population check", () => {
    const parsed = parseCargoMutantsOutcomes(CARGO_MUTANTS_FIXTURES.baselineFailed.outcomesJson, {
      expectedPopulationKeys: ["some-expected-key"],
    });
    expect(parsed).toEqual({
      ok: true,
      partial: false,
      controlPassed: false,
      mutants: [],
    });
  });

  test("timed-out baseline sets controlPassed false and fails G6", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "three-mutant", THREE_MUTANT_SRC);
    const listed = JSON.stringify([JSON.parse(CARGO_MUTANTS_FIXTURES.threeMutant.listJson)[0]]);
    const outcomes = makeOutcomesDoc([{ scenario: "Baseline", summary: "Timeout" }]);
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: listed },
      measureReply: (call) => {
        writeCargoMutantsOutput(extractArgValue(call.args, "--output") as string, outcomes);
        return { status: 0 };
      },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host, { lane: "corpus" }));
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("incomplete-report");
    expect(out.result.reason).toContain("unmutated control failed");
  });

  test("missing baseline scenario sets controlPassed false and fails G6", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "three-mutant", THREE_MUTANT_SRC);
    const listed = JSON.stringify([JSON.parse(CARGO_MUTANTS_FIXTURES.threeMutant.listJson)[0]]);
    const outcomes = makeOutcomesDoc([makeMutantScenario({ summary: "CaughtMutant" })]);
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: listed },
      measureReply: (call) => {
        writeCargoMutantsOutput(extractArgValue(call.args, "--output") as string, outcomes);
        return { status: 0 };
      },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host, { lane: "corpus" }));
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("incomplete-report");
    expect(out.result.reason).toContain("unmutated control failed");
  });

  test("null end_time marks parsed report partial", () => {
    const partialDoc = makeOutcomesDoc([{ scenario: "Baseline", summary: "Success" }, makeMutantScenario({})], {
      end_time: null,
    });
    const parsed = parseCargoMutantsOutcomes(partialDoc, { expectedPopulationKeys: ["mismatched"] });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.partial).toBe(true);
      expect(parsed.controlPassed).toBe(true);
    }
  });

  test("partial report with null end_time fails G6 with incomplete-report", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "three-mutant", THREE_MUTANT_SRC);
    const listed = JSON.stringify([JSON.parse(CARGO_MUTANTS_FIXTURES.threeMutant.listJson)[0]]);
    const partialDoc = makeOutcomesDoc([{ scenario: "Baseline", summary: "Success" }, makeMutantScenario({})], {
      end_time: null,
    });
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: listed },
      measureReply: (call) => {
        writeCargoMutantsOutput(extractArgValue(call.args, "--output") as string, partialDoc);
        return { status: 0 };
      },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host, { lane: "corpus" }));
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("incomplete-report");
    expect(out.result.reason).toContain("partial mutation report");
  });

  test("fails G6 with incomplete-report when outcomes.json cargo_mutants_version disagrees with verified version", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "three-mutant", THREE_MUTANT_SRC);
    const listed = JSON.stringify([JSON.parse(CARGO_MUTANTS_FIXTURES.threeMutant.listJson)[0]]);
    const mismatchedDoc = makeOutcomesDoc([{ scenario: "Baseline", summary: "Success" }, makeMutantScenario({})], {
      cargo_mutants_version: "26.0.0",
    });
    const { host } = makeCargoMutantsHost({
      listReply: { status: 0, stdout: listed },
      measureReply: (call) => {
        writeCargoMutantsOutput(extractArgValue(call.args, "--output") as string, mismatchedDoc);
        return { status: 0 };
      },
    });
    const out = await executeMutationEngineSeam(makeSeamContext(root, host, { lane: "corpus" }));
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("incomplete-report");
    expect(out.result.reason).toContain("version 26.0.0 does not match expected 27.1.0");
  });

  test("parseCargoMutantsOutcomes accepts empty string replacement as a valid mutant field", () => {
    const doc = makeOutcomesDoc([
      { scenario: "Baseline", summary: "Success" },
      makeMutantScenario({
        name: "src/lib.rs:2:5: delete ! in check",
        genre: "UnaryOperator",
        replacement: "",
        span: { start: { line: 2, column: 5 }, end: { line: 2, column: 5 } },
      }),
    ]);
    const parsed = parseCargoMutantsOutcomes(doc, { workspaceRelDir: "crates/core" });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.mutants[0]).toEqual({
        id: "src/lib.rs:2:5: delete ! in check",
        file: "crates/core/src/lib.rs",
        line: 2,
        span: { startLine: 2, startColumn: 5, endLine: 2, endColumn: 5 },
        rawOutcome: "CaughtMutant",
        mutation: { genre: "UnaryOperator", replacement: "" },
      });
    }
  });

  test("accepts line-1 column-1 spans and multi-line spans whose end column precedes start column", () => {
    const doc = makeOutcomesDoc([
      { scenario: "Baseline", summary: "Success" },
      makeMutantScenario({
        name: "src/lib.rs:1:1: replace f with ()",
        span: { start: { line: 1, column: 1 }, end: { line: 1, column: 4 } },
      }),
      makeMutantScenario({
        name: "src/lib.rs:2:10: replace body with ()",
        span: { start: { line: 2, column: 10 }, end: { line: 4, column: 2 } },
      }),
    ]);
    const parsed = parseCargoMutantsOutcomes(doc);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.mutants).toHaveLength(2);
      expect(parsed.mutants[0]?.span).toEqual({ startLine: 1, startColumn: 1, endLine: 1, endColumn: 4 });
      expect(parsed.mutants[1]?.span).toEqual({ startLine: 2, startColumn: 10, endLine: 4, endColumn: 2 });
    }
  });

  test("standalone adapter parseReport returns parsed mutants with workspace-relative paths without prior prepareRun", () => {
    const dir = tracker.makeDir();
    const reportPath = join(dir, "outcomes.json");
    writeFileSync(reportPath, CARGO_MUTANTS_FIXTURES.threeMutant.outcomesJson, "utf8");
    const adapter = createCargoMutantsAdapter();
    const res = adapter.parseReport({
      outputPath: reportPath,
      cwd: dir,
      run: { id: "whole-scope", mode: "whole-scope", files: ["src/lib.rs"] },
      mode: "measured",
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.controlPassed).toBe(true);
      expect(res.mutants).toHaveLength(3);
      expect(res.mutants[0]?.file).toBe("src/lib.rs");
    }
  });

  test("standalone adapter parseReport returns incomplete-report when outcomes.json cannot be read", () => {
    const dir = tracker.makeDir();
    const adapter = createCargoMutantsAdapter();
    const res = adapter.parseReport({
      outputPath: join(dir, "missing-outcomes.json"),
      cwd: dir,
      run: { id: "whole-scope", mode: "whole-scope", files: ["src/lib.rs"] },
      mode: "measured",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.kind).toBe("incomplete-report");
      expect(res.reason).toContain("cannot read cargo-mutants outcomes.json");
    }
  });

  test.each([
    { label: "malformed JSON", raw: "{broken", expected: "malformed JSON" },
    { label: "non-object root", raw: "[]", expected: "invalid top-level fields" },
    {
      label: "missing outcomes array",
      raw: JSON.stringify({ total_mutants: 0, cargo_mutants_version: "27.1.0", end_time: "2026-12-17T00:00:00Z" }),
      expected: "invalid top-level fields",
    },
    {
      label: "non-number total_mutants",
      raw: JSON.stringify({
        outcomes: [],
        total_mutants: "0",
        cargo_mutants_version: "27.1.0",
        end_time: "2026-12-17T00:00:00Z",
      }),
      expected: "invalid top-level fields",
    },
    {
      label: "missing cargo_mutants_version",
      raw: JSON.stringify({ outcomes: [], total_mutants: 0, end_time: "2026-12-17T00:00:00Z" }),
      expected: "invalid top-level fields",
    },
    {
      label: "entry missing summary",
      raw: makeOutcomesDoc([{ scenario: "Baseline" }]),
      expected: "entry missing summary",
    },
    {
      label: "non-object entry",
      raw: makeOutcomesDoc([null]),
      expected: "entry missing summary",
    },
    {
      label: "unknown scenario object",
      raw: makeOutcomesDoc([{ scenario: { Other: {} }, summary: "Success" }]),
      expected: "unknown scenario",
    },
    {
      label: "unknown scenario primitive",
      raw: makeOutcomesDoc([{ scenario: "Other", summary: "Success" }]),
      expected: "unknown scenario",
    },
    {
      label: "malformed mutant non-object",
      raw: makeOutcomesDoc([
        { scenario: "Baseline", summary: "Success" },
        { scenario: { Mutant: null }, summary: "CaughtMutant" },
      ]),
      expected: "malformed mutant",
    },
    {
      label: "unsafe mutant file path",
      raw: makeOutcomesDoc([
        { scenario: "Baseline", summary: "Success" },
        makeMutantScenario({ file: "../escape.rs" }),
      ]),
      expected: "malformed mutant",
    },
    {
      label: "non-string replacement",
      raw: makeOutcomesDoc([{ scenario: "Baseline", summary: "Success" }, makeMutantScenario({ replacement: 42 })]),
      expected: "malformed mutant",
    },
    {
      label: "inverted span lines",
      raw: makeOutcomesDoc([
        { scenario: "Baseline", summary: "Success" },
        makeMutantScenario({ span: { start: { line: 5, column: 1 }, end: { line: 4, column: 2 } } }),
      ]),
      expected: "malformed mutant",
    },
    {
      label: "inverted span columns on same line",
      raw: makeOutcomesDoc([
        { scenario: "Baseline", summary: "Success" },
        makeMutantScenario({ span: { start: { line: 4, column: 10 }, end: { line: 4, column: 5 } } }),
      ]),
      expected: "malformed mutant",
    },
    {
      label: "zero span column",
      raw: makeOutcomesDoc([
        { scenario: "Baseline", summary: "Success" },
        makeMutantScenario({ span: { start: { line: 4, column: 0 }, end: { line: 4, column: 5 } } }),
      ]),
      expected: "malformed mutant",
    },
    {
      label: "missing span end",
      raw: makeOutcomesDoc([
        { scenario: "Baseline", summary: "Success" },
        makeMutantScenario({ span: { start: { line: 4, column: 1 } } }),
      ]),
      expected: "malformed mutant",
    },
    {
      label: "total_mutants mismatch",
      raw: makeOutcomesDoc([{ scenario: "Baseline", summary: "Success" }, makeMutantScenario({})], {
        total_mutants: 9,
      }),
      expected: "total_mutants 9 does not match 1",
    },
  ])("parseCargoMutantsOutcomes rejects $label", ({ raw, expected }) => {
    const parsed = parseCargoMutantsOutcomes(raw);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.kind).toBe("incomplete-report");
      expect(parsed.reason).toContain(expected);
    }
  });
});

describe("cargo-mutants mutant identity and dispositions", () => {
  function makeDisposition(overrides: Partial<EngineReviewedDisposition> = {}): EngineReviewedDisposition {
    return {
      engine: CARGO_MUTANTS_ENGINE_NAME,
      version: CARGO_MUTANTS_RECORDED_VERSION,
      file: "src/lib.rs",
      fileSha256: sha256Text(THREE_MUTANT_SRC),
      line: 8,
      span: { startLine: 8, startColumn: 5, endLine: 8, endColumn: 15 },
      mutation: { genre: "FnValue", replacement: "()" },
      kind: "equivalent",
      approved: "2026-12-17",
      behaviour: "side-effect mark is diagnostic only",
      domain: "slot writes",
      argument: "no caller reads mark",
      evidence: "audit-note#1",
      assumptions: [],
      ...overrides,
    };
  }

  test("supplies file, span, genre, and replacement identity matching computeEngineMutantIdentity", () => {
    const parsed = parseCargoMutantsOutcomes(CARGO_MUTANTS_FIXTURES.threeMutant.outcomesJson);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const missed = parsed.mutants[1];
    expect(missed).toEqual({
      id: "src/lib.rs:8:5: replace missed_mark with ()",
      file: "src/lib.rs",
      line: 8,
      span: { startLine: 8, startColumn: 5, endLine: 8, endColumn: 15 },
      rawOutcome: "MissedMutant",
      mutation: { genre: "FnValue", replacement: "()" },
    });
    const expectedId = computeEngineMutantIdentity({
      engine: CARGO_MUTANTS_ENGINE_NAME,
      version: CARGO_MUTANTS_RECORDED_VERSION,
      file: "src/lib.rs",
      fileSha256: sha256Text(THREE_MUTANT_SRC),
      line: 8,
      span: { startLine: 8, startColumn: 5, endLine: 8, endColumn: 15 },
      mutation: { genre: "FnValue", replacement: "()" },
    });
    expect(expectedId).toMatch(/^[a-f0-9]{64}$/u);
  });

  test("matching reviewed equivalent disposition resolves MissedMutant survivor in pull-request lane", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "three-mutant", THREE_MUTANT_SRC);
    const { host } = makeCargoMutantsHost({});
    const out = await executeMutationEngineSeam(
      makeSeamContext(root, host, { lane: "normal", dispositions: [makeDisposition()] }),
    );
    expect(out.result.status).toBe("pass");
    expect(out.result.score).toBe(50);
    expect(out.result.rawCounts).toEqual({ CaughtMutant: 1, MissedMutant: 1, Unviable: 1 });
  });

  test("changed source bytes reopen reviewed disposition and fail pull-request lane", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "three-mutant", `${THREE_MUTANT_SRC}\n`);
    const { host } = makeCargoMutantsHost({});
    const out = await executeMutationEngineSeam(
      makeSeamContext(root, host, { lane: "normal", dispositions: [makeDisposition()] }),
    );
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("mutation-survivor");
    const survivors = out.result.survivors as { reopened?: string }[];
    expect(survivors[0]?.reopened).toContain("source bytes changed");
  });

  test("changed engine version reopens reviewed disposition and fails pull-request lane", async () => {
    const root = tracker.makeDir();
    writeSingleCrate(root, "three-mutant", THREE_MUTANT_SRC);
    const { host } = makeCargoMutantsHost({});
    const out = await executeMutationEngineSeam(
      makeSeamContext(root, host, {
        lane: "normal",
        dispositions: [makeDisposition({ version: "27.0.0" })],
      }),
    );
    expect(out.result.status).toBe("fail");
    expect(out.result.kind).toBe("mutation-survivor");
    const survivors = out.result.survivors as { reopened?: string }[];
    expect(survivors[0]?.reopened).toContain("engine version changed");
  });
});
