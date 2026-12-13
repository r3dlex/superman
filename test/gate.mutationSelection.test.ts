import { expect, test } from "vitest";
import {
  addedLineRanges,
  CHANGED_LINE_SELECTION_RULE,
  changedLineSelector,
  mutantWithinSelection,
} from "../src/gates/mutationSelection.ts";
import { readSchema, validateSchema } from "../src/schema.ts";

const RECORDED_STRYKER_10_1_1_RANGES = {
  recordedAt: "2026-12-13T08:54:48.884Z",
  strykerVersion: "10.1.1",
  typescriptVersion: "7.1.0-beta",
  file: "src/gates/__ticket54_record.ts",
  source:
    "export function recorded(a: number, b: number): number {\n  const value = a > b\n    ? a - b\n    : b - a;\n  return value;\n}\n",
  changedLines: [3],
  rangedSelector: "src/gates/__ticket54_record.ts:3-3",
  recordedWith: {
    wholeFileMutate: ["src/gates/__ticket54_record.ts"],
    rangedMutate: ["src/gates/__ticket54_record.ts:3-3"],
    wholeFileInstrumented: 7,
    rangedInstrumented: 1,
  },
  wholeFileMutants: [
    {
      mutatorName: "BlockStatement",
      replacement: "{}",
      location: {
        end: { column: 2, line: 6 },
        start: { column: 56, line: 1 },
      },
      status: "Killed",
    },
    {
      mutatorName: "ConditionalExpression",
      replacement: "true",
      location: {
        end: { column: 22, line: 2 },
        start: { column: 17, line: 2 },
      },
      status: "Killed",
    },
    {
      mutatorName: "ConditionalExpression",
      replacement: "false",
      location: {
        end: { column: 22, line: 2 },
        start: { column: 17, line: 2 },
      },
      status: "Killed",
    },
    {
      mutatorName: "EqualityOperator",
      replacement: "a >= b",
      location: {
        end: { column: 22, line: 2 },
        start: { column: 17, line: 2 },
      },
      status: "Survived",
    },
    {
      mutatorName: "EqualityOperator",
      replacement: "a <= b",
      location: {
        end: { column: 22, line: 2 },
        start: { column: 17, line: 2 },
      },
      status: "Killed",
    },
    {
      mutatorName: "ArithmeticOperator",
      replacement: "a + b",
      location: {
        end: { column: 12, line: 3 },
        start: { column: 7, line: 3 },
      },
      status: "Killed",
    },
    {
      mutatorName: "ArithmeticOperator",
      replacement: "b + a",
      location: {
        end: { column: 12, line: 4 },
        start: { column: 7, line: 4 },
      },
      status: "Killed",
    },
  ],
  rangedMutants: [
    {
      mutatorName: "ArithmeticOperator",
      replacement: "a + b",
      location: {
        end: { column: 12, line: 3 },
        start: { column: 7, line: 3 },
      },
      status: "Killed",
    },
  ],
};

type RecordedMutant = (typeof RECORDED_STRYKER_10_1_1_RANGES)["wholeFileMutants"][number];

function mutantKey(mutant: RecordedMutant): string {
  const { start, end } = mutant.location;
  return `${mutant.mutatorName}\0${mutant.replacement}\0${start.line}:${start.column}-${end.line}:${end.column}`;
}

function selection(): Record<string, unknown> {
  return {
    rule: CHANGED_LINE_SELECTION_RULE,
    files: [
      {
        path: "src/a.ts",
        mode: "changed-lines",
        ranges: [{ start: 3, end: 3 }],
        selectors: ["src/a.ts:3-3"],
      },
      { path: "src/b.ts", mode: "whole-file", ranges: [], selectors: ["src/b.ts"] },
    ],
    selectedMutants: 7,
    unselectedMutants: 1,
  };
}

test("added lines become merged inclusive ranges and per-range Stryker selectors", () => {
  expect(addedLineRanges([3])).toEqual([{ start: 3, end: 3 }]);
  expect(addedLineRanges([3, 4, 5, 9, 11, 12])).toEqual([
    { start: 3, end: 5 },
    { start: 9, end: 9 },
    { start: 11, end: 12 },
  ]);
  expect(addedLineRanges([])).toEqual([]);
  expect(addedLineRanges([5, 5, 4])).toEqual([{ start: 4, end: 5 }]);
  expect(changedLineSelector("src/a.ts", { start: 3, end: 3 })).toBe("src/a.ts:3-3");
  expect(changedLineSelector("src/a.ts", { start: 3, end: 5 })).toBe("src/a.ts:3-5");
});

