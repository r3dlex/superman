import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { computeAffectedForRepo, evaluateChangeModel } from "../src/affected/model.ts";
import type { AffectedReceiptBlock, ChangedFile } from "../src/affected/types.ts";
import { run } from "../src/cli.ts";
import { loadConfig, type SupermanConfig } from "../src/config.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { nodeHost } from "./support/execHost.ts";

const dirs: string[] = [];

type VitestWorkerState = {
  config?: {
    coverage?: {
      enabled?: boolean;
    };
  };
};

const SNAPSHOT_SKIP_ANY_DEPTH_DIRS = new Set([".git", "node_modules", ".stryker-tmp", ".pnpm-store"]);
const SNAPSHOT_SKIP_ROOT_DIRS = new Set([
  ".superman-ci",
  "coverage",
  "dist",
  ".codegraph",
  ".codegraph-wsl",
  ".superman/tmp",
]);
const STRYKER_TRANSIENT_ROOT_FILE = /^stryker-setup-[^/]+\.js$/u;

function isCoverageInstrumented(): boolean {
  if (process.env.NODE_V8_COVERAGE || "__coverage__" in globalThis) return true;
  const worker = (globalThis as { __vitest_worker__?: VitestWorkerState }).__vitest_worker__;
  return worker?.config?.coverage?.enabled === true;
}

function joinRelPath(relDir: string, name: string): string {
  return relDir ? `${relDir}/${name}` : name;
}

function shouldSkipSnapshotDir(name: string, relPath: string): boolean {
  return SNAPSHOT_SKIP_ANY_DEPTH_DIRS.has(name) || SNAPSHOT_SKIP_ROOT_DIRS.has(relPath);
}

function shouldSkipSnapshotFile(relPath: string): boolean {
  return relPath === "stryker.log" || STRYKER_TRANSIENT_ROOT_FILE.test(relPath);
}

function walkDirectory(root: string, relDir: string, collected: string[]): void {
  const absDir = relDir ? join(root, relDir) : root;
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const relPath = joinRelPath(relDir, entry.name);
    if (entry.isDirectory()) {
      if (!shouldSkipSnapshotDir(entry.name, relPath)) walkDirectory(root, relPath, collected);
    } else if (entry.isFile() && !shouldSkipSnapshotFile(relPath)) {
      collected.push(relPath);
    }
  }
}

function walkRepositoryFiles(root: string): string[] {
  const collected: string[] = [];
  walkDirectory(root, "", collected);
  return collected.sort();
}

function listRepositoryFiles(repoRoot: string): string[] {
  if (existsSync(join(repoRoot, ".git"))) {
    return gitIn(repoRoot, "ls-files").split("\n").filter(Boolean);
  }
  return walkRepositoryFiles(repoRoot);
}

/**
 * Asserts AC 6's `< 1 s` provider budget, measured as CPU time on reference hardware. Shared CI runners are slower (a
 * measured 2.5x), so CI gets a ceiling that still catches an order-of-magnitude regression while the product target
 * stays enforced on developer machines. Under Stryker the provider itself is instrumented, so the measured CPU time is
 * mutant-switch overhead rather than provider cost and the budget says nothing.
 */
function expectWithinProviderBudget(cpuMs: number): void {
  if ("__stryker__" in globalThis) return;
  const ceilingMs = process.env.CI || isCoverageInstrumented() ? 6000 : 1000;
  expect(cpuMs).toBeLessThan(ceilingMs);
}

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeRepoFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

type FixtureOptions = {
  affected?: Record<string, unknown>;
  pathsTests?: string[];
  gates?: Record<string, unknown>;
  files: Record<string, string>;
};

function buildFixtureConfig(options: Omit<FixtureOptions, "files">): SupermanConfig {
  const baseConfig = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  const paths = baseConfig.paths as Record<string, unknown>;
  if (options.pathsTests) paths.tests = options.pathsTests;
  const gates = baseConfig.gates as Record<string, unknown>;
  gates.comments = { enabled: false };
  if (options.gates) Object.assign(gates, options.gates);
  baseConfig.affected = {
    enabled: true,
    providers: ["ts"],
    typecheck: { mode: "verified-projects" },
    global: [],
    links: [],
    globs: [],
    ignore: ["docs/**", ".scratch/**"],
    forceFull: [],
    missWindowPrs: 50,
    missResetAt: null,
    safetyLedgerMaxAgeHours: 48,
    cache: {
      local: true,
      actions: true,
      resetAt: null,
      remote: { url: null, bucketPrefix: "superman", publicKey: null },
    },
    deploy: {},
    ...options.affected,
  };
  return baseConfig as unknown as SupermanConfig;
}

function createTsFixtureRepo(options: FixtureOptions): { cwd: string; baseSha: string } {
  const cwd = mkdtempSync(join(tmpdir(), "superman-ts-provider-"));
  dirs.push(cwd);
  gitIn(cwd, "init", "-b", "main");
  const baseConfig = buildFixtureConfig(options);
  writeRepoFile(cwd, "superman.config.json", `${JSON.stringify(baseConfig, null, 2)}\n`);
  for (const [rel, content] of Object.entries(options.files)) writeRepoFile(cwd, rel, content);
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "initial");
  const baseSha = gitIn(cwd, "rev-parse", "HEAD");
  gitIn(cwd, "checkout", "-b", "ticket/ts-14");
  return { cwd, baseSha };
}

