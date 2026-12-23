import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { collectBranchDiff } from "../src/affected/gitDiff.ts";
import { evaluateChangeModel } from "../src/affected/model.ts";
import { createTsProvider } from "../src/affected/ts.ts";
import { parseTsSource } from "../src/affected/tsParser.ts";
import { evaluateTsCompilerProjects } from "../src/affected/tsProjects.ts";
import { buildResolutionEnv, joinRepoDir, resolveTsSpecifier } from "../src/affected/tsResolve.ts";
import type { RepoContext } from "../src/affected/types.ts";
import type { SupermanConfig } from "../src/config.ts";
import { configTemplate } from "../src/templates/config.ts";
import { responderHost } from "./support/execHost.ts";
import { expectWithinCpuBudget, measureCpuMs } from "./support/timingBudget.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeConfig(overrides?: {
  pathsTests?: string[];
  gates?: Partial<SupermanConfig["gates"]>;
  affected?: Partial<NonNullable<SupermanConfig["affected"]>>;
}): SupermanConfig {
  const base = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "o/r",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as SupermanConfig;
  if (overrides?.pathsTests) base.paths.tests = overrides.pathsTests;
  if (overrides?.gates) base.gates = { ...base.gates, ...overrides.gates };
  base.affected = {
    ...base.affected,
    enabled: true,
    providers: ["ts"],
    globs: [],
    links: [],
    typecheck: { mode: "verified-projects", projects: [] },
    ...overrides?.affected,
  };
  return base;
}

function makeMemRepo(
  candidateFiles: Record<string, string>,
  config: SupermanConfig,
  baseFiles: Record<string, string> = candidateFiles,
  extraCandidatePaths: string[] = [],
): RepoContext {
  const cKeys = [...new Set([...Object.keys(candidateFiles), ...extraCandidatePaths])].sort();
  const bKeys = Object.keys(baseFiles).sort();
  return {
    root: "/mem",
    config,
    baseFiles: bKeys,
    candidateFiles: cKeys,
    readBlob: async (rev: string, p: string) => (rev === "BASE" ? baseFiles[p] : candidateFiles[p]),
  };
}

function gitBlobSha1(buf: Buffer): string {
  return createHash("sha1")
    .update(`blob ${String(buf.byteLength)}\0`)
    .update(buf)
    .digest("hex");
}

