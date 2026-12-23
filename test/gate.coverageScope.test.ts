import { chmodSync, existsSync, symlinkSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { describe, expect, test } from "vitest";
import { coverageShortfalls, parseCollectorPolicy, resolveCoverageScope } from "../src/gates/coverage/collector.ts";
import { hookTemplate } from "../src/templates/runtime.ts";
import {
  type CoverageDocument,
  coverageDocument,
  denoScope,
  LASTING_EXCLUSIONS,
  ownedDirectory,
  PREDECESSOR_COLLECTOR,
  RETIRING_EXCLUSIONS,
  readJsonFile,
  writeTree,
} from "./support/coverageFixture.ts";

function resolve(files: Record<string, string>, patch: CoverageDocument = {}, prepare?: (root: string) => void) {
  const root = ownedDirectory("superman-coverage-scope-");
  writeTree(root, files);
  prepare?.(root);
  return resolveCoverageScope(root, parseCollectorPolicy(coverageDocument(patch)), Object.keys(files));
}

const PRODUCT = { "src/a.ts": "export const a = 1;\n" };

describe("parseCollectorPolicy", () => {
  test("keeps the declared floors, patterns, tests and concurrency", () => {
    expect(parseCollectorPolicy(coverageDocument({ deno: denoScope() }))).toEqual({
      version: 1,
      target: 100,
      minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
      inventories: { node: [".superman/ci/**/*.ts"], product: ["src/**/*.ts"], deno: ["lib/**/*.ts"] },
      exclude: LASTING_EXCLUSIONS,
      deno: { root: "lib", members: ["lib/member.ts"] },
      tests: [".superman/ci/*.test.ts"],
      testConcurrency: 2,
    });
  });

  test("runs one test file at a time and selects no node tests when the policy declares neither", () => {
    const { testConcurrency: _concurrency, tests: _tests, ...rest } = coverageDocument();
    expect(parseCollectorPolicy(rest)).toMatchObject({ testConcurrency: 1, tests: [] });
  });

  test.each([
    ["the reviewed exclusions", LASTING_EXCLUSIONS],
    ["the reviewed exclusions in another order", [...LASTING_EXCLUSIONS].reverse()],
    ["the reviewed exclusions with the retired files", [...LASTING_EXCLUSIONS, ...RETIRING_EXCLUSIONS]],
    ["the retired files before the reviewed exclusions", [...RETIRING_EXCLUSIONS, ...LASTING_EXCLUSIONS]],
  ])("accepts %s", (_label, exclude) => {
    expect(parseCollectorPolicy(coverageDocument({ exclude })).exclude).toEqual(exclude);
  });

  test.each([
    ["an unreviewed exclusion", [...LASTING_EXCLUSIONS, "src/hidden.ts"]],
    ["a repeated exclusion", [...LASTING_EXCLUSIONS, "test/**"]],
    ["a missing lasting exclusion", LASTING_EXCLUSIONS.slice(1)],
    ["only a part of the retired files", [...LASTING_EXCLUSIONS, ...RETIRING_EXCLUSIONS.slice(1)]],
    ["no exclusions", []],
  ])("refuses %s", (_label, exclude) => {
    expect(() => parseCollectorPolicy(coverageDocument({ exclude }))).toThrow(
      "Coverage exclusions require reviewed test-only modeling",
    );
  });

  test.each([
    ["a floor below 90", { minimum: { lines: 90, statements: 90, branches: 89, functions: 90 } }, "minimum.branches"],
    ["another target", { target: 99 }, "target must be 100"],
    ["another version", { version: 2 }, "version must be 1"],
    ["a product inventory that is not a list", { product: "src/**/*.ts" }, "product must be a non-empty array"],
    ["a node inventory with a non-string", { node: [1] }, "node must be a non-empty array"],
    ["an explicit null deno inventory", { deno: null }, "deno must be a JSON object"],
    ["a deno inventory without members", { deno: denoScope({ members: [] }) }, "deno.members"],
    ["an inventory it cannot measure", { rules: ["rules/*.ts"] }, "Coverage policy has unsupported keys: rules"],
    [
      "a deno inventory that names an unreviewed collector",
      { deno: denoScope({ collector: "tools/collect.ts" }) },
      'Coverage deno collector is not a reviewed collector: "tools/collect.ts"',
    ],
    [
      "a deno inventory without a collector",
      { deno: denoScope({ collector: undefined }) },
      "Coverage deno collector is not a reviewed collector: undefined",
    ],
    [
      "a deno inventory that names its reviewed collector in a list",
      { deno: denoScope({ collector: [PREDECESSOR_COLLECTOR] }) },
      `Coverage deno collector is not a reviewed collector: ["${PREDECESSOR_COLLECTOR}"]`,
    ],
  ])("refuses %s", (_label, patch, message) => {
    expect(() => parseCollectorPolicy(coverageDocument(patch))).toThrow(message);
  });

  test.each(["version", "target", "minimum"])("refuses a policy that does not declare its %s", (key) => {
    const { [key]: _omitted, ...rest } = coverageDocument();
    expect(() => parseCollectorPolicy(rest)).toThrow(`Coverage policy does not declare: ${key}`);
  });

  test.each([["all"], [5], [null], [[""]], [[".superman/ci/*.test.ts", 7]]])(
    "refuses %j as the list of tests",
    (tests) => {
      expect(() => parseCollectorPolicy(coverageDocument({ tests }))).toThrow(
        "Coverage policy tests must be an array of non-empty strings",
      );
    },
  );

  test.each(["many", -3, 0, 1.5, null])("refuses %j as the number of concurrent test files", (testConcurrency) => {
    expect(() => parseCollectorPolicy(coverageDocument({ testConcurrency }))).toThrow(
      "Coverage policy testConcurrency must be a positive integer",
    );
  });

  test("accepts an empty list of tests and a single concurrent test file", () => {
    const policy = parseCollectorPolicy(coverageDocument({ tests: [], testConcurrency: 1 }));
    expect(policy).toMatchObject({ tests: [], testConcurrency: 1 });
  });

  test("accepts this repository's own policy, with its deno inventory exactly while it declares one", () => {
    const repository = resolvePath(import.meta.dirname, "..");
    const live = readJsonFile(join(repository, ".superman/ci/coverage.json"));
    const { inventories, exclude, tests } = parseCollectorPolicy(live);
    expect(Object.keys(inventories)).toEqual(["node", "product", ...("deno" in live ? ["deno"] : [])]);
    expect(exclude).toEqual(live.exclude);
    expect(tests).toEqual([".superman/ci/*.test.ts"]);
    expect(live.candidate).toBeUndefined();
    expect(existsSync(join(repository, ".superman/ci/node-hosted-candidate-measurement-host.ts"))).toBe(false);
  });

  test.each([PREDECESSOR_COLLECTOR, "src/gates/coverage/collector.ts"])("accepts %s as the deno collector", (name) => {
    expect(parseCollectorPolicy(coverageDocument({ deno: denoScope({ collector: name }) })).deno).toEqual({
      root: "lib",
      members: ["lib/member.ts"],
    });
  });
});

describe("resolveCoverageScope", () => {
  test("assigns every source file to its inventory and lists the excluded files", () => {
    const scope = resolve(
      {
        "src/a.ts": "export const a = 1;\n",
        "src/a.test.ts": "export {};\n",
        ".superman/ci/tool.ts": "export {};\n",
        ".superman/ci/tool.test.ts": "export {};\n",
        "lib/member.ts": "export {};\n",
        "vitest.config.ts": "export default {};\n",
        "README.md": "# Notes\n",
      },
      { deno: denoScope() },
    );
    expect(scope).toEqual({
      inventories: { node: [".superman/ci/tool.ts"], product: ["src/a.ts"], deno: ["lib/member.ts"] },
      excluded: ["src/a.test.ts", ".superman/ci/tool.test.ts", "vitest.config.ts"],
    });
  });

  test("excludes the retired files only when the policy lists them", () => {
    const files = { ...PRODUCT, ...Object.fromEntries(RETIRING_EXCLUSIONS.map((file) => [file, "export {};\n"])) };
    const exclude = [...LASTING_EXCLUSIONS, ...RETIRING_EXCLUSIONS];
    expect(resolve(files, { node: ["tools/*.ts"], exclude }).excluded).toEqual(RETIRING_EXCLUSIONS);
    expect(() => resolve(files, { node: ["tools/*.ts"] })).toThrow(
      `Coverage scope does not model source file: ${RETIRING_EXCLUSIONS[0]}`,
    );
  });

  test("gives a file that two inventories match to the first one, as the receipt reader does", () => {
    expect(resolve({ "src/a.ts": "export {};\n" }, { node: ["src/a.ts"] }).inventories).toEqual({
      node: ["src/a.ts"],
      product: [],
    });
  });

  test.each(["tools/a.ts", "tools/a.mts", "tools/a.cts", "tools/a.tsx", "a.js", "a.mjs", "a.cjs", "a.jsx"])(
    "refuses the unmodeled source file %s",
    (file) => {
      expect(() => resolve({ ...PRODUCT, [file]: "export {};\n" })).toThrow(
        `Coverage scope does not model source file: ${file}`,
      );
    },
  );

  test("refuses a nested file that only shares the name of a root exclusion", () => {
    expect(() => resolve({ ...PRODUCT, "tools/vitest.config.ts": "export {};\n" })).toThrow(
      "Coverage scope does not model source file: tools/vitest.config.ts",
    );
  });

  test.each([
    "notes.ts.md",
    "data/a.xts",
    "data/a.tsz",
    "data/a_ts.txt",
    ".gitignore",
    ".npmrc",
    "CODEOWNERS",
    "NOTICE",
    "docs/x.json",
  ])("accepts the data file %s", (file) => {
    expect(resolve({ ...PRODUCT, [file]: "text\n" }).inventories.product).toEqual(["src/a.ts"]);
  });

  test.each([
    ["an extensionless file", "bin/tool", "text\n", undefined],
    ["a nested file that shares the name of a reviewed root file", "docs/LICENSE", "text\n", undefined],
    ["a file with an interpreter line", "bin/tool.txt", "#!/usr/bin/env node\n", undefined],
    ["a file with one execute bit", "bin/tool.txt", "text\n", 0o610],
  ])("refuses %s as runtime code", (_label, file, content, mode) => {
    expect(() =>
      resolve({ ...PRODUCT, [file]: content }, {}, (root) => {
        if (mode !== undefined) chmodSync(join(root, file), mode);
      }),
    ).toThrow(`Coverage scope does not model repository runtime code: ${file}`);
  });

  test("accepts the generated hook only with its exact generated bytes", () => {
    const hook = ".superman/hooks/pre-commit";
    expect(resolve({ ...PRODUCT, [hook]: hookTemplate() }).inventories.product).toEqual(["src/a.ts"]);
    expect(() => resolve({ ...PRODUCT, [hook]: `${hookTemplate()}// edited\n` })).toThrow(
      `Coverage scope does not model repository runtime code: ${hook}`,
    );
    expect(() => resolve({ ...PRODUCT, "tools/pre-commit": hookTemplate() })).toThrow(
      "Coverage scope does not model repository runtime code: tools/pre-commit",
    );
  });

  test("ignores a tracked link that no inventory models", () => {
    const root = ownedDirectory("superman-coverage-scope-");
    writeTree(root, { ...PRODUCT, "docs/target.txt": "#! not a program\n" });
    symlinkSync("target.txt", join(root, "docs/link"));
    const scope = resolveCoverageScope(root, parseCollectorPolicy(coverageDocument()), ["src/a.ts", "docs/link"]);
    expect(scope.inventories.product).toEqual(["src/a.ts"]);
  });

  test("reads no spawn text through an excluded link", () => {
    const root = ownedDirectory("superman-coverage-scope-");
    writeTree(root, { ...PRODUCT, "test/a.test.ts": "export {};\n" });
    symlinkSync("absent.ts", join(root, "test/link.ts"));
    const files = ["src/a.ts", "test/a.test.ts", "test/link.ts"];
    const scope = resolveCoverageScope(root, parseCollectorPolicy(coverageDocument()), files);
    expect(scope.excluded).toEqual(["test/a.test.ts", "test/link.ts"]);
  });

  test("refuses an inventoried link", () => {
    const root = ownedDirectory("superman-coverage-scope-");
    writeTree(root, PRODUCT);
    symlinkSync("a.ts", join(root, "src/link.ts"));
    expect(() =>
      resolveCoverageScope(root, parseCollectorPolicy(coverageDocument()), ["src/a.ts", "src/link.ts"]),
    ).toThrow("Coverage source must be a regular file: src/link.ts");
  });

  test.each([
    [
      "a suppression",
      `/* ${"c8"} ignore next */\nexport const a = 1;\n`,
      "inline coverage suppression is forbidden: src/a.ts",
    ],
    ["a source map directive", `export const a = 1;\n//${"#"} sourceMappingURL=a.map\n`, "sourceMappingURL directive"],
    [
      "text the import scan cannot read to its end",
      "export const a = `open;\n",
      "Coverage cannot read the imports of src/a.ts",
    ],
  ])("refuses an inventoried file with %s", (_label, content, message) => {
    expect(() => resolve({ "src/a.ts": content })).toThrow(message);
  });

  test.each([
    ["a static import", `import { h } from "../test/hidden.ts";\nexport const a = h;\n`, "test/hidden.ts"],
    ["a re-export", `export { h } from "../test/hidden.ts";\n`, "test/hidden.ts"],
    ["a dynamic import", `export const a = () => import("../test/hidden.ts");\n`, "test/hidden.ts"],
    ["an import without an extension", `import "../test/hidden";\n`, "test/hidden.ts"],
    ["an import of a sibling", `import "./sibling.test.ts";\n`, "src/sibling.test.ts"],
  ])("refuses an excluded module that runtime code reaches through %s", (_label, content, reached) => {
    expect(() =>
      resolve({
        "src/a.ts": content,
        "test/hidden.ts": "export const h = 1;\n",
        "src/sibling.test.ts": "export {};\n",
      }),
    ).toThrow(`Coverage scope does not model runtime-reachable excluded module: ${reached}`);
  });

  test.each([
    ["a type-only import of an excluded module", `import type { H } from "../test/hidden.ts";\nexport type A = H;\n`],
    ["an import of an inventoried module", `import "./b.ts";\n`],
    ["an import of a package that shares the name of an excluded file", `import "test/hidden.ts";\n`],
    ["an import of a file that is not tracked", `import "../test/absent.ts";\n`],
    ["an import whose target is computed", `export const load = (name: string) => import(name);\n`],
  ])("accepts %s", (_label, content) => {
    const files = { "src/a.ts": content, "src/b.ts": "export {};\n", "test/hidden.ts": "export type H = 1;\n" };
    expect(resolve(files).inventories.product).toEqual(["src/a.ts", "src/b.ts"]);
  });

  test.each([
    `execFileSync("node", ["test/child.test.ts"])`,
    `spawnSync("node", ["./test/child.test.ts"])`,
    `execFile ("node", ["src/../test/child.test.ts"])`,
    `spawn(node, [${"`x`"}, \x27test/child.test.ts\x27])`,
  ])("refuses an excluded test that a tracked source starts through %s", (call) => {
    expect(() => resolve({ "src/a.ts": `${call};\n`, "test/child.test.ts": "export {};\n" })).toThrow(
      "Coverage scope does not model runtime-reachable excluded module: test/child.test.ts",
    );
    expect(() => resolve({ ...PRODUCT, "test/runner.ts": `${call};\n`, "test/child.test.ts": "export {};\n" })).toThrow(
      "Coverage scope does not model runtime-reachable excluded module: test/child.test.ts",
    );
  });

  test.each([
    ["a call that only ends in a spawn name", `respawn("node", ["test/child.test.ts"]);\n`],
    ["a test name in the next statement", `spawn("node"); use("test/child.test.ts");\n`],
    ["a test name on the next line", `spawn("node",\n"test/child.test.ts");\n`],
    ["a test that is not tracked", `spawn("node", ["test/absent.test.ts"]);\n`],
    ["an unquoted test name", `spawn(test/child.test.ts);\n`],
  ])("accepts %s", (_label, content) => {
    expect(resolve({ "src/a.ts": content, "test/child.test.ts": "export {};\n" }).inventories.product).toEqual([
      "src/a.ts",
    ]);
  });

  test("ignores a spawn text in a tracked file that is not a source file", () => {
    const files = {
      ...PRODUCT,
      "notes.md": `spawn("node", ["test/child.test.ts"])\n`,
      "test/child.test.ts": "export {};\n",
    };
    expect(resolve(files).inventories.product).toEqual(["src/a.ts"]);
  });

  test.each([
    ["is not tracked", ["lib/member.ts", "lib/absent.ts"], "lib/absent.ts"],
    ["lies outside the declared patterns", ["lib/member.ts", "src/a.ts"], "src/a.ts"],
  ])("refuses a declared deno member that %s", (_label, members, member) => {
    expect(() => resolve({ ...PRODUCT, "lib/member.ts": "export {};\n" }, { deno: denoScope({ members }) })).toThrow(
      `Coverage deno inventory does not resolve its declared member: ${member}`,
    );
  });

  test("refuses a declared deno member that is a link", () => {
    const root = ownedDirectory("superman-coverage-scope-");
    writeTree(root, { "lib/member.ts": "export {};\n", "docs/real.txt": "export const x = 1;\n" });
    symlinkSync("../docs/real.txt", join(root, "lib/alias.ts"));
    const policy = coverageDocument({ deno: denoScope({ members: ["lib/member.ts", "lib/alias.ts"] }) });
    const files = ["docs/real.txt", "lib/alias.ts", "lib/member.ts"];
    expect(() => resolveCoverageScope(root, parseCollectorPolicy(policy), files)).toThrow(
      "Coverage source must be a regular file: lib/alias.ts",
    );
  });

  test("refuses an undeclared source below the deno root that another inventory claims", () => {
    const files = { "lib/member.ts": "export {};\n", "lib/extra.ts": "export {};\n" };
    expect(() => resolve(files, { node: ["lib/extra.ts"], deno: denoScope() })).toThrow(
      "Coverage deno inventory does not declare the source file: lib/extra.ts",
    );
  });

  test("accepts a source of another inventory beside the deno root", () => {
    const files = { "lib/member.ts": "export {};\n", "library/extra.ts": "export {};\n" };
    expect(resolve(files, { node: ["library/*.ts"], deno: denoScope() }).inventories).toEqual({
      node: ["library/extra.ts"],
      product: [],
      deno: ["lib/member.ts"],
    });
  });

  test("refuses a file that matches the deno patterns but is not a declared member", () => {
    expect(() =>
      resolve({ "lib/member.ts": "export {};\n", "lib/extra.ts": "export {};\n" }, { deno: denoScope() }),
    ).toThrow("Coverage deno inventory does not declare the source file: lib/extra.ts");
  });
});

describe("coverageShortfalls", () => {
  const full = { total: 10, covered: 10, skipped: 0, pct: 100 };
  const totals = { lines: full, statements: full, branches: full, functions: full };
  const minimum = { lines: 90, statements: 90, branches: 90, functions: 90 };

  test("accepts a metric that is exactly at its floor", () => {
    const branches = { total: 10, covered: 9, skipped: 0, pct: 90 };
    expect(coverageShortfalls({ minimum }, [{ name: "node", total: { ...totals, branches } }])).toEqual([]);
  });

  test("accepts an inventory without anything to cover", () => {
    const none = { total: 0, covered: 0, skipped: 0, pct: 100 };
    expect(coverageShortfalls({ minimum }, [{ name: "node", total: { ...totals, branches: none } }])).toEqual([]);
  });

  test.each([
    ["missing", undefined],
    ["fractional", { total: 10, covered: 0.5, skipped: 0, pct: 5 }],
  ])("leaves %s counts to the report check", (_label, branches) => {
    const total = { ...totals, branches } as typeof totals;
    expect(coverageShortfalls({ minimum }, [{ name: "node", total }])).toEqual([]);
  });

  test.each(["lines", "statements", "branches", "functions"])(
    "names the inventory whose %s are below the floor",
    (metric) => {
      const low = { total: 1000, covered: 899, skipped: 0, pct: 89.9 };
      expect(
        coverageShortfalls({ minimum }, [
          { name: "node", total: totals },
          { name: "product", total: { ...totals, [metric]: low } },
        ]),
      ).toEqual([`${metric} 89.9% (product)`]);
    },
  );

  test("measures each inventory and metric against its own floor", () => {
    const nineOfTen = { total: 10, covered: 9, skipped: 0, pct: 90 };
    expect(
      coverageShortfalls({ minimum: { ...minimum, functions: 95 } }, [
        { name: "deno", total: { ...totals, lines: nineOfTen, functions: nineOfTen } },
        { name: "node", total: { ...totals, functions: nineOfTen } },
      ]),
    ).toEqual(["functions 90% (deno)", "functions 90% (node)"]);
  });
});