async function evaluateTsFixture(
  options: FixtureOptions & {
    changed: ChangedFile[];
    candidateOverrides?: Record<string, string | undefined>;
  },
): Promise<AffectedReceiptBlock> {
  const config = buildFixtureConfig(options);
  const configText = `${JSON.stringify(config, null, 2)}\n`;
  const baseFiles: Record<string, string> = { "superman.config.json": configText, ...options.files };
  const candidateFiles: Record<string, string> = { ...baseFiles };
  for (const [rel, content] of Object.entries(options.candidateOverrides ?? {})) {
    if (content === undefined) delete candidateFiles[rel];
    else candidateFiles[rel] = content;
  }
  const baseList = Object.keys(baseFiles).sort();
  const candList = Object.keys(candidateFiles).sort();
  const baseSha = "1".repeat(40);
  const headSha = "2".repeat(40);
  return evaluateChangeModel({
    root: "/fixture",
    config,
    criticalCases: [],
    diff: {
      base: baseSha,
      head: headSha,
      testedMergeSha: headSha,
      evaluatedSha: headSha,
      branch: "ticket/ts-14",
      baseBranchPush: false,
      staged: false,
      changedFiles: options.changed,
      baseFiles: baseList,
      candidateFiles: candList,
      evaluatedFiles: candList,
      snapshotHash: `sha256-${"a".repeat(64)}`,
      readContent: async (p: string) => candidateFiles[p],
      readBlob: async (rev: string, p: string) => (rev === baseSha ? baseFiles[p] : candidateFiles[p]),
    },
  });
}

async function affectedJson(cwd: string, baseSha: string): Promise<AffectedReceiptBlock> {
  const res = await run(["affected", "--base", baseSha, "--json"], {
    cwd,
    host: nodeHost(),
    env: cleanAffectedEnv(),
  });
  expect(res.code, res.stderr).toBe(0);
  return JSON.parse(res.stdout) as AffectedReceiptBlock;
}

describe("Ticket 14 AC 1: reverse import closure and explicit gates.test argv", () => {
  test("a.ts <- b.ts <- b.test.ts and c.ts <- c.test.ts selects only b.test.ts with reason a.ts -> b.ts -> b.test.ts", async () => {
    const { cwd, baseSha } = createTsFixtureRepo({
      pathsTests: ["**/*.test.ts"],
      files: {
        "package.json": JSON.stringify({ name: "fixture-ac1", type: "module", devDependencies: { vitest: "5.0.5" } }),
        "a.ts": "export const value = 1;\n",
        "b.ts": 'import { value } from "./a.ts";\nexport const doubled = () => value * 2;\n',
        "b.test.ts":
          'import { expect, test } from "vitest";\nimport { doubled } from "./b.ts";\ntest("b", () => expect(doubled()).toBe(2));\n',
        "c.ts": "export const other = 42;\n",
        "c.test.ts":
          'import { expect, test } from "vitest";\nimport { other } from "./c.ts";\ntest("c", () => expect(other).toBe(42));\n',
      },
    });
    writeRepoFile(cwd, "a.ts", "export const value = 2;\n");
    gitIn(cwd, "add", "a.ts");
    gitIn(cwd, "commit", "-m", "change a.ts");

    const model = await affectedJson(cwd, baseSha);
    expect(model.mode).toBe("affected");
    expect(model.forceFull).toBeNull();
    expect(model.providers.find((p: { id: string }) => p.id === "ts")).toMatchObject({
      id: "ts",
      precision: "file",
      confidence: "exact",
      status: "ok",
    });
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["ts:b.test.ts"]);
    expect(model.targets[0]?.reasons).toContain("a.ts → b.ts → b.test.ts");
    expect(model.targets[0]?.commands.test).toEqual(["pnpm", "exec", "vitest", "run", "b.test.ts"]);
    expect(model.targets[0]?.commands.test?.includes("related")).toBe(false);
    // Test import graph alone never scopes a typecheck
    expect(model.typecheckFallback).not.toBeNull();
    expect(model.typecheckFallback?.command).toEqual(["pnpm", "exec", "tsrs", "--noEmit"]);
  });

  test("staged changes work identically through superman affected --staged --json", async () => {
    const { cwd } = createTsFixtureRepo({
      pathsTests: ["**/*.test.ts"],
      files: {
        "package.json": JSON.stringify({ name: "fixture-staged", type: "module" }),
        "a.ts": "export const a = 1;\n",
        "b.ts": 'export * from "./a.ts";\n',
        "b.test.ts": 'import "./b.ts";\n',
        "c.ts": "export const c = 1;\n",
        "c.test.ts": 'import "./c.ts";\n',
      },
    });
    writeRepoFile(cwd, "a.ts", "export const a = 99;\n");
    gitIn(cwd, "add", "a.ts");

    const res = await run(["affected", "--staged", "--json"], {
      cwd,
      host: nodeHost(),
      env: cleanAffectedEnv(),
    });
    expect(res.code, res.stderr).toBe(0);
    const model = JSON.parse(res.stdout) as AffectedReceiptBlock;
    expect(model.mode).toBe("affected");
    expect(model.head).toBe("STAGED");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["ts:b.test.ts"]);
    expect(model.targets[0]?.reasons).toContain("a.ts → b.ts → b.test.ts");
  });
});

