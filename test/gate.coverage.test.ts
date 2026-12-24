import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import {
  type CoverageInventoryPolicy,
  type CoverageMetricTotals,
  evaluateCoverageReport,
  parseCoverageInventoryPolicy,
  validateCoverageInventory,
  validateDenoSourceMapBinding,
} from "../src/gates/coverage.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function policy(): CoverageInventoryPolicy {
  return {
    version: 1,
    target: 100,
    minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
    inventories: {
      product: ["src/**/*.ts"],
      deno: [".superman/deno-bootstrap/**/*.ts"],
    },
    exclude: ["**/*.test.ts", "**/*.d.ts", "test/**"],
  };
}

function totals(pct: number, total = 100, skipped = 0): CoverageMetricTotals {
  const covered = Math.floor((pct * total) / 100);
  return {
    lines: { total, covered, skipped, pct },
    statements: { total, covered, skipped, pct },
    branches: { total, covered, skipped, pct },
    functions: { total, covered, skipped, pct },
  };
}

function coveredProductAndEmptyDeno() {
  return [
    { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: totals(100) },
    { name: "deno", expectedFiles: [], reportedFiles: [], totals: totals(100, 0) },
  ];
}

function denoEmitWithInlineSourceMap() {
  const original = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
  const map = {
    version: 3,
    sources: ["file:///repo/src/add.ts"],
    sourcesContent: [original],
    names: [],
    mappings: "AAAA",
  };
  const b64 = Buffer.from(JSON.stringify(map), "utf8").toString("base64");
  const emitted = `export function add(a, b) {\n  return a + b;\n}\n//# sourceMappingURL=data:application/json;base64,${b64}\n// denoCacheMetadata=1,2`;
  return { original, b64, emitted };
}

