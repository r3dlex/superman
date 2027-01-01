import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { selectMutationFromChangeModel } from "../src/affected/mutationConsumer.ts";
import {
  buildStrykerArgs,
  mutantIdentity,
  parseAddedLinesFromUnifiedDiff,
  sourceShape,
  sourceUnits,
  validateStrykerConfig,
} from "../src/gates/mutationScope.ts";

type RiskSelectionCase = Omit<
  Parameters<typeof selectMutationFromChangeModel>[1],
  "productScope" | "functionNarrowingProof"
> & { changedPaths: string[] };

function selectProvedNarrowedRiskScope({ changedPaths, ...options }: RiskSelectionCase) {
  return selectMutationFromChangeModel(
    { forceFull: null, changedFiles: changedPaths.map((path) => ({ path, status: "M" as const })) } as Parameters<
      typeof selectMutationFromChangeModel
    >[0],
    { ...options, productScope: ["src/**/*.ts", "!**/*.test.ts"], functionNarrowingProof: { proved: true } },
  );
}

describe("mutationScope source units and mutant identity", () => {
  it("binds mutants inside functions to the outermost enclosing function and stays stable across edits outside the unit", () => {
    const baseSource = [
      "export function untouched(x: number): number {",
      "  return x + 1;",
      "}",
      "",
      "export function target(a: number): number {",
      "  const helper = (v: number): number => {",
      "    return v > 0 ? v : 0;",
      "  };",
      "  return helper(a);",
      "}",
    ].join("\n");

    const editedOutside = [
      "export function untouched(x: number): number {",
      "  // extra comment shifts line numbers",
      "  return x + 2;",
      "}",
      "",
      "export function target(a: number): number {",
      "  const helper = (v: number): number => {",
      "    return v > 0 ? v : 0;",
      "  };",
      "  return helper(a);",
      "}",
    ].join("\n");

    const units = sourceUnits(baseSource);
    expect(units).toBeDefined();
    expect(units?.some((u: { kind: string }) => u.kind === "function")).toBe(true);

    const baseId = mutantIdentity(
      {
        mutatorName: "EqualityOperator",
        replacement: "v >= 0",
        location: { start: { line: 7, column: 12 }, end: { line: 7, column: 17 } },
      },
      sourceShape(baseSource),
    );
    const shiftedId = mutantIdentity(
      {
        mutatorName: "EqualityOperator",
        replacement: "v >= 0",
        location: { start: { line: 8, column: 12 }, end: { line: 8, column: 17 } },
      },
      sourceShape(editedOutside),
    );

    expect(baseId.unit).toBe("function");
    expect(shiftedId.identity).toBe(baseId.identity);
  });

  it("falls back to file unit when syntax prevents unit delimiting", () => {
    const broken = "export function oops() { const s = 'unterminated;";
    const shape = sourceShape(broken);
    expect(shape.units).toBeUndefined();
    const id = mutantIdentity(
      {
        mutatorName: "StringLiteral",
        replacement: '""',
        location: { start: { line: 1, column: 36 }, end: { line: 1, column: 49 } },
      },
      shape,
    );
    expect(id.unit).toBe("file");
  });

  it("parses added line numbers from unified=0 diffs without counting deletions", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -2,2 +2,0 @@",
      "-old line 2",
      "-old line 3",
      "@@ -10,1 +8,2 @@",
      "-old line 10",
      "+new line 8",
      "+new line 9",
    ].join("\n");
    expect([...parseAddedLinesFromUnifiedDiff(diff)]).toEqual([8, 9]);
  });
});