describe("Ticket 14 AC 2: paths alias, extends, exports conditions, workspaces, and .js -> .ts resolution", () => {
  test("resolves tsconfig paths alias (@/x) inherited via extends chain", async () => {
    const model = await evaluateTsFixture({
      pathsTests: ["test/**/*.test.ts"],
      files: {
        "package.json": JSON.stringify({ name: "fixture-paths", type: "module" }),
        "tsconfig.base.json": JSON.stringify({
          compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } },
        }),
        "tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json" }),
        "src/x.ts": "export const x = 1;\n",
        "src/y.ts": "export const y = 2;\n",
        "test/x.test.ts": 'import { x } from "@/x";\nvoid x;\n',
        "test/y.test.ts": 'import { y } from "@/y";\nvoid y;\n',
      },
      candidateOverrides: { "src/x.ts": "export const x = 10;\n" },
      changed: [{ path: "src/x.ts", status: "M" }],
    });
    expect(model.mode).toBe("affected");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/x.test.ts"]);
    expect(model.targets[0]?.reasons).toContain("src/x.ts → test/x.test.ts");
  });

  test("resolves package.json exports subpath with distinct import and require conditions", async () => {
    const files = {
      "package.json": JSON.stringify({
        name: "acme-lib",
        exports: {
          "./feature": {
            import: "./src/feature.esm.ts",
            require: "./src/feature.cjs.ts",
          },
        },
      }),
      "src/feature.esm.ts": "export const mode = 'esm';\n",
      "src/feature.cjs.ts": "export const mode = 'cjs';\n",
      "test/esm.test.ts": 'import { mode } from "acme-lib/feature";\nvoid mode;\n',
      "test/cjs.test.cjs": 'const { mode } = require("acme-lib/feature");\nvoid mode;\n',
    };
    const esmModel = await evaluateTsFixture({
      pathsTests: ["test/**/*.test.ts", "test/**/*.test.cjs"],
      files,
      candidateOverrides: { "src/feature.esm.ts": "export const mode = 'esm-v2';\n" },
      changed: [{ path: "src/feature.esm.ts", status: "M" }],
    });
    expect(esmModel.mode).toBe("affected");
    expect(esmModel.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/esm.test.ts"]);
    expect(esmModel.targets[0]?.reasons).toContain("src/feature.esm.ts → test/esm.test.ts");

    const cjsModel = await evaluateTsFixture({
      pathsTests: ["test/**/*.test.ts", "test/**/*.test.cjs"],
      files,
      candidateOverrides: { "src/feature.cjs.ts": "export const mode = 'cjs-v2';\n" },
      changed: [{ path: "src/feature.cjs.ts", status: "M" }],
    });
    expect(cjsModel.mode).toBe("affected");
    expect(cjsModel.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/cjs.test.cjs"]);
    expect(cjsModel.targets[0]?.reasons).toContain("src/feature.cjs.ts → test/cjs.test.cjs");
  });

  test("resolves workspace package import from pnpm-workspace.yaml", async () => {
    const model = await evaluateTsFixture({
      pathsTests: ["packages/**/test/*.test.ts"],
      files: {
        "package.json": JSON.stringify({ name: "mono-root", private: true }),
        "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
        "packages/core/package.json": JSON.stringify({
          name: "@acme/core",
          exports: { ".": { import: "./src/index.ts" } },
        }),
        "packages/core/src/index.ts": "export const core = 1;\n",
        "packages/app/package.json": JSON.stringify({ name: "@acme/app" }),
        "packages/app/src/app.ts": 'import { core } from "@acme/core";\nexport const run = () => core;\n',
        "packages/app/test/app.test.ts": 'import { run } from "../src/app.ts";\nvoid run;\n',
        "packages/other/package.json": JSON.stringify({ name: "@acme/other" }),
        "packages/other/src/other.ts": "export const other = 1;\n",
        "packages/other/test/other.test.ts": 'import { other } from "../src/other.ts";\nvoid other;\n',
      },
      candidateOverrides: { "packages/core/src/index.ts": "export const core = 2;\n" },
      changed: [{ path: "packages/core/src/index.ts", status: "M" }],
    });
    expect(model.mode).toBe("affected");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["ts:packages/app/test/app.test.ts"]);
    expect(model.targets[0]?.reasons).toContain(
      "packages/core/src/index.ts → packages/app/src/app.ts → packages/app/test/app.test.ts",
    );
  });

  test("resolves TypeScript ESM .js specifier pointing at a .ts file", async () => {
    const model = await evaluateTsFixture({
      pathsTests: ["**/*.test.ts"],
      files: {
        "package.json": JSON.stringify({ name: "fixture-js-to-ts", type: "module" }),
        "src/math.ts": "export const sum = (a: number, b: number) => a + b;\n",
        "src/unrelated.ts": "export const noop = () => {};\n",
        "test/math.test.ts": 'import { sum } from "../src/math.js";\nvoid sum;\n',
        "test/unrelated.test.ts": 'import { noop } from "../src/unrelated.js";\nvoid noop;\n',
      },
      candidateOverrides: { "src/math.ts": "export const sum = (a: number, b: number) => a + b + 1;\n" },
      changed: [{ path: "src/math.ts", status: "M" }],
    });
    expect(model.mode).toBe("affected");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/math.test.ts"]);
    expect(model.targets[0]?.reasons).toContain("src/math.ts → test/math.test.ts");
  });
});

describe("Ticket 14 AC 3: type-only imports create edges", () => {
  test("import type and export type create edges so type changes select dependent tests", async () => {
    const model = await evaluateTsFixture({
      pathsTests: ["test/**/*.test.ts"],
      files: {
        "package.json": JSON.stringify({ name: "fixture-types", type: "module" }),
        "src/types.ts": "export type UserId = string;\n",
        "src/reexport.ts": 'export type { UserId } from "./types.ts";\n',
        "test/typed.test.ts": 'import type { UserId } from "../src/reexport.ts";\nconst id: UserId = "u1";\nvoid id;\n',
        "src/other.ts": "export const ok = true;\n",
        "test/other.test.ts": 'import { ok } from "../src/other.ts";\nvoid ok;\n',
      },
      candidateOverrides: { "src/types.ts": "export type UserId = number;\n" },
      changed: [{ path: "src/types.ts", status: "M" }],
    });
    expect(model.mode).toBe("affected");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/typed.test.ts"]);
    expect(model.targets[0]?.reasons).toContain("src/types.ts → src/reexport.ts → test/typed.test.ts");
  });
});