test("a node is selected only when the changed-line ranges wholly contain it", () => {
  const inside = { start: { line: 3, column: 10 }, end: { line: 3, column: 15 } };
  const spansPastEnd = { start: { line: 3, column: 4 }, end: { line: 4, column: 2 } };
  const spansPastStart = { start: { line: 2, column: 12 }, end: { line: 3, column: 2 } };
  expect(mutantWithinSelection(inside, [{ start: 3, end: 3 }])).toBe(true);
  expect(mutantWithinSelection(spansPastEnd, [{ start: 3, end: 3 }])).toBe(false);
  expect(mutantWithinSelection(spansPastStart, [{ start: 3, end: 3 }])).toBe(false);
  expect(mutantWithinSelection(spansPastStart, [{ start: 3, end: 5 }])).toBe(false);
  expect(
    mutantWithinSelection(spansPastEnd, [
      { start: 1, end: 2 },
      { start: 3, end: 4 },
    ]),
  ).toBe(true);
  expect(mutantWithinSelection(inside, [])).toBe(false);
});

test("the shipped receipt schema accepts the selection block and refuses a forged one", () => {
  const receipt = (block: unknown) => ({
    schema: "superman.receipt/1",
    kind: "gate.pre-pr",
    baseSha: "1".repeat(40),
    headSha: "2".repeat(40),
    testedMergeSha: "3".repeat(40),
    evaluatedSha: "3".repeat(40),
    results: [{ gate: "G6", status: "pass" }],
    quality: { lane: "normal", selection: block },
    verdict: "pass",
    startedAt: "2026-12-13T00:00:00.000Z",
    durationMs: 1,
  });
  const schema = readSchema("receipt");
  expect(validateSchema(receipt(selection()), schema)).toEqual([]);
  expect(validateSchema(receipt({ ...selection(), rule: "changed-hunks (D55)" }), schema)).not.toEqual([]);
  expect(validateSchema(receipt({ ...selection(), unselectedMutants: -1 }), schema)).not.toEqual([]);
  const { rule: _rule, ...missingRule } = selection();
  expect(validateSchema(receipt(missingRule), schema)).not.toEqual([]);
});

test("the recorded Stryker 10.1.1 range run pins the wholly-inside selection semantics", () => {
  const fixture = RECORDED_STRYKER_10_1_1_RANGES;
  expect(fixture.strykerVersion).toBe("10.1.1");
  expect(fixture.typescriptVersion).toBeTruthy();
  expect(fixture.recordedWith.wholeFileInstrumented).toBe(fixture.wholeFileMutants.length);
  expect(fixture.recordedWith.rangedInstrumented).toBe(fixture.rangedMutants.length);
  const ranges = addedLineRanges(fixture.changedLines);
  expect(ranges).toEqual([{ start: 3, end: 3 }]);
  expect(changedLineSelector(fixture.file, ranges[0])).toBe(fixture.rangedSelector);
  expect(fixture.recordedWith.rangedMutate).toEqual([fixture.rangedSelector]);

  const rangedKeys = new Set(fixture.rangedMutants.map(mutantKey));
  const wholeOnly = fixture.wholeFileMutants.filter((mutant) => !rangedKeys.has(mutantKey(mutant)));
  const spanning = wholeOnly.filter((mutant) => mutant.location.start.line <= 3 && mutant.location.end.line >= 3);
  expect(spanning.length).toBeGreaterThan(0);
  expect(fixture.rangedMutants.length).toBeGreaterThan(0);

  for (const mutant of fixture.wholeFileMutants) {
    expect(mutantWithinSelection(mutant.location, ranges), mutantKey(mutant)).toBe(rangedKeys.has(mutantKey(mutant)));
  }
  for (const mutant of spanning) {
    expect(mutantWithinSelection(mutant.location, ranges), mutantKey(mutant)).toBe(false);
  }
});