describe("selectMutationFromChangeModel risk-affected selection", () => {
  const baseFiles = ["src/a.ts", "src/b.ts", "src/shared.ts"];
  const candidateFiles = ["src/a.ts", "src/b.ts", "src/shared.ts"];

  it("selectMutationFromChangeModel encloses changed functions when function narrowing is proved", () => {
    const sourceA = [
      "export function f1(n: number): number {",
      "  return n + 1;",
      "}",
      "export function f2(n: number): number {",
      "  return n * 2;",
      "}",
    ].join("\n");
    const plan = selectProvedNarrowedRiskScope({
      baseFiles,
      candidateFiles,
      changedPaths: ["src/a.ts"],
      lane: "normal",
      addedLinesByFile: { "src/a.ts": [2] },
      sourceByFile: { "src/a.ts": sourceA },
    });

    expect(plan.broadened).toBe(false);
    expect(plan.existingFiles).toEqual(["src/a.ts"]);
    expect(plan.newFiles).toEqual([]);
    expect(plan.enclosingUnits).toEqual([{ file: "src/a.ts", kind: "function", startLine: 1, endLine: 3 }]);
    expect(plan.selectors).toEqual(["src/a.ts:1:1-3:2"]);
  });

  it("selectMutationFromChangeModel falls back to the enclosing file when a changed line lies outside any function", () => {
    const fallback = selectProvedNarrowedRiskScope({
      baseFiles,
      candidateFiles,
      changedPaths: ["src/a.ts"],
      lane: "normal",
      addedLinesByFile: { "src/a.ts": [1] },
      sourceByFile: { "src/a.ts": "const x = 1;\nexport const y = x + 2;\n" },
    });
    expect(fallback.selectors).toEqual(["src/a.ts"]);
  });

  it("separates new source files from equivalent base/candidate existing populations", () => {
    const plan = selectProvedNarrowedRiskScope({
      baseFiles: ["src/a.ts", "src/b.ts"],
      candidateFiles: ["src/a.ts", "src/b.ts", "src/newMod.ts"],
      changedPaths: ["src/a.ts", "src/newMod.ts"],
      lane: "normal",
    });

    expect(plan.existingFiles).toEqual(["src/a.ts"]);
    expect(plan.newFiles).toEqual(["src/newMod.ts"]);
    expect(plan.broadened).toBe(false);
  });

  it("handles test-only and fixture-only changes: selects implicated unchanged source when mapped, broadens when unmapped", () => {
    const mappedTest = selectProvedNarrowedRiskScope({
      baseFiles,
      candidateFiles,
      changedPaths: ["test/a.test.ts"],
      lane: "normal",
      testToSourceMap: { "test/a.test.ts": ["src/a.ts"] },
    });
    expect(mappedTest.broadened).toBe(false);
    expect(mappedTest.categories).toContain("test");
    expect(mappedTest.existingFiles).toEqual(["src/a.ts"]);

    const unmappedTest = selectProvedNarrowedRiskScope({
      baseFiles,
      candidateFiles,
      changedPaths: ["test/mystery.test.ts"],
      lane: "normal",
    });
    expect(unmappedTest.broadened).toBe(true);
    expect(unmappedTest.broadenedReasons).toContain("unknown-test-impact");
    expect(unmappedTest.existingFiles).toEqual(baseFiles);

    const mappedFixture = selectProvedNarrowedRiskScope({
      baseFiles,
      candidateFiles,
      changedPaths: ["test/fixtures/sample.json"],
      lane: "normal",
      testToSourceMap: { "test/fixtures/sample.json": ["src/b.ts"] },
    });
    expect(mappedFixture.broadened).toBe(false);
    expect(mappedFixture.categories).toContain("fixture");
    expect(mappedFixture.existingFiles).toEqual(["src/b.ts"]);

    const unmappedFixture = selectProvedNarrowedRiskScope({
      baseFiles,
      candidateFiles,
      changedPaths: ["test/fixtures/global.json"],
      lane: "normal",
    });
    expect(unmappedFixture.broadened).toBe(true);
    expect(unmappedFixture.broadenedReasons).toContain("unknown-fixture-impact");
    expect(unmappedFixture.existingFiles).toEqual(baseFiles);
  });

  it("broadens scope for dependency-, runtime-, policy-, shared-contract-, and unknown-impact-only changes", () => {
    for (const [path, expectedReason] of [
      ["pnpm-lock.yaml", "dependency-change"],
      ["superman.lock.json", "runtime-change"],
      ["stryker.config.json", "policy-change"],
      ["schema/receipt.v1.json", "shared-contract-change"],
      ["scripts/custom-helper.mjs", "unknown-impact"],
    ] as const) {
      const plan = selectProvedNarrowedRiskScope({
        baseFiles,
        candidateFiles,
        changedPaths: [path],
        lane: "normal",
      });
      expect(plan.broadened, `expected broadening for ${path}`).toBe(true);
      expect(plan.broadenedReasons, `expected reason ${expectedReason} for ${path}`).toContain(expectedReason);
      expect(plan.existingFiles).toEqual(baseFiles);
    }
  });

  it("selects reverse dependents when a shared contract has a complete reverse import graph", () => {
    const plan = selectProvedNarrowedRiskScope({
      baseFiles: ["src/a.ts", "src/b.ts", "src/shared.ts"],
      candidateFiles: ["src/a.ts", "src/b.ts", "src/shared.ts"],
      changedPaths: ["src/shared.ts"],
      lane: "normal",
      reverseImportGraph: {
        "src/shared.ts": ["src/a.ts"],
      },
    });
    expect(plan.existingFiles).toEqual(["src/a.ts", "src/shared.ts"]);
    expect(plan.broadened).toBe(false);
  });

  it("does not broaden on pure documentation changes, returning empty selection while leaving critical cases to run fresh", () => {
    const plan = selectProvedNarrowedRiskScope({
      baseFiles,
      candidateFiles,
      changedPaths: ["README.md", "docs/notes.md"],
      lane: "normal",
    });
    expect(plan.broadened).toBe(false);
    expect(plan.existingFiles).toEqual([]);
    expect(plan.newFiles).toEqual([]);
  });

  it("always selects full existing scope in broad lane", () => {
    const plan = selectProvedNarrowedRiskScope({
      baseFiles,
      candidateFiles,
      changedPaths: ["README.md"],
      lane: "broad",
    });
    expect(plan.existingFiles).toEqual(baseFiles);
  });
});