describe("Ticket 14 AC 4: non-literal dynamic import forces full required-test selection", () => {
  test("non-literal import(name) forces full mode and selects all required tests with explicit reason; literal import retains narrow selection", async () => {
    const dynModel = await evaluateTsFixture({
      pathsTests: ["test/**/*.test.ts"],
      files: {
        "package.json": JSON.stringify({ name: "fixture-dynamic", type: "module" }),
        "src/a.ts": "export const a = 1;\n",
        "src/loader.ts": "export async function load(name: string) { return import(name); }\n",
        "src/c.ts": "export const c = 2;\n",
        "test/a.test.ts": 'import { a } from "../src/a.ts";\nvoid a;\n',
        "test/c.test.ts": 'import { c } from "../src/c.ts";\nvoid c;\n',
      },
      candidateOverrides: { "src/a.ts": "export const a = 9;\n" },
      changed: [{ path: "src/a.ts", status: "M" }],
    });
    expect(dynModel.mode).toBe("full");
    expect(dynModel.forceFull).not.toBeNull();
    expect(dynModel.forceFull?.group).toBe("unknown-ownership");
    expect(dynModel.forceFull?.provider).toBe("ts");
    expect(dynModel.forceFull?.reason).toContain("src/loader.ts");
    expect(dynModel.forceFull?.reason).toMatch(/dynamic import|non-literal/iu);
    expect(dynModel.providers.find((p: { id: string }) => p.id === "ts")?.confidence).toBe("heuristic");
    expect(dynModel.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/a.test.ts", "ts:test/c.test.ts"]);
    expect(
      dynModel.targets.every((t: { reasons: string[] }) => t.reasons.some((r: string) => r.includes("src/loader.ts"))),
    ).toBe(true);

    // Supported static literal import("./a.ts") + strings/comments mentioning import(name) retain narrow selection!
    const litModel = await evaluateTsFixture({
      pathsTests: ["test/**/*.test.ts"],
      files: {
        "package.json": JSON.stringify({ name: "fixture-literal-dyn", type: "module" }),
        "src/a.ts": 'export const a = 1;\nexport const doc = "import(name)"; // import(fake)\n',
        "src/lazy.ts": 'export const loadA = () => import("./a.ts");\n',
        "src/c.ts": "export const c = 2;\n",
        "test/lazy.test.ts": 'import { loadA } from "../src/lazy.ts";\nvoid loadA;\n',
        "test/c.test.ts": 'import { c } from "../src/c.ts";\nvoid c;\n',
      },
      candidateOverrides: { "src/a.ts": 'export const a = 2;\nexport const doc = "import(name)";\n' },
      changed: [{ path: "src/a.ts", status: "M" }],
    });
    expect(litModel.mode).toBe("affected");
    expect(litModel.forceFull).toBeNull();
    expect(litModel.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/lazy.test.ts"]);
    expect(litModel.targets[0]?.reasons).toContain("src/a.ts → src/lazy.ts → test/lazy.test.ts");
  });
});

describe("Ticket 14 AC 5: deleting a.ts selects tests that imported it in the base graph", () => {
  test("deleting a.ts selects b.test.ts via base graph closure and omits unrelated c.test.ts", async () => {
    const { cwd, baseSha } = createTsFixtureRepo({
      pathsTests: ["**/*.test.ts"],
      files: {
        "package.json": JSON.stringify({ name: "fixture-delete", type: "module" }),
        "a.ts": "export const gone = 1;\n",
        "b.ts": 'import { gone } from "./a.ts";\nexport const useGone = () => gone;\n',
        "b.test.ts": 'import { useGone } from "./b.ts";\nvoid useGone;\n',
        "c.ts": "export const keep = 1;\n",
        "c.test.ts": 'import { keep } from "./c.ts";\nvoid keep;\n',
      },
    });
    unlinkSync(join(cwd, "a.ts"));
    gitIn(cwd, "add", "-A");
    gitIn(cwd, "commit", "-m", "delete a.ts");

    const model = await affectedJson(cwd, baseSha);
    expect(model.mode).toBe("affected");
    expect(model.forceFull).toBeNull();
    expect(model.changedFiles).toEqual([{ path: "a.ts", status: "D" }]);
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["ts:b.test.ts"]);
    expect(model.targets[0]?.reasons.some((r: string) => r.includes("a.ts → b.ts → b.test.ts"))).toBe(true);
  });

  test("renaming a.ts selects both base-graph and candidate-graph importing tests", async () => {
    const { cwd, baseSha } = createTsFixtureRepo({
      pathsTests: ["**/*.test.ts"],
      files: {
        "package.json": JSON.stringify({ name: "fixture-rename", type: "module" }),
        "a.ts": "export const payload = 'identical-rename-payload-0123456789-abcdef';\n",
        "old.test.ts": 'import { payload } from "./a.ts";\nvoid payload;\n',
        "unrelated.ts": "export const u = 1;\n",
        "unrelated.test.ts": 'import { u } from "./unrelated.ts";\nvoid u;\n',
      },
    });
    renameSync(join(cwd, "a.ts"), join(cwd, "a-renamed.ts"));
    writeRepoFile(cwd, "new.test.ts", 'import { payload } from "./a-renamed.ts";\nvoid payload;\n');
    gitIn(cwd, "add", "-A");
    gitIn(cwd, "commit", "-m", "rename a.ts");

    const model = await affectedJson(cwd, baseSha);
    expect(model.mode).toBe("affected");
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["ts:new.test.ts", "ts:old.test.ts"]);
  });
});