describe("Unified four-metric coverage inventory, unloaded denominators, and Deno source-map parity", () => {
  test("accepts modeled source inventories and rejects unmodeled files or inline coverage suppressions", () => {
    const files = new Map<string, string>([
      ["src/a.ts", "export const a = 1;\n"],
      ["src/b.ts", "export const b = 2;\n"],
      ["test/a.test.ts", "expect(1).toBe(1);\n"],
      ["README.md", "# docs\n"],
    ]);
    const ok = validateCoverageInventory({
      policy: policy(),
      trackedFiles: [...files.keys()],
      readFile: (path: string) => files.get(path),
    });
    expect(ok).toEqual({
      ok: true,
      inventories: { product: ["src/a.ts", "src/b.ts"], deno: [] },
      errors: [],
    });

    const unmodeled = validateCoverageInventory({
      policy: policy(),
      trackedFiles: [...files.keys(), "scripts/sneaky.ts"],
      readFile: (path: string) => files.get(path) ?? "export const x = 1;\n",
    });
    expect(unmodeled.ok).toBe(false);
    expect(unmodeled.errors.join("\n")).toContain("scripts/sneaky.ts");

    const suppressed = validateCoverageInventory({
      policy: policy(),
      trackedFiles: ["src/a.ts"],
      readFile: () => "/* v8 ignore next */\nexport const a = 1;\n",
    });
    expect(suppressed.ok).toBe(false);
    expect(suppressed.errors.join("\n")).toContain("suppression");

    const denoSuppressed = validateCoverageInventory({
      policy: policy(),
      trackedFiles: ["src/a.ts"],
      readFile: () => "// deno-coverage-ignore\nexport const a = 1;\n",
    });
    expect(denoSuppressed.ok).toBe(false);
    expect(denoSuppressed.errors.join("\n")).toContain("suppression");

    const mapTampered = validateCoverageInventory({
      policy: policy(),
      trackedFiles: ["src/a.ts"],
      readFile: () => "//# sourceMappingURL=evil.map\nexport const a = 1;\n",
    });
    expect(mapTampered.ok).toBe(false);
    expect(mapTampered.errors.join("\n")).toContain("sourceMappingURL");

    const unreadable = validateCoverageInventory({
      policy: policy(),
      trackedFiles: ["src/a.ts"],
      readFile: () => undefined,
    });
    expect(unreadable.ok).toBe(false);
    expect(unreadable.errors.join("\n")).toContain("unreadable");

    const badPolicy = validateCoverageInventory({
      policy: {
        ...policy(),
        version: 2 as 1,
        target: 95 as 100,
        minimum: { lines: 89, statements: 101, branches: Number.NaN, functions: 90 },
      },
      trackedFiles: [],
      readFile: () => undefined,
    });
    expect(badPolicy.ok).toBe(false);
    expect(badPolicy.errors).toEqual([
      "coverage: version must be 1",
      "coverage: target must be 100",
      "coverage: minimum.lines must be in [90, 100]",
      "coverage: minimum.statements must be in [90, 100]",
      "coverage: minimum.branches must be in [90, 100]",
    ]);

    const ceilingPolicy = validateCoverageInventory({
      policy: { ...policy(), minimum: { lines: 100, statements: 100, branches: 100, functions: 100 } },
      trackedFiles: ["src/z.ts", "src/a.ts"],
      readFile: () => "export const ok = 1;\n",
    });
    expect(ceilingPolicy).toEqual({
      ok: true,
      inventories: { product: ["src/a.ts", "src/z.ts"], deno: [] },
      errors: [],
    });

    const overCeilingPolicy = validateCoverageInventory({
      policy: { ...policy(), minimum: { lines: 90, statements: 101, branches: 90, functions: 90 } },
      trackedFiles: [],
      readFile: () => undefined,
    });
    expect(overCeilingPolicy).toEqual({
      ok: false,
      inventories: { product: [], deno: [] },
      errors: ["coverage: minimum.statements must be in [90, 100]"],
    });
  });

  test("enforces source extension matching, suppression patterns, and sourceMappingURL directive variants", () => {
    const extRes = validateCoverageInventory({
      policy: policy(),
      trackedFiles: ["scripts/mod.mts", "scripts/mod.cjs", "scripts/data.xts"],
      readFile: () => "export const x = 1;\n",
    });
    expect(extRes.ok).toBe(false);
    expect(extRes.errors).toEqual([
      "coverage: unmodeled source file outside declared inventories: scripts/mod.cjs",
      "coverage: unmodeled source file outside declared inventories: scripts/mod.mts",
    ]);

    const cleanNonSource = validateCoverageInventory({
      policy: policy(),
      trackedFiles: ["scripts/data.xts"],
      readFile: () => "export const x = 1;\n",
    });
    expect(cleanNonSource).toEqual({ ok: true, inventories: { product: [], deno: [] }, errors: [] });

    const forbiddenSuppressions = [
      "/*v8 ignore next*/\nexport const a = 1;\n",
      "/* v8  ignore next */\nexport const a = 1;\n",
      "// node:coverage  disable\nexport const a = 1;\n",
      "/* multi-line\n * v8  ignore  start\n */\nexport const a = 1;\n",
    ];
    for (const content of forbiddenSuppressions) {
      const res = validateCoverageInventory({
        policy: policy(),
        trackedFiles: ["src/a.ts"],
        readFile: () => content,
      });
      expect(res.ok, `expected suppression rejection for: ${content}`).toBe(false);
      expect(res.errors).toEqual(["coverage: inline coverage suppression is forbidden: src/a.ts"]);
    }

    const allowedComments = [
      "// node:coverageXdisable\nexport const a = 1;\n",
      "/* multi-line\n * x8 ignore start\n */\nexport const a = 1;\n",
      "/*X sourceMappingURL=evil.map */\nexport const a = 1;\n",
    ];
    for (const content of allowedComments) {
      const res = validateCoverageInventory({
        policy: policy(),
        trackedFiles: ["src/a.ts"],
        readFile: () => content,
      });
      expect(res, `expected acceptance for: ${content}`).toEqual({
        ok: true,
        inventories: { product: ["src/a.ts"], deno: [] },
        errors: [],
      });
    }

    const forbiddenSourceMaps = [
      "// sourceMappingURL=evil.map\nexport const a = 1;\n",
      "/* sourceMappingURL=evil.map */\nexport const a = 1;\n",
      "//#sourceMappingURL=evil.map\nexport const a = 1;\n",
      "/*# sourceMappingURL=evil.map */\nexport const a = 1;\n",
      "//# sourceMappingURL =evil.map\nexport const a = 1;\n",
    ];
    for (const content of forbiddenSourceMaps) {
      const res = validateCoverageInventory({
        policy: policy(),
        trackedFiles: ["src/a.ts"],
        readFile: () => content,
      });
      expect(res.ok, `expected sourceMappingURL rejection for: ${content}`).toBe(false);
      expect(res.errors).toEqual(["coverage: sourceMappingURL directive requires reviewed modeling: src/a.ts"]);
    }
  });

  test("evaluateCoverageReport passes when all four metrics meet or exceed 90 percent with unloaded files included", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "superman-cov-")));
    dirs.push(dir);
    const passing = evaluateCoverageReport({
      policy: policy(),
      mode: "nightly",
      outputDir: dir,
      reusedFiles: 0,
      inventories: [
        {
          name: "product",
          expectedFiles: ["src/a.ts", "src/unloaded.ts"],
          reportedFiles: ["src/a.ts", "src/unloaded.ts"],
          totals: totals(92),
        },
        {
          name: "deno",
          expectedFiles: [],
          reportedFiles: [],
          totals: {
            lines: { total: 0, covered: 0, skipped: 0, pct: 100 },
            statements: { total: 0, covered: 0, skipped: 0, pct: 100 },
            branches: { total: 0, covered: 0, skipped: 0, pct: 100 },
            functions: { total: 0, covered: 0, skipped: 0, pct: 100 },
          },
        },
      ],
    });
    expect(passing.ok).toBe(true);
    expect(passing.actualMode).toBe("uncached-full");

    const incrementalOk = evaluateCoverageReport({
      policy: policy(),
      mode: "incremental",
      outputDir: dir,
      reusedFiles: 2,
      inventories: [
        { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: totals(95) },
        {
          name: "deno",
          expectedFiles: [".superman/deno-bootstrap/a.ts"],
          reportedFiles: [".superman/deno-bootstrap/a.ts"],
          totals: totals(100),
        },
      ],
    });
    expect(incrementalOk.ok).toBe(true);
    expect(incrementalOk.actualMode).toBe("incremental");
  });

  test("evaluateCoverageReport fails closed when an unloaded file is omitted from the denominator", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "superman-cov-")));
    dirs.push(dir);
    const missingUnloaded = evaluateCoverageReport({
      policy: policy(),
      mode: "full",
      outputDir: dir,
      reusedFiles: 0,
      inventories: [
        {
          name: "product",
          expectedFiles: ["src/a.ts", "src/unloaded.ts"],
          reportedFiles: ["src/a.ts"],
          totals: totals(100),
        },
        { name: "deno", expectedFiles: [], reportedFiles: [], totals: totals(100, 0) },
      ],
    });
    expect(missingUnloaded.ok).toBe(false);
    expect(missingUnloaded.errors.join("\n")).toContain("src/unloaded.ts");
  });

  test("evaluateCoverageReport enforces exact integer floor checks so 899/1000 fails even though it rounds to 90 percent", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "superman-cov-")));
    dirs.push(dir);
    const justBelow = totals(95, 1000);
    justBelow.branches = { total: 1000, covered: 899, skipped: 0, pct: 90 };
    const floorFail = evaluateCoverageReport({
      policy: policy(),
      mode: "full",
      outputDir: dir,
      reusedFiles: 0,
      inventories: [
        {
          name: "product",
          expectedFiles: ["src/a.ts"],
          reportedFiles: ["src/a.ts"],
          totals: justBelow,
        },
        { name: "deno", expectedFiles: [], reportedFiles: [], totals: totals(100, 0) },
      ],
    });
    expect(floorFail.ok).toBe(false);
    expect(floorFail.errors.join("\n")).toContain("branches");
    expect(floorFail.errors.join("\n")).toContain("pct");
  });

  test("evaluateCoverageReport refuses missing, duplicate, and undeclared inventories and a policy without inventories", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "superman-cov-strict-")));
    dirs.push(dir);
    const validPair = coveredProductAndEmptyDeno();

    const emptyInv = evaluateCoverageReport({
      policy: policy(),
      mode: "full",
      outputDir: dir,
      reusedFiles: 0,
      inventories: [],
    });
    expect(emptyInv.ok).toBe(false);
    expect(emptyInv.errors.join("\n")).toContain("missing declared inventory");

    const emptyPolicyInv = evaluateCoverageReport({
      policy: { ...policy(), inventories: {} },
      mode: "full",
      outputDir: dir,
      reusedFiles: 0,
      inventories: [],
    });
    expect(emptyPolicyInv.ok).toBe(false);

    const missingOne = evaluateCoverageReport({
      policy: policy(),
      mode: "full",
      outputDir: dir,
      reusedFiles: 0,
      inventories: [validPair[0]],
    });
    expect(missingOne.ok).toBe(false);
    expect(missingOne.errors.join("\n")).toContain("deno");

    const dupAndUndeclared = evaluateCoverageReport({
      policy: policy(),
      mode: "full",
      outputDir: dir,
      reusedFiles: 0,
      inventories: [
        validPair[0],
        { name: "product", expectedFiles: ["src/b.ts"], reportedFiles: ["src/b.ts"], totals: totals(100) },
        validPair[1],
        { name: "extra", expectedFiles: ["src/c.ts"], reportedFiles: ["src/c.ts"], totals: totals(100) },
      ],
    });
    expect(dupAndUndeclared.ok).toBe(false);
    expect(dupAndUndeclared.errors.join("\n")).toContain("duplicate reported inventory product");
    expect(dupAndUndeclared.errors.join("\n")).toContain("undeclared reported inventory extra");
  });

  test("evaluateCoverageReport refuses reused files in full mode and a reusedFiles count that is not a non-negative integer", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "superman-cov-strict-")));
    dirs.push(dir);
    const validPair = coveredProductAndEmptyDeno();

    const fullReuseFail = evaluateCoverageReport({
      policy: policy(),
      mode: "full",
      outputDir: dir,
      reusedFiles: 1,
      inventories: validPair,
    });
    expect(fullReuseFail.ok).toBe(false);
    expect(fullReuseFail.errors.join("\n")).toContain("full coverage must run uncached full");

    for (const badReuse of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const bad = evaluateCoverageReport({
        policy: policy(),
        mode: "incremental",
        outputDir: dir,
        reusedFiles: badReuse,
        inventories: validPair,
      });
      expect(bad.ok).toBe(false);
      expect(bad.errors.join("\n")).toContain("reusedFiles");
    }
  });

  test("evaluateCoverageReport refuses pct values that disagree with their counts, duplicate or unexpected reported files, and covered counts above the total", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "superman-cov-strict-")));
    dirs.push(dir);
    const validPair = coveredProductAndEmptyDeno();

    const forgedPct = totals(100);
    forgedPct.lines = { total: 100, covered: 95, skipped: 0, pct: 99 };
    const forgedZeroPct = totals(100, 0);
    forgedZeroPct.statements = { total: 0, covered: 0, skipped: 0, pct: 0 };
    const pctFail = evaluateCoverageReport({
      policy: policy(),
      mode: "full",
      outputDir: dir,
      reusedFiles: 0,
      inventories: [
        {
          name: "product",
          expectedFiles: ["src/a.ts"],
          reportedFiles: ["src/a.ts", "src/a.ts", "src/extra.ts"],
          totals: forgedPct,
        },
        { name: "deno", expectedFiles: [], reportedFiles: [], totals: forgedZeroPct },
      ],
    });
    expect(pctFail.ok).toBe(false);
    expect(pctFail.errors.join("\n")).toContain("lines pct 99");
    expect(pctFail.errors.join("\n")).toContain("statements pct 0");
    expect(pctFail.errors.join("\n")).toContain("duplicate reported file");
    expect(pctFail.errors.join("\n")).toContain("unexpected reported file");

    const badCounts = totals(100);
    badCounts.functions = { total: 10, covered: 11, skipped: 0, pct: 110 };
    const invalidCountsRes = evaluateCoverageReport({
      policy: policy(),
      mode: "full",
      outputDir: dir,
      reusedFiles: 0,
      inventories: [
        { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: badCounts },
        validPair[1],
      ],
    });
    expect(invalidCountsRes.ok).toBe(false);
    expect(invalidCountsRes.errors.join("\n")).toContain("invalid functions counts");
  });

  test("evaluateCoverageReport validates policy floors and reports incremental mode with zero reused files as uncached-full", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "superman-cov-strict-")));
    dirs.push(dir);
    const validPair = coveredProductAndEmptyDeno();

    const badPolicyReport = evaluateCoverageReport({
      policy: { ...policy(), minimum: { lines: 89, statements: 90, branches: 90, functions: 90 } },
      mode: "full",
      outputDir: dir,
      reusedFiles: 0,
      inventories: validPair,
    });
    expect(badPolicyReport).toEqual({
      ok: false,
      actualMode: "uncached-full",
      errors: ["coverage: minimum.lines must be in [90, 100]"],
    });

    const zeroReuseIncremental = evaluateCoverageReport({
      policy: policy(),
      mode: "incremental",
      outputDir: dir,
      reusedFiles: 0,
      inventories: validPair,
    });
    expect(zeroReuseIncremental).toEqual({
      ok: true,
      actualMode: "uncached-full",
      errors: [],
    });
  });

  test("evaluateCoverageReport rejects invalid metric counts and reports only the floor at the exact 0.01 pct rounding tolerance", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "superman-cov-strict-")));
    dirs.push(dir);
    const validPair = coveredProductAndEmptyDeno();

    const invalidMetricCases: Array<CoverageMetricTotals["functions"]> = [
      undefined as unknown as CoverageMetricTotals["functions"],
      { total: 10, covered: 10, skipped: 0.5, pct: 100 },
      { total: 10, covered: 10, skipped: 0, pct: Number.NaN },
      { total: 10, covered: -1, skipped: 0, pct: -10 },
    ];
    for (const badMetric of invalidMetricCases) {
      const mTotals = totals(100);
      mTotals.functions = badMetric;
      const res = evaluateCoverageReport({
        policy: policy(),
        mode: "full",
        outputDir: dir,
        reusedFiles: 0,
        inventories: [
          { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: mTotals },
          validPair[1],
        ],
      });
      expect(res.ok).toBe(false);
      expect(res.errors).toEqual(["coverage (product): invalid functions counts"]);
    }

    const boundaryPct = totals(100);
    boundaryPct.functions = { total: 100, covered: 0, skipped: 0, pct: 0.01 };
    const boundaryRes = evaluateCoverageReport({
      policy: policy(),
      mode: "full",
      outputDir: dir,
      reusedFiles: 0,
      inventories: [
        { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: boundaryPct },
        validPair[1],
      ],
    });
    expect(boundaryRes.ok).toBe(false);
    expect(boundaryRes.errors).toEqual(["coverage (product): functions 0/100 below 90%"]);
  });

  test("evaluateCoverageReport fails closed when a non-empty inventory reports 0 lines and 0 statements and passes when only one of the two is zero", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "superman-cov-strict-")));
    dirs.push(dir);
    const validPair = coveredProductAndEmptyDeno();

    const zeroNonEmpty = evaluateCoverageReport({
      policy: policy(),
      mode: "full",
      outputDir: dir,
      reusedFiles: 0,
      inventories: [
        { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: totals(100, 0) },
        validPair[1],
      ],
    });
    expect(zeroNonEmpty.ok).toBe(false);
    expect(zeroNonEmpty.errors).toEqual([
      "coverage (product): non-empty inventory cannot report 0 lines and 0 statements",
    ]);

    const onlyLinesZero = totals(100, 10);
    onlyLinesZero.lines = { total: 0, covered: 0, skipped: 0, pct: 100 };
    expect(
      evaluateCoverageReport({
        policy: policy(),
        mode: "full",
        outputDir: dir,
        reusedFiles: 0,
        inventories: [
          { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: onlyLinesZero },
          validPair[1],
        ],
      }).ok,
    ).toBe(true);

    const onlyStmtsZero = totals(100, 10);
    onlyStmtsZero.statements = { total: 0, covered: 0, skipped: 0, pct: 100 };
    expect(
      evaluateCoverageReport({
        policy: policy(),
        mode: "full",
        outputDir: dir,
        reusedFiles: 0,
        inventories: [
          { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: onlyStmtsZero },
          validPair[1],
        ],
      }).ok,
    ).toBe(true);
  });

  test("evaluateCoverageReport reports invalid counts instead of throwing when the lines or statements metric is undefined", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "superman-cov-strict-")));
    dirs.push(dir);
    const validPair = coveredProductAndEmptyDeno();

    const missingLinesTotals = totals(100, 10);
    missingLinesTotals.lines = undefined as unknown as CoverageMetricTotals["lines"];
    expect(
      evaluateCoverageReport({
        policy: policy(),
        mode: "full",
        outputDir: dir,
        reusedFiles: 0,
        inventories: [
          { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: missingLinesTotals },
          validPair[1],
        ],
      }).errors,
    ).toEqual(["coverage (product): invalid lines counts"]);

    const zeroLinesMissingStmts = totals(100, 10);
    zeroLinesMissingStmts.lines = { total: 0, covered: 0, skipped: 0, pct: 100 };
    zeroLinesMissingStmts.statements = undefined as unknown as CoverageMetricTotals["statements"];
    expect(
      evaluateCoverageReport({
        policy: policy(),
        mode: "full",
        outputDir: dir,
        reusedFiles: 0,
        inventories: [
          { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: zeroLinesMissingStmts },
          validPair[1],
        ],
      }).errors,
    ).toEqual(["coverage (product): invalid statements counts"]);
  });

  test("parseCoverageInventoryPolicy parses live .superman/ci/coverage.json and minimal or floored repo-format policies", () => {
    const repoJson = JSON.parse(readFileSync(new URL("../.superman/ci/coverage.json", import.meta.url), "utf8"));
    const parsedRepo = parseCoverageInventoryPolicy(repoJson);
    expect(parsedRepo.ok).toBe(true);
    if (parsedRepo.ok) {
      expect(parsedRepo.policy.version).toBe(1);
      expect(parsedRepo.policy.target).toBe(100);
      expect(parsedRepo.policy.minimum).toEqual({ lines: 90, statements: 90, branches: 90, functions: 90 });
      expect(Object.keys(parsedRepo.policy.inventories).sort()).toEqual(
        Object.hasOwn(repoJson, "deno") ? ["deno", "node", "product"] : ["node", "product"],
      );
      expect(parsedRepo.policy.inventories.product).toEqual(["src/**/*.ts"]);
      expect(parsedRepo.policy.inventories.deno).toEqual(repoJson.deno?.patterns);
      expect(parsedRepo.policy.exclude.length).toBeGreaterThan(0);
      expect(parsedRepo.policy.inventoryFloors).toBeUndefined();
    }

    const minimalRepo = parseCoverageInventoryPolicy({ product: ["src/**/*.ts"] });
    expect(minimalRepo).toEqual({
      ok: true,
      policy: {
        version: 1,
        target: 100,
        minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
        inventories: { product: ["src/**/*.ts"] },
        exclude: [],
      },
    });

    const flooredRepo = parseCoverageInventoryPolicy({
      product: ["src/**/*.ts"],
      floor: 95,
      target: 100,
      exclude: [],
    });
    expect(flooredRepo).toEqual({
      ok: true,
      policy: {
        version: 1,
        target: 100,
        minimum: { lines: 95, statements: 95, branches: 95, functions: 95 },
        inventories: { product: ["src/**/*.ts"] },
        exclude: [],
      },
    });
  });

  test("parseCoverageInventoryPolicy parses structured per-inventory policies and evaluateCoverageReport enforces per-inventory floors", () => {
    expect(
      parseCoverageInventoryPolicy({
        inventories: { product: { patterns: ["src/**/*.ts"], floor: 95 } },
      }),
    ).toEqual({
      ok: true,
      policy: {
        version: 1,
        target: 100,
        minimum: { lines: 95, statements: 95, branches: 95, functions: 95 },
        inventories: { product: ["src/**/*.ts"] },
        inventoryFloors: { product: 95 },
        exclude: [],
      },
    });

    const structured = parseCoverageInventoryPolicy({
      inventories: {
        product: { patterns: ["src/**/*.ts"], floor: 95, target: 98 },
        node: { patterns: ["scripts/**/*.ts"], floor: 90, target: 90 },
        extra: { patterns: ["lib/**/*.ts"], floor: 100 },
      },
      exclude: ["**/*.test.ts"],
    });
    expect(structured).toEqual({
      ok: true,
      policy: {
        version: 1,
        target: 100,
        minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
        inventories: {
          product: ["src/**/*.ts"],
          node: ["scripts/**/*.ts"],
          extra: ["lib/**/*.ts"],
        },
        inventoryFloors: { product: 95, node: 90, extra: 100 },
        exclude: ["**/*.test.ts"],
      },
    });

    if (structured.ok) {
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "superman-cov-floor-")));
      dirs.push(dir);
      const enforced = evaluateCoverageReport({
        policy: structured.policy,
        mode: "full",
        outputDir: dir,
        reusedFiles: 0,
        inventories: [
          { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: totals(92) },
          { name: "node", expectedFiles: ["scripts/a.ts"], reportedFiles: ["scripts/a.ts"], totals: totals(92) },
          { name: "extra", expectedFiles: ["lib/a.ts"], reportedFiles: ["lib/a.ts"], totals: totals(100) },
        ],
      });
      expect(enforced.ok).toBe(false);
      expect(enforced.errors).toEqual([
        "coverage (product): lines 92/100 below 95%",
        "coverage (product): statements 92/100 below 95%",
        "coverage (product): branches 92/100 below 95%",
        "coverage (product): functions 92/100 below 95%",
      ]);
    }
  });

  test("parseCoverageInventoryPolicy parses flat explicit policies and rejects malformed policy inputs", () => {
    const flatExplicit = parseCoverageInventoryPolicy({
      version: 1,
      target: 100,
      minimum: { lines: 90, statements: 92, branches: 94, functions: 100 },
      inventories: { product: ["src/**/*.ts"] },
      exclude: ["test/**"],
    });
    expect(flatExplicit).toEqual({
      ok: true,
      policy: {
        version: 1,
        target: 100,
        minimum: { lines: 90, statements: 92, branches: 94, functions: 100 },
        inventories: { product: ["src/**/*.ts"] },
        exclude: ["test/**"],
      },
    });

    const invalidCases: Array<[string, unknown, string]> = [
      ["null", null, "must be a JSON object"],
      ["array", [], "must be a JSON object"],
      ["primitive", "bad", "must be a JSON object"],
      ["empty object", {}, "must declare inventories"],
      ["bad version", { version: 2, product: ["src/**/*.ts"] }, "version must be 1"],
      ["bad top target", { target: 95, product: ["src/**/*.ts"] }, "target must be 100"],
      ["bad exclude type", { exclude: "test/**", product: ["src/**/*.ts"] }, "exclude must be an array"],
      ["blank exclude item", { exclude: ["  "], product: ["src/**/*.ts"] }, "exclude must be an array"],
      ["bad floor below 90", { floor: 89.9, product: ["src/**/*.ts"] }, "floor must be in [90, 100]"],
      ["bad floor above 100", { floor: 101, product: ["src/**/*.ts"] }, "floor must be in [90, 100]"],
      ["bad floor NaN", { floor: Number.NaN, product: ["src/**/*.ts"] }, "floor must be in [90, 100]"],
      ["non-object minimum", { minimum: "90", product: ["src/**/*.ts"] }, "minimum must be a JSON object"],
      [
        "out-of-range minimum metric",
        { minimum: { lines: 89, statements: 90, branches: 90, functions: 90 }, product: ["src/**/*.ts"] },
        "minimum.lines must be in [90, 100]",
      ],
      ["non-object inventories", { inventories: "bad" }, "inventories must be a non-empty JSON object"],
      ["empty inventories", { inventories: {} }, "inventories must be a non-empty JSON object"],
      ["empty array inventory", { inventories: { product: [] } }, "inventories.product must be a non-empty array"],
      [
        "blank string in array inventory",
        { inventories: { product: [" "] } },
        "inventories.product must be a non-empty array",
      ],
      [
        "primitive inventory entry",
        { inventories: { product: 42 } },
        "inventories.product must be a pattern array or inventory object",
      ],
      [
        "structured empty patterns",
        { inventories: { product: { patterns: [], floor: 90 } } },
        "inventories.product.patterns",
      ],
      [
        "structured non-array patterns",
        { inventories: { product: { patterns: 123, floor: 90 } } },
        "inventories.product.patterns",
      ],
      [
        "structured floor below 90 (without target)",
        { inventories: { product: { patterns: ["src/**/*.ts"], floor: 80 } } },
        "inventories.product.floor must be in [90, 100]",
      ],
      [
        "structured floor below 90 with target",
        { inventories: { product: { patterns: ["src/**/*.ts"], floor: 80, target: 85 } } },
        "inventories.product.target",
      ],
      [
        "deno empty patterns array",
        { deno: { root: ".superman", patterns: [], members: [".superman/a.ts"] } },
        "deno.patterns must be a non-empty array",
      ],
      [
        "structured target below floor",
        { inventories: { product: { patterns: ["src/**/*.ts"], floor: 95, target: 94 } } },
        "inventories.product.target",
      ],
      [
        "structured target above 100",
        { inventories: { product: { patterns: ["src/**/*.ts"], floor: 95, target: 101 } } },
        "inventories.product.target",
      ],
      [
        "structured target NaN",
        { inventories: { product: { patterns: ["src/**/*.ts"], floor: 95, target: Number.NaN } } },
        "inventories.product.target",
      ],
      ["empty node scope", { node: [] }, "node must be a non-empty array"],
      ["blank product scope", { product: [""] }, "product must be a non-empty array"],
      ["non-object deno scope", { deno: "bad" }, "deno must be a JSON object"],
      [
        "deno non-array patterns",
        { deno: { root: ".superman/deno-bootstrap", patterns: 123, members: ["a.ts"] } },
        "deno.patterns must be a non-empty array",
      ],
      [
        "deno missing root/patterns/members",
        { deno: { root: " ", patterns: [], members: [""] } },
        "deno.root must be a non-empty string",
      ],
      [
        "deno missing members only",
        { deno: { root: ".superman/deno-bootstrap", patterns: ["a.ts"], members: [] } },
        "deno.members must be a non-empty array",
      ],
    ];
    for (const [label, raw, expected] of invalidCases) {
      const res = parseCoverageInventoryPolicy(raw);
      expect(res.ok, label).toBe(false);
      if (!res.ok) expect(res.errors.join("\n"), label).toContain(expected);
    }
  });

  test("parseCoverageInventoryPolicy keeps the deno inventory's patterns beside node and product when a policy declares it", () => {
    const parsed = parseCoverageInventoryPolicy({
      node: ["scripts/**/*.ts"],
      product: ["src/**/*.ts"],
      deno: { root: "tools/deno", patterns: ["tools/deno/**/*.ts"], members: ["tools/deno/main.ts"] },
    });
    expect(parsed).toMatchObject({
      ok: true,
      policy: {
        inventories: { node: ["scripts/**/*.ts"], product: ["src/**/*.ts"], deno: ["tools/deno/**/*.ts"] },
      },
    });
  });

  test("rejects nightly cached reuse, aliased/symlinked output dir, skipped counts, and cross-inventory duplicates", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "superman-cov-alias-")));
    dirs.push(dir);
    const realOut = join(dir, "real");
    const linkOut = join(dir, "link");
    mkdirSync(realOut);
    symlinkSync(realOut, linkOut);

    const aliasFail = evaluateCoverageReport({
      policy: policy(),
      mode: "full",
      outputDir: linkOut,
      reusedFiles: 0,
      inventories: [{ name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: totals(100) }],
    });
    expect(aliasFail.ok).toBe(false);
    expect(aliasFail.errors).toContain(`coverage: output directory cannot be missing or an alias: ${linkOut}`);

    const missingOut = join(dir, "does-not-exist");
    const missingDirFail = evaluateCoverageReport({
      policy: policy(),
      mode: "full",
      outputDir: missingOut,
      reusedFiles: 0,
      inventories: [
        { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: totals(100) },
        { name: "deno", expectedFiles: [], reportedFiles: [], totals: totals(100, 0) },
      ],
    });
    expect(missingDirFail).toEqual({
      ok: false,
      actualMode: "uncached-full",
      errors: [`coverage: output directory cannot be missing or an alias: ${missingOut}`],
    });

    const plainFile = join(dir, "not-a-dir.txt");
    writeFileSync(plainFile, "hi\n", "utf8");
    const fileDirFail = evaluateCoverageReport({
      policy: policy(),
      mode: "full",
      outputDir: plainFile,
      reusedFiles: 0,
      inventories: [
        { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: totals(100) },
        { name: "deno", expectedFiles: [], reportedFiles: [], totals: totals(100, 0) },
      ],
    });
    expect(fileDirFail).toEqual({
      ok: false,
      actualMode: "uncached-full",
      errors: [`coverage: output directory cannot be missing or an alias: ${plainFile}`],
    });

    const nightlyReuseFail = evaluateCoverageReport({
      policy: policy(),
      mode: "nightly",
      outputDir: realOut,
      reusedFiles: 1,
      inventories: [{ name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: totals(100) }],
    });
    expect(nightlyReuseFail.ok).toBe(false);
    expect(nightlyReuseFail.errors.join("\n")).toContain("uncached");

    const duplicateFail = evaluateCoverageReport({
      policy: policy(),
      mode: "full",
      outputDir: realOut,
      reusedFiles: 0,
      inventories: [
        { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: totals(100) },
        { name: "deno", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: totals(100) },
      ],
    });
    expect(duplicateFail.ok).toBe(false);
    expect(duplicateFail.errors.join("\n")).toContain("duplicate");

    const skippedFail = evaluateCoverageReport({
      policy: policy(),
      mode: "full",
      outputDir: realOut,
      reusedFiles: 0,
      inventories: [
        { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: totals(100, 100, 1) },
        { name: "deno", expectedFiles: [], reportedFiles: [], totals: totals(100, 0) },
      ],
    });
    expect(skippedFail.ok).toBe(false);
    expect(skippedFail.errors.join("\n")).toContain("skipped");

    const realSub = join(realOut, "sub");
    mkdirSync(realSub);
    const aliasedSub = join(linkOut, "sub");
    const parentAliasFail = evaluateCoverageReport({
      policy: policy(),
      mode: "full",
      outputDir: aliasedSub,
      reusedFiles: 0,
      inventories: [
        { name: "product", expectedFiles: ["src/a.ts"], reportedFiles: ["src/a.ts"], totals: totals(100) },
        { name: "deno", expectedFiles: [], reportedFiles: [], totals: totals(100, 0) },
      ],
    });
    expect(parentAliasFail).toEqual({
      ok: false,
      actualMode: "uncached-full",
      errors: [`coverage: output directory resolves through an alias: ${aliasedSub}`],
    });
  });

  test("validateDenoSourceMapBinding accepts matching inline source-map bytes", () => {
    const { original, emitted } = denoEmitWithInlineSourceMap();

    expect(
      validateDenoSourceMapBinding({
        file: "/repo/src/add.ts",
        originalBytes: Buffer.from(original, "utf8"),
        emittedContent: emitted,
        unmappedCounts: { statements: 1, functions: 1, branches: 0 },
        mappedCounts: { statements: 1, functions: 1, branches: 0 },
      }),
    ).toEqual({ ok: true });
  });

  test("validateDenoSourceMapBinding accepts multi-digit cache metadata, a trailing newline, a blank line before the metadata, and no space after the comment marker", () => {
    const { original, b64 } = denoEmitWithInlineSourceMap();

    expect(
      validateDenoSourceMapBinding({
        file: "/repo/src/add.ts",
        originalBytes: Buffer.from(original, "utf8"),
        emittedContent: `export function add(a, b) {\n  return a + b;\n}\n//#sourceMappingURL=data:application/json;base64,${b64}\n\n// denoCacheMetadata=12,34\n`,
        unmappedCounts: { statements: 1, functions: 1, branches: 0 },
        mappedCounts: { statements: 1, functions: 1, branches: 0 },
      }),
    ).toEqual({ ok: true });
  });

  test("validateDenoSourceMapBinding rejects original bytes that differ from the embedded source and dropped statements, functions, or branches", () => {
    const { original, emitted } = denoEmitWithInlineSourceMap();

    const byteMismatch = validateDenoSourceMapBinding({
      file: "/repo/src/add.ts",
      originalBytes: Buffer.from(`${original}// modified\n`, "utf8"),
      emittedContent: emitted,
      unmappedCounts: { statements: 1, functions: 1, branches: 0 },
      mappedCounts: { statements: 1, functions: 1, branches: 0 },
    });
    expect(byteMismatch).toEqual({
      ok: false,
      reason: "coverage: emitted source map does not match original bytes for /repo/src/add.ts",
    });

    for (const [unmappedCounts, mappedCounts] of [
      [
        { statements: 2, functions: 1, branches: 2 },
        { statements: 2, functions: 1, branches: 1 },
      ],
      [
        { statements: 2, functions: 1, branches: 0 },
        { statements: 1, functions: 1, branches: 0 },
      ],
      [
        { statements: 1, functions: 2, branches: 0 },
        { statements: 1, functions: 1, branches: 0 },
      ],
    ] as const) {
      expect(
        validateDenoSourceMapBinding({
          file: "/repo/src/add.ts",
          originalBytes: Buffer.from(original, "utf8"),
          emittedContent: emitted,
          unmappedCounts,
          mappedCounts,
        }),
      ).toEqual({
        ok: false,
        reason: "coverage: source map dropped statements/functions/branches for /repo/src/add.ts",
      });
    }
  });

  test("validateDenoSourceMapBinding rejects missing cache metadata, missing or malformed inline maps, maps that do not bind one v3 source, and maps of another file", () => {
    const { original, b64 } = denoEmitWithInlineSourceMap();

    for (const badMeta of [
      "export const a = 1;\n",
      "\n// denoCacheMetadata=1,2",
      `export const a = 1;\n//# sourceMappingURL=data:application/json;base64,${b64}\n// denoCacheMetadata=12,34 trailing`,
      `export const a = 1;\n//# sourceMappingURL=data:application/json;base64,${b64}\n// denoCacheMetadata=bad // denoCacheMetadata=12,34`,
    ]) {
      expect(
        validateDenoSourceMapBinding({
          file: "/repo/src/add.ts",
          originalBytes: Buffer.from(original, "utf8"),
          emittedContent: badMeta,
          unmappedCounts: { statements: 1, functions: 1, branches: 0 },
          mappedCounts: { statements: 1, functions: 1, branches: 0 },
        }),
      ).toEqual({ ok: false, reason: "coverage: missing deno cache metadata for /repo/src/add.ts" });
    }

    for (const badUrlLine of [
      "export const a = 1;\n// denoCacheMetadata=1,2",
      `export const a = 1;\n//# sourceMappingURL=data:application/json;base64,${b64} trailing\n// denoCacheMetadata=1,2`,
      `const x = 1; //# sourceMappingURL=data:application/json;base64,${b64}\n// denoCacheMetadata=1,2`,
    ]) {
      expect(
        validateDenoSourceMapBinding({
          file: "/repo/src/add.ts",
          originalBytes: Buffer.from(original, "utf8"),
          emittedContent: badUrlLine,
          unmappedCounts: { statements: 1, functions: 1, branches: 0 },
          mappedCounts: { statements: 1, functions: 1, branches: 0 },
        }),
      ).toEqual({ ok: false, reason: "coverage: missing inline base64 source map for /repo/src/add.ts" });
    }

    const badJsonB64 = Buffer.from("{bad-json", "utf8").toString("base64");
    expect(
      validateDenoSourceMapBinding({
        file: "/repo/src/add.ts",
        originalBytes: Buffer.from(original, "utf8"),
        emittedContent: `export const a = 1;\n//# sourceMappingURL=data:application/json;base64,${badJsonB64}\n// denoCacheMetadata=1,2`,
        unmappedCounts: { statements: 1, functions: 1, branches: 0 },
        mappedCounts: { statements: 1, functions: 1, branches: 0 },
      }),
    ).toEqual({ ok: false, reason: "coverage: malformed inline source map JSON for /repo/src/add.ts" });

    for (const badSchema of [
      null,
      { version: 2, sources: ["file:///repo/src/add.ts"], sourcesContent: [original] },
      { version: 3, sources: "a", sourcesContent: [original] },
      { version: 3, sources: ["file:///repo/src/add.ts", "file:///repo/src/other.ts"], sourcesContent: [original] },
      { version: 3, sources: ["file:///repo/src/add.ts"], sourcesContent: "x" },
      { version: 3, sources: ["file:///repo/src/add.ts"], sourcesContent: [original, "extra"] },
      { version: 3, sources: [123], sourcesContent: [original] },
      { version: 3, sources: ["file:///repo/src/add.ts"], sourcesContent: [123] },
    ]) {
      const badSchemaB64 = Buffer.from(JSON.stringify(badSchema), "utf8").toString("base64");
      expect(
        validateDenoSourceMapBinding({
          file: "/repo/src/add.ts",
          originalBytes: Buffer.from(original, "utf8"),
          emittedContent: `export const a = 1;\n//# sourceMappingURL=data:application/json;base64,${badSchemaB64}\n// denoCacheMetadata=1,2`,
          unmappedCounts: { statements: 1, functions: 1, branches: 0 },
          mappedCounts: { statements: 1, functions: 1, branches: 0 },
        }),
      ).toEqual({
        ok: false,
        reason: "coverage: inline source map must be v3 binding one source for /repo/src/add.ts",
      });
    }

    for (const badSource of [
      "http://[invalid",
      "file://remote-host/repo/src/add.ts",
      "https://example.com/repo/src/add.ts",
      "file:///repo/src/other.ts",
    ]) {
      const badMapB64 = Buffer.from(
        JSON.stringify({ version: 3, sources: [badSource], sourcesContent: [original] }),
        "utf8",
      ).toString("base64");
      const res = validateDenoSourceMapBinding({
        file: "/repo/src/add.ts",
        originalBytes: Buffer.from(original, "utf8"),
        emittedContent: `export const a = 1;\n//# sourceMappingURL=data:application/json;base64,${badMapB64}\n// denoCacheMetadata=1,2`,
        unmappedCounts: { statements: 1, functions: 1, branches: 0 },
        mappedCounts: { statements: 1, functions: 1, branches: 0 },
      });
      expect(res, `expected rejection for source ${badSource}`).toEqual({
        ok: false,
        reason: "coverage: inline source map target mismatch for /repo/src/add.ts",
      });
    }
  });
});
