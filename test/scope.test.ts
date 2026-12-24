import { describe, expect, test } from "vitest";

import type { SupermanConfig } from "../src/config.ts";
import { computeScope, duplicationPaths, lintPaths, testCommands } from "../src/gates/scope.ts";
import type { StagedEntry } from "../src/git.ts";

function config(
  overrides: Partial<SupermanConfig["paths"]> & Partial<SupermanConfig["gates"]> & { branch?: string } = {},
): SupermanConfig {
  const { branch, ...rest } = overrides;
  const gates = rest as Partial<SupermanConfig["gates"]>;
  const paths = rest as Partial<SupermanConfig["paths"]>;
  return {
    forge: { kind: "github", repo: "r3dlex/superman", baseBranch: "main", requiredChecks: [] },
    identity: { approvers: ["a"], agent: { mode: "machine-user", login: "bot" } },
    paths: {
      whyAdrs: "docs/adr",
      glossary: "GLOSSARY.md",
      rules: ".archgate/adrs",
      tests: ["test/**/*.test.ts"],
      testSupport: ["test/**"],
      protected: [],
      protectedFields: [],
      ...paths,
    },
    branches: branch ? { ticket: "ticket/{slug}-{nn}", spec: "spec/{slug}" } : undefined,
    gates: {
      typecheck: [],
      lint: [],
      test: [],
      ...gates,
    },
  } as SupermanConfig;
}

function entry(status: StagedEntry["status"], path: string): StagedEntry {
  return { status, path };
}