describe("Ticket 14 AC 6: gate-module change selects narrow unit tests + declared broad CLI-process tests, duration <1s", () => {
  test("changing a gate module selects its narrow unit tests and every declared broad CLI-process test, omits unrelated narrow tests, and runs under 1s", async () => {
    const { cwd, baseSha } = createTsFixtureRepo({
      pathsTests: ["test/**/*.test.ts"],
      affected: {
        providers: ["ts"],
        globs: [
          {
            match: "test/cli.process.test.ts",
            target: "ts:test/cli.process.test.ts",
            kind: "cli-process",
            test: ["pnpm", "exec", "vitest", "run", "test/cli.process.test.ts"],
          },
          {
            match: "test/version.process.test.ts",
            target: "ts:test/version.process.test.ts",
            kind: "cli-process",
            test: ["pnpm", "exec", "vitest", "run", "test/version.process.test.ts"],
          },
        ],
      },
      files: {
        "package.json": JSON.stringify({ name: "fixture-gate", type: "module" }),
        "src/gates/jscpd.ts": "export const checkJscpd = () => true;\n",
        "src/gates/knip.ts": "export const checkKnip = () => true;\n",
        "test/gate.jscpd.test.ts": 'import { checkJscpd } from "../src/gates/jscpd.ts";\nvoid checkJscpd;\n',
        "test/gate.knip.test.ts": 'import { checkKnip } from "../src/gates/knip.ts";\nvoid checkKnip;\n',
        "test/cli.process.test.ts": "// spawns CLI subprocess without static src import\nexport const ok = true;\n",
        "test/version.process.test.ts":
          "// spawns superman --version without static src import\nexport const ok = true;\n",
      },
    });
    writeRepoFile(cwd, "src/gates/jscpd.ts", "export const checkJscpd = () => false;\n");
    gitIn(cwd, "add", "src/gates/jscpd.ts");
    gitIn(cwd, "commit", "-m", "edit gate module");

    const loaded = loadConfig(cwd);
    expect(loaded.config).toBeDefined();
    if (!loaded.config) return;
    const cpu0 = process.cpuUsage();
    const res = await computeAffectedForRepo({
      root: cwd,
      config: loaded.config,
      baseSha,
      host: nodeHost(),
      env: cleanAffectedEnv(),
    });
    const cpu = process.cpuUsage(cpu0);
    const providerCpuMs = (cpu.user + cpu.system) / 1000;

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expectWithinProviderBudget(providerCpuMs);
    expect(res.model.mode).toBe("affected");
    expect(res.model.targets.map((t: { id: string }) => t.id)).toEqual([
      "ts:test/cli.process.test.ts",
      "ts:test/gate.jscpd.test.ts",
      "ts:test/version.process.test.ts",
    ]);
    expect(res.model.targets.find((t: { id: string }) => t.id === "ts:test/cli.process.test.ts")?.kind).toBe(
      "cli-process",
    );
    expect(res.model.targets.some((t: { id: string }) => t.id === "ts:test/gate.knip.test.ts")).toBe(false);
  });

  test("dogfoods Superman's own repository under 1s: editing src/gates/jscpd.ts selects narrow unit + declared broad CLI-process tests and omits unrelated tests", async () => {
    const repoRoot = process.cwd();
    const loaded = loadConfig(repoRoot);
    expect(loaded.config).toBeDefined();
    if (!loaded.config) return;
    const tracked = listRepositoryFiles(repoRoot);
    const files = [
      ...new Set([
        ...tracked,
        "src/affected/ts.ts",
        "src/affected/tsParser.ts",
        "src/affected/tsProjects.ts",
        "src/affected/tsResolve.ts",
        "src/affected/tsRules.ts",
      ]),
    ].sort();
    const cfg = structuredClone(loaded.config);
    if (!cfg.affected) throw new Error("expected affected config in superman.config.json");
    cfg.affected = {
      ...cfg.affected,
      enabled: true,
      providers: ["ts"],
      globs: [
        {
          match: "test/version.process.test.ts",
          target: "ts:test/version.process.test.ts",
          kind: "cli-process",
          test: ["pnpm", "exec", "vitest", "run", "test/version.process.test.ts"],
        },
        {
          match: "test/gate.process.test.ts",
          target: "ts:test/gate.process.test.ts",
          kind: "cli-process",
          test: ["pnpm", "exec", "vitest", "run", "test/gate.process.test.ts"],
        },
        {
          match: "test/affected.process.test.ts",
          target: "ts:test/affected.process.test.ts",
          kind: "cli-process",
          test: ["pnpm", "exec", "vitest", "run", "test/affected.process.test.ts"],
        },
      ],
    };
    const contentByPath = new Map<string, string>();
    for (const f of files) {
      try {
        contentByPath.set(f, readFileSync(join(repoRoot, f), "utf8"));
      } catch {
        // Skip unreadable entries
      }
    }
    const read = async (p: string): Promise<string | undefined> => contentByPath.get(p);
    const cpu0 = process.cpuUsage();
    const model = await evaluateChangeModel({
      root: repoRoot,
      config: cfg,
      diff: {
        base: "1".repeat(40),
        head: "2".repeat(40),
        evaluatedSha: "2".repeat(40),
        branch: "ticket/superman-v0-14",
        baseBranchPush: false,
        staged: false,
        changedFiles: [{ path: "src/gates/jscpd.ts", status: "M" }],
        baseFiles: files,
        candidateFiles: files,
        evaluatedFiles: files,
        snapshotHash: `sha256-${"a".repeat(64)}`,
        readContent: read,
        readBlob: async (_rev: string, p: string) => contentByPath.get(p),
      },
    });
    const cpu = process.cpuUsage(cpu0);
    const cpuMs = (cpu.user + cpu.system) / 1000;
    expectWithinProviderBudget(cpuMs);
    expect(model.mode).toBe("affected");
    expect(model.forceFull).toBeNull();
    const ids = model.targets.map((t: { id: string }) => t.id);
    expect(ids).toContain("ts:test/gate.jscpd.test.ts");
    expect(ids).toContain("ts:test/version.process.test.ts");
    expect(ids).toContain("ts:test/gate.process.test.ts");
    expect(ids).toContain("ts:test/affected.process.test.ts");
    expect(ids).not.toContain("ts:test/glob.test.ts");
    expect(ids).not.toContain("ts:test/schema.test.ts");
    expect(model.typecheckFallback).not.toBeNull();
  });
});

