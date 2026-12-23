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

describe("Ticket 14 adversarial review hardening — Findings 1–12 & Nits 1–6", () => {
  test("Finding 1: top-level referencing project, root project with sources, unreferenced sibling tsconfig, unloaded ref target, and owned<->unowned edges", async () => {
    const cfg = makeConfig();
    const runProj = async (
      files: Record<string, string>,
      touches: { path: string; tag: "changed" | "deleted" | "renamed-from" | "renamed-to" }[],
      forwardEdges: Map<string, Set<string>> = new Map(),
      config: SupermanConfig = cfg,
    ) => {
      const all = Object.keys(files).sort();
      const env = await buildResolutionEnv(all, async (p: string) => files[p]);
      return evaluateTsCompilerProjects({ env, allFiles: all, forwardEdges, touches, config });
    };

    // 1a. Top-level referencing project (no root solution): packages/app -> packages/lib -> packages/core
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

    // 1b. Root tsconfig with own sources (`include: ["src/**/*.ts"]`) + references is concrete, NOT solution-only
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

    // 1c. Unreferenced sibling tsconfig fails closed (unavailable)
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

    // 1d. Referenced target whose filename is not loaded in env.tsconfigs (e.g. non-tsconfig.*.json custom ref) fails safely without crash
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

    // 1e. Owned -> unowned AND unowned -> owned TS/JS edges fail closed (while owned -> non-TS .json is permitted)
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

  test("Finding 2: directory include/exclude expansion, inherited include/exclude/files, disableSourceOfProjectReferenceRedirect, and strict tsrs argv validation", async () => {
    const cfg = makeConfig();
    const runProj = async (
      files: Record<string, string>,
      touches: { path: string; tag: "changed" | "deleted" | "renamed-from" | "renamed-to" }[],
      config: SupermanConfig = cfg,
    ) => {
      const all = Object.keys(files).sort();
      const env = await buildResolutionEnv(all, async (p: string) => files[p]);
      return evaluateTsCompilerProjects({ env, allFiles: all, forwardEdges: new Map(), touches, config });
    };

    // 2a. Directory include ("src", "./src/") & directory exclude ("dist") + inherited include/exclude from base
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

    // 2b. Non-string entry in include/exclude/files records configIssue (fail closed)
    const badIncludeEnv = await buildResolutionEnv(["tsconfig.json"], async () =>
      JSON.stringify({ include: ["src", 42] }),
    );
    expect(badIncludeEnv.configIssues.some((m: string) => m.includes("include"))).toBe(true);
    const badFilesEnv = await buildResolutionEnv(["tsconfig.json"], async () => JSON.stringify({ files: [123] }));
    expect(badFilesEnv.configIssues.some((m: string) => m.includes("files"))).toBe(true);
    const badExcludeEnv = await buildResolutionEnv(["tsconfig.json"], async () => JSON.stringify({ exclude: [null] }));
    expect(badExcludeEnv.configIssues.some((m: string) => m.includes("exclude"))).toBe(true);

    // 2c. disableSourceOfProjectReferenceRedirect: true fails unavailable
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

    // 2d. Strict tsrs argv checks: require --noEmit; reject --fast=true, -b, --build, -p=..., --project=...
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
        makeConfig({ gates: { typecheck: badArgv } }),
      );
      expect(r.status, JSON.stringify(badArgv)).toBe("unavailable");
    }
  });

  test("Finding 3 & Finding 4: diverged base never reuses stale parse, and unreadable blobs fail closed across ts.ts and tsResolve.ts", async () => {
    const provider = createTsProvider();
    const cfg = makeConfig({ pathsTests: ["test/**/*.test.ts"] });

    // Finding 3: base (`main`) diverged from merge-base so `src/mid.ts` differs between BASE and HEAD even though NOT in `changed`!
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

    // Finding 4a: unreadable source file in ts.ts fails closed (heuristic + forceFullReasons)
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

    // Finding 4b: unreadable package.json, deno.json, pnpm-workspace.yaml record issues in tsResolve.ts
    const unreadEnv = await buildResolutionEnv(
      ["package.json", "deno.json", "pnpm-workspace.yaml"],
      async () => undefined,
    );
    expect(unreadEnv.configIssues).toContain("unreadable package.json: package.json");
    expect(unreadEnv.configIssues).toContain("unreadable pnpm-workspace.yaml");
    expect(unreadEnv.denoIssues).toContain("unreadable deno configuration: deno.json");
  });

  test("Finding 5 & Nit 6: multi-char operators (++/--/?.), JSX closing tags, regex after } / if(...), createRequire / aliased require, and triple-slash types", () => {
    // 5a. Postfix ++ / -- before / is division, NOT regex literal
    expect(
      parseTsSource('const a = x++ / import("./after-inc.ts"); const b = y-- / import("./after-dec.ts");').specifiers,
    ).toEqual([
      { specifier: "./after-inc.ts", kind: "import" },
      { specifier: "./after-dec.ts", kind: "import" },
    ]);
    // Optional chaining ?.import is property access, NOT dynamic import
    expect(parseTsSource('obj?.import("./not-real.ts"); obj?.require("./not-req.cjs");').specifiers).toEqual([]);
    expect(parseTsSource("obj?.import(x);").issues).toEqual([]);

    // 5b. JSX closing tags `</tag>` & `</>` never start a regex literal swallowing imports
    const jsxDyn = parseTsSource("export const C = () => <><b>x</b>{import(dyn)}<i>y</i></>;");
    expect(jsxDyn.issues).toEqual([{ kind: "dynamic-import", detail: "import(dyn)" }]);
    const jsxLit = parseTsSource(
      'export const D = () => <span>label</span><button onClick={() => import("acme-modal")}>Go</button>;',
    );
    expect(jsxLit.specifiers).toEqual([{ specifier: "acme-modal", kind: "import" }]);
    expect(jsxLit.issues).toEqual([]);

    // 5c. Regex literal after statement-block `}` and after `if (cond)` / `while (cond)` / `for (const x of y)`
    const afterBrace = parseTsSource('function f() {}\n/`/.test(s); import { a } from "./a.ts"; // `');
    expect(afterBrace.specifiers).toEqual([{ specifier: "./a.ts", kind: "import" }]);
    expect(afterBrace.issues).toEqual([]);

    const afterIf = parseTsSource('if (cond) /"/.test(s); import(dyn); /* " */');
    expect(afterIf.issues).toEqual([{ kind: "dynamic-import", detail: "import(dyn)" }]);

    const afterWhile = parseTsSource('while (ok) /"/.test(s); import "./w.ts"; // "');
    expect(afterWhile.specifiers).toEqual([{ specifier: "./w.ts", kind: "import" }]);

    // Parenthesized expression `(a + b) / ...` still parses `/` as division, NOT regex!
    const afterExprParen = parseTsSource('const q = (a + b) / import("./div.ts");');
    expect(afterExprParen.specifiers).toEqual([{ specifier: "./div.ts", kind: "import" }]);

    // 5d. createRequire & aliased require / aliased require.resolve fail closed as dynamic-require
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
    // Object property key `{ require: "./cjs.cjs" }` or `interface X { require?: string }` is NOT aliased require
    expect(parseTsSource('const o = { require: "./cjs.cjs" }; interface X { require?: string }').issues).toEqual([]);

    // Nit 6: triple-slash reference types directive extracted as type specifier
    expect(parseTsSource('/// <reference types="./my-types" />\n/// <reference types="node" />\n').specifiers).toEqual([
      { specifier: "./my-types", kind: "type" },
      { specifier: "node", kind: "type" },
    ]);
  });

  test("Finding 6, 7, 8, 9 & Nits 3, 4: arbitrary extends basenames, workspace/file/link deps, flow-style pnpm-workspace, custom deno importMap, multi-condition exports, trailing slash, root baseUrl, and longest-prefix/duplicate deno aliases", async () => {
    const files: Record<string, string> = {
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
      // Finding 6: extends targeting arbitrary non-tsconfig.*.json filenames
      "config/base.json": JSON.stringify({ compilerOptions: { paths: { "@arb/*": ["../src/*"] } } }),
      "packages/app/tsconfig-base.json": JSON.stringify({ extends: "../../config/base.json" }),
      "packages/app/tsconfig.json": JSON.stringify({ extends: "./tsconfig-base.json" }),
      "packages/app/use.ts": "export const u = 1;\n",
      "packages/rootbase/tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: "../.." } }),
      "packages/rootbase/use.ts": "export const rb = 1;\n",
      "src/hit.ts": "export const h = 1;\n",
      "src/dir/index.ts": "export const idx = 1;\n",
      "rootfile.ts": "export const rf = 1;\n",
      // Finding 8 & Nit 4: custom-named deno importMap + longest-prefix alias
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

    const env = await buildResolutionEnv(Object.keys(files).sort(), async (p: string) => files[p]);

    // Finding 6: arbitrary extends chain resolved and inherited `@arb/*`!
    expect(resolveTsSpecifier("packages/app/use.ts", "@arb/hit", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/hit.ts"],
    });
    // Nit 3: `baseUrl: "../.."` from `packages/app` resolves to repo root `""`, and trailing slash `import "./dir/"` resolves!
    expect(joinRepoDir("packages/rootbase", "../..")).toBe("");
    expect(resolveTsSpecifier("packages/rootbase/use.ts", "rootfile", "import", env)).toEqual({
      status: "resolved",
      paths: ["rootfile.ts"],
    });
    expect(resolveTsSpecifier("src/hit.ts", "./dir/", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/dir/index.ts"],
    });

    // Finding 7: workspace:/file:/link:/portal: are NEVER treated as external; flow-style pnpm-workspace.yaml works!
    expect(resolveTsSpecifier("src/hit.ts", "real-npm", "import", env)).toEqual({ status: "external" });
    for (const localDep of ["local-ws", "local-file", "local-link", "local-portal", "skipped-pkg"]) {
      expect(resolveTsSpecifier("src/hit.ts", localDep, "import", env).status, localDep).toBe("unresolved");
    }

    // Finding 8: custom-named deno importMap `./maps/custom.json` WAS parsed and caught `scopes` and `jsr:`!
    expect(env.denoIssues.some((m: string) => m.includes("scopes") && m.includes("maps/custom.json"))).toBe(true);
    expect(env.denoIssues.some((m: string) => m.includes("jsr:@std/path@1") && m.includes("maps/custom.json"))).toBe(
      true,
    );
    // Nit 4: longest prefix `@p/sub/` beats `@p/`!
    expect(resolveTsSpecifier("src/hit.ts", "@p/sub/x.ts", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/sub/x.ts"],
    });

    // Finding 9: package.json exports emits ALL matching condition targets (types + deno + node + unknown development; NOT require for import)
    expect(resolveTsSpecifier("src/hit.ts", "multi-cond", "import", env)).toEqual({
      status: "resolved",
      paths: ["pkgs/multi/deno.ts", "pkgs/multi/dev.ts", "pkgs/multi/node.ts", "pkgs/multi/types.d.ts"],
    });
    expect(resolveTsSpecifier("src/hit.ts", "multi-cond", "require", env)).toEqual({
      status: "resolved",
      paths: ["pkgs/multi/cjs.cjs", "pkgs/multi/dev.ts", "pkgs/multi/node.ts", "pkgs/multi/types.d.ts"],
    });

    // Finding 7b: unmodeled pnpm-workspace.yaml syntax emits configIssue
    const badWsEnv = await buildResolutionEnv(["pnpm-workspace.yaml"], async () => "packages: *anchor\n");
    expect(badWsEnv.configIssues.some((m: string) => m.includes("pnpm-workspace.yaml"))).toBe(true);
    const badIndentedWsEnv = await buildResolutionEnv(
      ["pnpm-workspace.yaml"],
      async () => "packages:\n  nestedKey: value\n",
    );
    expect(badIndentedWsEnv.configIssues.some((m: string) => m.includes("pnpm-workspace.yaml"))).toBe(true);

    // Finding 8b & Nit 4b: non-string importMap and conflicting duplicate deno alias across multiple deno.json files fail closed
    const badDenoEnv = await buildResolutionEnv(["a/deno.json", "b/deno.json", "c/deno.json"], async (p: string) => {
      if (p === "a/deno.json") return JSON.stringify({ importMap: 123, imports: { "@dup/": "./one/" } });
      if (p === "b/deno.json") return JSON.stringify({ imports: { "@dup/": "./two/" } });
      return JSON.stringify({ imports: { "@dup/": "./one/" } });
    });
    expect(badDenoEnv.denoIssues.some((m: string) => m.includes("non-string deno importMap"))).toBe(true);
    expect(badDenoEnv.denoIssues.some((m: string) => m.includes("conflicting duplicate"))).toBe(true);
  });

  test("Finding 10, 11, 12 & Nits 1, 5: ambient .d.ts top-level/augmentation detection, >1 JSON leaf transitive inputs, links claiming & missing ts: target, deterministic BFS order, and candidateFiles-only ruleTestArgv", async () => {
    const provider = createTsProvider();
    const cfg = makeConfig({ pathsTests: ["test/**/*.test.ts"] });

    // Finding 10a: `declare namespace { export ... }` and `interface Tool { import: boolean }` do NOT set hasModuleSyntax!
    expect(parseTsSource("declare namespace Foo { export const x: number; }\n").hasModuleSyntax).toBe(false);
    expect(parseTsSource("interface Tool { import: boolean; export: string; }\n").hasModuleSyntax).toBe(false);
    expect(parseTsSource("export {}; declare global { interface Window { x: number } }\n").hasAmbientAugmentation).toBe(
      true,
    );
    expect(parseTsSource('export {}; declare module "foo" { export const y: number; }\n').hasAmbientAugmentation).toBe(
      true,
    );

    // Finding 10b: ambient `.d.ts` EVEN WHEN referenced via `/// <reference path>` AND modular `.d.ts` with `declare global` BOTH force full!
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

    // Finding 11: importing >1 non-TS/JS (.json) files does NOT truncate target.files!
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

    // Finding 12: affected.links does NOT claim touch.path when 0 targets emitted, and missing `ts:` link target forces full!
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

    // Nit 1: Deterministic BFS reason chain regardless of reverse insertion order (a.ts <- b.ts & z.ts <- t.test.ts always picks `a.ts → b.ts → t.test.ts`)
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

    // Nit 5: ruleTestArgv uses candidateFiles only (never emits a deleted test file in argv!)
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

  test("Nit 2: gitDiff readVerifiedWorktreeBlob uses lstatSync (rejects symlinks and >16MiB blobs, accepts exact 16MiB blob)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-gitdiff-lstat-"));
    dirs.push(cwd);
    const MAX_BYTES = 16 * 1024 * 1024;
    mkdirSync(dirname(join(cwd, "src/real.ts")), { recursive: true });
    const targetContent = "export const t = 1;\n";
    writeFileSync(join(cwd, "src/real.ts"), targetContent, "utf8");
    symlinkSync("real.ts", join(cwd, "src/sym.ts"));
    writeFileSync(join(cwd, "src/exact.ts"), "", "utf8");
    truncateSync(join(cwd, "src/exact.ts"), MAX_BYTES);
    writeFileSync(join(cwd, "src/over.ts"), "", "utf8");
    truncateSync(join(cwd, "src/over.ts"), MAX_BYTES + 1);

    const realOid = gitBlobSha1(Buffer.from(targetContent, "utf8"));
    const exactOid = gitBlobSha1(Buffer.alloc(MAX_BYTES));
    const overOid = gitBlobSha1(Buffer.alloc(MAX_BYTES + 1));
    const missingOid = gitBlobSha1(Buffer.from("missing-on-disk\n", "utf8"));
    const baseSha = "1".repeat(40);
    const headSha = "2".repeat(40);
    const treeOut =
      [
        `100644 blob ${realOid}\tsrc/sym.ts`,
        `100644 blob ${exactOid}\tsrc/exact.ts`,
        `100644 blob ${overOid}\tsrc/over.ts`,
        `100644 blob ${missingOid}\tsrc/missing-on-disk.ts`,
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
    if (!diff.ok) return;

    // Symlink MUST NOT be read from worktree even though its target matches realOid -> falls back to git show!
    expect(await diff.diff.readBlob(headSha, "src/sym.ts")).toBe("from-git-show");
    expect(showCalls).toContain(`${headSha}:src/sym.ts`);

    // Exact 16 MiB file IS accepted via fast path (no git show)!
    const exactText = await diff.diff.readBlob(headSha, "src/exact.ts");
    expect(exactText?.length).toBe(MAX_BYTES);
    expect(showCalls).not.toContain(`${headSha}:src/exact.ts`);

    // 16 MiB + 1 byte file MUST skip worktree readFileSync -> falls back to git show!
    expect(await diff.diff.readBlob(headSha, "src/over.ts")).toBe("from-git-show");
    expect(showCalls).toContain(`${headSha}:src/over.ts`);

    // Missing file on disk enters lstatSync catch and falls back to git show!
    expect(await diff.diff.readBlob(headSha, "src/missing-on-disk.ts")).toBe("from-git-show");
    expect(showCalls).toContain(`${headSha}:src/missing-on-disk.ts`);

    // Files absent from revObjects invoke showBlob with revision vs "" for STAGED
    expect(await diff.diff.readBlob(headSha, "src/not-in-tree.ts")).toBe("from-git-show");
    expect(showCalls).toContain(`${headSha}:src/not-in-tree.ts`);
    expect(await diff.diff.readBlob("STAGED", "src/not-in-staged.ts")).toBe("from-git-show");
    expect(showCalls).toContain(":src/not-in-staged.ts");
  });

  test("kills exact hardening boundary mutants across ts, tsParser, tsProjects, and tsResolve", async () => {
    const provider = createTsProvider();
    const cfg = makeConfig({ pathsTests: ["test/**/*.test.ts"] });

    // --- ts.ts L98: partial deletion of multi-target export MUST still fail closed (every vs some) ---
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

    // --- ts.ts L119: allNodes.add(from) ensures 2+ unimported test roots are ALL visited in reverse BFS ---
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

    // --- tsParser.ts: L173 (open paren at BOF & string "if" before "("), L183 ("--"), L346-348, L355, L360 ---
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

    // --- tsProjects.ts: L49 reason, L65 all 4 -p/--project forms, L91-94 expandTsconfigPattern, L168-172 isSolutionOnlyConfig, L341 unowned->unowned ---
    const runProj = async (
      files: Record<string, string>,
      touches: { path: string; tag: "changed" | "deleted" | "renamed-from" | "renamed-to" }[],
      forwardEdges: Map<string, Set<string>> = new Map(),
      config: SupermanConfig = cfg,
    ) => {
      const all = Object.keys(files).sort();
      const env = await buildResolutionEnv(all, async (p: string) => files[p]);
      return evaluateTsCompilerProjects({ env, allFiles: all, forwardEdges, touches, config });
    };

    // L49: missing .json reference fails specifically with "unresolvable tsconfig reference"
    const missJsonRef = await runProj(
      { "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./missing.json" }] }) },
      [{ path: "a.ts", tag: "changed" }],
    );
    expect(missJsonRef.status).toBe("unavailable");
    expect(missJsonRef.status === "unavailable" && missJsonRef.reason).toContain("references missing tsconfig");

    // L65: ALL 4 project-flag forms rejected in gates.typecheck when allowProjectFlag=false
    const validTwo: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "a/a.ts": "export const a = 1;",
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "b/b.ts": "export const b = 1;",
    };
    for (const badTypecheck of [
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "--project", "tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p=tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "--project=tsconfig.json"],
    ]) {
      const badRes = await runProj(
        validTwo,
        [{ path: "a/a.ts", tag: "changed" }],
        new Map(),
        makeConfig({ gates: { typecheck: badTypecheck } }),
      );
      expect(badRes.status).toBe("unavailable");
    }

    // L341: unowned->unowned TS/JS edge is harmless and keeps verified projects valid
    const unownedOk = await runProj(
      { ...validTwo, "outside/x.ts": "export const x = 1;", "outside/y.ts": "export const y = 1;" },
      [{ path: "a/a.ts", tag: "changed" }],
      new Map([["outside/x.ts", new Set(["outside/y.ts"])]]),
    );
    expect(unownedOk.status).toBe("verified");

    // L91-94: trailing slash ("./src/"), "." and "./" in subdir, "." at root, "*" and "?" non-expansion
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

    // Separate "*" and "?" non-expansion test (must NOT auto-append /**)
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

    // L168-172: isSolutionOnlyConfig boundaries
    // Referenced empty configs with files:[] and references:[] (or no references) are NOT solution-only!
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
    // Unreferenced sibling with files:[] and references:[] (or no references) fails closed as unreferenced!
    expect(
      (
        await runProj({ ...validTwo, "extra/tsconfig.json": JSON.stringify({ files: [], references: [] }) }, [
          { path: "a/a.ts", tag: "changed" },
        ])
      ).status,
    ).toBe("unavailable");
    expect(
      (
        await runProj({ ...validTwo, "extra/tsconfig.json": JSON.stringify({ files: [] }) }, [
          { path: "a/a.ts", tag: "changed" },
        ])
      ).status,
    ).toBe("unavailable");
    // Root with references AND non-empty files:["root.ts"] is NOT solution-only!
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
    // Root with references AND files:[] AND include:["src"] is NOT solution-only!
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

    // --- tsResolve.ts: L161/L166/L169 pnpm-workspace, L230 isLocalDepProtocol, L308-329 mergeTsconfigEntry, L394-395/L430/L459-460/L480/L705-711 ---
    // L161 unclosed bracket + L169 inPackages=false on unsupported syntax
    const badWsFiles: Record<string, string> = {
      "pnpm-workspace.yaml": 'packages: ["pkgs/*"\n  not-dash\n',
      "a.ts": "export const a = 1;",
    };
    const badWsEnv = await buildResolutionEnv(Object.keys(badWsFiles).sort(), async (p: string) => badWsFiles[p]);
    expect(badWsEnv.configIssues).toEqual(['unsupported pnpm-workspace.yaml packages syntax: packages: ["pkgs/*"']);

    // L166 inPackages=false after valid flow-style packages: [...]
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

    // L230 isLocalDepProtocol: non-string dep, mid-string file:, trimmed workspace:*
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

    // L308-329: multi-parent filesSpec/includeSpec/excludeSpec preservation + out-of-repo baseUrl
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

    // L394-395: diamond extends into non-initial basename visits shared parent ONCE (kills seen.add(resolved) removal)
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

    // L430: 1-file repo with only deno.json MUST still execute loop iteration 0 (fileSet.size + 1 vs - 1)
    const singleDenoEnv = await buildResolutionEnv(["deno.json"], async () => JSON.stringify({ scopes: {} }));
    expect(singleDenoEnv.denoIssues.length).toBe(1);

    // L459-460: two deno configs sharing a non-initial custom importMap visit it ONCE (kills seen.add(mapPath) removal)
    const cycDenoFiles: Record<string, string> = {
      "deno.json": JSON.stringify({ importMap: "./custom-shared-map.json" }),
      "sub/deno.json": JSON.stringify({ importMap: "../custom-shared-map.json" }),
      "custom-shared-map.json": JSON.stringify({ scopes: {} }),
    };
    const cycDenoEnv = await buildResolutionEnv(Object.keys(cycDenoFiles).sort(), async (p: string) => cycDenoFiles[p]);
    expect(cycDenoEnv.denoIssues.filter((m: string) => m.includes('feature "scopes"')).length).toBe(1);

    // L480 & L705-711: duplicate deno alias dir/target matrix + longest-prefix vs shorter fallback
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
    // Longer prefix wins EVEN WHEN shorter prefix also resolves an existing file
    expect(resolveTsSpecifier("a.ts", "@ns/deep/item.ts", "import", dmEnv)).toEqual({
      status: "resolved",
      paths: ["src/deep/item.ts"],
    });
    // Shorter prefix fallback STILL works when longer prefix target does not exist
    expect(resolveTsSpecifier("a.ts", "@ns/deep/only-general.ts", "import", dmEnv)).toEqual({
      status: "resolved",
      paths: ["src/general/deep/only-general.ts"],
    });
  });

  test("Round-2 Finding 1: base-ambient -> candidate-modular .d.ts transition forces full (and modular -> modular stays narrow)", async () => {
    const provider = createTsProvider();
    const cfg = makeConfig({ pathsTests: ["test/**/*.test.ts"] });

    // Base had ambient `declare const GLOBAL_X: number;`, candidate converts to modular `export type GlobalX = number;`
    const baseAmbientToModBase: Record<string, string> = {
      "package.json": "{}",
      "src/env.d.ts": "declare const GLOBAL_X: number;\n",
      "src/consumer.ts": "export const v = GLOBAL_X;\n",
      "test/consumer.test.ts": 'import { v } from "../src/consumer.ts"; void v;\n',
    };
    const baseAmbientToModHead: Record<string, string> = {
      ...baseAmbientToModBase,
      "src/env.d.ts": "export type GlobalX = number;\n",
    };
    const ambToModOut = await provider.affected({
      changed: [{ path: "src/env.d.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(baseAmbientToModHead, cfg, baseAmbientToModBase),
    });
    expect(ambToModOut.confidence).toBe("heuristic");
    expect(ambToModOut.forceFullReasons?.some((r: string) => r.includes("ambient declaration src/env.d.ts"))).toBe(
      true,
    );

    // Base had ambient augmentation (`export {}; declare global { ... }`), candidate removes augmentation
    const augBase: Record<string, string> = {
      ...baseAmbientToModBase,
      "src/env.d.ts": "export {};\ndeclare global { var G: number; }\n",
    };
    const augToModOut = await provider.affected({
      changed: [{ path: "src/env.d.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(baseAmbientToModHead, cfg, augBase),
    });
    expect(augToModOut.confidence).toBe("heuristic");
    expect(augToModOut.forceFullReasons?.some((r: string) => r.includes("ambient declaration src/env.d.ts"))).toBe(
      true,
    );

    // Modular -> ambient AND newly added ambient .d.ts MUST also force full (kills `cand && isAmbientParse(cand)` -> false)
    const modToAmbOut = await provider.affected({
      changed: [{ path: "src/env.d.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(baseAmbientToModBase, cfg, baseAmbientToModHead),
    });
    expect(modToAmbOut.confidence).toBe("heuristic");
    expect(modToAmbOut.forceFullReasons?.some((r: string) => r.includes("ambient declaration src/env.d.ts"))).toBe(
      true,
    );

    // Modular -> modular stays exact & narrow (sanity check)
    const modToModBase: Record<string, string> = {
      ...baseAmbientToModHead,
      "src/env.d.ts": "export type GlobalX = string;\n",
    };
    const modToModOut = await provider.affected({
      changed: [{ path: "src/env.d.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(baseAmbientToModHead, cfg, modToModBase),
    });
    expect(modToModOut.confidence).toBe("exact");
  });

  test("Round-2 Finding 2: concrete project referencing solution-only tsconfig fails closed without TypeError", async () => {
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

  test("Round-2 Finding 3 & polish: JSX/expression brace division vs statement-block regex, @types type refs, and legacy main+types", async () => {
    // JSX interpolation division MUST NOT lex `/ {import(dyn)} /` as a regex literal!
    const jsxDiv = parseTsSource("export const el = <div>{x} / {import(dyn)} / {y}</div>;");
    expect(jsxDiv.issues).toEqual([{ kind: "dynamic-import", detail: "import(dyn)" }]);
    expect(jsxDiv.hasModuleSyntax).toBe(true);

    // Object literal after `=` and `return` MUST emit non-regex-permitting `}` AND maintain accurate braceDepth!
    const objEq = parseTsSource("const o = { a: 1 } / import(dyn); export const ok = 1;");
    expect(objEq.issues).toEqual([{ kind: "dynamic-import", detail: "import(dyn)" }]);
    expect(objEq.hasModuleSyntax).toBe(true);
    const objRet = parseTsSource("function f() { return { a: 1 } / import(dyn); /x/; }");
    expect(objRet.issues).toEqual([{ kind: "dynamic-import", detail: "import(dyn)" }]);

    // Statement blocks after BOF, `{`, `}`, `;`, and `else` MUST STILL allow regex literals after `}`!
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

    // Polish: `@types/<pkg>` resolves as external ONLY for `kind === "type"` (e.g. triple-slash reference types)
    // and legacy no-exports package.json emits BOTH runtime entry AND `types` entry!
    const polishFiles: Record<string, string> = {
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
    const polishEnv = await buildResolutionEnv(Object.keys(polishFiles).sort(), async (p: string) => polishFiles[p]);
    expect(resolveTsSpecifier("src/a.ts", "jest", "type", polishEnv)).toEqual({ status: "external" });
    expect(resolveTsSpecifier("src/a.ts", "jest", "import", polishEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/a.ts", "@p/legacy", "import", polishEnv)).toEqual({
      status: "resolved",
      paths: ["pkgs/legacy/a-types.d.ts", "pkgs/legacy/z-esm.ts"],
    });
    expect(resolveTsSpecifier("src/a.ts", "@p/legacy", "require", polishEnv)).toEqual({
      status: "resolved",
      paths: ["pkgs/legacy/a-types.d.ts", "pkgs/legacy/z-cjs.cjs"],
    });
    expect(resolveTsSpecifier("src/a.ts", "@p/leg-miss", "import", polishEnv)).toEqual({
      status: "resolved",
      paths: ["pkgs/legacy-missing-types/index.ts"],
    });
  });

  test("Ticket 12 B2 & NB1 invariants preserved with TS provider: untested project file forces full and process targets seed full source inputs", async () => {
    const nb1Cfg = makeConfig({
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
    nb1Cfg.paths.testSupport = ["src/support/**"];
    const nb1Files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "nb1-ts", type: "module" }),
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
    const nb1Out = await provider.affected({
      changed: [
        { path: "src/cli/a.ts", status: "M" },
        { path: "src/boot/entry.ts", status: "M" },
        { path: "test/boot-plain.test.ts", status: "M" },
        { path: "skills/ship.md", status: "M" },
      ],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(nb1Files, nb1Cfg),
    });
    expect(nb1Out.confidence).toBe("exact");
    expect(nb1Out.targets.find((t: { id: string }) => t.id === "glob:cli-default")?.files).toEqual([
      "src/boot/entry.ts",
      "src/boot/helper.ts",
      "src/cli/a.ts",
      "src/cli/unchanged.ts",
      "src/other.ts",
      "test/cli-default.test.ts",
    ]);
    expect(nb1Out.targets.find((t: { id: string }) => t.id === "glob:cli-scoped")?.files).toEqual([
      "src/cli/a.ts",
      "src/cli/unchanged.ts",
      "test/cli-scoped.test.ts",
    ]);
    expect(nb1Out.targets.find((t: { id: string }) => t.id === "glob:boot-scoped")?.files).toEqual([
      "src/boot/entry.ts",
      "src/boot/helper.ts",
      "test/boot-scoped.test.ts",
    ]);
    expect(nb1Out.targets.find((t: { id: string }) => t.id === "glob:boot-plain")?.files).toEqual([
      "src/boot/entry.ts",
      "src/boot/helper.ts",
      "src/cli/a.ts",
      "src/cli/unchanged.ts",
      "src/other.ts",
      "test/boot-plain.test.ts",
    ]);
    expect(nb1Out.targets.find((t: { id: string }) => t.id === "glob:ord-assets")?.files).toEqual([
      "schema/v1.json",
      "skills/ship.md",
      "test/ord-assets.test.ts",
    ]);

    // B2: verified compiler project file with NO covering test forces full (unknown-ownership)
    const b2Cfg = makeConfig({
      pathsTests: ["packages/**/*.test.ts"],
      affected: { providers: ["ts"] },
    });
    const b2Files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "b2-ts", private: true }),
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
    const b2All = Object.keys(b2Files).sort();
    const evalB2 = (changedPath: string) =>
      evaluateChangeModel({
        root: "/mem",
        config: b2Cfg,
        criticalCases: [],
        diff: {
          base: "1".repeat(40),
          head: "2".repeat(40),
          evaluatedSha: "2".repeat(40),
          branch: "ticket/superman-v0-14",
          baseBranchPush: false,
          staged: false,
          changedFiles: [{ path: changedPath, status: "M" }],
          baseFiles: b2All,
          candidateFiles: b2All,
          evaluatedFiles: b2All,
          snapshotHash: `sha256-${"a".repeat(64)}`,
          readContent: async (p: string) => b2Files[p],
          readBlob: async (_rev: string, p: string) => b2Files[p],
        },
      });

    const testedModel = await evalB2("packages/core/src/math.ts");
    expect(testedModel.mode).toBe("affected");
    expect(testedModel.typecheckFallback).toBeNull();
    expect(testedModel.targets.map((t: { id: string }) => t.id)).toEqual([
      "ts:packages/core/src/math.test.ts",
      "ts:project:packages/app",
      "ts:project:packages/core",
    ]);

    const untestedModel = await evalB2("packages/app/src/untested.ts");
    expect(untestedModel.mode).toBe("full");
    expect(untestedModel.forceFull?.group).toBe("unknown-ownership");
    expect(untestedModel.forceFull?.file).toBe("packages/app/src/untested.ts");
    expect(untestedModel.forceFull?.reason).toContain(
      "no test target covers changed input: packages/app/src/untested.ts",
    );
  });

  test("Cross-review B1, B2, NB2: import.meta.resolve, multi-tpl/default/arrow/colon lexing, bounded JSX scanning, triple-slash path norm, and ASI regex", async () => {
    // B1: import.meta.resolve literal, dynamic, aliased, vs non-resolver properties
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

    // B2: 2nd template interpolation `${` emits tpl-dyn, `default` keyword, `=>` 2-char punct, `:` inside vs outside expr brace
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
    // Default jsx=false preserves TS generic arrow syntax without JSX false positives
    expect(parseTsSource('const f = <T extends string>(x: T) => x; import "./ok.ts";')).toEqual({
      specifiers: [{ specifier: "./ok.ts", kind: "import" }],
      issues: [],
      hasModuleSyntax: true,
      hasAmbientAugmentation: false,
    });

    // B2: bounded JSX scanning with jsx=true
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
    // Fail-closed on unclosed/mismatched/ambiguous JSX with exact diagnostics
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

    // Provider passes jsx=true ONLY for .tsx/.jsx files (not .tsx.ts)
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

    // NB2: non-dot triple-slash path normalized to ./ while ../ and / stay untouched
    const tsRef = parseTsSource(
      '/// <reference path="foo/bar.d.ts" />\n/// <reference path="../up.d.ts" />\n/// <reference path="/abs.d.ts" />\nexport const x = 1;\n',
    );
    expect(tsRef.specifiers).toEqual([
      { specifier: "./foo/bar.d.ts", kind: "type" },
      { specifier: "../up.d.ts", kind: "type" },
      { specifier: "/abs.d.ts", kind: "type" },
    ]);
    const nb2Env = await buildResolutionEnv(["package.json", "src/a.ts", "src/foo/bar.d.ts"], async (p: string) =>
      p === "package.json" ? JSON.stringify({ dependencies: { foo: "^1.0.0" } }) : "export const x = 1;\n",
    );
    expect(resolveTsSpecifier("src/a.ts", "./foo/bar.d.ts", "type", nb2Env)).toEqual({
      status: "resolved",
      paths: ["src/foo/bar.d.ts"],
    });

    // NB2: ASI regex after import/export string literal (including \r and multiline block comment) vs non-ASI division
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

  test("Cross-review B3, B6, NB1: non-.d.ts ambient augmentation, statically imported .json changes, and transitive files on links/runtimeAssets", async () => {
    const provider = createTsProvider();
    const cfg = makeConfig({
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

    // B3: declare global / declare module inside ordinary .ts file forces full (both add/edit and removal)
    const augCand = {
      "package.json": "{}",
      "src/aug.ts": "export const a = 1;\ndeclare global { interface Window { __x?: number } }\n",
      "src/modaug.ts": 'export const m = 1;\ndeclare module "vitest" { interface Assertion { custom(): void } }\n',
      "test/aug.test.ts": 'import { a } from "../src/aug.ts"; void a;\n',
      "test/other.test.ts": "export const o = 1;\n",
    };
    const b3Global = await provider.affected({
      changed: [{ path: "src/aug.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(augCand, cfg),
    });
    expect(b3Global.confidence).toBe("heuristic");
    expect(b3Global.forceFullReasons?.some((r: string) => r.includes("src/aug.ts"))).toBe(true);

    const b3Mod = await provider.affected({
      changed: [{ path: "src/modaug.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(augCand, cfg),
    });
    expect(b3Mod.confidence).toBe("heuristic");
    expect(b3Mod.forceFullReasons?.some((r: string) => r.includes("src/modaug.ts"))).toBe(true);

    // B3: removing declare global (present in base, absent in candidate) also forces full
    const b3Removed = await provider.affected({
      changed: [{ path: "src/aug.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo({ ...augCand, "src/aug.ts": "export const a = 2;\n" }, cfg, augCand),
    });
    expect(b3Removed.confidence).toBe("heuristic");
    expect(b3Removed.forceFullReasons?.some((r: string) => r.includes("src/aug.ts"))).toBe(true);

    // B6: editing ONLY a statically imported .json file selects importing tests narrowly (and claims on fail-closed)
    const jsonRepoFiles = {
      "package.json": "{}",
      "src/data.json": '{"v":1}\n',
      "src/reader.ts": 'import data from "./data.json"; export const v = data;\n',
      "test/reader.test.ts": 'import { v } from "../src/reader.ts"; void v;\n',
      "test/other.test.ts": "export const o = 1;\n",
    };
    const b6Narrow = await provider.affected({
      changed: [{ path: "src/data.json", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(jsonRepoFiles, cfg),
    });
    expect(b6Narrow.confidence).toBe("exact");
    expect(b6Narrow.claimed).toEqual(["src/data.json"]);
    expect(b6Narrow.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/reader.test.ts"]);
    expect(b6Narrow.targets[0]?.reasons).toEqual(["src/data.json → src/reader.ts → test/reader.test.ts"]);

    const b6FailClosed = await provider.affected({
      changed: [
        { path: "src/data.json", status: "M" },
        { path: "docs/ignored.json", status: "M" },
      ],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo({ ...jsonRepoFiles, "src/dyn.ts": "export const load = (x: string) => import(x);\n" }, cfg),
    });
    expect(b6FailClosed.confidence).toBe("heuristic");
    expect(b6FailClosed.claimed).toContain("src/data.json");
    expect(b6FailClosed.claimed).not.toContain("docs/ignored.json");

    // NB1: links and ordinary runtimeAssets test targets seed transitive static imports into target.files
    const nb1Files = {
      "package.json": "{}",
      "skills/ship.md": "# ship\n",
      "assets/logo.txt": "logo\n",
      "src/skillHelper.ts": "export const sh = 1;\n",
      "src/linkHelper.ts": "export const lh = 1;\n",
      "test/skills.test.ts": 'import { sh } from "../src/skillHelper.ts"; void sh;\n',
      "test/linked.test.ts": 'import { lh } from "../src/linkHelper.ts"; void lh;\n',
    };
    const nb1Out = await provider.affected({
      changed: [
        { path: "skills/ship.md", status: "M" },
        { path: "assets/logo.txt", status: "M" },
      ],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(nb1Files, cfg),
    });
    expect(nb1Out.confidence).toBe("exact");
    expect(nb1Out.targets.find((t: { id: string }) => t.id === "ts:test/skills.test.ts")?.files).toEqual([
      "skills/ship.md",
      "src/skillHelper.ts",
      "test/skills.test.ts",
    ]);
    expect(nb1Out.targets.find((t: { id: string }) => t.id === "ts:test/linked.test.ts")?.files).toEqual([
      "assets/logo.txt",
      "src/linkHelper.ts",
      "test/linked.test.ts",
    ]);
  });

  test("Cross-review B4, B5, B7, B8, NB3: sibling JS/.d.ts/.ts pairs, structural exports/imports, anchored globs, configured -p verification, config issues, and diamond DAG speed", async () => {
    // B4: bidirectional JS + .d.ts, TS + JS, .mjs + .d.mts, .cjs + .d.cts, directory index pairs
    const b4Files: Record<string, string> = {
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
    const b4Env = await buildResolutionEnv(Object.keys(b4Files).sort(), async (p: string) => b4Files[p]);
    expect(resolveTsSpecifier("src/use.ts", "./pair.js", "import", b4Env)).toEqual({
      status: "resolved",
      paths: ["src/pair.d.ts", "src/pair.js"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./pair", "import", b4Env)).toEqual({
      status: "resolved",
      paths: ["src/pair.d.ts", "src/pair.js"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./pair.d.ts", "type", b4Env)).toEqual({
      status: "resolved",
      paths: ["src/pair.d.ts", "src/pair.js"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./dual.js", "import", b4Env)).toEqual({
      status: "resolved",
      paths: ["src/dual.js", "src/dual.ts"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./tsdecl", "import", b4Env)).toEqual({
      status: "resolved",
      paths: ["src/tsdecl.d.ts", "src/tsdecl.ts"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./m.mjs", "import", b4Env)).toEqual({
      status: "resolved",
      paths: ["src/m.d.mts", "src/m.mjs"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./c.cjs", "require", b4Env)).toEqual({
      status: "resolved",
      paths: ["src/c.cjs", "src/c.d.cts"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./dir", "import", b4Env)).toEqual({
      status: "resolved",
      paths: ["src/dir/index.d.ts", "src/dir/index.js"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./tsmod", "import", b4Env)).toEqual({
      status: "resolved",
      paths: ["src/tsmod/index.d.ts", "src/tsmod/index.ts"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./dir.js", "import", b4Env)).toEqual({
      status: "resolved",
      paths: ["src/dir.js/index.ts"],
    });
    expect(resolveTsSpecifier("src/use.ts", "./cfg", "import", b4Env)).toEqual({
      status: "resolved",
      paths: ["src/cfg.json"],
    });

    // B5: structural exports & imports (fallback arrays need >=1, active condition objects need EVERY matched branch)
    const b5Files: Record<string, string> = {
      "package.json": JSON.stringify({
        name: "root-b5",
        workspaces: ["pkgs/*"],
        imports: {
          "#bad-cond": { node: "./src/missing.ts", default: "./src/ok.ts" },
          "#good-arr": ["./src/missing.ts", "./src/ok.ts"],
        },
      }),
      "src/ok.ts": "export const ok = 1;\n",
      "pkgs/partial/package.json": JSON.stringify({
        name: "@b5/partial",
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
        name: "@b5/legacy-fb",
        module: "./dist/missing.js",
        main: "./src/entry.ts",
      }),
      "pkgs/legacy-fb/src/entry.ts": "export const entry = 1;\n",
    };
    const b5Env = await buildResolutionEnv(Object.keys(b5Files).sort(), async (p: string) => b5Files[p]);
    expect(resolveTsSpecifier("src/ok.ts", "@b5/partial", "import", b5Env).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/ok.ts", "@b5/partial/split", "import", b5Env)).toEqual({
      status: "resolved",
      paths: ["pkgs/partial/src/esm.ts"],
    });
    expect(resolveTsSpecifier("src/ok.ts", "@b5/partial/split", "require", b5Env).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/ok.ts", "@b5/partial/split", "type", b5Env).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/ok.ts", "@b5/partial/fallback", "import", b5Env)).toEqual({
      status: "resolved",
      paths: ["pkgs/partial/src/index.ts"],
    });
    expect(resolveTsSpecifier("src/ok.ts", "@b5/partial/all-miss", "import", b5Env).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/ok.ts", "@b5/partial/arr-sort", "import", b5Env)).toEqual({
      status: "resolved",
      paths: ["pkgs/partial/src/a.ts", "pkgs/partial/src/z.ts"],
    });
    expect(resolveTsSpecifier("src/ok.ts", "@b5/partial/nested-arr-miss", "import", b5Env).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/ok.ts", "@b5/partial/nested-inactive", "import", b5Env).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/ok.ts", "@b5/legacy-fb", "import", b5Env)).toEqual({
      status: "resolved",
      paths: ["pkgs/legacy-fb/src/entry.ts"],
    });
    expect(resolveTsSpecifier("src/ok.ts", "#bad-cond", "import", b5Env).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/ok.ts", "#good-arr", "import", b5Env)).toEqual({
      status: "resolved",
      paths: ["src/ok.ts"],
    });

    // B7: anchored globs for root tsconfig include/exclude and package.json workspaces
    const b7WsFiles: Record<string, string> = {
      "package.json": JSON.stringify({ name: "ws-root", workspaces: ["pkg-*"] }),
      "pkg-a/package.json": JSON.stringify({ name: "@ws/root-a", main: "./index.ts" }),
      "pkg-a/index.ts": "export const a = 1;\n",
      "nested/pkg-b/package.json": JSON.stringify({ name: "@ws/nested-b", main: "./index.ts" }),
      "nested/pkg-b/index.ts": "export const b = 1;\n",
      "src/use.ts": "export const u = 1;\n",
    };
    const b7WsEnv = await buildResolutionEnv(Object.keys(b7WsFiles).sort(), async (p: string) => b7WsFiles[p]);
    expect(resolveTsSpecifier("src/use.ts", "@ws/root-a", "import", b7WsEnv)).toEqual({
      status: "resolved",
      paths: ["pkg-a/index.ts"],
    });
    expect(resolveTsSpecifier("src/use.ts", "@ws/nested-b", "import", b7WsEnv).status).toBe("unresolved");

    const b7ProjFiles: Record<string, string> = {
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
    const b7Env = await buildResolutionEnv(Object.keys(b7ProjFiles).sort(), async (p: string) => b7ProjFiles[p]);
    const b7Res = evaluateTsCompilerProjects({
      env: b7Env,
      allFiles: Object.keys(b7ProjFiles).sort(),
      forwardEdges: new Map(),
      touches: [{ path: "sub/dist/keep.ts", tag: "changed" }],
      config: makeConfig(),
    });
    expect(b7Res.status).toBe("verified");
    const rootProj = b7Res.targets.find((t: { id: string }) => t.id === "ts:project:root");
    expect(rootProj?.files).toContain("root.ts");
    expect(rootProj?.files).toContain("sub/dist/keep.ts");
    expect(rootProj?.files).not.toContain("dist/gen.ts");
    expect(rootProj?.files).not.toContain("packages/a/a.ts");

    // B8: configured affected.typecheck.projects must verify exact -p/--project matches tsconfigPath
    const b8Files: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./packages/a" }, { path: "./packages/b" }] }),
      "packages/a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "packages/a/a.ts": "export const a = 1;\n",
      "packages/b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "packages/b/b.ts": "export const b = 1;\n",
    };
    const b8Env = await buildResolutionEnv(Object.keys(b8Files).sort(), async (p: string) => b8Files[p]);
    const runB8 = (cmdA: string[], cmdB: string[] = ["pnpm", "exec", "tsrs", "--noEmit", "--project=packages/b"]) =>
      evaluateTsCompilerProjects({
        env: b8Env,
        allFiles: Object.keys(b8Files).sort(),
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
    expect(runB8(["pnpm", "exec", "tsrs", "--noEmit", "-p", "./packages/a"]).status).toBe("verified");
    expect(runB8(["pnpm", "exec", "tsrs", "--noEmit", "--project", "packages/a/"]).status).toBe("verified");
    expect(runB8(["pnpm", "exec", "tsrs", "--noEmit", "-p=packages/a/tsconfig.json"]).status).toBe("verified");
    for (const badCmd of [
      ["pnpm", "exec", "tsrs", "--noEmit"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/b/tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/a/tsconfig.json", "-p", "packages/b/tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/b/tsconfig.json", "-p", "packages/a/tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "../escape/tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p="],
    ]) {
      expect(runB8(badCmd).status, badCmd.join(" ")).toBe("unavailable");
    }
    // Missing configured project entry falls back cleanly to unavailable
    expect(
      evaluateTsCompilerProjects({
        env: b8Env,
        allFiles: Object.keys(b8Files).sort(),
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

    // Root project -p= empty rejected, -p=. accepted, dash-prefixed rejected unless ./-prefixed, dash-suffixed accepted
    const b8EdgeFiles: Record<string, string> = {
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
    const b8EdgeEnv = await buildResolutionEnv(Object.keys(b8EdgeFiles).sort(), async (p: string) => b8EdgeFiles[p]);
    const runB8Edge = (rootCmd: string[], dashCmd: string[], suffixCmd: string[]) =>
      evaluateTsCompilerProjects({
        env: b8EdgeEnv,
        allFiles: Object.keys(b8EdgeFiles).sort(),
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
      runB8Edge(
        ["pnpm", "exec", "tsrs", "--noEmit", "-p=."],
        ["pnpm", "exec", "tsrs", "--noEmit", "-p", "./-a"],
        ["pnpm", "exec", "tsrs", "--noEmit", "-p", "a-"],
      ).status,
    ).toBe("verified");
    expect(
      runB8Edge(
        ["pnpm", "exec", "tsrs", "--noEmit", "-p="],
        ["pnpm", "exec", "tsrs", "--noEmit", "-p", "./-a"],
        ["pnpm", "exec", "tsrs", "--noEmit", "-p", "a-"],
      ).status,
    ).toBe("unavailable");
    expect(
      runB8Edge(
        ["pnpm", "exec", "tsrs", "--noEmit", "-p=."],
        ["pnpm", "exec", "tsrs", "--noEmit", "-p", "-a"],
        ["pnpm", "exec", "tsrs", "--noEmit", "-p", "a-"],
      ).status,
    ).toBe("unavailable");

    // NB3: non-string tsconfig.extends (scalar & array entry), non-object deno imports, duplicate workspace names, excludeSpec path escape, and deep diamond DAG speed
    const nb3BadFiles: Record<string, string> = {
      "package.json": JSON.stringify({ name: "root-nb3", workspaces: ["pkgs/*"] }),
      "pkgs/a/package.json": JSON.stringify({ name: "@nb3/dup" }),
      "pkgs/b/package.json": JSON.stringify({ name: "@nb3/dup" }),
      "tsconfig.base.json": JSON.stringify({ compilerOptions: {} }),
      "tsconfig.json": JSON.stringify({ extends: 123 }),
      "pkgs/a/tsconfig.json": JSON.stringify({ extends: ["../../tsconfig.base.json", 42] }),
      "deno.json": JSON.stringify({ imports: ["bad"] }),
    };
    const nb3Env = await buildResolutionEnv(Object.keys(nb3BadFiles).sort(), async (p: string) => nb3BadFiles[p]);
    expect(
      nb3Env.configIssues.some((m: string) => m.includes("invalid non-string tsconfig extends in tsconfig.json")),
    ).toBe(true);
    expect(
      nb3Env.configIssues.some((m: string) =>
        m.includes("invalid non-string tsconfig extends entry in pkgs/a/tsconfig.json"),
      ),
    ).toBe(true);
    expect(nb3Env.configIssues.some((m: string) => m.includes('duplicate workspace package name "@nb3/dup"'))).toBe(
      true,
    );
    expect(nb3Env.denoIssues.some((m: string) => m.includes("non-object deno imports"))).toBe(true);

    // Deterministic sorted reverse BFS reason chain when reverse dependents are registered out of sorted order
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

    const nb3EscFiles: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, exclude: ["../b"] }),
      "a/a.ts": "export const a = 1;\n",
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "b/b.ts": "export const b = 1;\n",
    };
    const nb3EscEnv = await buildResolutionEnv(Object.keys(nb3EscFiles).sort(), async (p: string) => nb3EscFiles[p]);
    const nb3EscRes = evaluateTsCompilerProjects({
      env: nb3EscEnv,
      allFiles: Object.keys(nb3EscFiles).sort(),
      forwardEdges: new Map(),
      touches: [{ path: "a/a.ts", tag: "changed" }],
      config: makeConfig(),
    });
    expect(nb3EscRes.status).toBe("unavailable");
    expect(nb3EscRes.reason).toContain("out-of-project");

    // NB3: 24-level diamond DAG (73 projects; naive walk = 2^24 = 16.7M paths) finishes in <200ms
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