describe("buildStrykerArgs and validateStrykerConfig", () => {
  it("always passes --inPlace --force --mutate <explicitScope>, ignoring any config mutate key, and rejects --since without verified pin", () => {
    const args = buildStrykerArgs({
      selectors: ["src/a.ts", "src/b.ts"],
      concurrency: 3,
    });
    expect(args).toEqual([
      "stryker",
      "run",
      "stryker.config.json",
      "--inPlace",
      "--force",
      "--allowConsoleColors",
      "false",
      "--mutate",
      "src/a.ts,src/b.ts",
      "--concurrency",
      "3",
    ]);

    const incremental = buildStrykerArgs({ selectors: ["src/a.ts"], incremental: true });
    expect(incremental).toContain("--incremental");
    expect(incremental[incremental.indexOf("--incrementalFile") + 1]).toBe(".stryker-tmp/incremental.json");

    const customConfig = buildStrykerArgs({ selectors: ["src/a.ts"], configFile: "/tmp/stryker.config.json" });
    expect(customConfig.slice(0, 4)).toEqual(["stryker", "run", "/tmp/stryker.config.json", "--inPlace"]);
    expect(() => buildStrykerArgs({ selectors: ["src/a.ts"], configFile: "--evil" })).toThrow(/config file/i);

    expect(() =>
      buildStrykerArgs({
        selectors: ["src/a.ts"],
        since: "main",
      }),
    ).toThrow(/--since/i);

    const verifiedSince = buildStrykerArgs({
      selectors: ["src/a.ts"],
      since: "main",
      verifiedSincePin: "10.1.1",
      currentStrykerPin: "10.1.1",
    });
    expect(verifiedSince).toContain("--since");
    expect(verifiedSince).toContain("main");

    expect(() =>
      buildStrykerArgs({
        selectors: ["src/*.ts"],
      }),
    ).toThrow(/unsupported/i);
  });

  it.each([{ disableBail: true, flags: ["--disableBail"] }, { disableBail: false, flags: [] }, { flags: [] }])(
    "passes $flags to Stryker when disableBail is $disableBail",
    ({ flags, ...choice }) => {
      const options = { selectors: ["src/a.ts"], ...choice };
      expect(buildStrykerArgs(options).filter((arg) => arg === "--disableBail")).toEqual(flags);
    },
  );

  it("appends sorted unique --testFiles only for usable test file paths", () => {
    const scopedOptions = {
      selectors: ["src/a.ts"],
      testFiles: ["test/z.test.ts", "test/a.test.ts", "test/a.test.ts"],
    };
    const scoped = buildStrykerArgs(scopedOptions);
    expect(scoped[scoped.indexOf("--testFiles") + 1]).toBe("test/a.test.ts,test/z.test.ts");
    expect(scoped).toContain("--testFiles");

    const omitted = buildStrykerArgs({ selectors: ["src/a.ts"] });
    expect(omitted).not.toContain("--testFiles");
    const emptyOptions = { selectors: ["src/a.ts"], testFiles: [] };
    const empty = buildStrykerArgs(emptyOptions);
    expect(empty).not.toContain("--testFiles");

    for (const bad of [
      "",
      "-flag.ts",
      "test/a,b.test.ts",
      "/abs.test.ts",
      "\\abs.test.ts",
      "\\\\server\\share\\a.test.ts",
      "\\root.test.ts",
      "C:\\abs.test.ts",
      "C:/abs.test.ts",
      "test/glob*.test.ts",
      "test/[a].test.ts",
      "test/{a,b}.test.ts",
      "test/(a).test.ts",
      "test/!a.test.ts",
      "../out.test.ts",
      "test/../x.test.ts",
      "test/a\nb.test.ts",
    ]) {
      const badOptions = { selectors: ["src/a.ts"], testFiles: [bad] };
      const args = buildStrykerArgs(badOptions);
      expect(args).not.toContain("--testFiles");
    }
    const mixedOptions = {
      selectors: ["src/a.ts"],
      testFiles: ["test/ok.test.ts", "-bad.ts", "bad,path.test.ts", "test/ok.test.ts"],
    };
    const mixed = buildStrykerArgs(mixedOptions);
    expect(mixed[mixed.indexOf("--testFiles") + 1]).toBe("test/ok.test.ts");
  });

  it("accepts relative test file paths containing a non-leading drive-like colon", () => {
    const colonOptions = {
      selectors: ["src/a.ts"],
      testFiles: ["test/a:b.test.ts"],
    };
    const colon = buildStrykerArgs(colonOptions);
    expect(colon[colon.indexOf("--testFiles") + 1]).toBe("test/a:b.test.ts");
  });

  it("ignores non-string test file entries", () => {
    const fakeFile = {
      length: 1,
      startsWith: () => false,
      split: () => ["test/a.test.ts"],
      toString: () => "test/a.test.ts",
    };
    const fakeOptions = {
      selectors: ["src/a.ts"],
      testFiles: [fakeFile] as unknown as readonly string[],
    };
    const args = buildStrykerArgs(fakeOptions);
    expect(args).not.toContain("--testFiles");
  });

  it("validateStrykerConfig rejects incremental true or non-null thresholds.break while ignoring dead mutate keys", () => {
    expect(
      validateStrykerConfig({
        testRunner: "vitest",
        mutate: ["src/should-be-ignored.ts"],
        incremental: false,
        thresholds: { high: 80, low: 60, break: null },
        mutator: { excludedMutations: ["StringLiteral"] },
      }).ok,
    ).toBe(true);

    expect(
      validateStrykerConfig({
        testRunner: "vitest",
        incremental: true,
        thresholds: { high: 80, low: 60, break: null },
      }).ok,
    ).toBe(false);

    expect(
      validateStrykerConfig({
        testRunner: "vitest",
        incremental: false,
        thresholds: { high: 80, low: 60, break: 80 },
      }).ok,
    ).toBe(false);
  });

  it("validateStrykerConfig accepts omitted thresholds or omitted thresholds.break", () => {
    expect(
      validateStrykerConfig({
        testRunner: "vitest",
        incremental: false,
        mutator: { excludedMutations: ["StringLiteral"] },
      }).ok,
    ).toBe(true);
    expect(
      validateStrykerConfig({
        testRunner: "vitest",
        incremental: false,
        thresholds: { high: 80, low: 60 },
      }).ok,
    ).toBe(true);
  });

  it("sourceUnits returns an empty list for a shebang-only file without a trailing newline", () => {
    expect(sourceUnits("#!/usr/bin/env node")).toEqual([]);
  });

  it("selectMutationFromChangeModel propagates reverseImportGraph dependents of a removed source file into existingFiles", () => {
    const removedPlan = selectProvedNarrowedRiskScope({
      baseFiles: ["src/old.ts", "src/caller.ts", "src/unrelated.ts"],
      candidateFiles: ["src/caller.ts", "src/unrelated.ts"],
      changedPaths: ["src/old.ts"],
      lane: "normal",
      reverseImportGraph: {
        "src/old.ts": ["src/caller.ts"],
      },
    });
    expect(removedPlan.removedFiles).toEqual(["src/old.ts"]);
    expect(removedPlan.existingFiles).toEqual(["src/caller.ts"]);
    expect(removedPlan.broadened).toBe(false);
  });

  it("buildStrykerArgs rejects traversal selectors, unsafe since refs, and non-positive or non-integer concurrency", () => {
    for (const badSelector of ["../secret.ts", "src/../secret.ts", "/abs/a.ts", "--flag", "../a.ts:1:1-2:2"]) {
      expect(() => buildStrykerArgs({ selectors: [badSelector], allowRangeSelectors: true })).toThrow();
    }

    for (const badSince of ["", "-n", "--upload-pack=evil", "main; rm -rf /", "main with spaces"]) {
      expect(() =>
        buildStrykerArgs({
          selectors: ["src/a.ts"],
          since: badSince,
          verifiedSincePin: "10.1.1",
          currentStrykerPin: "10.1.1",
        }),
      ).toThrow();
    }

    for (const badConcurrency of [0, -2, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        buildStrykerArgs({
          selectors: ["src/a.ts"],
          concurrency: badConcurrency,
        }),
      ).toThrow();
    }
  });

  const richTypeScriptSample = [
    "#!/usr/bin/env node",
    'const str = "hi \\"there\\"";',
    `const tpl = \`hello \\\` \${1 + 2} world\`;`,
    "const re1 = /^foo[a/b]\\/c/gi;",
    "const re2 = /plain/;",
    "const div = (10 + 2) / 3;",
    "/* block comment */",
    "export const TOP = 1 + 2;",
    "export async function* gen(x: number): { a: number } { return { a: x }; }",
    "declare function proto(x: number): number;",
    "export function noBody(): Promise<number>",
    "const fnExpr = function(...args: number[]) { return /ok/.test(String(args[0])); };",
    "const arr1 = x => { return x; };",
    "const arr2 = async (x: number) => { return x; };",
    "const arr3 = (x: number) => x + 1;",
    "const typed: (x: number) => { a: number } = x => ({ a: x });",
    "class C {",
    "  async run(x: number): void { if (x > 0) { this.helper(x); } }",
    "}",
    "function newlineBrace()",
    "{ return 1; }",
    "// trailing comment at eof without newline",
  ].join("\n");

  it("sourceUnits scans rich TypeScript constructs, start-of-file regexes, and returns undefined on invalid syntax", () => {
    const shape = sourceShape(richTypeScriptSample);
    expect(shape.units).toBeDefined();
    expect(shape.units?.some((u: { kind: string }) => u.kind === "function")).toBe(true);
    expect(shape.units?.some((u: { kind: string }) => u.kind === "statement")).toBe(true);

    expect(sourceUnits("/^start/u.test('start');")).toBeDefined();

    for (const broken of [
      "const s = `unterminated",
      "const r = /unterminated\n",
      "/* unterminated comment",
      "function f() { ] }",
      "function f() {",
      `const s = \`a \${1}\`; }`,
    ]) {
      expect(sourceUnits(broken), broken).toBeUndefined();
    }
  });

  const twoLineFn = "export function f(x: number) {\n  const y = x + 1;\n  return y;\n}";
  const nestedSource = [
    "const TOP = 1;",
    "export function outer(a: number) {",
    "  const inner = (b: number) => {",
    "    return a + b;",
    "  };",
    "  return inner(1);",
    "}",
  ].join("\n");

  it("mutantIdentity binds a top-level mutant to its statement and a mutant in a nested function to a function", () => {
    const shape = sourceShape(richTypeScriptSample);
    const stmtId = mutantIdentity(
      {
        mutatorName: "ArithmeticOperator",
        replacement: "1 - 2",
        location: { start: { line: 8, column: 20 }, end: { line: 8, column: 25 } },
      },
      shape,
    );
    expect(stmtId.unit).toBe("statement");

    const nestedShape = sourceShape(nestedSource);
    expect(
      mutantIdentity(
        {
          mutatorName: "ArithmeticOperator",
          replacement: "a - b",
          location: { start: { line: 4, column: 12 }, end: { line: 4, column: 17 } },
        },
        nestedShape,
      ).unit,
    ).toBe("function");
  });

  it("parseAddedLinesFromUnifiedDiff counts only added lines and ignores preamble, context, and removed lines", () => {
    const diffWithContext = ["preamble", "@@ -1,3 +1,3 @@", " context", "+added", "-removed"].join("\n");
    expect([...parseAddedLinesFromUnifiedDiff(diffWithContext)]).toEqual([2]);
  });

  it("selectMutationFromChangeModel selects one enclosing function for several changed lines up to an unterminated last line and the outermost function for a nested change", () => {
    const dedup = selectProvedNarrowedRiskScope({
      baseFiles: ["src/a.ts"],
      candidateFiles: ["src/a.ts"],
      changedPaths: ["src/a.ts"],
      lane: "normal",
      addedLinesByFile: { "src/a.ts": [2, 3, 4] },
      sourceByFile: { "src/a.ts": twoLineFn },
    });
    expect(dedup.selectors).toEqual(["src/a.ts:1:1-4:2"]);

    const nestedPlan = selectProvedNarrowedRiskScope({
      baseFiles: ["src/n.ts"],
      candidateFiles: ["src/n.ts"],
      changedPaths: ["src/n.ts"],
      lane: "normal",
      addedLinesByFile: { "src/n.ts": [4] },
      sourceByFile: { "src/n.ts": nestedSource },
    });
    expect(nestedPlan.selectors).toEqual(["src/n.ts:2:1-7:2"]);
  });

  it("selectMutationFromChangeModel falls back to the enclosing file for an out-of-range line and for a line outside every function", () => {
    const outOfRange = selectProvedNarrowedRiskScope({
      baseFiles: ["src/a.ts"],
      candidateFiles: ["src/a.ts"],
      changedPaths: ["src/a.ts"],
      lane: "normal",
      addedLinesByFile: { "src/a.ts": [99] },
      sourceByFile: { "src/a.ts": twoLineFn },
    });
    expect(outOfRange.selectors).toEqual(["src/a.ts"]);

    const outsideFnPlan = selectProvedNarrowedRiskScope({
      baseFiles: ["src/n.ts"],
      candidateFiles: ["src/n.ts"],
      changedPaths: ["src/n.ts"],
      lane: "normal",
      addedLinesByFile: { "src/n.ts": [1] },
      sourceByFile: { "src/n.ts": nestedSource },
    });
    expect(outsideFnPlan.selectors).toEqual(["src/n.ts"]);
  });

  it("selectMutationFromChangeModel maps a changed critical case to its module and selects each file of a cyclic reverse import graph once", () => {
    const critPlan = selectProvedNarrowedRiskScope({
      baseFiles: ["src/a.ts", "src/b.ts"],
      candidateFiles: ["src/a.ts", "src/b.ts"],
      changedPaths: ["test/crit.test.ts", "src/a.ts"],
      lane: "normal",
      criticalModules: [{ module: "src/b.ts", case: "test/crit.test.ts" }],
      reverseImportGraph: { "src/a.ts": ["src/b.ts", "src/b.ts"], "src/b.ts": ["src/a.ts"] },
    });
    expect(critPlan.existingFiles).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("buildStrykerArgs rejects empty selectors and disallowed range selectors and passes --dryRunOnly through", () => {
    expect(() => buildStrykerArgs({ selectors: [] })).toThrow();
    expect(() => buildStrykerArgs({ selectors: ["src/a.ts:1:1-2:2"], allowRangeSelectors: false })).toThrow();
    expect(buildStrykerArgs({ selectors: ["src/a.ts"], dryRunOnly: true })).toContain("--dryRunOnly");
  });

  it("validateStrykerConfig rejects a non-object config, a runner other than Vitest, malformed thresholds, and an empty excluded mutation", () => {
    expect(validateStrykerConfig(null).ok).toBe(false);
    expect(validateStrykerConfig({ testRunner: "jest" }).ok).toBe(false);
    expect(validateStrykerConfig({ testRunner: "vitest", thresholds: "bad" }).ok).toBe(false);
    expect(validateStrykerConfig({ testRunner: "vitest", mutator: { excludedMutations: [""] } }).ok).toBe(false);
  });
});

describe("mutationScope scanner, enclosing units, diff, scope, and selector boundaries", () => {
  const fnUnits = (source: string) => sourceUnits(source)?.filter((u: { kind: string }) => u.kind === "function");
  const stmtUnits = (source: string) => sourceUnits(source)?.filter((u: { kind: string }) => u.kind === "statement");
  const paddedCommentPrefix = "// ".padEnd(120, "x");
  const outerFirstNestedSource = [
    paddedCommentPrefix,
    "export function outer(a: number) {",
    "  const inner = (b: number) => {",
    "    return a + b;",
    "  };",
    "  return inner(1);",
    "}",
  ].join("\n");

  it("sourceUnits scans single and double quoted strings, escapes, and non-BMP surrogate pairs precisely", () => {
    expect(sourceUnits("const a = '{';")).toEqual([{ kind: "statement", start: 0, end: 14 }]);
    expect(sourceUnits('const b = "{";')).toEqual([{ kind: "statement", start: 0, end: 14 }]);
    expect(sourceUnits('const c = "a\\"{";')).toEqual([{ kind: "statement", start: 0, end: 17 }]);
    expect(sourceUnits('"a"')).toEqual([{ kind: "statement", start: 0, end: 3 }]);
    expect(sourceUnits("'a'")).toEqual([{ kind: "statement", start: 0, end: 3 }]);
    expect(sourceUnits("const s = 'unterminated")).toBeUndefined();
    expect(sourceUnits('const s = "line1\nline2";')).toBeUndefined();

    expect(sourceUnits('"😀😀"')).toEqual([{ kind: "statement", start: 0, end: 6 }]);
    expect(sourceUnits('const s = "😀😀😀";\n')).toEqual([{ kind: "statement", start: 0, end: 19 }]);
    expect(sourceUnits("/😀😀/")).toEqual([{ kind: "statement", start: 0, end: 6 }]);
    expect(sourceUnits(`const t = \`😀😀\${"😀😀"}\`;\n`)).toEqual([{ kind: "statement", start: 0, end: 26 }]);
    expect(sourceUnits("😀😀")).toEqual([{ kind: "statement", start: 0, end: 4 }]);
  });

  it("sourceUnits scans template literals, interpolations, and escaped backticks precisely", () => {
    expect(sourceUnits("``")).toEqual([{ kind: "statement", start: 0, end: 2 }]);
    expect(sourceUnits("`\\\n`")).toEqual([{ kind: "statement", start: 0, end: 4 }]);
    expect(sourceUnits("`abc`")).toEqual([{ kind: "statement", start: 0, end: 5 }]);
    expect(sourceUnits("const s = `\\`{`;")).toEqual([{ kind: "statement", start: 0, end: 16 }]);
    expect(sourceUnits("function f() { return `hi`; }")).toEqual([
      { kind: "statement", start: 0, end: 29 },
      { kind: "function", start: 0, end: 29 },
    ]);
    expect(sourceUnits("`${1}`")).toEqual([{ kind: "statement", start: 0, end: 6 }]);
    expect(sourceUnits('const s = `a${"`{"}b`;')).toEqual([{ kind: "statement", start: 0, end: 22 }]);
    expect(fnUnits("const s = `${() => { return 1; }}`;")).toEqual([{ kind: "function", start: 13, end: 32 }]);
    expect(sourceUnits("const s = `$x`;")).toEqual([{ kind: "statement", start: 0, end: 15 }]);
    expect(sourceUnits("const s = `a{x`;")).toEqual([{ kind: "statement", start: 0, end: 16 }]);
    expect(sourceUnits("const s = `{$`;")).toEqual([{ kind: "statement", start: 0, end: 15 }]);
  });

  it("sourceUnits distinguishes regex literals from division across preceders, flags, and escapes", () => {
    expect(sourceUnits("/{/")).toEqual([{ kind: "statement", start: 0, end: 3 }]);
    expect(sourceUnits("return /{/;")).toEqual([{ kind: "statement", start: 0, end: 11 }]);
    expect(sourceUnits("const x = a / 2\n;")).toEqual([{ kind: "statement", start: 0, end: 17 }]);
    expect(sourceUnits("const x = 1 / 2\n;")).toEqual([{ kind: "statement", start: 0, end: 17 }]);
    expect(sourceUnits("const x = 100 / 2\n;")).toEqual([{ kind: "statement", start: 0, end: 19 }]);
    expect(sourceUnits("const x = .5 / 2\n;")).toEqual([{ kind: "statement", start: 0, end: 18 }]);
    expect(sourceUnits("(a) / 2\n;")).toEqual([{ kind: "statement", start: 0, end: 9 }]);
    expect(sourceUnits("const x = a[0] / 2\n;")).toEqual([{ kind: "statement", start: 0, end: 20 }]);
    expect(sourceUnits("const r = /\\/{/;")).toEqual([{ kind: "statement", start: 0, end: 16 }]);
    expect(sourceUnits("const r = /[a/]{/;")).toEqual([{ kind: "statement", start: 0, end: 18 }]);
    expect(sourceUnits("const r = /unterminated")).toBeUndefined();
    expect(sourceUnits("const r = /unterminated\n/;")).toBeUndefined();
    expect(sourceUnits("/(/")).toEqual([{ kind: "statement", start: 0, end: 3 }]);
    expect(sourceUnits("/(/gi")).toEqual([{ kind: "statement", start: 0, end: 5 }]);
    expect(sourceUnits("const x = /!/g() {}")).toEqual([{ kind: "statement", start: 0, end: 19 }]);
  });

  it("sourceUnits scans comments, shebangs, spread destructuring, and word or number bounds precisely", () => {
    expect(sourceUnits("// {\nconst x = 1;")).toEqual([{ kind: "statement", start: 5, end: 17 }]);
    expect(sourceUnits("const x = 1; // {")).toEqual([{ kind: "statement", start: 0, end: 12 }]);
    expect(sourceUnits("/* line1\nline2 */ const x = 1;")).toEqual([{ kind: "statement", start: 18, end: 30 }]);
    expect(sourceUnits("/*/")).toBeUndefined();
    expect(sourceUnits("/*/ { */")).toEqual([]);
    expect(sourceUnits("/* a */")).toEqual([]);
    expect(sourceUnits("#!/usr/bin/env node\nconst x = 1;")).toEqual([{ kind: "statement", start: 20, end: 32 }]);
    expect(sourceUnits("const [a, ...[bc]] = arr;")).toEqual([{ kind: "statement", start: 0, end: 25 }]);
    expect(sourceUnits("foo")).toEqual([{ kind: "statement", start: 0, end: 3 }]);
    expect(sourceUnits("123")).toEqual([{ kind: "statement", start: 0, end: 3 }]);
  });

  it("sourceUnits delimits top-level statements and brace statement endings", () => {
    expect(stmtUnits("function f() { return 1; }\nconst x = 2;")).toEqual([
      { kind: "statement", start: 0, end: 26 },
      { kind: "statement", start: 27, end: 39 },
    ]);
    expect(stmtUnits("const a = 1\nconst b = 2")).toEqual([{ kind: "statement", start: 0, end: 23 }]);
    expect(stmtUnits("const a = 1; const b = 2;")).toEqual([
      { kind: "statement", start: 0, end: 12 },
      { kind: "statement", start: 13, end: 25 },
    ]);
    expect(stmtUnits("if (a) {}\n(b);")).toEqual([{ kind: "statement", start: 0, end: 14 }]);
    expect(stmtUnits("if (a) {\n}\nelse {\n}")).toEqual([{ kind: "statement", start: 0, end: 19 }]);
    expect(stmtUnits("const a = 1;\nfunction f() {} const b = 2;")).toEqual([
      { kind: "statement", start: 0, end: 12 },
      { kind: "statement", start: 13, end: 41 },
    ]);
  });

  it("sourceUnits delimits functions, class methods, generators, return types, and negative guards", () => {
    expect(fnUnits("class C { async *gen() { yield 1; } }")).toEqual([{ kind: "function", start: 10, end: 35 }]);
    expect(fnUnits("class C { m() { return 1; } }")).toEqual([{ kind: "function", start: 10, end: 27 }]);
    expect(fnUnits("declare function f(): number")).toEqual([]);
    expect(fnUnits("export function f(): Promise<number> { return Promise.resolve(1); }")).toEqual([
      { kind: "function", start: 0, end: 67 },
    ]);
    expect(fnUnits("export function f(): { a: number } { return { a: 1 }; }")).toEqual([
      { kind: "function", start: 0, end: 55 },
    ]);
    expect(fnUnits("declare function proto(): number; { const x = 1; }")).toEqual([]);
    expect(fnUnits("declare function proto(): number if (a) {}")).toEqual([]);
    expect(fnUnits("const f = function named() { return 1; };")).toEqual([{ kind: "function", start: 10, end: 40 }]);
    expect(fnUnits("export function* gen() { yield 1; }")).toEqual([{ kind: "function", start: 0, end: 35 }]);
    expect(fnUnits("const g = function*() { yield 1; };")).toEqual([{ kind: "function", start: 10, end: 34 }]);
    expect(fnUnits("const x = { function: m() { return 1; } };")).toEqual([{ kind: "function", start: 22, end: 39 }]);
    expect(fnUnits("if (x) { return 1; }")).toEqual([]);
    expect(fnUnits("const x = 1; () { return 1; }")).toEqual([]);
    expect(fnUnits("() { return 1; }")).toEqual([]);
    expect(fnUnits("a.b() { return 1; }")).toEqual([]);
    expect(fnUnits("m() { return 1; }")).toEqual([{ kind: "function", start: 0, end: 17 }]);
    expect(fnUnits("foo()")).toEqual([]);
    expect(fnUnits("const x = fn() satisfies { a: number };")).toEqual([]);
    expect(fnUnits("function newlineBrace()\n{ return 1; }")).toEqual([]);
  });

  it("sourceUnits delimits parenthesized, async, single-param, non-block, and typed arrow functions", () => {
    expect(fnUnits("() => { return 1; }")).toEqual([{ kind: "function", start: 0, end: 19 }]);
    expect(fnUnits("const f = (x: number) => { return x; };")).toEqual([{ kind: "function", start: 10, end: 38 }]);
    expect(fnUnits("const f = async () => { return 1; };")).toEqual([{ kind: "function", start: 10, end: 35 }]);
    expect(fnUnits("const f = () => x + 1;")).toEqual([]);
    expect(fnUnits("const f = () =>")).toEqual([]);
    expect(fnUnits("=> { return 1; }")).toEqual([]);
    expect(fnUnits("const t: (x: number) => { a: number };")).toEqual([]);
    expect(fnUnits("const f = x => { return x; };")).toEqual([{ kind: "function", start: 10, end: 28 }]);
    expect(fnUnits("x => { return x; }")).toEqual([]);
    expect(fnUnits("const f = 1 => { return 1; };")).toEqual([]);
    expect(fnUnits("const f = a x => { return x; };")).toEqual([]);
  });

  it("mutantIdentity enforces exact boundaries and outermost function selection", () => {
    const singleFn = "function f() { return 1; }";
    const exactId = mutantIdentity(
      {
        mutatorName: "BlockStatement",
        replacement: "{}",
        location: { start: { line: 1, column: 1 }, end: { line: 1, column: 27 } },
      },
      sourceShape(singleFn),
    );
    expect(exactId.unit).toBe("function");

    const twoFns = "function a() { return 1; }\nfunction b() { return 2; }";
    const spanningId = mutantIdentity(
      {
        mutatorName: "BlockStatement",
        replacement: "{}",
        location: { start: { line: 1, column: 10 }, end: { line: 2, column: 10 } },
      },
      sourceShape(twoFns),
    );
    expect(spanningId.unit).toBe("file");

    const gapSource = "const a = 1;\n// gap\nconst b = 2;";
    const gapId = mutantIdentity(
      {
        mutatorName: "StringLiteral",
        replacement: '""',
        location: { start: { line: 2, column: 1 }, end: { line: 2, column: 7 } },
      },
      sourceShape(gapSource),
    );
    expect(gapId.unit).toBe("file");

    const outerFirstBody = outerFirstNestedSource.slice(paddedCommentPrefix.length + 1);
    const outerFirstDigest = createHash("sha256").update(outerFirstBody).digest("hex");
    const outerFirstId = mutantIdentity(
      {
        mutatorName: "ArithmeticOperator",
        replacement: "a - b",
        location: { start: { line: 4, column: 12 }, end: { line: 4, column: 17 } },
      },
      sourceShape(outerFirstNestedSource),
    );
    expect(outerFirstId.identity).toContain(`:function:${outerFirstDigest}+`);

    const outerFirstPlan = selectProvedNarrowedRiskScope({
      baseFiles: ["src/p.ts"],
      candidateFiles: ["src/p.ts"],
      changedPaths: ["src/p.ts"],
      lane: "normal",
      addedLinesByFile: { "src/p.ts": [2, 4, 7] },
      sourceByFile: { "src/p.ts": outerFirstNestedSource },
    });
    expect(outerFirstPlan.selectors).toEqual(["src/p.ts:2:1-7:2"]);
  });

  it("mutantIdentity selects the outermost function even when a default-parameter arrow appears first", () => {
    const innerFirst = [
      paddedCommentPrefix,
      "const outer = (",
      "  cb = () => {",
      "    return 1;",
      "  },",
      ") => {",
      "  return cb();",
      "};",
    ].join("\n");
    const outerSliceStart = innerFirst.indexOf("(\n");
    const outerSliceEnd = innerFirst.lastIndexOf("}") + 1;
    const innerFirstDigest = createHash("sha256")
      .update(innerFirst.slice(outerSliceStart, outerSliceEnd))
      .digest("hex");
    const innerFirstId = mutantIdentity(
      {
        mutatorName: "ArithmeticOperator",
        replacement: "2",
        location: { start: { line: 4, column: 12 }, end: { line: 4, column: 13 } },
      },
      sourceShape(innerFirst),
    );
    expect(innerFirstId.identity).toContain(`:function:${innerFirstDigest}+`);

    const innerFirstPlan = selectProvedNarrowedRiskScope({
      baseFiles: ["src/p.ts"],
      candidateFiles: ["src/p.ts"],
      changedPaths: ["src/p.ts"],
      lane: "normal",
      addedLinesByFile: { "src/p.ts": [4] },
      sourceByFile: { "src/p.ts": innerFirst },
    });
    expect(innerFirstPlan.selectors).toEqual(["src/p.ts:2:15-8:2"]);
  });

  it("selectMutationFromChangeModel falls back to file scope for empty added lines, syntax errors, and lines past function end", () => {
    for (const [addedLines, source] of [
      [[], outerFirstNestedSource],
      [[1], "export function oops() { const s = 'unterminated;"],
      [[4], "export function f() {\n  return 1;\n}\nconst after = 2;"],
    ] as const) {
      const plan = selectProvedNarrowedRiskScope({
        baseFiles: ["src/a.ts"],
        candidateFiles: ["src/a.ts"],
        changedPaths: ["src/a.ts"],
        lane: "normal",
        addedLinesByFile: { "src/a.ts": [...addedLines] },
        sourceByFile: { "src/a.ts": source },
      });
      expect(plan.selectors).toEqual(["src/a.ts"]);
      expect(plan.enclosingUnits).toEqual([]);
    }
  });

  it("parses multi-file diffs, omitted/multi-digit hunk counts, and rejects fake hunk lines", () => {
    expect([...parseAddedLinesFromUnifiedDiff("+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n+x")]).toEqual([1]);

    const multiDiff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -5 +12,15 @@",
      "+const h = '@@ -1,1 +99,1 @@';",
      "diff --git a/src/b.ts b/src/b.ts",
      "--- a/src/b.ts",
      "+++ b/src/b.ts",
      "@@ -10,12 +20,15 @@",
      "+line20",
      "@@ -10,12 +25 @@",
      "+line25",
    ].join("\n");
    expect([...parseAddedLinesFromUnifiedDiff(multiDiff)]).toEqual([12, 20, 25]);
  });

  it("selectMutationFromChangeModel broadens a changed .gitignore as unknown impact because .gitignore feeds the quality-inputs hash", () => {
    const baseFiles = ["src/z.ts", "src/a.ts", "src/b.ts"];
    const candidateFiles = ["src/z.ts", "src/a.ts", "src/b.ts"];

    const ignoreFile = selectProvedNarrowedRiskScope({
      baseFiles,
      candidateFiles,
      changedPaths: [".gitignore"],
      lane: "normal",
    });
    expect(ignoreFile.categories).toEqual(["unknown"]);
    expect(ignoreFile.broadenedReasons).toEqual(["unknown-impact"]);
  });

  it("selectMutationFromChangeModel leaves non-Markdown docs unbroadened and broadens policy, runtime, fixture, test, and unknown paths with the matching reason", () => {
    const baseFiles = ["src/z.ts", "src/a.ts", "src/b.ts"];
    const candidateFiles = ["src/z.ts", "src/a.ts", "src/b.ts"];

    for (const doc of ["docs/diagram.svg", ".scratch/plan.txt", "LICENSE"]) {
      const plan = selectProvedNarrowedRiskScope({ baseFiles, candidateFiles, changedPaths: [doc], lane: "normal" });
      expect(plan.broadened, doc).toBe(false);
      expect(plan.categories, doc).toEqual(["non-executable"]);
    }

    for (const [path, expectedCat, expectedReason] of [
      ["vitest.config.stryker.ts", "policy", "policy-change"],
      [".deno-version", "runtime", "runtime-change"],
      [".superman/ci/runner.ts", "policy", "policy-change"],
      [".archgate/adrs/0001.ts", "policy", "policy-change"],
      ["fixtures/data.json", "fixture", "unknown-fixture-impact"],
      ["test/helper.ts", "test", "unknown-test-impact"],
      ["src/a.spec.ts", "test", "unknown-test-impact"],
      ["src/a.test.mts", "test", "unknown-test-impact"],
      ["src/a.test.ts.bak", "unknown", "unknown-impact"],
    ] as const) {
      const plan = selectProvedNarrowedRiskScope({ baseFiles, candidateFiles, changedPaths: [path], lane: "normal" });
      expect(plan.categories, path).toEqual([expectedCat]);
      expect(plan.broadenedReasons, path).toEqual([expectedReason]);
    }
  });

  it("selectMutationFromChangeModel propagates transitive 2-hop reverse dependents, filters critical modules, and avoids propagating new-only source paths", () => {
    const baseFiles = ["src/z.ts", "src/a.ts", "src/b.ts"];
    const candidateFiles = ["src/z.ts", "src/a.ts", "src/b.ts"];

    const transitive = selectProvedNarrowedRiskScope({
      baseFiles: ["src/shared.ts", "src/a.ts", "src/b.ts"],
      candidateFiles: ["src/shared.ts", "src/a.ts", "src/b.ts"],
      changedPaths: ["src/shared.ts"],
      lane: "normal",
      reverseImportGraph: { "src/shared.ts": ["src/a.ts"], "src/a.ts": ["src/b.ts"] },
    });
    expect(transitive.existingFiles).toEqual(["src/a.ts", "src/b.ts", "src/shared.ts"]);

    const critFiltered = selectProvedNarrowedRiskScope({
      baseFiles,
      candidateFiles,
      changedPaths: ["test/crit.test.ts"],
      lane: "normal",
      criticalModules: [
        { module: "src/b.ts", case: "test/crit.test.ts" },
        { module: "src/a.ts", case: "test/other.test.ts" },
      ],
    });
    expect(critFiltered.existingFiles).toEqual(["src/b.ts"]);

    const mappedNewOnly = selectProvedNarrowedRiskScope({
      baseFiles: ["src/a.ts"],
      candidateFiles: ["src/a.ts", "src/newOnly.ts"],
      changedPaths: ["test/new.test.ts"],
      lane: "normal",
      testToSourceMap: { "test/new.test.ts": ["src/newOnly.ts"] },
    });
    expect(mappedNewOnly.broadened).toBe(true);
    expect(mappedNewOnly.broadenedReasons).toEqual(["unknown-test-impact"]);

    const mappedRemovedOnly = selectProvedNarrowedRiskScope({
      baseFiles: ["src/a.ts", "src/remOnly.ts"],
      candidateFiles: ["src/a.ts"],
      changedPaths: ["test/rem.test.ts"],
      lane: "normal",
      testToSourceMap: { "test/rem.test.ts": ["src/remOnly.ts"] },
    });
    expect(mappedRemovedOnly.broadened).toBe(true);
    expect(mappedRemovedOnly.broadenedReasons).toEqual(["unknown-test-impact"]);

    const newWithGraph = selectProvedNarrowedRiskScope({
      baseFiles: ["src/a.ts"],
      candidateFiles: ["src/a.ts", "src/newMod.ts"],
      changedPaths: ["src/newMod.ts"],
      lane: "normal",
      reverseImportGraph: { "src/newMod.ts": ["src/a.ts"] },
    });
    expect(newWithGraph.existingFiles).toEqual([]);

    const testInBaseFiles = selectProvedNarrowedRiskScope({
      baseFiles: ["src/a.ts", "test/a.test.ts"],
      candidateFiles: ["src/a.ts", "test/a.test.ts"],
      changedPaths: ["test/a.test.ts"],
      lane: "normal",
    });
    expect(testInBaseFiles.broadened).toBe(true);
    expect(testInBaseFiles.broadenedReasons).toEqual(["unknown-test-impact"]);
  });

  it("selectMutationFromChangeModel sorts output arrays deterministically and buildStrykerArgs validates range selectors and --since pins", () => {
    const fnSource = "export function f() {\n  return 1;\n}";
    const sortedBroad = selectProvedNarrowedRiskScope({
      baseFiles: ["src/z.ts", "src/a.ts", "src/rem2.ts", "src/rem1.ts"],
      candidateFiles: ["src/new2.ts", "src/new1.ts", "src/z.ts", "src/a.ts"],
      changedPaths: ["src/z.ts", "README.md"],
      lane: "broad",
      addedLinesByFile: { "src/z.ts": [2] },
      sourceByFile: { "src/z.ts": fnSource },
    });
    expect(sortedBroad.existingFiles).toEqual(["src/a.ts", "src/z.ts"]);
    expect(sortedBroad.newFiles).toEqual(["src/new1.ts", "src/new2.ts"]);
    expect(sortedBroad.removedFiles).toEqual(["src/rem1.ts", "src/rem2.ts"]);
    expect(sortedBroad.categories).toEqual(["non-executable", "source"]);
    expect(sortedBroad.selectors).toEqual(["src/a.ts", "src/z.ts"]);
    expect(sortedBroad.enclosingUnits).toEqual([]);

    const narrowedFiltered = selectProvedNarrowedRiskScope({
      baseFiles: ["src/z.ts", "src/a.ts", "src/rem1.ts"],
      candidateFiles: ["src/z.ts", "src/a.ts", "src/new1.ts"],
      changedPaths: ["src/z.ts", "src/a.ts"],
      lane: "normal",
      reverseImportGraph: { "src/z.ts": ["src/new1.ts", "src/rem1.ts"] },
    });
    expect(narrowedFiltered.existingFiles).toEqual(["src/a.ts", "src/z.ts"]);

    const broadenedSkipsEnclosing = selectProvedNarrowedRiskScope({
      baseFiles: ["src/a.ts"],
      candidateFiles: ["src/a.ts"],
      changedPaths: ["scripts/x.mjs", "pnpm-lock.yaml", "src/a.ts"],
      lane: "normal",
      addedLinesByFile: { "src/a.ts": [2] },
      sourceByFile: { "src/a.ts": fnSource },
    });
    expect(broadenedSkipsEnclosing.broadened).toBe(true);
    expect(broadenedSkipsEnclosing.broadenedReasons).toEqual(["dependency-change", "unknown-impact"]);
    expect(broadenedSkipsEnclosing.selectors).toEqual(["src/a.ts"]);
    expect(broadenedSkipsEnclosing.enclosingUnits).toEqual([]);

    expect(buildStrykerArgs({ selectors: ["src/a.ts:12:34-56:78"], allowRangeSelectors: true })).toContain(
      "src/a.ts:12:34-56:78",
    );
    expect(() => buildStrykerArgs({ selectors: ["a,b.ts:1:1-2:2"], allowRangeSelectors: true })).toThrow(
      /unsupported/i,
    );
    expect(() => buildStrykerArgs({ selectors: ["src/a.ts:1:1-2:2extra"], allowRangeSelectors: true })).toThrow(
      /unsupported/i,
    );
    expect(() => buildStrykerArgs({ selectors: ["src/a\0b.ts"] })).toThrow(/unsupported/i);
    expect(() => buildStrykerArgs({ selectors: ["src/a\0b.ts:1:1-2:2"], allowRangeSelectors: true })).toThrow(
      /unsupported/i,
    );
    expect(() =>
      buildStrykerArgs({
        selectors: ["src/a.ts"],
        since: "main",
        verifiedSincePin: "10.1.0",
        currentStrykerPin: "10.1.1",
      }),
    ).toThrow(/--since/i);
  });
});