describe("Ticket 14 AC 8: verified compiler-project references vs full typecheck fallback", () => {
  test("verified tsconfig project references select complete compiler projects and reverse dependents with explicit tsrs argv", async () => {
    const model = await evaluateTsFixture({
      pathsTests: ["packages/**/*.test.ts"],
      files: {
        "package.json": JSON.stringify({ name: "mono-refs", private: true }),
        "tsconfig.json": JSON.stringify({
          files: [],
          references: [{ path: "./packages/core" }, { path: "./packages/app" }, { path: "./packages/leaf" }],
        }),
        "packages/core/tsconfig.json": JSON.stringify({
          compilerOptions: { composite: true, declaration: true, strict: true },
          include: ["src/**/*.ts"],
        }),
        "packages/core/src/math.ts": "export const add = (a: number, b: number) => a + b;\n",
        "packages/core/src/math.test.ts": 'import { add } from "./math.ts";\nvoid add;\n',
        "packages/app/tsconfig.json": JSON.stringify({
          compilerOptions: { composite: true, declaration: true, strict: true },
          include: ["src/**/*.ts"],
          references: [{ path: "../core" }],
        }),
        "packages/app/src/main.ts":
          'import { add } from "../../core/src/math.ts";\nexport const run = () => add(1, 2);\n',
        "packages/leaf/tsconfig.json": JSON.stringify({
          compilerOptions: { composite: true, declaration: true, strict: true },
          include: ["src/**/*.ts"],
        }),
        "packages/leaf/src/leaf.ts": "export const leaf = 1;\n",
        "packages/leaf/src/leaf.test.ts": 'import { leaf } from "./leaf.ts";\nvoid leaf;\n',
      },
      candidateOverrides: { "packages/core/src/math.ts": "export const add = (a: number, b: number) => a + b + 1;\n" },
      changed: [{ path: "packages/core/src/math.ts", status: "M" }],
    });
    expect(model.mode).toBe("affected");
    expect(model.typecheckFallback).toBeNull();
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual([
      "ts:packages/core/src/math.test.ts",
      "ts:project:packages/app",
      "ts:project:packages/core",
    ]);
    expect(model.targets.find((t: { id: string }) => t.id === "ts:project:packages/core")?.commands.typecheck).toEqual([
      "pnpm",
      "exec",
      "tsrs",
      "--noEmit",
      "-p",
      "packages/core/tsconfig.json",
    ]);
    expect(model.targets.find((t: { id: string }) => t.id === "ts:project:packages/app")?.commands.typecheck).toEqual([
      "pnpm",
      "exec",
      "tsrs",
      "--noEmit",
      "-p",
      "packages/app/tsconfig.json",
    ]);
    expect(model.targets.some((t: { id: string }) => t.id === "ts:project:packages/leaf")).toBe(false);
  });

  test("single-root-project, missing composite option, unreferenced cross-project import, and invalid tsrs argv each fall back to full typecheck", async () => {
    // 1. Single-root-project case
    const singleModel = await evaluateTsFixture({
      pathsTests: ["test/**/*.test.ts"],
      files: {
        "package.json": JSON.stringify({ name: "single-root", type: "module" }),
        "tsconfig.json": JSON.stringify({
          compilerOptions: { strict: true },
          include: ["src/**/*.ts", "test/**/*.ts"],
        }),
        "src/a.ts": "export const a = 1;\n",
        "test/a.test.ts": 'import { a } from "../src/a.ts";\nvoid a;\n',
      },
      candidateOverrides: { "src/a.ts": "export const a = 2;\n" },
      changed: [{ path: "src/a.ts", status: "M" }],
    });
    expect(singleModel.mode).toBe("affected");
    expect(singleModel.typecheckFallback).not.toBeNull();
    expect(singleModel.typecheckFallback?.command).toEqual(["pnpm", "exec", "tsrs", "--noEmit"]);

    // 2. Referenced project missing composite: true
    const badOptsModel = await evaluateTsFixture({
      pathsTests: ["packages/**/*.test.ts"],
      files: {
        "package.json": JSON.stringify({ name: "bad-opts", private: true }),
        "tsconfig.json": JSON.stringify({
          files: [],
          references: [{ path: "./packages/core" }, { path: "./packages/app" }],
        }),
        "packages/core/tsconfig.json": JSON.stringify({ compilerOptions: { strict: true }, include: ["src/**/*.ts"] }),
        "packages/core/src/a.ts": "export const a = 1;\n",
        "packages/core/src/a.test.ts": 'import { a } from "./a.ts";\nvoid a;\n',
        "packages/app/tsconfig.json": JSON.stringify({
          compilerOptions: { composite: true },
          include: ["src/**/*.ts"],
          references: [{ path: "../core" }],
        }),
        "packages/app/src/app.ts": "export const app = 1;\n",
      },
      candidateOverrides: { "packages/core/src/a.ts": "export const a = 2;\n" },
      changed: [{ path: "packages/core/src/a.ts", status: "M" }],
    });
    expect(badOptsModel.mode).toBe("affected");
    expect(badOptsModel.typecheckFallback?.reason).toContain("composite");

    // 3. Cross-project import missing tsconfig reference
    const missingRefModel = await evaluateTsFixture({
      pathsTests: ["packages/**/*.test.ts"],
      files: {
        "package.json": JSON.stringify({ name: "missing-ref", private: true }),
        "tsconfig.json": JSON.stringify({
          files: [],
          references: [{ path: "./packages/core" }, { path: "./packages/app" }],
        }),
        "packages/core/tsconfig.json": JSON.stringify({
          compilerOptions: { composite: true },
          include: ["src/**/*.ts"],
        }),
        "packages/core/src/a.ts": "export const a = 1;\n",
        "packages/core/src/a.test.ts": 'import { a } from "./a.ts";\nvoid a;\n',
        "packages/app/tsconfig.json": JSON.stringify({
          compilerOptions: { composite: true },
          include: ["src/**/*.ts"],
        }),
        "packages/app/src/app.ts": 'import { a } from "../../core/src/a.ts";\nexport const app = a;\n',
      },
      candidateOverrides: { "packages/core/src/a.ts": "export const a = 2;\n" },
      changed: [{ path: "packages/core/src/a.ts", status: "M" }],
    });
    expect(missingRefModel.mode).toBe("affected");
    expect(missingRefModel.typecheckFallback?.reason).toContain("reference");

    // 4. Non-tsrs / incompatible typecheck argv falls back to full typecheck
    const badArgvModel = await evaluateTsFixture({
      pathsTests: ["packages/**/*.test.ts"],
      gates: { typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "--fast"] },
      files: {
        "package.json": JSON.stringify({ name: "bad-argv", private: true }),
        "tsconfig.json": JSON.stringify({
          files: [],
          references: [{ path: "./packages/core" }, { path: "./packages/app" }],
        }),
        "packages/core/tsconfig.json": JSON.stringify({
          compilerOptions: { composite: true },
          include: ["src/**/*.ts"],
        }),
        "packages/core/src/a.ts": "export const a = 1;\n",
        "packages/core/src/a.test.ts": 'import { a } from "./a.ts";\nvoid a;\n',
        "packages/app/tsconfig.json": JSON.stringify({
          compilerOptions: { composite: true },
          include: ["src/**/*.ts"],
          references: [{ path: "../core" }],
        }),
        "packages/app/src/app.ts": "export const app = 1;\n",
      },
      candidateOverrides: { "packages/core/src/a.ts": "export const a = 2;\n" },
      changed: [{ path: "packages/core/src/a.ts", status: "M" }],
    });
    expect(badArgvModel.mode).toBe("affected");
    expect(badArgvModel.typecheckFallback?.reason).toContain("tsrs");
  });
});