describe("computeScope", () => {
  test("splits changed and deleted entries", () => {
    const scope = computeScope(
      [entry("M", "src/a.ts"), entry("A", "src/b.ts"), entry("D", "src/c.ts")],
      config(),
      "main",
    );
    expect(scope.changed.map((e: { path: string }) => e.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(scope.deleted.map((e: { path: string }) => e.path)).toEqual(["src/c.ts"]);
  });

  test("classifies source, test and protected files", () => {
    const cfg = config({
      tests: ["**/*.test.ts"],
      testSupport: ["test/**"],
      protected: ["superman.config.json"],
    });
    const scope = computeScope(
      [
        entry("M", "src/a.ts"),
        entry("M", "src/a.test.ts"),
        entry("M", "test/helper.ts"),
        entry("M", "superman.config.json"),
      ],
      cfg,
      "main",
    );
    expect(scope.sourceFiles).toEqual(["src/a.ts"]);
    expect(scope.testFiles).toEqual(["src/a.test.ts"]);
    expect(scope.protectedPaths).toEqual(["superman.config.json"]);
  });

  test("a config that protects no path still protects the effective config, the lock, the hook adapter and its wrapper", () => {
    const scope = computeScope(
      [
        entry("M", "superman.config.json"),
        entry("M", "superman.lock.json"),
        entry("M", "lefthook.yml"),
        entry("M", ".superman/hooks/pre-commit"),
      ],
      config(),
      "main",
    );
    expect(scope.protectedPaths).toEqual([
      "superman.config.json",
      "superman.lock.json",
      "lefthook.yml",
      ".superman/hooks/pre-commit",
    ]);
  });

  test("a test-support path is not a source file", () => {
    const cfg = config({ tests: ["**/*.test.ts"], testSupport: ["test/**"] });
    const scope = computeScope([entry("M", "test/fixture.ts")], cfg, "main");
    expect(scope.sourceFiles).toEqual([]);
  });

  test.each([
    "a.ts",
    "a.mts",
    "a.cts",
    "a.js",
    "a.mjs",
    "a.cjs",
    "a.tsx",
    "a.vue",
    "a.ex",
    "a.exs",
    "a.rs",
    "a.cs",
    "a.py",
    "a.hs",
    "a.go",
  ])("%s is a recognized source extension", (path) => {
    const scope = computeScope([entry("M", path)], config(), "main");
    expect(scope.sourceFiles, path).toEqual([path]);
  });

  test("a non-source suffix is not a source file", () => {
    const scope = computeScope([entry("M", "src/a.ts.backup"), entry("M", "README.md")], config(), "main");
    expect(scope.sourceFiles).toEqual([]);
  });

  test("ticketBranch reflects the branch template", () => {
    expect(computeScope([], config(), "ticket/demo-01").ticketBranch).toBe(true);
    expect(computeScope([], config(), "spec/demo").ticketBranch).toBe(false);
  });

  test("computeScope extraProtected matches exact normalized repo-relative paths rather than basenames or globs", () => {
    const scope = computeScope(
      [
        entry("M", "base.json"),
        entry("M", "BASE.JSON"),
        entry("M", "src/nested/base.json"),
        entry("M", "src/a.ts"),
        entry("M", "abase.json"),
      ],
      config(),
      "ticket/demo-01",
      ["base.json", "src/*.ts", "a./base.json"],
    );
    expect(scope.protectedPaths).toEqual(["base.json", "BASE.JSON"]);
  });

  test("computeScope extraProtected folds ß with ẞ without colliding ß with ss", () => {
    expect(computeScope([entry("M", "\u1E9E.json")], config(), "ticket/demo-01", ["ß.json"]).protectedPaths).toEqual([
      "\u1E9E.json",
    ]);
    expect(computeScope([entry("M", "ß.json")], config(), "ticket/demo-01", ["ss.json"]).protectedPaths).toEqual([]);
  });
});

describe("testCommands", () => {
  const base = config();

  test("an empty test command is recorded as n/a (empty list)", () => {
    const scope = computeScope([entry("M", "src/a.ts")], base, "main");
    expect(testCommands(scope, base)).toEqual([]);
  });

  test("a source change with an empty test command skips tests even when testRelated is set", () => {
    const cfg = config({ test: [], testRelated: ["node", "vitest", "related"] });
    const scope = computeScope([entry("M", "src/a.ts")], cfg, "main");
    expect(testCommands(scope, cfg)).toEqual([]);
  });

  test("a deletion falls back to the complete test command", () => {
    const cfg = config({ test: ["node", "vitest"] });
    const scope = computeScope([entry("D", "src/a.ts")], cfg, "main");
    expect(testCommands(scope, cfg)).toEqual([["node", "vitest"]]);
  });

  test("test files use the explicit test command and sources use testRelated", () => {
    const cfg = config({
      tests: ["**/*.test.ts"],
      test: ["node", "vitest"],
      testRelated: ["node", "vitest", "related"],
    });
    const scope = computeScope([entry("M", "src/a.ts"), entry("M", "src/a.test.ts")], cfg, "main");
    expect(testCommands(scope, cfg)).toEqual([
      ["node", "vitest", "src/a.test.ts"],
      ["node", "vitest", "related", "src/a.ts"],
    ]);
  });

  test("when testRelated is absent, staged sources fall back to gates.test", () => {
    const cfg = config({
      tests: ["**/*.test.ts"],
      test: ["mix", "test"],
    });
    const sourceOnly = computeScope([entry("M", "lib/a.ex")], cfg, "main");
    expect(testCommands(sourceOnly, cfg)).toEqual([["mix", "test"]]);
    const both = computeScope([entry("M", "lib/a.ex"), entry("M", "test/a.test.ts")], cfg, "main");
    expect(testCommands(both, cfg)).toEqual([["mix", "test"]]);
  });
});

describe("lintPaths and duplicationPaths", () => {
  test("lintPaths lists changed paths, duplicationPaths lists source files", () => {
    const scope = computeScope([entry("M", "src/a.ts"), entry("D", "src/b.ts")], config(), "main");
    expect(lintPaths(scope)).toEqual(["src/a.ts"]);
    expect(duplicationPaths(scope)).toEqual(["src/a.ts"]);
  });
});