describe("TypeScript affected provider resolution, lexing, and compiler-project boundaries", () => {
  const defaultCfg = makeConfig();
  async function runProj(
    files: Record<string, string>,
    touches: { path: string; tag: "changed" | "deleted" | "renamed-from" | "renamed-to" }[],
    forwardEdges: Map<string, Set<string>> = new Map(),
    config: SupermanConfig = defaultCfg,
  ) {
    const all = Object.keys(files).sort();
    const env = await buildResolutionEnv(all, async (p: string) => files[p]);
    return evaluateTsCompilerProjects({ env, allFiles: all, forwardEdges, touches, config });
  }

  test("evaluateTsCompilerProjects verifies a top-level referencing project chain without a root solution tsconfig", async () => {
    const chainFiles: Record<string, string> = {
      "packages/app/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        references: [{ path: "../lib" }],
      }),
      "packages/app/src/main.ts": "export const m = 1;\n",
      "packages/lib/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        references: [{ path: "../core" }],
      }),
      "packages/lib/src/lib.ts": "export const l = 1;\n",
      "packages/core/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "packages/core/src/core.ts": "export const c = 1;\n",
    };
    const coreEdit = await runProj(chainFiles, [{ path: "packages/core/src/core.ts", tag: "changed" }]);
    expect(coreEdit.status).toBe("verified");
    expect(coreEdit.targets.map((t: { id: string }) => t.id)).toEqual([
      "ts:project:packages/app",
      "ts:project:packages/core",
      "ts:project:packages/lib",
    ]);
    const appEdit = await runProj(chainFiles, [{ path: "packages/app/src/main.ts", tag: "changed" }]);
    expect(appEdit.status).toBe("verified");
    expect(appEdit.targets.map((t: { id: string }) => t.id)).toEqual(["ts:project:packages/app"]);
  });

  test("evaluateTsCompilerProjects treats a root tsconfig with its own include sources and references as concrete rather than solution-only", async () => {
    const rootWithSources: Record<string, string> = {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        include: ["src/**/*.ts"],
        references: [{ path: "./packages/lib" }],
      }),
      "src/app.ts": "export const a = 1;\n",
      "packages/lib/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "packages/lib/index.ts": "export const l = 1;\n",
    };
    const libEdit = await runProj(rootWithSources, [{ path: "packages/lib/index.ts", tag: "changed" }]);
    expect(libEdit.status).toBe("verified");
    expect(libEdit.targets.map((t: { id: string }) => t.id)).toEqual(["ts:project:packages/lib", "ts:project:root"]);
  });

  test("evaluateTsCompilerProjects marks compiler projects unavailable when an unreferenced sibling tsconfig exists", async () => {
    const siblingFiles: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./packages/a" }, { path: "./packages/b" }] }),
      "packages/a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "packages/a/a.ts": "export const a = 1;\n",
      "packages/b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "packages/b/b.ts": "export const b = 1;\n",
      "packages/orphan/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "packages/orphan/o.ts": "export const o = 1;\n",
    };
    const siblingRes = await runProj(siblingFiles, [{ path: "packages/a/a.ts", tag: "changed" }]);
    expect(siblingRes.status).toBe("unavailable");
    expect(siblingRes.reason).toContain("packages/orphan/tsconfig.json");
  });

  test("evaluateTsCompilerProjects fails closed without crashing when a reference targets an unloaded non-tsconfig filename", async () => {
    const customRefFiles: Record<string, string> = {
      "tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "./packages/a/custom.json" }, { path: "./packages/b" }],
      }),
      "packages/a/custom.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "packages/b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
    };
    const customRefRes = await runProj(customRefFiles, [{ path: "packages/b/b.ts", tag: "changed" }]);
    expect(customRefRes.status).toBe("unavailable");
    expect(customRefRes.reason).toContain("packages/a/custom.json");
  });

  test("evaluateTsCompilerProjects fails closed on owned-to-unowned and unowned-to-owned TS/JS edges while permitting owned-to-JSON edges", async () => {
    const twoProj: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./packages/a" }, { path: "./packages/b" }] }),
      "packages/a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "packages/a/a.ts": "export const a = 1;\n",
      "packages/a/data.json": '{"k":1}\n',
      "packages/b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "packages/b/b.ts": "export const b = 1;\n",
      "scripts/loose.ts": "export const s = 1;\n",
    };
    const ownedToUnowned = await runProj(
      twoProj,
      [{ path: "packages/a/a.ts", tag: "changed" }],
      new Map([["packages/a/a.ts", new Set(["scripts/loose.ts"])]]),
    );
    expect(ownedToUnowned.status).toBe("unavailable");
    expect(ownedToUnowned.reason).toContain("unowned");

    const unownedToOwned = await runProj(
      twoProj,
      [{ path: "packages/a/a.ts", tag: "changed" }],
      new Map([["scripts/loose.ts", new Set(["packages/a/a.ts"])]]),
    );
    expect(unownedToOwned.status).toBe("unavailable");
    expect(unownedToOwned.reason).toContain("unowned");

    const ownedToJson = await runProj(
      twoProj,
      [{ path: "packages/a/a.ts", tag: "changed" }],
      new Map([["packages/a/a.ts", new Set(["packages/a/data.json"])]]),
    );
    expect(ownedToJson.status).toBe("verified");
  });

  test("evaluateTsCompilerProjects expands directory include and exclude entries and inherits include/exclude from extended tsconfigs", async () => {
    const dirFiles: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./packages/a" }, { path: "./packages/b" }] }),
      "packages/a/tsconfig.base.json": JSON.stringify({
        compilerOptions: { composite: true },
        include: ["src"],
        exclude: ["src/dist"],
      }),
      "packages/a/tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json" }),
      "packages/a/src/nested/a.ts": "export const a = 1;\n",
      "packages/a/src/dist/gen.ts": "export const g = 1;\n",
      "packages/b/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        include: ["./src/"],
        references: [{ path: "../a" }],
      }),
      "packages/b/src/b.ts": "export const b = 1;\n",
    };
    const dirRes = await runProj(dirFiles, [{ path: "packages/a/src/nested/a.ts", tag: "changed" }]);
    expect(dirRes.status).toBe("verified");
    expect(dirRes.targets.map((t: { id: string }) => t.id)).toEqual(["ts:project:packages/a", "ts:project:packages/b"]);
    const projA = dirRes.targets.find((t: { id: string }) => t.id === "ts:project:packages/a");
    expect(projA?.files).toContain("packages/a/src/nested/a.ts");
    expect(projA?.files).not.toContain("packages/a/src/dist/gen.ts");
  });

  test("buildResolutionEnv records a configIssue when tsconfig include, exclude, or files contains a non-string entry", async () => {
    const badIncludeEnv = await buildResolutionEnv(["tsconfig.json"], async () =>
      JSON.stringify({ include: ["src", 42] }),
    );
    expect(badIncludeEnv.configIssues.some((m: string) => m.includes("include"))).toBe(true);
    const badFilesEnv = await buildResolutionEnv(["tsconfig.json"], async () => JSON.stringify({ files: [123] }));
    expect(badFilesEnv.configIssues.some((m: string) => m.includes("files"))).toBe(true);
    const badExcludeEnv = await buildResolutionEnv(["tsconfig.json"], async () => JSON.stringify({ exclude: [null] }));
    expect(badExcludeEnv.configIssues.some((m: string) => m.includes("exclude"))).toBe(true);
  });

  test("evaluateTsCompilerProjects fails unavailable when a project sets disableSourceOfProjectReferenceRedirect true", async () => {
    const redirectFiles: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true, disableSourceOfProjectReferenceRedirect: true },
      }),
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "a/a.ts": "export const a = 1;\n",
      "b/b.ts": "export const b = 1;\n",
    };
    const redirectRes = await runProj(redirectFiles, [{ path: "a/a.ts", tag: "changed" }]);
    expect(redirectRes.status).toBe("unavailable");
    expect(redirectRes.reason).toContain("disableSourceOfProjectReferenceRedirect");
  });

  test("evaluateTsCompilerProjects rejects typecheck argvs omitting --noEmit or passing --fast, -b, --build, -p=, or --project=", async () => {
    const twoProj: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "a/a.ts": "export const a = 1;\n",
      "b/b.ts": "export const b = 1;\n",
    };
    for (const badArgv of [
      ["pnpm", "exec", "tsrs"],
      ["pnpm", "exec", "tsrs", "--noEmit", "--fast=true"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-b"],
      ["pnpm", "exec", "tsrs", "--noEmit", "--build"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p=tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "--project=tsconfig.json"],
    ]) {
      const r = await runProj(
        twoProj,
        [{ path: "a/a.ts", tag: "changed" }],
        new Map(),
        makeConfig({ gates: { typecheck: badArgv } }),
      );
      expect(r.status, JSON.stringify(badArgv)).toBe("unavailable");
    }
  });

  test("ts affected provider selects a test through an import that only the candidate has when main diverged in a file the changed list does not name", async () => {
    const provider = createTsProvider();
    const cfg = makeConfig({ pathsTests: ["test/**/*.test.ts"] });
    const baseFiles: Record<string, string> = {
      "package.json": "{}",
      "src/a.ts": "export const a = 1;\n",
      "src/mid.ts": "export const m = 0;\n",
      "test/mid.test.ts": 'import { m } from "../src/mid.ts"; void m;\n',
    };
    const headFiles: Record<string, string> = {
      "package.json": "{}",
      "src/a.ts": "export const a = 2;\n",
      "src/mid.ts": 'import { a } from "./a.ts"; export const m = a;\n',
      "test/mid.test.ts": 'import { m } from "../src/mid.ts"; void m;\n',
    };
    const divergedOut = await provider.affected({
      changed: [{ path: "src/a.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(headFiles, cfg, baseFiles),
    });
    expect(divergedOut.confidence).toBe("exact");
    expect(divergedOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/mid.test.ts"]);
  });

  test("ts affected provider fails closed with heuristic confidence and forceFullReasons when a source blob is unreadable", async () => {
    const provider = createTsProvider();
    const cfg = makeConfig({ pathsTests: ["test/**/*.test.ts"] });
    const unreadSrcRepo = makeMemRepo(
      { "package.json": "{}", "src/a.ts": "export const a = 1;", "test/a.test.ts": 'import "../src/a.ts";' },
      cfg,
      undefined,
      ["src/unreadable.ts"],
    );
    const unreadSrcOut = await provider.affected({
      changed: [{ path: "src/a.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: unreadSrcRepo,
    });
    expect(unreadSrcOut.confidence).toBe("heuristic");
    expect(unreadSrcOut.conservativeCoverage).toBe(false);
    expect(
      unreadSrcOut.forceFullReasons?.some((r: string) => r.includes("unreadable source file: src/unreadable.ts")),
    ).toBe(true);
  });

  test("buildResolutionEnv records config and deno issues when package.json, deno.json, or pnpm-workspace.yaml is unreadable", async () => {
    const unreadEnv = await buildResolutionEnv(
      ["package.json", "deno.json", "pnpm-workspace.yaml"],
      async () => undefined,
    );
    expect(unreadEnv.configIssues).toContain("unreadable package.json: package.json");
    expect(unreadEnv.configIssues).toContain("unreadable pnpm-workspace.yaml");
    expect(unreadEnv.denoIssues).toContain("unreadable deno configuration: deno.json");
  });

  test("parseTsSource treats slash after postfix ++ or -- as division and optional chaining ?.import as property access", () => {
    expect(
      parseTsSource('const a = x++ / import("./after-inc.ts"); const b = y-- / import("./after-dec.ts");').specifiers,
    ).toEqual([
      { specifier: "./after-inc.ts", kind: "import" },
      { specifier: "./after-dec.ts", kind: "import" },
    ]);
    expect(parseTsSource('obj?.import("./not-real.ts"); obj?.require("./not-req.cjs");').specifiers).toEqual([]);
    expect(parseTsSource("obj?.import(x);").issues).toEqual([]);
  });

  test("parseTsSource parses JSX closing tags and fragments without starting a regex literal that swallows imports", () => {
    const jsxDyn = parseTsSource("export const C = () => <><b>x</b>{import(dyn)}<i>y</i></>;");
    expect(jsxDyn.issues).toEqual([{ kind: "dynamic-import", detail: "import(dyn)" }]);
    const jsxLit = parseTsSource(
      'export const D = () => <span>label</span><button onClick={() => import("acme-modal")}>Go</button>;',
    );
    expect(jsxLit.specifiers).toEqual([{ specifier: "acme-modal", kind: "import" }]);
    expect(jsxLit.issues).toEqual([]);
  });

  test("parseTsSource parses regex literals after statement blocks and control headers while keeping parenthesized expressions as division", () => {
    const afterBrace = parseTsSource('function f() {}\n/`/.test(s); import { a } from "./a.ts"; // `');
    expect(afterBrace.specifiers).toEqual([{ specifier: "./a.ts", kind: "import" }]);
    expect(afterBrace.issues).toEqual([]);

    const afterIf = parseTsSource('if (cond) /"/.test(s); import(dyn); /* " */');
    expect(afterIf.issues).toEqual([{ kind: "dynamic-import", detail: "import(dyn)" }]);

    const afterWhile = parseTsSource('while (ok) /"/.test(s); import "./w.ts"; // "');
    expect(afterWhile.specifiers).toEqual([{ specifier: "./w.ts", kind: "import" }]);

    const afterExprParen = parseTsSource('const q = (a + b) / import("./div.ts");');
    expect(afterExprParen.specifiers).toEqual([{ specifier: "./div.ts", kind: "import" }]);
  });

  test("parseTsSource flags createRequire and aliased require as dynamic-require while ignoring object property keys and interface members", () => {
    const cr = parseTsSource(
      'import { createRequire } from "node:module"; const r = createRequire(import.meta.url); r("./a.cjs");',
    );
    expect(
      cr.issues.some(
        (i: { kind: string; detail: string }) => i.kind === "dynamic-require" && i.detail.includes("createRequire"),
      ),
    ).toBe(true);
    const aliasedReq = parseTsSource('const req = require; req("./a.cjs");');
    expect(aliasedReq.issues.some((i: { kind: string }) => i.kind === "dynamic-require")).toBe(true);
    const aliasedRes = parseTsSource('const rr = require.resolve; rr("./a.cjs");');
    expect(aliasedRes.issues.some((i: { kind: string }) => i.kind === "dynamic-require")).toBe(true);
    expect(parseTsSource('const o = { require: "./cjs.cjs" }; interface X { require?: string }').issues).toEqual([]);
  });

  test("parseTsSource extracts triple-slash reference types directives as type specifiers", () => {
    expect(parseTsSource('/// <reference types="./my-types" />\n/// <reference types="node" />\n').specifiers).toEqual([
      { specifier: "./my-types", kind: "type" },
      { specifier: "node", kind: "type" },
    ]);
  });

  const resolutionFixtureFiles: Record<string, string> = {
    "package.json": JSON.stringify({
      name: "root",
      dependencies: {
        "real-npm": "^1.0.0",
        "local-ws": "workspace:*",
        "local-file": "file:../other",
        "local-link": "link:../linked",
        "local-portal": "portal:../port",
      },
    }),
    "pnpm-workspace.yaml": 'packages: ["pkgs/*", "!pkgs/skip"]',
    "pkgs/multi/package.json": JSON.stringify({
      name: "multi-cond",
      exports: {
        ".": {
          types: "./types.d.ts",
          deno: "./deno.ts",
          node: "./node.ts",
          development: "./dev.ts",
          require: "./cjs.cjs",
        },
      },
    }),
    "pkgs/multi/types.d.ts": "export type M = 1;\n",
    "pkgs/multi/deno.ts": "export const d = 1;\n",
    "pkgs/multi/node.ts": "export const n = 1;\n",
    "pkgs/multi/dev.ts": "export const dev = 1;\n",
    "pkgs/multi/cjs.cjs": "module.exports = 1;\n",
    "pkgs/skip/package.json": JSON.stringify({ name: "skipped-pkg" }),
    "pkgs/skip/index.ts": "export const s = 1;\n",
    "config/base.json": JSON.stringify({ compilerOptions: { paths: { "@arb/*": ["../src/*"] } } }),
    "packages/app/tsconfig-base.json": JSON.stringify({ extends: "../../config/base.json" }),
    "packages/app/tsconfig.json": JSON.stringify({ extends: "./tsconfig-base.json" }),
    "packages/app/use.ts": "export const u = 1;\n",
    "packages/rootbase/tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: "../.." } }),
    "packages/rootbase/use.ts": "export const rb = 1;\n",
    "src/hit.ts": "export const h = 1;\n",
    "src/dir/index.ts": "export const idx = 1;\n",
    "rootfile.ts": "export const rf = 1;\n",
    "deno.json": JSON.stringify({ importMap: "./maps/custom.json" }),
    "maps/custom.json": JSON.stringify({
      scopes: { "./": {} },
      imports: {
        "@p/": "../src/",
        "@p/sub/": "../src/sub/",
        "@remote": "jsr:@std/path@1",
      },
    }),
    "src/sub/x.ts": "export const x = 1;\n",
  };

  function buildResolutionFixtureEnv() {
    return buildResolutionEnv(
      Object.keys(resolutionFixtureFiles).sort(),
      async (p: string) => resolutionFixtureFiles[p],
    );
  }

  test("buildResolutionEnv resolves tsconfig extends targeting arbitrary non-tsconfig JSON basenames", async () => {
    const env = await buildResolutionFixtureEnv();
    expect(resolveTsSpecifier("packages/app/use.ts", "@arb/hit", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/hit.ts"],
    });
  });

  test("resolveTsSpecifier resolves repo-root baseUrl ../.. and trailing-slash directory imports", async () => {
    const env = await buildResolutionFixtureEnv();
    expect(joinRepoDir("packages/rootbase", "../..")).toBe("");
    expect(resolveTsSpecifier("packages/rootbase/use.ts", "rootfile", "import", env)).toEqual({
      status: "resolved",
      paths: ["rootfile.ts"],
    });
    expect(resolveTsSpecifier("src/hit.ts", "./dir/", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/dir/index.ts"],
    });
  });

  test("resolveTsSpecifier never treats workspace:, file:, link:, and portal: dependencies or a package excluded in flow-style pnpm-workspace.yaml as external", async () => {
    const env = await buildResolutionFixtureEnv();
    expect(resolveTsSpecifier("src/hit.ts", "real-npm", "import", env)).toEqual({ status: "external" });
    for (const localDep of ["local-ws", "local-file", "local-link", "local-portal", "skipped-pkg"]) {
      expect(resolveTsSpecifier("src/hit.ts", localDep, "import", env).status, localDep).toBe("unresolved");
    }
  });

  test("buildResolutionEnv parses custom-named deno importMap files and flags scopes and jsr specifiers", async () => {
    const env = await buildResolutionFixtureEnv();
    expect(env.denoIssues.some((m: string) => m.includes("scopes") && m.includes("maps/custom.json"))).toBe(true);
    expect(env.denoIssues.some((m: string) => m.includes("jsr:@std/path@1") && m.includes("maps/custom.json"))).toBe(
      true,
    );
  });

  test("resolveTsSpecifier prefers the longest matching deno import alias prefix", async () => {
    const env = await buildResolutionFixtureEnv();
    expect(resolveTsSpecifier("src/hit.ts", "@p/sub/x.ts", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/sub/x.ts"],
    });
  });

  test("resolveTsSpecifier emits all matching package.json export condition targets without mixing require into import", async () => {
    const env = await buildResolutionFixtureEnv();
    expect(resolveTsSpecifier("src/hit.ts", "multi-cond", "import", env)).toEqual({
      status: "resolved",
      paths: ["pkgs/multi/deno.ts", "pkgs/multi/dev.ts", "pkgs/multi/node.ts", "pkgs/multi/types.d.ts"],
    });
    expect(resolveTsSpecifier("src/hit.ts", "multi-cond", "require", env)).toEqual({
      status: "resolved",
      paths: ["pkgs/multi/cjs.cjs", "pkgs/multi/dev.ts", "pkgs/multi/node.ts", "pkgs/multi/types.d.ts"],
    });
  });

  test("buildResolutionEnv fails closed on unmodeled pnpm-workspace.yaml syntax, non-string deno importMap, and duplicate deno aliases across configs", async () => {
    const badWsEnv = await buildResolutionEnv(["pnpm-workspace.yaml"], async () => "packages: *anchor\n");
    expect(badWsEnv.configIssues.some((m: string) => m.includes("pnpm-workspace.yaml"))).toBe(true);
    const badIndentedWsEnv = await buildResolutionEnv(
      ["pnpm-workspace.yaml"],
      async () => "packages:\n  nestedKey: value\n",
    );
    expect(badIndentedWsEnv.configIssues.some((m: string) => m.includes("pnpm-workspace.yaml"))).toBe(true);

    const badDenoEnv = await buildResolutionEnv(["a/deno.json", "b/deno.json", "c/deno.json"], async (p: string) => {
      if (p === "a/deno.json") return JSON.stringify({ importMap: 123, imports: { "@dup/": "./one/" } });
      if (p === "b/deno.json") return JSON.stringify({ imports: { "@dup/": "./two/" } });
      return JSON.stringify({ imports: { "@dup/": "./one/" } });
    });
    expect(badDenoEnv.denoIssues.some((m: string) => m.includes("non-string deno importMap"))).toBe(true);
    expect(badDenoEnv.denoIssues.some((m: string) => m.includes("conflicting duplicate"))).toBe(true);
  });

  test("parseTsSource sets no hasModuleSyntax for export inside declare namespace or import as an interface property, and sets hasAmbientAugmentation for declare global and declare module", () => {
    expect(parseTsSource("declare namespace Foo { export const x: number; }\n").hasModuleSyntax).toBe(false);
    expect(parseTsSource("interface Tool { import: boolean; export: string; }\n").hasModuleSyntax).toBe(false);
    expect(parseTsSource("export {}; declare global { interface Window { x: number } }\n").hasAmbientAugmentation).toBe(
      true,
    );
    expect(parseTsSource('export {}; declare module "foo" { export const y: number; }\n').hasAmbientAugmentation).toBe(
      true,
    );
  });

  test("ts affected provider forces full on a referenced ambient .d.ts file and on modular .d.ts files containing declare global or declare module", async () => {
    const provider = createTsProvider();
    const cfg = makeConfig({ pathsTests: ["test/**/*.test.ts"] });
    for (const [label, declCode] of [
      ["ambient-with-ref", "declare namespace Foo { export const x: number; }\n"],
      ["declare-global", "export {}; declare global { const G: number; }\n"],
      ["declare-module", 'export {}; declare module "ext" { export const e: number; }\n'],
    ]) {
      const out = await provider.affected({
        changed: [{ path: "src/global.d.ts", status: "M" }],
        base: "BASE",
        head: "HEAD",
        repo: makeMemRepo(
          {
            "package.json": "{}",
            "src/global.d.ts": declCode,
            "test/a.test.ts": '/// <reference path="../src/global.d.ts" />\nvoid 0;\n',
            "test/b.test.ts": "export const b = 1;\n",
          },
          cfg,
        ),
      });
      expect(out.confidence, label).toBe("heuristic");
      expect(out.forceFullReasons?.[0], label).toContain("ambient declaration src/global.d.ts");
    }
  });

  test("ts affected provider retains all transitive non-TS JSON leaf inputs in target.files when more than one is imported", async () => {
    const provider = createTsProvider();
    const cfg = makeConfig({ pathsTests: ["test/**/*.test.ts"] });
    const jsonFiles: Record<string, string> = {
      "package.json": "{}",
      "src/a.ts":
        'import j1 from "./j1.json"; import j2 from "./j2.json"; import j3 from "./j3.json"; import { b } from "./b.ts"; export const a = [j1, j2, j3, b];',
      "src/b.ts": 'import j4 from "./j4.json"; export const b = j4;',
      "src/j1.json": '{"a":1}',
      "src/j2.json": '{"b":2}',
      "src/j3.json": '{"c":3}',
      "src/j4.json": '{"d":4}',
      "test/a.test.ts": 'import { a } from "../src/a.ts"; void a;',
    };
    const jsonOut = await provider.affected({
      changed: [{ path: "src/a.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(jsonFiles, cfg),
    });
    expect(jsonOut.confidence).toBe("exact");
    expect(jsonOut.targets[0]?.files).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/j1.json",
      "src/j2.json",
      "src/j3.json",
      "src/j4.json",
      "test/a.test.ts",
    ]);
  });

  test("ts affected provider does not claim paths when affected.links emits zero targets and forces full when a linked ts: target is missing", async () => {
    const provider = createTsProvider();
    const badLinkCfg = makeConfig({
      pathsTests: ["test/**/*.test.ts"],
      affected: {
        providers: ["ts"],
        links: [
          { from: "unclaimed/**", to: ["not-a-test.txt"] },
          { from: "missing-ts/**", to: ["ts:test/deleted.test.ts"] },
        ],
      },
    });
    const linkFiles: Record<string, string> = {
      "package.json": "{}",
      "unclaimed/a.md": "hi",
      "missing-ts/b.md": "hi",
      "test/live.test.ts": "export const l = 1;",
    };
    const unclaimedOut = await provider.affected({
      changed: [{ path: "unclaimed/a.md", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(linkFiles, badLinkCfg),
    });
    expect(unclaimedOut.targets).toEqual([]);
    expect(unclaimedOut.claimed).toEqual([]);

    const missingTsOut = await provider.affected({
      changed: [{ path: "missing-ts/b.md", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(linkFiles, badLinkCfg),
    });
    expect(missingTsOut.confidence).toBe("heuristic");
    expect(missingTsOut.forceFullReasons?.some((r: string) => r.includes("ts:test/deleted.test.ts"))).toBe(true);
  });

  test("ts affected provider produces deterministic BFS reason chains regardless of reverse-edge insertion order", async () => {
    const provider = createTsProvider();
    const cfg = makeConfig({ pathsTests: ["test/**/*.test.ts"] });
    const detFiles: Record<string, string> = {
      "package.json": "{}",
      "src/a.ts": "export const a = 1;",
      "src/z.ts": 'import { a } from "./a.ts"; export const z = a;',
      "src/b.ts": 'import { a } from "./a.ts"; export const b = a;',
      "test/t.test.ts": 'import { z } from "../src/z.ts"; import { b } from "../src/b.ts"; void [z, b];',
    };
    const detRepo = makeMemRepo(detFiles, cfg);
    detRepo.baseFiles = [...detRepo.baseFiles].reverse();
    detRepo.candidateFiles = [...detRepo.candidateFiles].reverse();
    const detOut = await provider.affected({
      changed: [{ path: "src/a.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: detRepo,
    });
    expect(detOut.targets[0]?.reasons).toEqual(["src/a.ts → src/b.ts → test/t.test.ts"]);
  });

  test("ts affected provider builds ruleTestArgv from candidateFiles only and never emits deleted test paths", async () => {
    const provider = createTsProvider();
    const delRuleCfg = makeConfig({
      pathsTests: ["test/**/*.test.ts"],
      affected: {
        providers: ["ts"],
        globs: [{ match: "test/cli-*.test.ts", target: "cli", kind: "cli-process" }],
      },
    });
    const delRuleBase: Record<string, string> = {
      "package.json": "{}",
      "src/a.ts": "export const a = 1;",
      "test/cli-keep.test.ts": "export const k = 1;",
      "test/cli-deleted.test.ts": "export const d = 1;",
    };
    const delRuleHead: Record<string, string> = {
      "package.json": "{}",
      "src/a.ts": "export const a = 2;",
      "test/cli-keep.test.ts": "export const k = 1;",
    };
    const delRuleOut = await provider.affected({
      changed: [
        { path: "src/a.ts", status: "M" },
        { path: "test/cli-deleted.test.ts", status: "D" },
      ],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(delRuleHead, delRuleCfg, delRuleBase),
    });
    const cliTarget = delRuleOut.targets.find((t: { id: string }) => t.id === "glob:cli");
    expect(cliTarget?.commands.test).toEqual(["pnpm", "exec", "vitest", "run", "test/cli-keep.test.ts"]);
  });

  const MAX_WORKTREE_BLOB_BYTES = 16 * 1024 * 1024;
  const LSTAT_TARGET_CONTENT = "export const t = 1;\n";
  const LSTAT_REAL_OID = gitBlobSha1(Buffer.from(LSTAT_TARGET_CONTENT, "utf8"));
  const LSTAT_EXACT_OID = gitBlobSha1(Buffer.alloc(MAX_WORKTREE_BLOB_BYTES));
  const LSTAT_OVER_OID = gitBlobSha1(Buffer.alloc(MAX_WORKTREE_BLOB_BYTES + 1));
  const LSTAT_MISSING_OID = gitBlobSha1(Buffer.from("missing-on-disk\n", "utf8"));

  async function createLstatWorktreeDiff() {
    const cwd = mkdtempSync(join(tmpdir(), "superman-gitdiff-lstat-"));
    dirs.push(cwd);
    mkdirSync(dirname(join(cwd, "src/real.ts")), { recursive: true });
    writeFileSync(join(cwd, "src/real.ts"), LSTAT_TARGET_CONTENT, "utf8");
    symlinkSync("real.ts", join(cwd, "src/sym.ts"));
    writeFileSync(join(cwd, "src/exact.ts"), "", "utf8");
    truncateSync(join(cwd, "src/exact.ts"), MAX_WORKTREE_BLOB_BYTES);
    writeFileSync(join(cwd, "src/over.ts"), "", "utf8");
    truncateSync(join(cwd, "src/over.ts"), MAX_WORKTREE_BLOB_BYTES + 1);

    const baseSha = "1".repeat(40);
    const headSha = "2".repeat(40);
    const treeOut =
      [
        `100644 blob ${LSTAT_REAL_OID}\tsrc/sym.ts`,
        `100644 blob ${LSTAT_EXACT_OID}\tsrc/exact.ts`,
        `100644 blob ${LSTAT_OVER_OID}\tsrc/over.ts`,
        `100644 blob ${LSTAT_MISSING_OID}\tsrc/missing-on-disk.ts`,
      ].join("\0") + "\0";

    const showCalls: string[] = [];
    const { host } = responderHost([
      [
        () => true,
        (call: { args: readonly string[] }) => {
          const a = call.args;
          if (a[0] === "rev-parse" && a[1] === "--abbrev-ref") return { status: 0, stdout: "ticket/t14\n", stderr: "" };
          if (a[0] === "rev-parse" && a[1] === "--verify") {
            return { status: 0, stdout: `${a.includes("HEAD^{commit}") ? headSha : baseSha}\n`, stderr: "" };
          }
          if (a[0] === "merge-base") return { status: 0, stdout: `${baseSha}\n`, stderr: "" };
          if (a[0] === "diff") return { status: 0, stdout: "M\0src/sym.ts\0", stderr: "" };
          if (a[0] === "ls-tree") return { status: 0, stdout: treeOut, stderr: "" };
          if (a[0] === "show") {
            showCalls.push(a[1] ?? "");
            return { status: 0, stdout: "from-git-show", stderr: "" };
          }
          return { status: 0, stdout: "", stderr: "" };
        },
      ],
    ]);

    const diff = await collectBranchDiff({
      root: cwd,
      baseBranch: "main",
      baseSha,
      target: { host, env: {} },
    });
    expect(diff.ok).toBe(true);
    if (!diff.ok) throw new Error("expected collectBranchDiff ok");
    return { diff: diff.diff, headSha, showCalls };
  }

  test("collectBranchDiff rejects a worktree symlink via lstatSync and falls back to git show even when target OID matches", async () => {
    const { diff, headSha, showCalls } = await createLstatWorktreeDiff();
    expect(await diff.readBlob(headSha, "src/sym.ts")).toBe("from-git-show");
    expect(showCalls).toContain(`${headSha}:src/sym.ts`);
  });

  test("collectBranchDiff serves an exact 16 MiB file via the verified worktree fast path without git show", async () => {
    const { diff, headSha, showCalls } = await createLstatWorktreeDiff();
    const exactText = await diff.readBlob(headSha, "src/exact.ts");
    expect(exactText?.length).toBe(MAX_WORKTREE_BLOB_BYTES);
    expect(showCalls).not.toContain(`${headSha}:src/exact.ts`);
  });

  test("collectBranchDiff falls back to git show for a 16 MiB plus 1 byte worktree file", async () => {
    const { diff, headSha, showCalls } = await createLstatWorktreeDiff();
    expect(await diff.readBlob(headSha, "src/over.ts")).toBe("from-git-show");
    expect(showCalls).toContain(`${headSha}:src/over.ts`);
  });

  test("collectBranchDiff falls back to git show when lstatSync fails on a missing worktree file", async () => {
    const { diff, headSha, showCalls } = await createLstatWorktreeDiff();
    expect(await diff.readBlob(headSha, "src/missing-on-disk.ts")).toBe("from-git-show");
    expect(showCalls).toContain(`${headSha}:src/missing-on-disk.ts`);
  });

  test("collectBranchDiff passes exact revision to showBlob and empty prefix for STAGED when a file is absent from revObjects", async () => {
    const { diff, headSha, showCalls } = await createLstatWorktreeDiff();
    expect(await diff.readBlob(headSha, "src/not-in-tree.ts")).toBe("from-git-show");
    expect(showCalls).toContain(`${headSha}:src/not-in-tree.ts`);
    expect(await diff.readBlob("STAGED", "src/not-in-staged.ts")).toBe("from-git-show");
    expect(showCalls).toContain(":src/not-in-staged.ts");
  });

  test("ts affected provider fails closed on partial deletion of a multi-target export and visits multiple unimported test roots in reverse BFS", async () => {
    const provider = createTsProvider();
    const cfg = makeConfig({ pathsTests: ["test/**/*.test.ts"] });

    const partialDelBase: Record<string, string> = {
      "package.json": JSON.stringify({ workspaces: ["pkgs/*"] }),
      "pkgs/lib/package.json": JSON.stringify({
        name: "@p/lib",
        exports: { ".": { import: "./esm.ts", types: "./types.d.ts" } },
      }),
      "pkgs/lib/esm.ts": "export const x = 1;",
      "pkgs/lib/types.d.ts": "export type X = number;",
      "src/use.ts": 'import { x } from "@p/lib"; export const y = x;',
      "test/use.test.ts": 'import { y } from "../src/use.ts"; void y;',
    };
    const partialDelHead: Record<string, string> = {
      "package.json": JSON.stringify({ workspaces: ["pkgs/*"] }),
      "pkgs/lib/package.json": JSON.stringify({ name: "@p/lib", exports: { ".": "./gone.ts" } }),
      "pkgs/lib/types.d.ts": "export type X = number;",
      "src/use.ts": 'import { x } from "@p/lib"; export const y = x;',
      "test/use.test.ts": 'import { y } from "../src/use.ts"; void y;',
    };
    const partialDelOut = await provider.affected({
      changed: [{ path: "pkgs/lib/esm.ts", status: "D" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(partialDelHead, cfg, partialDelBase),
    });
    expect(partialDelOut.confidence).toBe("heuristic");
    expect(partialDelOut.forceFullReasons?.some((r: string) => r.includes("unresolved"))).toBe(true);

    const twoRootsFiles: Record<string, string> = {
      "package.json": "{}",
      "src/a.ts": "export const a = 1;",
      "test/t1.test.ts": 'import { a } from "../src/a.ts"; void a;',
      "test/t2.test.ts": 'import { a } from "../src/a.ts"; void a;',
    };
    const twoRootsOut = await provider.affected({
      changed: [{ path: "src/a.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(twoRootsFiles, cfg),
    });
    expect(twoRootsOut.confidence).toBe("exact");
    expect(twoRootsOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/t1.test.ts", "ts:test/t2.test.ts"]);
  });

  test("parseTsSource handles open parens at BOF, string keywords before parens, postfix --, and operator boundaries, and reports no ambient augmentation without a top-level declare global or quoted declare module", () => {
    expect(parseTsSource('(1 + 2) / 3; import "./after-bof-paren.ts"; /* / */').specifiers).toEqual([
      { specifier: "./after-bof-paren.ts", kind: "import" },
    ]);
    expect(parseTsSource('const x = "if"(1) / 2; import "./after-str-if.ts"; /* / */').specifiers).toEqual([
      { specifier: "./after-str-if.ts", kind: "import" },
    ]);
    expect(parseTsSource('let x = 1; const y = x-- / 2; import "./after-dec.ts"; /* / */').specifiers).toEqual([
      { specifier: "./after-dec.ts", kind: "import" },
    ]);
    expect(parseTsSource("import(x++);").issues).toEqual([{ kind: "dynamic-import", detail: "import(x ++)" }]);
    expect(parseTsSource("export const x = global;").hasAmbientAugmentation).toBe(false);
    expect(parseTsSource("type T = typeof global;").hasAmbientAugmentation).toBe(false);
    expect(parseTsSource('const f = obj?.import("./no.ts"); const g = obj?.require("./no2.cjs");').specifiers).toEqual(
      [],
    );
    expect(parseTsSource('export const x = module; const s = "a";').hasAmbientAugmentation).toBe(false);
    expect(parseTsSource("export function f() { declare global { var x: 1; } }").hasAmbientAugmentation).toBe(false);
    expect(parseTsSource("declare const x: number;").hasAmbientAugmentation).toBe(false);
    expect(parseTsSource("declare module Foo { export const x: number; }").hasAmbientAugmentation).toBe(false);
    expect(parseTsSource('const o = { k: import("./colon-before-import.ts") };').specifiers).toEqual([
      { specifier: "./colon-before-import.ts", kind: "import" },
    ]);
    expect(parseTsSource("declare namespace N { import X = Y.Z; }").hasModuleSyntax).toBe(false);
  });

  const validTwoProjects: Record<string, string> = {
    "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
    "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
    "a/a.ts": "export const a = 1;",
    "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
    "b/b.ts": "export const b = 1;",
  };

  test("evaluateTsCompilerProjects reports a reference to a missing tsconfig, rejects all four project-flag forms in gates.typecheck, and permits unowned-to-unowned edges", async () => {
    const missJsonRef = await runProj(
      { "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./missing.json" }] }) },
      [{ path: "a.ts", tag: "changed" }],
    );
    expect(missJsonRef.status).toBe("unavailable");
    expect(missJsonRef.status === "unavailable" && missJsonRef.reason).toContain("references missing tsconfig");

    for (const badTypecheck of [
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "--project", "tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p=tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "--project=tsconfig.json"],
    ]) {
      const badRes = await runProj(
        validTwoProjects,
        [{ path: "a/a.ts", tag: "changed" }],
        new Map(),
        makeConfig({ gates: { typecheck: badTypecheck } }),
      );
      expect(badRes.status).toBe("unavailable");
    }

    const unownedOk = await runProj(
      { ...validTwoProjects, "outside/x.ts": "export const x = 1;", "outside/y.ts": "export const y = 1;" },
      [{ path: "a/a.ts", tag: "changed" }],
      new Map([["outside/x.ts", new Set(["outside/y.ts"])]]),
    );
    expect(unownedOk.status).toBe("verified");
  });

  test("evaluateTsCompilerProjects expands trailing-slash and dot directory patterns without auto-expanding wildcard * or ? patterns", async () => {
    const patFiles: Record<string, string> = {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        include: ["."],
        exclude: ["a", "b", "c"],
        references: [{ path: "./a" }, { path: "./b" }, { path: "./c" }],
      }),
      "root.ts": "export const r = 1;",
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, include: ["./src/"] }),
      "a/src/hit.ts": "export const h = 1;",
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, include: ["."], exclude: ["./skip/"] }),
      "b/hit.ts": "export const b = 1;",
      "b/skip/out.ts": "export const s = 1;",
      "c/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        include: ["./", "wild/*", "q/d?"],
      }),
      "c/top.ts": "export const ct = 1;",
    };
    const patRes = await runProj(patFiles, [
      { path: "root.ts", tag: "changed" },
      { path: "a/src/hit.ts", tag: "changed" },
      { path: "b/hit.ts", tag: "changed" },
      { path: "c/top.ts", tag: "changed" },
    ]);
    expect(patRes.status).toBe("verified");
    if (patRes.status === "verified") {
      expect(patRes.targets.find((t: { id: string }) => t.id === "ts:project:root")?.files).toContain("root.ts");
      expect(patRes.targets.find((t: { id: string }) => t.id === "ts:project:a")?.files).toContain("a/src/hit.ts");
      const bFiles = patRes.targets.find((t: { id: string }) => t.id === "ts:project:b")?.files ?? [];
      expect(bFiles).toContain("b/hit.ts");
      expect(bFiles).not.toContain("b/skip/out.ts");
      expect(patRes.targets.find((t: { id: string }) => t.id === "ts:project:c")?.files).toContain("c/top.ts");
    }

    const globNonExpand: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, include: ["src/*", "src/d?"] }),
      "a/src/top.ts": "export const top = 1;",
      "a/src/sub/deep.ts": "export const deep = 1;",
      "a/src/d1/x.ts": "export const d1 = 1;",
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "b/b.ts": "export const b = 1;",
    };
    const globRes = await runProj(globNonExpand, [{ path: "a/src/top.ts", tag: "changed" }]);
    expect(globRes.status).toBe("verified");
    if (globRes.status === "verified") {
      const aFiles = globRes.targets.find((t: { id: string }) => t.id === "ts:project:a")?.files ?? [];
      expect(aFiles).toContain("a/src/top.ts");
      expect(aFiles).not.toContain("a/src/sub/deep.ts");
      expect(aFiles).not.toContain("a/src/d1/x.ts");
    }
  });

  test("evaluateTsCompilerProjects distinguishes solution-only root tsconfigs from concrete empty, sibling, files-bearing, and include-bearing tsconfigs", async () => {
    const refEmptyRes = await runProj(
      {
        "tsconfig.json": JSON.stringify({
          files: [],
          references: [{ path: "./a" }, { path: "./empty1" }, { path: "./empty2" }],
        }),
        "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
        "a/a.ts": "export const a = 1;",
        "empty1/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, files: [], references: [] }),
        "empty2/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, files: [] }),
      },
      [
        { path: "empty1/tsconfig.json", tag: "changed" },
        { path: "empty2/tsconfig.json", tag: "changed" },
      ],
    );
    expect(refEmptyRes.status).toBe("verified");
    if (refEmptyRes.status === "verified") {
      expect(refEmptyRes.targets.map((t: { id: string }) => t.id)).toEqual(["ts:project:empty1", "ts:project:empty2"]);
    }
    expect(
      (
        await runProj({ ...validTwoProjects, "extra/tsconfig.json": JSON.stringify({ files: [], references: [] }) }, [
          { path: "a/a.ts", tag: "changed" },
        ])
      ).status,
    ).toBe("unavailable");
    expect(
      (
        await runProj({ ...validTwoProjects, "extra/tsconfig.json": JSON.stringify({ files: [] }) }, [
          { path: "a/a.ts", tag: "changed" },
        ])
      ).status,
    ).toBe("unavailable");
    const rootFilesNonEmpty = await runProj(
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { composite: true },
          files: ["root.ts"],
          references: [{ path: "./a" }],
        }),
        "root.ts": "export const r = 1;",
        "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
        "a/a.ts": "export const a = 1;",
      },
      [{ path: "root.ts", tag: "changed" }],
    );
    expect(rootFilesNonEmpty.status).toBe("verified");
    if (rootFilesNonEmpty.status === "verified") {
      expect(rootFilesNonEmpty.targets.map((t: { id: string }) => t.id)).toEqual(["ts:project:root"]);
    }
    const rootFilesWithInclude = await runProj(
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { composite: true },
          files: [],
          include: ["src"],
          references: [{ path: "./a" }],
        }),
        "src/r.ts": "export const r = 1;",
        "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
        "a/a.ts": "export const a = 1;",
      },
      [{ path: "src/r.ts", tag: "changed" }],
    );
    expect(rootFilesWithInclude.status).toBe("verified");
    if (rootFilesWithInclude.status === "verified") {
      expect(rootFilesWithInclude.targets.map((t: { id: string }) => t.id)).toEqual(["ts:project:root"]);
    }
  });

  test("buildResolutionEnv records an unclosed flow-style pnpm-workspace.yaml list, ignores entries after a closed one, and treats a dependency as local only when its range starts with a local protocol", async () => {
    const badWsFiles: Record<string, string> = {
      "pnpm-workspace.yaml": 'packages: ["pkgs/*"\n  not-dash\n',
      "a.ts": "export const a = 1;",
    };
    const badWsEnv = await buildResolutionEnv(Object.keys(badWsFiles).sort(), async (p: string) => badWsFiles[p]);
    expect(badWsEnv.configIssues).toEqual(['unsupported pnpm-workspace.yaml packages syntax: packages: ["pkgs/*"']);

    const flowAfterFiles: Record<string, string> = {
      "pnpm-workspace.yaml": 'packages: ["pkgs/*"]\n  - stray/*\n',
      "pkgs/ok/package.json": JSON.stringify({ name: "flow-ok", main: "./index.ts" }),
      "pkgs/ok/index.ts": "export const ok = 1;",
      "stray/bad/package.json": JSON.stringify({ name: "stray-bad", main: "./index.ts" }),
      "stray/bad/index.ts": "export const bad = 1;",
      "a.ts": "export const a = 1;",
    };
    const flowAfterEnv = await buildResolutionEnv(
      Object.keys(flowAfterFiles).sort(),
      async (p: string) => flowAfterFiles[p],
    );
    expect(flowAfterEnv.configIssues).toEqual([]);
    expect(resolveTsSpecifier("a.ts", "flow-ok", "import", flowAfterEnv)).toEqual({
      status: "resolved",
      paths: ["pkgs/ok/index.ts"],
    });
    expect(resolveTsSpecifier("a.ts", "stray-bad", "import", flowAfterEnv).status).toBe("unresolved");

    const depFiles: Record<string, string> = {
      "package.json": JSON.stringify({
        dependencies: {
          "num-dep": 123,
          "mid-file": "https://example.com/file:1.tgz",
          "ws-spaced": "  workspace:*  ",
        },
      }),
      "a.ts": "export const a = 1;",
    };
    const depEnv = await buildResolutionEnv(Object.keys(depFiles).sort(), async (p: string) => depFiles[p]);
    expect(resolveTsSpecifier("a.ts", "num-dep", "import", depEnv)).toEqual({ status: "external" });
    expect(resolveTsSpecifier("a.ts", "mid-file", "import", depEnv)).toEqual({ status: "external" });
    expect(resolveTsSpecifier("a.ts", "ws-spaced", "import", depEnv).status).toBe("unresolved");
  });

  test("buildResolutionEnv keeps an earlier parent's files, include, and exclude, records an out-of-repo baseUrl, and reports a problem in a shared extends parent, a shared Deno importMap, or a lone deno.json once", async () => {
    const multiParentFiles: Record<string, string> = {
      "tsconfig.p1.json": JSON.stringify({
        files: ["a.ts"],
        include: ["src"],
        exclude: ["dist"],
        compilerOptions: { paths: { "@x/*": ["*"] } },
      }),
      "tsconfig.p2.json": JSON.stringify({ compilerOptions: {} }),
      "tsconfig.child.json": JSON.stringify({ extends: ["./tsconfig.p1.json", "./tsconfig.p2.json"] }),
      "sub/tsconfig.base.json": JSON.stringify({ compilerOptions: { paths: { "@s/*": ["*"] } } }),
      "sub/tsconfig.json": JSON.stringify({
        extends: "./tsconfig.base.json",
        compilerOptions: { baseUrl: "../../../escape" },
      }),
    };
    const mpEnv = await buildResolutionEnv(
      Object.keys(multiParentFiles).sort(),
      async (p: string) => multiParentFiles[p],
    );
    const mpChild = mpEnv.tsconfigs.get("tsconfig.child.json");
    expect(mpChild?.filesSpec).toEqual({ dir: "", entries: ["a.ts"] });
    expect(mpChild?.includeSpec).toEqual({ dir: "", entries: ["src"] });
    expect(mpChild?.excludeSpec).toEqual({ dir: "", entries: ["dist"] });
    expect(mpEnv.configIssues).toContain('out-of-repo compilerOptions.baseUrl "../../../escape" in sub/tsconfig.json');
    expect(mpEnv.tsconfigs.get("sub/tsconfig.json")?.pathsBaseDir).toBe("sub");

    const cycExtFiles: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ extends: ["./custom-a.json", "./custom-b.json"] }),
      "custom-a.json": JSON.stringify({ extends: "./custom-shared.json" }),
      "custom-b.json": JSON.stringify({ extends: "./custom-shared.json" }),
      "custom-shared.json": JSON.stringify({ extends: "./missing.json" }),
    };
    const cycExtEnv = await buildResolutionEnv(Object.keys(cycExtFiles).sort(), async (p: string) => cycExtFiles[p]);
    expect(
      cycExtEnv.configIssues.filter((m: string) => m.includes('unresolvable tsconfig extends "./missing.json"')).length,
    ).toBe(1);

    const singleDenoEnv = await buildResolutionEnv(["deno.json"], async () => JSON.stringify({ scopes: {} }));
    expect(singleDenoEnv.denoIssues.length).toBe(1);

    const cycDenoFiles: Record<string, string> = {
      "deno.json": JSON.stringify({ importMap: "./custom-shared-map.json" }),
      "sub/deno.json": JSON.stringify({ importMap: "../custom-shared-map.json" }),
      "custom-shared-map.json": JSON.stringify({ scopes: {} }),
    };
    const cycDenoEnv = await buildResolutionEnv(Object.keys(cycDenoFiles).sort(), async (p: string) => cycDenoFiles[p]);
    expect(cycDenoEnv.denoIssues.filter((m: string) => m.includes('feature "scopes"')).length).toBe(1);
  });

  test("buildResolutionEnv reports duplicate Deno aliases unless directory and target are identical, and resolveTsSpecifier prefers the longer matching prefix and falls back to the shorter one", async () => {
    const denoMatrixFiles: Record<string, string> = {
      "deno.json": JSON.stringify({
        imports: {
          "@same-dir-diff": "./a.ts",
          "@diff-dir-same": "./a.ts",
          "@identical": "./a.ts",
          "@ns/": "./src/general/",
          "@ns/deep/": "./src/deep/",
        },
      }),
      "import-map.json": JSON.stringify({
        imports: {
          "@same-dir-diff": "./b.ts",
          "@identical": "./a.ts",
        },
      }),
      "sub/deno.json": JSON.stringify({
        imports: {
          "@diff-dir-same": "./a.ts",
        },
      }),
      "a.ts": "export const a = 1;",
      "b.ts": "export const b = 1;",
      "src/general/deep/item.ts": "export const g = 1;",
      "src/deep/item.ts": "export const d = 1;",
      "src/general/deep/only-general.ts": "export const og = 1;",
    };
    const dmEnv = await buildResolutionEnv(
      Object.keys(denoMatrixFiles).sort(),
      async (p: string) => denoMatrixFiles[p],
    );
    expect(dmEnv.denoIssues.some((m: string) => m.includes('"@same-dir-diff"'))).toBe(true);
    expect(dmEnv.denoIssues.some((m: string) => m.includes('"@diff-dir-same"'))).toBe(true);
    expect(dmEnv.denoIssues.some((m: string) => m.includes('"@identical"'))).toBe(false);
    expect(resolveTsSpecifier("a.ts", "@ns/deep/item.ts", "import", dmEnv)).toEqual({
      status: "resolved",
      paths: ["src/deep/item.ts"],
    });
    expect(resolveTsSpecifier("a.ts", "@ns/deep/only-general.ts", "import", dmEnv)).toEqual({
      status: "resolved",
      paths: ["src/general/deep/only-general.ts"],
    });
  });

  const ambientBaseFiles: Record<string, string> = {
    "package.json": "{}",
    "src/env.d.ts": "declare const GLOBAL_X: number;\n",
    "src/consumer.ts": "export const v = GLOBAL_X;\n",
    "test/consumer.test.ts": 'import { v } from "../src/consumer.ts"; void v;\n',
  };
  const modularHeadFiles: Record<string, string> = {
    ...ambientBaseFiles,
    "src/env.d.ts": "export type GlobalX = number;\n",
  };

  test("ts affected provider forces full when an ambient .d.ts in base is converted to a modular .d.ts in candidate", async () => {
    const provider = createTsProvider();
    const cfg = makeConfig({ pathsTests: ["test/**/*.test.ts"] });
    const ambToModOut = await provider.affected({
      changed: [{ path: "src/env.d.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(modularHeadFiles, cfg, ambientBaseFiles),
    });
    expect(ambToModOut.confidence).toBe("heuristic");
    expect(ambToModOut.forceFullReasons?.some((r: string) => r.includes("ambient declaration src/env.d.ts"))).toBe(
      true,
    );
  });

  test("ts affected provider forces full when a declare global augmentation in base is removed in candidate", async () => {
    const provider = createTsProvider();
    const cfg = makeConfig({ pathsTests: ["test/**/*.test.ts"] });
    const augBase: Record<string, string> = {
      ...ambientBaseFiles,
      "src/env.d.ts": "export {};\ndeclare global { var G: number; }\n",
    };
    const augToModOut = await provider.affected({
      changed: [{ path: "src/env.d.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(modularHeadFiles, cfg, augBase),
    });
    expect(augToModOut.confidence).toBe("heuristic");
    expect(augToModOut.forceFullReasons?.some((r: string) => r.includes("ambient declaration src/env.d.ts"))).toBe(
      true,
    );
  });

  test("ts affected provider forces full when a modular .d.ts in base becomes ambient in candidate", async () => {
    const provider = createTsProvider();
    const cfg = makeConfig({ pathsTests: ["test/**/*.test.ts"] });
    const modToAmbOut = await provider.affected({
      changed: [{ path: "src/env.d.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(ambientBaseFiles, cfg, modularHeadFiles),
    });
    expect(modToAmbOut.confidence).toBe("heuristic");
    expect(modToAmbOut.forceFullReasons?.some((r: string) => r.includes("ambient declaration src/env.d.ts"))).toBe(
      true,
    );
  });

  test("ts affected provider keeps exact confidence when a modular .d.ts changes without ambient declarations", async () => {
    const provider = createTsProvider();
    const cfg = makeConfig({ pathsTests: ["test/**/*.test.ts"] });
    const modToModBase: Record<string, string> = {
      ...modularHeadFiles,
      "src/env.d.ts": "export type GlobalX = string;\n",
    };
    const modToModOut = await provider.affected({
      changed: [{ path: "src/env.d.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(modularHeadFiles, cfg, modToModBase),
    });
    expect(modToModOut.confidence).toBe("exact");
  });

  test("evaluateTsCompilerProjects fails closed without TypeError when a concrete project references a solution-only tsconfig", async () => {
    const cfg = makeConfig();
    const files: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./packages/a" }, { path: "./packages/b" }] }),
      "packages/sol/tsconfig.json": JSON.stringify({ files: [], references: [{ path: "../b" }] }),
      "packages/a/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        references: [{ path: "../sol" }],
      }),
      "packages/a/a.ts": "export const a = 1;\n",
      "packages/b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "packages/b/b.ts": "export const b = 1;\n",
    };
    const all = Object.keys(files).sort();
    const env = await buildResolutionEnv(all, async (p: string) => files[p]);
    const res = evaluateTsCompilerProjects({
      env,
      allFiles: all,
      forwardEdges: new Map(),
      touches: [{ path: "packages/b/b.ts", tag: "changed" }],
      config: cfg,
    });
    expect(res.status).toBe("unavailable");
    expect(res.status === "unavailable" && res.reason).toContain("solution-only");
  });

  test("parseTsSource treats slash around JSX interpolation expressions as division rather than a regex literal", () => {
    const jsxDiv = parseTsSource("export const el = <div>{x} / {import(dyn)} / {y}</div>;");
    expect(jsxDiv.issues).toEqual([{ kind: "dynamic-import", detail: "import(dyn)" }]);
    expect(jsxDiv.hasModuleSyntax).toBe(true);
  });

  test("parseTsSource tracks expression braces after = and return as non-regex-permitting while keeping statement blocks regex-permitting", () => {
    const objEq = parseTsSource("const o = { a: 1 } / import(dyn); export const ok = 1;");
    expect(objEq.issues).toEqual([{ kind: "dynamic-import", detail: "import(dyn)" }]);
    expect(objEq.hasModuleSyntax).toBe(true);
    const objRet = parseTsSource("function f() { return { a: 1 } / import(dyn); /x/; }");
    expect(objRet.issues).toEqual([{ kind: "dynamic-import", detail: "import(dyn)" }]);

    for (const stmtRegex of [
      '{ a(); }\n/"/.test(s); import(dyn); /* " */',
      '{ { a(); }\n/"/.test(s); import(dyn); /* " */ }',
      '{ a(); } { b(); }\n/"/.test(s); import(dyn); /* " */',
      'const a = 1; { b(); }\n/"/.test(s); import(dyn); /* " */',
      'if (c) { a(); } else { b(); }\n/"/.test(s); import(dyn); /* " */',
      'try { a(); } finally { b(); }\n/"/.test(s); import(dyn); /* " */',
      'declare module "return" { export const x: number; }\n/"/.test(s); import(dyn); /* " */',
    ]) {
      const parsed = parseTsSource(stmtRegex);
      expect(parsed.issues).toEqual([{ kind: "dynamic-import", detail: "import(dyn)" }]);
    }
  });

  test("resolveTsSpecifier resolves @types packages as external only for type references and emits both main and types entries for legacy packages without exports", async () => {
    const typesFallbackFiles: Record<string, string> = {
      "package.json": JSON.stringify({
        workspaces: ["pkgs/*"],
        devDependencies: { "@types/jest": "^29.0.0" },
      }),
      "pkgs/legacy/package.json": JSON.stringify({
        name: "@p/legacy",
        module: "./z-esm.ts",
        main: "./z-cjs.cjs",
        types: "./a-types.d.ts",
      }),
      "pkgs/legacy/z-esm.ts": "export const x = 1;",
      "pkgs/legacy/z-cjs.cjs": "module.exports = 1;",
      "pkgs/legacy/a-types.d.ts": "export type X = number;",
      "pkgs/legacy-missing-types/package.json": JSON.stringify({
        name: "@p/leg-miss",
        main: "./index.ts",
        types: "./missing.d.ts",
      }),
      "pkgs/legacy-missing-types/index.ts": "export const y = 1;",
      "src/a.ts": "export const a = 1;",
    };
    const typesFallbackEnv = await buildResolutionEnv(
      Object.keys(typesFallbackFiles).sort(),
      async (p: string) => typesFallbackFiles[p],
    );
    expect(resolveTsSpecifier("src/a.ts", "jest", "type", typesFallbackEnv)).toEqual({ status: "external" });
    expect(resolveTsSpecifier("src/a.ts", "jest", "import", typesFallbackEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/a.ts", "@p/legacy", "import", typesFallbackEnv)).toEqual({
      status: "resolved",
      paths: ["pkgs/legacy/a-types.d.ts", "pkgs/legacy/z-esm.ts"],
    });
    expect(resolveTsSpecifier("src/a.ts", "@p/legacy", "require", typesFallbackEnv)).toEqual({
      status: "resolved",
      paths: ["pkgs/legacy/a-types.d.ts", "pkgs/legacy/z-cjs.cjs"],
    });
    expect(resolveTsSpecifier("src/a.ts", "@p/leg-miss", "import", typesFallbackEnv)).toEqual({
      status: "resolved",
      paths: ["pkgs/legacy-missing-types/index.ts"],
    });
  });

  test("ts affected provider seeds process targets with full source inputs when a source file changes", async () => {
    const processTargetCfg = makeConfig({
      pathsTests: ["test/**/*.test.ts", "src/**/*.test.ts"],
      affected: {
        providers: ["ts"],
        globs: [
          {
            match: "test/cli-default.test.ts",
            target: "cli-default",
            kind: "cli-process",
            test: ["pnpm", "exec", "vitest", "run", "test/cli-default.test.ts"],
          },
          {
            match: "test/cli-scoped.test.ts",
            target: "cli-scoped",
            kind: "cli-process",
            sourceDependencies: ["src/cli/**"],
            test: ["pnpm", "exec", "vitest", "run", "test/cli-scoped.test.ts"],
          },
          {
            match: "test/boot-scoped.test.ts",
            target: "boot-scoped",
            kind: "bootstrap-process",
            sourceDependencies: ["src/boot/**"],
            test: ["pnpm", "exec", "vitest", "run", "test/boot-scoped.test.ts"],
          },
          {
            match: "test/boot-plain.test.ts",
            target: "boot-plain",
            kind: "bootstrap-process",
            test: ["pnpm", "exec", "vitest", "run", "test/boot-plain.test.ts"],
          },
          {
            match: "test/ord-assets.test.ts",
            target: "ord-assets",
            kind: "ordinary",
            sourceDependencies: ["src/cli/**"],
            runtimeAssets: ["skills/*.md"],
            nonImportInputs: ["schema/*.json"],
            test: ["pnpm", "exec", "vitest", "run", "test/ord-assets.test.ts"],
          },
        ],
      },
    });
    processTargetCfg.paths.testSupport = ["src/support/**"];
    const processTargetFiles: Record<string, string> = {
      "package.json": JSON.stringify({ name: "process-targets", type: "module" }),
      "src/cli/a.ts": "export const a = 1;\n",
      "src/cli/unchanged.ts": "export const u = 2;\n",
      "src/boot/entry.ts": "export const b = 1;\n",
      "src/boot/helper.ts": "export const h = 2;\n",
      "src/other.ts": "export const o = 3;\n",
      "src/in-src.test.ts": "export const t = 1;\n",
      "src/support/helper.ts": "export const s = 1;\n",
      "skills/ship.md": "# ship\n",
      "schema/v1.json": "{}\n",
      "test/cli-default.test.ts": "export const d = 1;\n",
      "test/cli-scoped.test.ts": "export const c = 1;\n",
      "test/boot-scoped.test.ts": "export const bs = 1;\n",
      "test/boot-plain.test.ts": "export const bp = 1;\n",
      "test/ord-assets.test.ts": "export const oa = 1;\n",
    };
    const provider = createTsProvider();
    const processTargetOut = await provider.affected({
      changed: [
        { path: "src/cli/a.ts", status: "M" },
        { path: "src/boot/entry.ts", status: "M" },
        { path: "test/boot-plain.test.ts", status: "M" },
        { path: "skills/ship.md", status: "M" },
      ],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(processTargetFiles, processTargetCfg),
    });
    expect(processTargetOut.confidence).toBe("exact");
    expect(processTargetOut.targets.find((t: { id: string }) => t.id === "glob:cli-default")?.files).toEqual([
      "src/boot/entry.ts",
      "src/boot/helper.ts",
      "src/cli/a.ts",
      "src/cli/unchanged.ts",
      "src/other.ts",
      "test/cli-default.test.ts",
    ]);
    expect(processTargetOut.targets.find((t: { id: string }) => t.id === "glob:cli-scoped")?.files).toEqual([
      "src/cli/a.ts",
      "src/cli/unchanged.ts",
      "test/cli-scoped.test.ts",
    ]);
    expect(processTargetOut.targets.find((t: { id: string }) => t.id === "glob:boot-scoped")?.files).toEqual([
      "src/boot/entry.ts",
      "src/boot/helper.ts",
      "test/boot-scoped.test.ts",
    ]);
    expect(processTargetOut.targets.find((t: { id: string }) => t.id === "glob:boot-plain")?.files).toEqual([
      "src/boot/entry.ts",
      "src/boot/helper.ts",
      "src/cli/a.ts",
      "src/cli/unchanged.ts",
      "src/other.ts",
      "test/boot-plain.test.ts",
    ]);
    expect(processTargetOut.targets.find((t: { id: string }) => t.id === "glob:ord-assets")?.files).toEqual([
      "schema/v1.json",
      "skills/ship.md",
      "test/ord-assets.test.ts",
    ]);
  });

  test("evaluateChangeModel forces full mode under unknown-ownership when a changed file belongs to a verified compiler project without a covering test", async () => {
    const untestedProjectCfg = makeConfig({
      pathsTests: ["packages/**/*.test.ts"],
      affected: { providers: ["ts"] },
    });
    const untestedProjectFiles: Record<string, string> = {
      "package.json": JSON.stringify({ name: "untested-project", private: true }),
      "tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "./packages/core" }, { path: "./packages/app" }],
      }),
      "packages/core/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        include: ["src/**/*.ts"],
      }),
      "packages/core/src/math.ts": "export const add = (a: number, b: number) => a + b;\n",
      "packages/core/src/math.test.ts": 'import { add } from "./math.ts";\nvoid add;\n',
      "packages/app/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        include: ["src/**/*.ts"],
        references: [{ path: "../core" }],
      }),
      "packages/app/src/untested.ts":
        'import { add } from "../../core/src/math.ts";\nexport const run = () => add(1, 2);\n',
    };
    const untestedProjectPaths = Object.keys(untestedProjectFiles).sort();
    const evaluateChangeTo = (changedPath: string) =>
      evaluateChangeModel({
        root: "/mem",
        config: untestedProjectCfg,
        criticalCases: [],
        diff: {
          base: "1".repeat(40),
          head: "2".repeat(40),
          evaluatedSha: "2".repeat(40),
          branch: "ticket/superman-v0-14",
          baseBranchPush: false,
          staged: false,
          changedFiles: [{ path: changedPath, status: "M" }],
          baseFiles: untestedProjectPaths,
          candidateFiles: untestedProjectPaths,
          evaluatedFiles: untestedProjectPaths,
          snapshotHash: `sha256-${"a".repeat(64)}`,
          readContent: async (p: string) => untestedProjectFiles[p],
          readBlob: async (_rev: string, p: string) => untestedProjectFiles[p],
        },
      });

    const testedModel = await evaluateChangeTo("packages/core/src/math.ts");
    expect(testedModel.mode).toBe("affected");
    expect(testedModel.typecheckFallback).toBeNull();
    expect(testedModel.targets.map((t: { id: string }) => t.id)).toEqual([
      "ts:packages/core/src/math.test.ts",
      "ts:project:packages/app",
      "ts:project:packages/core",
    ]);

    const untestedModel = await evaluateChangeTo("packages/app/src/untested.ts");
    expect(untestedModel.mode).toBe("full");
    expect(untestedModel.forceFull?.group).toBe("unknown-ownership");
    expect(untestedModel.forceFull?.file).toBe("packages/app/src/untested.ts");
    expect(untestedModel.forceFull?.reason).toContain(
      "no test target covers changed input: packages/app/src/untested.ts",
    );
  });

  test("parseTsSource extracts literal import.meta.resolve, flags dynamic or aliased calls, and ignores other import.meta properties", () => {
    const metaLit = parseTsSource('const u = import.meta.resolve("./a.ts");');
    expect(metaLit.specifiers).toEqual([{ specifier: "./a.ts", kind: "import" }]);
    expect(metaLit.issues).toEqual([]);

    const metaDyn = parseTsSource("const u = import.meta.resolve(name);");
    expect(metaDyn.issues).toEqual([{ kind: "dynamic-import", detail: "import(name)" }]);

    const metaAlias = parseTsSource("const fn = import.meta.resolve; const x = import.meta.resolve.call(null, './a');");
    expect(metaAlias.issues).toEqual([
      { kind: "dynamic-import", detail: "aliased import.meta.resolve" },
      { kind: "dynamic-import", detail: "aliased import.meta.resolve" },
    ]);

    const metaSafe = parseTsSource(
      "const a = import.meta.url; const b = import.meta.dirname; const c = import.meta.filename; const d = import.meta.main; const e = import.other.resolve; const f = import.meta + resolve; import.meta.resolve: 1;",
    );
    expect(metaSafe.specifiers).toEqual([]);
    expect(metaSafe.issues).toEqual([]);
    expect(parseTsSource("import: 1;").hasModuleSyntax).toBe(false);
  });

  test("parseTsSource lexes multiple template interpolations, default, =>, and colons while preserving generic arrows when jsx is false", () => {
    for (const src of [
      'const s = `${a} mid ${/"/.test(x)}`; import(dyn); /* " */',
      "const s = `${a} mid ${ { k: 1 } / import(dyn) }`;",
      'export default /"/.test(s); import(dyn); /* " */',
      "export default { a: 1 } / import(dyn);",
      'const f = () => { a(); }\n/"/.test(s); import(dyn); /* " */',
      'const g = () => /"/.test(s); import(dyn); /* " */',
      'label: { a(); }\n/"/.test(s); import(dyn); /* " */',
      'switch (x) { case 1: { a(); }\n/"/.test(s); import(dyn); /* " */ }',
      "const nested = { k: { a: 1 } / import(dyn) };",
    ]) {
      expect(parseTsSource(src).issues, src).toEqual([{ kind: "dynamic-import", detail: "import(dyn)" }]);
    }
    expect(parseTsSource('const s = `${a} mid ${ { k: 1 } / import("./tpl-div.ts") / 2 }`;').specifiers).toEqual([
      { specifier: "./tpl-div.ts", kind: "import" },
    ]);
    expect(
      parseTsSource('function f() { if (a) { const x = { k: { v: 1 } / import("./nested-obj.ts") / 2 }; } }')
        .specifiers,
    ).toEqual([{ specifier: "./nested-obj.ts", kind: "import" }]);
    expect(parseTsSource('const f = <T extends string>(x: T) => x; import "./ok.ts";')).toEqual({
      specifiers: [{ specifier: "./ok.ts", kind: "import" }],
      issues: [],
      hasModuleSyntax: true,
      hasAmbientAugmentation: false,
    });
  });

  test("parseTsSource scans bounded JSX syntax when jsx is true and fails closed on unclosed, mismatched, or ambiguous JSX", () => {
    const parseJsx = parseTsSource as (source: string, jsx?: boolean) => ReturnType<typeof parseTsSource>;
    expect(parseJsx("<p>It's {import(dyn)} and don't worry</p>", true).issues).toEqual([
      { kind: "dynamic-import", detail: "import(dyn)" },
    ]);
    expect(parseJsx("<p>Visit https://example.com {import(dyn)}</p>", true).issues).toEqual([
      { kind: "dynamic-import", detail: "import(dyn)" },
    ]);
    expect(parseJsx("export const ok = <p>Don't panic</p>;", true)).toEqual({
      specifiers: [],
      issues: [],
      hasModuleSyntax: true,
      hasAmbientAugmentation: false,
    });
    expect(parseJsx("export const el = <div>{x} / {import(dyn)} / {y}</div>;", true).issues).toEqual([
      { kind: "dynamic-import", detail: "import(dyn)" },
    ]);
    const richJsx = parseJsx(
      'export const view = <><Box icon={<Icon name="a\'b" />} {...props} onClick={() => import("./a.ts")}><span>{a < b ? 1 : 2}</span></Box></>;',
      true,
    );
    expect(richJsx.issues).toEqual([]);
    expect(richJsx.specifiers).toEqual([{ specifier: "./a.ts", kind: "import" }]);
    expect(richJsx.hasModuleSyntax).toBe(true);
    expect(
      parseJsx('export const el = <div>{{ a: 1 } / import("./in-jsx-div.ts") / 2}</div>;', true).specifiers,
    ).toEqual([{ specifier: "./in-jsx-div.ts", kind: "import" }]);
    expect(parseJsx('<p><span />{/"/.test(z)}</p>; import("./after-jsx-re.ts"); /* " */', true)).toEqual({
      specifiers: [{ specifier: "./after-jsx-re.ts", kind: "import" }],
      issues: [],
      hasModuleSyntax: false,
      hasAmbientAugmentation: false,
    });
    expect(parseJsx("const a = <div {...x} />; export const y = 1;", true).hasModuleSyntax).toBe(true);
    expect(parseJsx("const a = <div p={x} />; export const y = 1;", true).hasModuleSyntax).toBe(true);
    expect(parseJsx('const x = <div /> / import("./after-sc.ts") / 2;', true).specifiers).toEqual([
      { specifier: "./after-sc.ts", kind: "import" },
    ]);
    expect(parseJsx('const x = <div>hi</div> / import("./after-el.ts") / 2;', true).specifiers).toEqual([
      { specifier: "./after-el.ts", kind: "import" },
    ]);
    expect(
      parseJsx('export const b = <><input disabled title=\'it "ok"\' /><div a  =  "v"  ></div  ></>;', true).issues,
    ).toEqual([]);
    expect(parseJsx('const x = a << b; const y = a <<b; import "./after-shift.ts";', true)).toEqual({
      specifiers: [{ specifier: "./after-shift.ts", kind: "import" }],
      issues: [],
      hasModuleSyntax: true,
      hasAmbientAugmentation: false,
    });
    expect(parseJsx("const a = <p>{x}</p>; export const y = 1;", true).hasModuleSyntax).toBe(true);
    const badJsxCases: [string, { kind: string; detail: string }[]][] = [
      ["export const a = <p>unclosed;", [{ kind: "syntax-error", detail: "unclosed JSX element" }]],
      [
        "<p>{import(dyn)}",
        [
          { kind: "syntax-error", detail: "unclosed JSX element" },
          { kind: "dynamic-import", detail: "import(dyn)" },
        ],
      ],
      ["<div><123</div>", [{ kind: "syntax-error", detail: "unclosed or ambiguous JSX element" }]],
      ["export const b = <div></span>;", [{ kind: "syntax-error", detail: "mismatched JSX closing tag" }]],
      ["export const h = <div></div x>;", [{ kind: "syntax-error", detail: "mismatched JSX closing tag" }]],
      ['export const c = <div title="unclosed>;', [{ kind: "syntax-error", detail: "unclosed JSX attribute" }]],
      ['export const d = <div a="1"', [{ kind: "syntax-error", detail: "unclosed JSX element" }]],
      [
        "export const e = <T extends Foo>(x: T) => x;",
        [{ kind: "syntax-error", detail: "ambiguous or invalid JSX tag syntax" }],
      ],
      ["export const f = <T,>(x: T) => x;", [{ kind: "syntax-error", detail: "ambiguous or invalid JSX tag syntax" }]],
      ["export const g = <div a=1 />;", [{ kind: "syntax-error", detail: "invalid JSX attribute value" }]],
    ];
    for (const [badJsx, expectedIssues] of badJsxCases) {
      expect(parseJsx(badJsx, true).issues, badJsx).toEqual(expectedIssues);
    }
  });

  test("ts affected provider enables JSX lexing for .tsx files and not for .tsx.ts files", async () => {
    const provider = createTsProvider();
    const jsxCfg = makeConfig({ pathsTests: ["test/**/*.test.ts"] });
    const cleanTsxOut = await provider.affected({
      changed: [{ path: "src/Comp.tsx", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(
        {
          "package.json": "{}",
          "src/Comp.tsx": "export const Comp = () => <p>Don't panic</p>;\n",
          "src/plain.tsx.ts": "export const id = <T extends string>(x: T) => x;\n",
          "test/comp.test.ts": 'import { Comp } from "../src/Comp.tsx"; void Comp;\n',
          "test/other.test.ts": 'import { id } from "../src/plain.tsx.ts"; void id;\n',
        },
        jsxCfg,
      ),
    });
    expect(cleanTsxOut.confidence).toBe("exact");
    expect(cleanTsxOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/comp.test.ts"]);

    const dynTsxOut = await provider.affected({
      changed: [{ path: "src/Comp.tsx", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(
        {
          "package.json": "{}",
          "src/Comp.tsx": "export const Comp = (dyn: string) => <p>It's {import(dyn)} and don't worry</p>;\n",
          "test/comp.test.ts": 'import { Comp } from "../src/Comp.tsx"; void Comp;\n',
          "test/other.test.ts": "export const o = 1;\n",
        },
        jsxCfg,
      ),
    });
    expect(dynTsxOut.confidence).toBe("heuristic");
    expect(dynTsxOut.forceFullReasons?.some((r: string) => r.includes("src/Comp.tsx"))).toBe(true);
  });

  test("parseTsSource normalizes non-dot triple-slash paths to ./ and distinguishes ASI regexes after import/export strings from division", async () => {
    const tsRef = parseTsSource(
      '/// <reference path="foo/bar.d.ts" />\n/// <reference path="../up.d.ts" />\n/// <reference path="/abs.d.ts" />\nexport const x = 1;\n',
    );
    expect(tsRef.specifiers).toEqual([
      { specifier: "./foo/bar.d.ts", kind: "type" },
      { specifier: "../up.d.ts", kind: "type" },
      { specifier: "/abs.d.ts", kind: "type" },
    ]);
    const slashlessReferenceEnv = await buildResolutionEnv(
      ["package.json", "src/a.ts", "src/foo/bar.d.ts"],
      async (p: string) =>
        p === "package.json" ? JSON.stringify({ dependencies: { foo: "^1.0.0" } }) : "export const x = 1;\n",
    );
    expect(resolveTsSpecifier("src/a.ts", "./foo/bar.d.ts", "type", slashlessReferenceEnv)).toEqual({
      status: "resolved",
      paths: ["src/foo/bar.d.ts"],
    });

    for (const asiSrc of [
      'import { a } from "./a.ts"\n/"/.test(s); import(dyn); /* " */',
      'import "./a.ts"\n/"/.test(s); import(dyn); /* " */',
      'import "./a.ts"\r/"/.test(s); import(dyn); /* " */',
      'import "./a.ts" /*\n*/ /"/.test(s); import(dyn); /* " */',
      'export * from "./a.ts"\n/"/.test(s); import(dyn); /* " */',
      'export { a } from "./a.ts" // comment\n/"/.test(s); import(dyn); /* " */',
    ]) {
      expect(parseTsSource(asiSrc).issues, asiSrc).toEqual([{ kind: "dynamic-import", detail: "import(dyn)" }]);
    }
    expect(parseTsSource('const q = "a" / import(dyn);').issues).toEqual([
      { kind: "dynamic-import", detail: "import(dyn)" },
    ]);
    expect(parseTsSource('import "./a.ts" / import("./same-line.ts") / 2;').specifiers).toEqual([
      { specifier: "./a.ts", kind: "import" },
      { specifier: "./same-line.ts", kind: "import" },
    ]);
    expect(
      parseTsSource('const x = 1;\nimport "./a.ts" /* inline */ / import("./after-blk.ts") / 2;').specifiers,
    ).toEqual([
      { specifier: "./a.ts", kind: "import" },
      { specifier: "./after-blk.ts", kind: "import" },
    ]);
    expect(parseTsSource('"only"\n/ import("./after-only.ts") / 2;').specifiers).toEqual([
      { specifier: "./after-only.ts", kind: "import" },
    ]);
    expect(parseTsSource('const s = "x"\n/ import("./after-eq.ts") / 2;').specifiers).toEqual([
      { specifier: "./after-eq.ts", kind: "import" },
    ]);
    expect(parseTsSource('return "x"\n/ import("./after-ret.ts") / 2;').specifiers).toEqual([
      { specifier: "./after-ret.ts", kind: "import" },
    ]);
  });

  function createLinksAndAssetsCfg() {
    return makeConfig({
      pathsTests: ["test/**/*.test.ts"],
      affected: {
        providers: ["ts"],
        globs: [
          {
            match: "test/skills.test.ts",
            target: "ts:test/skills.test.ts",
            runtimeAssets: ["skills/*.md"],
            test: ["pnpm", "exec", "vitest", "run", "test/skills.test.ts"],
          },
        ],
        links: [{ from: "assets/**", to: ["ts:test/linked.test.ts"] }],
      },
    });
  }

  test("ts affected provider forces full when a non-.d.ts file with declare global or declare module changes, and when its declare global is removed", async () => {
    const provider = createTsProvider();
    const cfg = createLinksAndAssetsCfg();
    const augCand = {
      "package.json": "{}",
      "src/aug.ts": "export const a = 1;\ndeclare global { interface Window { __x?: number } }\n",
      "src/modaug.ts": 'export const m = 1;\ndeclare module "vitest" { interface Assertion { custom(): void } }\n',
      "test/aug.test.ts": 'import { a } from "../src/aug.ts"; void a;\n',
      "test/other.test.ts": "export const o = 1;\n",
    };
    const globalEdited = await provider.affected({
      changed: [{ path: "src/aug.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(augCand, cfg),
    });
    expect(globalEdited.confidence).toBe("heuristic");
    expect(globalEdited.forceFullReasons?.some((r: string) => r.includes("src/aug.ts"))).toBe(true);

    const moduleEdited = await provider.affected({
      changed: [{ path: "src/modaug.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(augCand, cfg),
    });
    expect(moduleEdited.confidence).toBe("heuristic");
    expect(moduleEdited.forceFullReasons?.some((r: string) => r.includes("src/modaug.ts"))).toBe(true);

    const globalRemoved = await provider.affected({
      changed: [{ path: "src/aug.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo({ ...augCand, "src/aug.ts": "export const a = 2;\n" }, cfg, augCand),
    });
    expect(globalRemoved.confidence).toBe("heuristic");
    expect(globalRemoved.forceFullReasons?.some((r: string) => r.includes("src/aug.ts"))).toBe(true);
  });

  test("ts affected provider narrows to importing tests when only a statically imported .json file changes, and still claims it but no ignored .json file when an unrelated dynamic import fails closed", async () => {
    const provider = createTsProvider();
    const cfg = createLinksAndAssetsCfg();
    const jsonRepoFiles = {
      "package.json": "{}",
      "src/data.json": '{"v":1}\n',
      "src/reader.ts": 'import data from "./data.json"; export const v = data;\n',
      "test/reader.test.ts": 'import { v } from "../src/reader.ts"; void v;\n',
      "test/other.test.ts": "export const o = 1;\n",
    };
    const jsonOnlyOut = await provider.affected({
      changed: [{ path: "src/data.json", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(jsonRepoFiles, cfg),
    });
    expect(jsonOnlyOut.confidence).toBe("exact");
    expect(jsonOnlyOut.claimed).toEqual(["src/data.json"]);
    expect(jsonOnlyOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/reader.test.ts"]);
    expect(jsonOnlyOut.targets[0]?.reasons).toEqual(["src/data.json → src/reader.ts → test/reader.test.ts"]);

    const jsonFailClosedOut = await provider.affected({
      changed: [
        { path: "src/data.json", status: "M" },
        { path: "docs/ignored.json", status: "M" },
      ],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo({ ...jsonRepoFiles, "src/dyn.ts": "export const load = (x: string) => import(x);\n" }, cfg),
    });
    expect(jsonFailClosedOut.confidence).toBe("heuristic");
    expect(jsonFailClosedOut.claimed).toContain("src/data.json");
    expect(jsonFailClosedOut.claimed).not.toContain("docs/ignored.json");
  });

  test("ts affected provider seeds transitive static imports into target.files for linked and runtimeAssets test targets", async () => {
    const provider = createTsProvider();
    const cfg = createLinksAndAssetsCfg();
    const linkedAssetFiles = {
      "package.json": "{}",
      "skills/ship.md": "# ship\n",
      "assets/logo.txt": "logo\n",
      "src/skillHelper.ts": "export const sh = 1;\n",
      "src/linkHelper.ts": "export const lh = 1;\n",
      "test/skills.test.ts": 'import { sh } from "../src/skillHelper.ts"; void sh;\n',
      "test/linked.test.ts": 'import { lh } from "../src/linkHelper.ts"; void lh;\n',
    };
    const linkedAssetOut = await provider.affected({
      changed: [
        { path: "skills/ship.md", status: "M" },
        { path: "assets/logo.txt", status: "M" },
      ],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(linkedAssetFiles, cfg),
    });
    expect(linkedAssetOut.confidence).toBe("exact");
    expect(linkedAssetOut.targets.find((t: { id: string }) => t.id === "ts:test/skills.test.ts")?.files).toEqual([
      "skills/ship.md",
      "src/skillHelper.ts",
      "test/skills.test.ts",
    ]);
    expect(linkedAssetOut.targets.find((t: { id: string }) => t.id === "ts:test/linked.test.ts")?.files).toEqual([
      "assets/logo.txt",
      "src/linkHelper.ts",
      "test/linked.test.ts",
    ]);
  });

  test("resolveTsSpecifier resolves bidirectional JS, TS, .d.ts, .mjs/.d.mts, .cjs/.d.cts, and directory index sibling pairs", async () => {
    const siblingPairFiles: Record<string, string> = {
      "package.json": "{}",
      "src/use.ts": "export const u = 1;\n",
      "src/pair.js": "export const p = 1;\n",
      "src/pair.d.ts": "export declare const p: number;\n",
      "src/dual.ts": "export const d = 1;\n",
      "src/dual.js": "export const d = 1;\n",
      "src/tsdecl.ts": "export const t = 1;\n",
      "src/tsdecl.d.ts": "export declare const t: number;\n",
      "src/m.mjs": "export const m = 1;\n",
      "src/m.d.mts": "export declare const m: number;\n",
      "src/c.cjs": "module.exports = 1;\n",
      "src/c.d.cts": "export declare const c: number;\n",
      "src/dir/index.js": "export const i = 1;\n",
      "src/dir/index.d.ts": "export declare const i: number;\n",
      "src/tsmod/index.ts": "export const i = 1;\n",
      "src/tsmod/index.d.ts": "export declare const i: number;\n",
      "src/dir.js/index.ts": "export const j = 1;\n",
      "src/cfg.json": '{"ok":true}\n',
    };
    const siblingPairEnv = await buildResolutionEnv(
      Object.keys(siblingPairFiles).sort(),
      async (p: string) => siblingPairFiles[p],
    );
    expect(resolveTsSpecifier("src/use.ts", "./pair.js", "import", siblingPairEnv)).toEqual({
      status: "resolved",
      paths: ["src/pair.d.ts", "src/pair.js"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./pair", "import", siblingPairEnv)).toEqual({
      status: "resolved",
      paths: ["src/pair.d.ts", "src/pair.js"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./pair.d.ts", "type", siblingPairEnv)).toEqual({
      status: "resolved",
      paths: ["src/pair.d.ts", "src/pair.js"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./dual.js", "import", siblingPairEnv)).toEqual({
      status: "resolved",
      paths: ["src/dual.js", "src/dual.ts"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./tsdecl", "import", siblingPairEnv)).toEqual({
      status: "resolved",
      paths: ["src/tsdecl.d.ts", "src/tsdecl.ts"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./m.mjs", "import", siblingPairEnv)).toEqual({
      status: "resolved",
      paths: ["src/m.d.mts", "src/m.mjs"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./c.cjs", "require", siblingPairEnv)).toEqual({
      status: "resolved",
      paths: ["src/c.cjs", "src/c.d.cts"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./dir", "import", siblingPairEnv)).toEqual({
      status: "resolved",
      paths: ["src/dir/index.d.ts", "src/dir/index.js"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./tsmod", "import", siblingPairEnv)).toEqual({
      status: "resolved",
      paths: ["src/tsmod/index.d.ts", "src/tsmod/index.ts"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./dir.js", "import", siblingPairEnv)).toEqual({
      status: "resolved",
      paths: ["src/dir.js/index.ts"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./cfg", "import", siblingPairEnv)).toEqual({
      status: "resolved",
      paths: ["src/cfg.json"],
    });
  });

  test("resolveTsSpecifier evaluates structural exports and imports fallback arrays and active condition branches", async () => {
    const conditionFiles: Record<string, string> = {
      "package.json": JSON.stringify({
        name: "root-conditions",
        workspaces: ["pkgs/*"],
        imports: {
          "#bad-cond": { node: "./src/missing.ts", default: "./src/ok.ts" },
          "#good-arr": ["./src/missing.ts", "./src/ok.ts"],
        },
      }),
      "src/ok.ts": "export const ok = 1;\n",
      "pkgs/partial/package.json": JSON.stringify({
        name: "@conditions/partial",
        exports: {
          ".": { types: "./dist/missing.d.ts", import: "./src/index.ts" },
          "./split": { import: "./src/esm.ts", require: "./dist/missing.cjs" },
          "./fallback": { types: ["./dist/missing.d.ts", "./src/index.ts"], import: "./src/index.ts" },
          "./all-miss": ["./dist/a.js", "./dist/b.js"],
          "./arr-sort": ["./src/z.ts", "./src/a.ts"],
          "./nested-arr-miss": { types: ["./dist/missing.d.ts"], import: "./src/index.ts" },
          "./nested-inactive": { types: { require: "./src/esm.ts" }, import: "./src/index.ts" },
        },
      }),
      "pkgs/partial/src/index.ts": "export const i = 1;\n",
      "pkgs/partial/src/esm.ts": "export const e = 1;\n",
      "pkgs/partial/src/a.ts": "export const a = 1;\n",
      "pkgs/partial/src/z.ts": "export const z = 1;\n",
      "pkgs/legacy-fb/package.json": JSON.stringify({
        name: "@conditions/legacy-fb",
        module: "./dist/missing.js",
        main: "./src/entry.ts",
      }),
      "pkgs/legacy-fb/src/entry.ts": "export const entry = 1;\n",
    };
    const conditionEnv = await buildResolutionEnv(
      Object.keys(conditionFiles).sort(),
      async (p: string) => conditionFiles[p],
    );
    expect(resolveTsSpecifier("src/ok.ts", "@conditions/partial", "import", conditionEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/ok.ts", "@conditions/partial/split", "import", conditionEnv)).toEqual({
      status: "resolved",
      paths: ["pkgs/partial/src/esm.ts"],
    });
    expect(resolveTsSpecifier("src/ok.ts", "@conditions/partial/split", "require", conditionEnv).status).toBe(
      "unresolved",
    );
    expect(resolveTsSpecifier("src/ok.ts", "@conditions/partial/split", "type", conditionEnv).status).toBe(
      "unresolved",
    );
    expect(resolveTsSpecifier("src/ok.ts", "@conditions/partial/fallback", "import", conditionEnv)).toEqual({
      status: "resolved",
      paths: ["pkgs/partial/src/index.ts"],
    });
    expect(resolveTsSpecifier("src/ok.ts", "@conditions/partial/all-miss", "import", conditionEnv).status).toBe(
      "unresolved",
    );
    expect(resolveTsSpecifier("src/ok.ts", "@conditions/partial/arr-sort", "import", conditionEnv)).toEqual({
      status: "resolved",
      paths: ["pkgs/partial/src/a.ts", "pkgs/partial/src/z.ts"],
    });
    expect(resolveTsSpecifier("src/ok.ts", "@conditions/partial/nested-arr-miss", "import", conditionEnv).status).toBe(
      "unresolved",
    );
    expect(resolveTsSpecifier("src/ok.ts", "@conditions/partial/nested-inactive", "import", conditionEnv).status).toBe(
      "unresolved",
    );
    expect(resolveTsSpecifier("src/ok.ts", "@conditions/legacy-fb", "import", conditionEnv)).toEqual({
      status: "resolved",
      paths: ["pkgs/legacy-fb/src/entry.ts"],
    });
    expect(resolveTsSpecifier("src/ok.ts", "#bad-cond", "import", conditionEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/ok.ts", "#good-arr", "import", conditionEnv)).toEqual({
      status: "resolved",
      paths: ["src/ok.ts"],
    });
  });

  test("evaluateTsCompilerProjects and buildResolutionEnv anchor globs for root tsconfig include/exclude and package.json workspaces", async () => {
    const anchoredWorkspaceFiles: Record<string, string> = {
      "package.json": JSON.stringify({ name: "ws-root", workspaces: ["pkg-*"] }),
      "pkg-a/package.json": JSON.stringify({ name: "@ws/root-a", main: "./index.ts" }),
      "pkg-a/index.ts": "export const a = 1;\n",
      "nested/pkg-b/package.json": JSON.stringify({ name: "@ws/nested-b", main: "./index.ts" }),
      "nested/pkg-b/index.ts": "export const b = 1;\n",
      "src/use.ts": "export const u = 1;\n",
    };
    const anchoredWorkspaceEnv = await buildResolutionEnv(
      Object.keys(anchoredWorkspaceFiles).sort(),
      async (p: string) => anchoredWorkspaceFiles[p],
    );
    expect(resolveTsSpecifier("src/use.ts", "@ws/root-a", "import", anchoredWorkspaceEnv)).toEqual({
      status: "resolved",
      paths: ["pkg-a/index.ts"],
    });
    expect(resolveTsSpecifier("src/use.ts", "@ws/nested-b", "import", anchoredWorkspaceEnv).status).toBe("unresolved");

    const anchoredProjectFiles: Record<string, string> = {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        include: ["*.ts", "sub/**/*.ts"],
        exclude: ["dist"],
        references: [{ path: "./packages/a" }],
      }),
      "root.ts": "export const r = 1;\n",
      "dist/gen.ts": "export const g = 1;\n",
      "sub/dist/keep.ts": "export const k = 1;\n",
      "packages/a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, include: ["*.ts"] }),
      "packages/a/a.ts": "export const a = 1;\n",
    };
    const anchoredProjectEnv = await buildResolutionEnv(
      Object.keys(anchoredProjectFiles).sort(),
      async (p: string) => anchoredProjectFiles[p],
    );
    const anchoredProjectRes = evaluateTsCompilerProjects({
      env: anchoredProjectEnv,
      allFiles: Object.keys(anchoredProjectFiles).sort(),
      forwardEdges: new Map(),
      touches: [{ path: "sub/dist/keep.ts", tag: "changed" }],
      config: makeConfig(),
    });
    expect(anchoredProjectRes.status).toBe("verified");
    const rootProj = anchoredProjectRes.targets.find((t: { id: string }) => t.id === "ts:project:root");
    expect(rootProj?.files).toContain("root.ts");
    expect(rootProj?.files).toContain("sub/dist/keep.ts");
    expect(rootProj?.files).not.toContain("dist/gen.ts");
    expect(rootProj?.files).not.toContain("packages/a/a.ts");
  });

  test("evaluateTsCompilerProjects verifies configured affected.typecheck.projects -p/--project flags, rejects empty or dash-prefixed paths, and falls back when a project is missing", async () => {
    const configuredProjectFiles: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./packages/a" }, { path: "./packages/b" }] }),
      "packages/a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "packages/a/a.ts": "export const a = 1;\n",
      "packages/b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "packages/b/b.ts": "export const b = 1;\n",
    };
    const configuredProjectEnv = await buildResolutionEnv(
      Object.keys(configuredProjectFiles).sort(),
      async (p: string) => configuredProjectFiles[p],
    );
    const runWithCommands = (
      cmdA: string[],
      cmdB: string[] = ["pnpm", "exec", "tsrs", "--noEmit", "--project=packages/b"],
    ) =>
      evaluateTsCompilerProjects({
        env: configuredProjectEnv,
        allFiles: Object.keys(configuredProjectFiles).sort(),
        forwardEdges: new Map(),
        touches: [{ path: "packages/a/a.ts", tag: "changed" }],
        config: makeConfig({
          affected: {
            typecheck: {
              mode: "verified-projects",
              projects: [
                { id: "packages/a", root: "packages/a", match: ["packages/a/**"], command: cmdA },
                { id: "packages/b", root: "packages/b", match: ["packages/b/**"], command: cmdB },
              ],
            },
          },
        }),
      });
    expect(runWithCommands(["pnpm", "exec", "tsrs", "--noEmit", "-p", "./packages/a"]).status).toBe("verified");
    expect(runWithCommands(["pnpm", "exec", "tsrs", "--noEmit", "--project", "packages/a/"]).status).toBe("verified");
    expect(runWithCommands(["pnpm", "exec", "tsrs", "--noEmit", "-p=packages/a/tsconfig.json"]).status).toBe(
      "verified",
    );
    for (const badCmd of [
      ["pnpm", "exec", "tsrs", "--noEmit"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/b/tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/a/tsconfig.json", "-p", "packages/b/tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/b/tsconfig.json", "-p", "packages/a/tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "../escape/tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p="],
    ]) {
      expect(runWithCommands(badCmd).status, badCmd.join(" ")).toBe("unavailable");
    }
    expect(
      evaluateTsCompilerProjects({
        env: configuredProjectEnv,
        allFiles: Object.keys(configuredProjectFiles).sort(),
        forwardEdges: new Map(),
        touches: [{ path: "packages/a/a.ts", tag: "changed" }],
        config: makeConfig({
          affected: {
            typecheck: {
              mode: "verified-projects",
              projects: [
                {
                  id: "packages/a",
                  root: "packages/a",
                  match: ["packages/a/**"],
                  command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/a"],
                },
              ],
            },
          },
        }),
      }).status,
    ).toBe("unavailable");

    const dashNameFiles: Record<string, string> = {
      "tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        include: ["root.ts"],
        references: [{ path: "./-a" }, { path: "./a-" }],
      }),
      "root.ts": "export const r = 1;\n",
      "-a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "-a/x.ts": "export const x = 1;\n",
      "a-/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "a-/y.ts": "export const y = 1;\n",
    };
    const dashNameEnv = await buildResolutionEnv(
      Object.keys(dashNameFiles).sort(),
      async (p: string) => dashNameFiles[p],
    );
    const runWithDashNames = (rootCmd: string[], dashCmd: string[], suffixCmd: string[]) =>
      evaluateTsCompilerProjects({
        env: dashNameEnv,
        allFiles: Object.keys(dashNameFiles).sort(),
        forwardEdges: new Map(),
        touches: [{ path: "root.ts", tag: "changed" }],
        config: makeConfig({
          affected: {
            typecheck: {
              mode: "verified-projects",
              projects: [
                { id: "root", root: ".", match: ["root.ts"], command: rootCmd },
                { id: "-a", root: "-a", match: ["-a/**"], command: dashCmd },
                { id: "a-", root: "a-", match: ["a-/**"], command: suffixCmd },
              ],
            },
          },
        }),
      });
    expect(
      runWithDashNames(
        ["pnpm", "exec", "tsrs", "--noEmit", "-p=."],
        ["pnpm", "exec", "tsrs", "--noEmit", "-p", "./-a"],
        ["pnpm", "exec", "tsrs", "--noEmit", "-p", "a-"],
      ).status,
    ).toBe("verified");
    expect(
      runWithDashNames(
        ["pnpm", "exec", "tsrs", "--noEmit", "-p="],
        ["pnpm", "exec", "tsrs", "--noEmit", "-p", "./-a"],
        ["pnpm", "exec", "tsrs", "--noEmit", "-p", "a-"],
      ).status,
    ).toBe("unavailable");
    expect(
      runWithDashNames(
        ["pnpm", "exec", "tsrs", "--noEmit", "-p=."],
        ["pnpm", "exec", "tsrs", "--noEmit", "-p", "-a"],
        ["pnpm", "exec", "tsrs", "--noEmit", "-p", "a-"],
      ).status,
    ).toBe("unavailable");
  });

  test("buildResolutionEnv and evaluateTsCompilerProjects fail closed on invalid extends, non-object deno imports, duplicate workspaces, and escaping excludes", async () => {
    const invalidConfigFiles: Record<string, string> = {
      "package.json": JSON.stringify({ name: "root-duplicate", workspaces: ["pkgs/*"] }),
      "pkgs/a/package.json": JSON.stringify({ name: "@workspace/dup" }),
      "pkgs/b/package.json": JSON.stringify({ name: "@workspace/dup" }),
      "tsconfig.base.json": JSON.stringify({ compilerOptions: {} }),
      "tsconfig.json": JSON.stringify({ extends: 123 }),
      "pkgs/a/tsconfig.json": JSON.stringify({ extends: ["../../tsconfig.base.json", 42] }),
      "deno.json": JSON.stringify({ imports: ["bad"] }),
    };
    const invalidConfigEnv = await buildResolutionEnv(
      Object.keys(invalidConfigFiles).sort(),
      async (p: string) => invalidConfigFiles[p],
    );
    expect(
      invalidConfigEnv.configIssues.some((m: string) =>
        m.includes("invalid non-string tsconfig extends in tsconfig.json"),
      ),
    ).toBe(true);
    expect(
      invalidConfigEnv.configIssues.some((m: string) =>
        m.includes("invalid non-string tsconfig extends entry in pkgs/a/tsconfig.json"),
      ),
    ).toBe(true);
    expect(
      invalidConfigEnv.configIssues.some((m: string) =>
        m.includes('duplicate workspace package name "@workspace/dup"'),
      ),
    ).toBe(true);
    expect(invalidConfigEnv.denoIssues.some((m: string) => m.includes("non-object deno imports"))).toBe(true);

    const escapingExcludeFiles: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, exclude: ["../b"] }),
      "a/a.ts": "export const a = 1;\n",
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "b/b.ts": "export const b = 1;\n",
    };
    const escapingExcludeEnv = await buildResolutionEnv(
      Object.keys(escapingExcludeFiles).sort(),
      async (p: string) => escapingExcludeFiles[p],
    );
    const escapingExcludeRes = evaluateTsCompilerProjects({
      env: escapingExcludeEnv,
      allFiles: Object.keys(escapingExcludeFiles).sort(),
      forwardEdges: new Map(),
      touches: [{ path: "a/a.ts", tag: "changed" }],
      config: makeConfig(),
    });
    expect(escapingExcludeRes.status).toBe("unavailable");
    expect(escapingExcludeRes.reason).toContain("out-of-project");
  });

  test("evaluateTsCompilerProjects reports the first reverse dependent in sorted order as the reason chain when references are listed out of order", async () => {
    const sortDagFiles: Record<string, string> = {
      "a-sol/tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "../p/z" }, { path: "../p/a" }, { path: "../p/base" }, { path: "../p/top" }],
      }),
      "p/base/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "p/base/index.ts": "export const b = 1;\n",
      "p/z/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        references: [{ path: "../base" }],
      }),
      "p/z/index.ts": "export const z = 1;\n",
      "p/a/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        references: [{ path: "../base" }],
      }),
      "p/a/index.ts": "export const a = 1;\n",
      "p/top/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        references: [{ path: "../z" }, { path: "../a" }],
      }),
      "p/top/index.ts": "export const t = 1;\n",
    };
    const sortDagEnv = await buildResolutionEnv(Object.keys(sortDagFiles).sort(), async (p: string) => sortDagFiles[p]);
    const sortDagRes = evaluateTsCompilerProjects({
      env: sortDagEnv,
      allFiles: Object.keys(sortDagFiles).sort(),
      forwardEdges: new Map(),
      touches: [{ path: "p/base/index.ts", tag: "changed" }],
      config: makeConfig(),
    });
    expect(sortDagRes.status).toBe("verified");
    expect(sortDagRes.targets.find((t: { id: string }) => t.id === "ts:project:p/top")?.reasons).toEqual([
      "p/base/index.ts → p/base/tsconfig.json → p/a/tsconfig.json → p/top/tsconfig.json (project-reference)",
    ]);
  });

  test("evaluateTsCompilerProjects verifies a 24-level diamond DAG of 73 projects within the CPU budget, where a naive walk would follow 2^24 (16.7 million) paths", async () => {
    const dagFiles: Record<string, string> = {};
    const allRefs: { path: string }[] = [];
    for (let lvl = 0; lvl <= 24; lvl += 1) {
      const m = `p/m${String(lvl)}`;
      allRefs.push({ path: `./${m}` });
      dagFiles[`${m}/tsconfig.json`] = JSON.stringify({
        compilerOptions: { composite: true },
        ...(lvl > 0 ? { references: [{ path: `../l${String(lvl - 1)}` }, { path: `../r${String(lvl - 1)}` }] } : {}),
      });
      dagFiles[`${m}/index.ts`] = `export const v = ${String(lvl)};\n`;
      if (lvl < 24) {
        for (const side of ["l", "r"]) {
          const s = `p/${side}${String(lvl)}`;
          allRefs.push({ path: `./${s}` });
          dagFiles[`${s}/tsconfig.json`] = JSON.stringify({
            compilerOptions: { composite: true },
            references: [{ path: `../m${String(lvl)}` }],
          });
          dagFiles[`${s}/index.ts`] = `export const s = ${String(lvl)};\n`;
        }
      }
    }
    dagFiles["tsconfig.json"] = JSON.stringify({ files: [], references: allRefs });
    const dagEnv = await buildResolutionEnv(Object.keys(dagFiles).sort(), async (p: string) => dagFiles[p]);
    let dagRes!: ReturnType<typeof evaluateTsCompilerProjects>;
    const dagCpuMs = measureCpuMs(() => {
      dagRes = evaluateTsCompilerProjects({
        env: dagEnv,
        allFiles: Object.keys(dagFiles).sort(),
        forwardEdges: new Map([["p/m24/index.ts", new Set(["p/m0/index.ts"])]]),
        touches: [{ path: "p/m0/index.ts", tag: "changed" }],
        config: makeConfig(),
      });
    });
    expectWithinCpuBudget(dagCpuMs, { localMs: 1000, ciOrCoverageMs: 6000, skipUnderStryker: true });
    expect(dagRes.status).toBe("verified");
    expect(dagRes.targets.length).toBe(73);
  });
});