describe("Ticket 14 AC 9: runtime skill/template Markdown changes reach declared tests without blanket ignore hiding them", () => {
  test("a runtime skill Markdown change reaches its declared test even when affected.ignore attempts blanket **/*.md", async () => {
    const model = await evaluateTsFixture({
      pathsTests: ["test/**/*.test.ts"],
      affected: {
        providers: ["ts"],
        ignore: ["**/*.md", "docs/**"],
        globs: [
          {
            match: "test/overlay-skills.test.ts",
            target: "ts:test/overlay-skills.test.ts",
            runtimeAssets: ["skills/**/*.md", "templates/**/*.md"],
            test: ["pnpm", "exec", "vitest", "run", "test/overlay-skills.test.ts"],
          },
        ],
      },
      files: {
        "package.json": JSON.stringify({ name: "fixture-skills", type: "module" }),
        "skills/ship/SKILL.md": "# ship v1\n",
        "templates/pr.md": "# PR template v1\n",
        "src/math.ts": "export const m = 1;\n",
        "test/math.test.ts": 'import { m } from "../src/math.ts";\nvoid m;\n',
        "test/overlay-skills.test.ts": "export const ok = true;\n",
      },
      candidateOverrides: {
        "skills/ship/SKILL.md": "# ship v2\n",
        "templates/pr.md": "# PR template v2\n",
      },
      changed: [
        { path: "skills/ship/SKILL.md", status: "M" },
        { path: "templates/pr.md", status: "M" },
      ],
    });
    expect(model.mode).toBe("affected");
    expect(model.forceFull).toBeNull();
    expect(model.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/overlay-skills.test.ts"]);
    expect(model.targets[0]?.runtimeAssets).toEqual(["skills/ship/SKILL.md", "templates/pr.md"]);
    expect(model.targets[0]?.reasons.some((r: string) => r.includes("skills/ship/SKILL.md"))).toBe(true);
    expect(model.targets[0]?.reasons.some((r: string) => r.includes("templates/pr.md"))).toBe(true);
  });
});

describe("Ticket 14 AC 10: Deno §5.10 inputs, unsupported resolution fail-closed, process non-import deps, and supplemental compiler-entry safety", () => {
  test("adopted Deno module + source/compiled process targets with non-import deps select declared targets; config/declaration/launch inputs force full", async () => {
    const denoFixture = {
      pathsTests: ["test/**/*.test.ts"],
      affected: {
        providers: ["ts"],
        globs: [
          {
            match: "test/deno-source.process.test.ts",
            target: "ts:test/deno-source.process.test.ts",
            kind: "bootstrap-process",
            nonImportInputs: ["schema/config.v1.json", "src/main.ts"],
            test: ["pnpm", "exec", "vitest", "run", "test/deno-source.process.test.ts"],
          },
          {
            match: "test/compiled-bin.process.test.ts",
            target: "ts:test/compiled-bin.process.test.ts",
            kind: "cli-process",
            sourceDependencies: ["src/main.ts"],
            runtimeAssets: ["skills/ship/SKILL.md"],
            nonImportInputs: ["schema/config.v1.json"],
            test: ["pnpm", "exec", "vitest", "run", "test/compiled-bin.process.test.ts"],
          },
        ],
      },
      files: {
        "package.json": JSON.stringify({ name: "fixture-deno", type: "module" }),
        ".deno-version": "2.9.8\n",
        ".superman/runtime.json": JSON.stringify({ deno: "2.9.8" }),
        "types/deno.d.ts": "declare namespace Deno { const version: { deno: string }; }\n",
        "schema/config.v1.json": JSON.stringify({ type: "object" }),
        "skills/ship/SKILL.md": "# ship\n",
        "src/main.ts": 'import { join } from "node:path";\nexport const entry = join("a", "b");\n',
        "src/unrelated.ts": "export const u = 1;\n",
        "test/unrelated.test.ts": 'import { u } from "../src/unrelated.ts";\nvoid u;\n',
        "test/deno-source.process.test.ts": "export const ok = true;\n",
        "test/compiled-bin.process.test.ts": "export const ok = true;\n",
      },
    };

    // Changing a non-import schema asset selects both declared source & compiled process targets and omits unrelated unit tests
    const schemaModel = await evaluateTsFixture({
      ...denoFixture,
      candidateOverrides: { "schema/config.v1.json": JSON.stringify({ type: "object", additionalProperties: false }) },
      changed: [{ path: "schema/config.v1.json", status: "M" }],
    });
    expect(schemaModel.mode).toBe("affected");
    expect(schemaModel.targets.map((t: { id: string }) => t.id)).toEqual([
      "ts:test/compiled-bin.process.test.ts",
      "ts:test/deno-source.process.test.ts",
    ]);
    expect(schemaModel.targets[0]?.nonImportInputs).toContain("schema/config.v1.json");
    expect(schemaModel.targets[1]?.kind).toBe("bootstrap-process");

    // Changing Deno launch/config/declaration inputs forces full via deno-runtime
    const launchModel = await evaluateTsFixture({
      ...denoFixture,
      candidateOverrides: { ".superman/runtime.json": JSON.stringify({ deno: "2.9.9" }) },
      changed: [{ path: ".superman/runtime.json", status: "M" }],
    });
    expect(launchModel.mode).toBe("full");
    expect(launchModel.forceFull?.group).toBe("deno-runtime");
    expect(launchModel.typecheckFallback).not.toBeNull();
  });

  test("unsupported third-party Deno specifiers (jsr:/npm:/https:) and Deno scopes force all required targets and full typecheck", async () => {
    const tpModel = await evaluateTsFixture({
      pathsTests: ["test/**/*.test.ts"],
      files: {
        "package.json": JSON.stringify({ name: "fixture-deno-3p", type: "module" }),
        "src/a.ts": 'import { join } from "jsr:@std/path@1";\nexport const p = join("a", "b");\n',
        "src/b.ts": "export const b = 1;\n",
        "test/a.test.ts": 'import { p } from "../src/a.ts";\nvoid p;\n',
        "test/b.test.ts": 'import { b } from "../src/b.ts";\nvoid b;\n',
      },
      candidateOverrides: { "src/b.ts": "export const b = 2;\n" },
      changed: [{ path: "src/b.ts", status: "M" }],
    });
    expect(tpModel.mode).toBe("full");
    expect(tpModel.forceFull?.provider).toBe("ts");
    expect(tpModel.forceFull?.reason).toContain("jsr:");
    expect(tpModel.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/a.test.ts", "ts:test/b.test.ts"]);
    expect(tpModel.typecheckFallback).not.toBeNull();

    // Deno config with scopes or remote import map forces all required targets and disables compiler project narrowing
    const scopesModel = await evaluateTsFixture({
      pathsTests: ["packages/**/*.test.ts"],
      files: {
        "package.json": JSON.stringify({ name: "fixture-deno-scopes", private: true }),
        "deno.json": JSON.stringify({
          imports: { "@local/": "./packages/core/src/" },
          scopes: { "./packages/app/": { "@local/": "./packages/app/src/" } },
        }),
        "tsconfig.json": JSON.stringify({
          files: [],
          references: [{ path: "./packages/core" }, { path: "./packages/app" }],
        }),
        "packages/core/tsconfig.json": JSON.stringify({
          compilerOptions: { composite: true },
          include: ["src/**/*.ts"],
        }),
        "packages/core/src/a.ts": "export const a = 1;\n",
        "packages/core/src/a.test.ts": 'import { a } from "./a.ts";\nvoid a;\n',
        "packages/app/tsconfig.json": JSON.stringify({
          compilerOptions: { composite: true },
          include: ["src/**/*.ts"],
          references: [{ path: "../core" }],
        }),
        "packages/app/src/app.ts": "export const app = 1;\n",
        "packages/app/src/app.test.ts": 'import { app } from "./app.ts";\nvoid app;\n',
      },
      candidateOverrides: { "packages/core/src/a.ts": "export const a = 2;\n" },
      changed: [{ path: "packages/core/src/a.ts", status: "M" }],
    });
    expect(scopesModel.mode).toBe("full");
    expect(scopesModel.forceFull?.reason).toContain("scopes");
    expect(scopesModel.targets.map((t: { id: string }) => t.id)).toEqual([
      "ts:packages/app/src/app.test.ts",
      "ts:packages/core/src/a.test.ts",
    ]);
    expect(scopesModel.typecheckFallback).not.toBeNull();
  });
});
