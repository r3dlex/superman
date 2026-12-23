import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { collectBranchDiff, collectStagedDiff, type DiffCollection } from "../src/affected/gitDiff.ts";
import { evaluateChangeModel } from "../src/affected/model.ts";
import { createTsProvider } from "../src/affected/ts.ts";
import { parseTsSource } from "../src/affected/tsParser.ts";
import { evaluateTsCompilerProjects } from "../src/affected/tsProjects.ts";
import {
  buildResolutionEnv,
  dirOf,
  isDeclFile,
  isTsJsFile,
  isTsManifest,
  joinRepo,
  resolveTsSpecifier,
} from "../src/affected/tsResolve.ts";
import type { AffectedProvider, RepoContext } from "../src/affected/types.ts";
import type { SupermanConfig } from "../src/config.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeConfig(
  overrides: { affected?: Record<string, unknown>; pathsTests?: string[]; gates?: Record<string, unknown> } = {},
): SupermanConfig {
  const parsed = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  const paths = parsed.paths as Record<string, unknown>;
  if (overrides.pathsTests) paths.tests = overrides.pathsTests;
  const gates = parsed.gates as Record<string, unknown>;
  if (overrides.gates) Object.assign(gates, overrides.gates);
  parsed.affected = {
    enabled: true,
    providers: ["ts"],
    typecheck: { mode: "verified-projects" },
    global: [],
    links: [],
    globs: [],
    ignore: ["docs/**", ".scratch/**"],
    forceFull: [],
    ...overrides.affected,
  };
  return parsed as unknown as SupermanConfig;
}

function makeMemRepo(
  files: Record<string, string>,
  config: SupermanConfig,
  baseFilesMap: Record<string, string> = files,
): RepoContext {
  return {
    root: "/mem",
    config,
    baseFiles: Object.keys(baseFilesMap).sort(),
    candidateFiles: Object.keys(files).sort(),
    readBlob: async (rev: string, path: string) => (rev === "BASE" ? baseFilesMap[path] : files[path]),
  };
}

describe("tsParser lexical and syntactic edge cases", () => {
  test("extracts static imports, side-effects, type-only imports, re-exports, import-equals, literal dynamic imports, require, require.resolve, and triple-slash refs", () => {
    const src = [
      '/// <reference path="./ambient.d.ts" />',
      '// import "./ignored-line-comment.ts"',
      "/* import(evil); require(bad); */",
      'import "./side.ts";',
      'import def from "./def.ts";',
      'import { from as f, type T } from "./named.ts";',
      'import type { OnlyType } from "./type-only.ts";',
      'import type from "./default-named-type.ts";',
      'import type, { x } from "./default-named-type-comma.ts";',
      'import cjs = require("./import-eq.cjs");',
      "import alias = Ns.Sub;",
      'export * from "./star.ts";',
      'export * as ns from "./ns.ts";',
      'export type * from "./tstar.ts";',
      'export type * as tns from "./tns.ts";',
      'export { a, b } from "./reexport.ts";',
      'export type { B } from "./treexport.ts";',
      "export { def, f };",
      "export const num = 1.5e2 / 2 / 1;",
      'const str = "import(\\"fake\\"); require(fake); \\"escaped\\"";',
      "const single = 'import(fake)';",
      'const re1 = /import "fake" [a/b] \\/ end/gi;',
      'function f1() { return /import "fake2"/; }',
      "const tplStatic = import(`./tpl-static.ts`);",
      'const tplNested = `head ${ { k: require("./inside-tpl.cjs") }.k } mid ${`inner ${import("./inner-tpl.ts")}`} tail`;',
      'const lazyWithAttr = import("./data.json", { with: { type: "json" } });',
      'const resolved = require.resolve("./res.cjs");',
      "const meta = import.meta.url;",
      "const obj = { import(x: string) { return x; }, require(y?: string) { return y; } };",
      "obj.import(meta); obj.require(meta);",
      "function require(p: string) { return p; }",
      "class C { method() { return 1; } }",
    ].join("\n");

    const parsed = parseTsSource(src);
    expect(parsed.issues).toEqual([]);
    expect(parsed.hasModuleSyntax).toBe(true);
    expect(parsed.specifiers).toEqual([
      { specifier: "./ambient.d.ts", kind: "type" },
      { specifier: "./side.ts", kind: "import" },
      { specifier: "./def.ts", kind: "import" },
      { specifier: "./named.ts", kind: "import" },
      { specifier: "./type-only.ts", kind: "type" },
      { specifier: "./default-named-type.ts", kind: "import" },
      { specifier: "./default-named-type-comma.ts", kind: "import" },
      { specifier: "./import-eq.cjs", kind: "require" },
      { specifier: "./star.ts", kind: "import" },
      { specifier: "./ns.ts", kind: "import" },
      { specifier: "./tstar.ts", kind: "type" },
      { specifier: "./tns.ts", kind: "type" },
      { specifier: "./reexport.ts", kind: "import" },
      { specifier: "./treexport.ts", kind: "type" },
      { specifier: "./tpl-static.ts", kind: "import" },
      { specifier: "./inside-tpl.cjs", kind: "require" },
      { specifier: "./inner-tpl.ts", kind: "import" },
      { specifier: "./data.json", kind: "import" },
      { specifier: "./res.cjs", kind: "require" },
    ]);
  });

  test("parseTsSource flags non-literal dynamic import, require, dynamic templates, require.resolve, and unterminated strings or comments", () => {
    const dyn = parseTsSource(
      [
        "import(modName);",
        'import("./a" + b);',
        "import(`./dir/${x}.ts`);",
        "import(wrap(nested(a)));",
        "import();",
        'import(cond ? "./a.ts" : "./b.ts");',
        "require(dynCjs);",
        "require.resolve(dynRes);",
      ].join("\n"),
    );
    expect(dyn.hasModuleSyntax).toBe(false);
    expect(dyn.issues.map((i: { kind: string; detail: string }) => `${i.kind}:${i.detail}`)).toEqual([
      "dynamic-import:import(modName)",
      'dynamic-import:import("." / a + b)'.replace('"." / a', '"./a"'),
      "dynamic-import:import(`...` x)",
      "dynamic-import:import(wrap ( nested ( a ) ))",
      "dynamic-import:import(expr)",
      'dynamic-import:import(cond ? "./a.ts" : "./b.ts")',
      "dynamic-require:require(dynCjs)",
      "dynamic-require:require(dynRes)",
    ]);

    expect(parseTsSource("/* unterminated").issues).toEqual([
      { kind: "syntax-error", detail: "unterminated block comment" },
    ]);
    expect(parseTsSource('const s = "unterminated\n').issues).toEqual([
      { kind: "syntax-error", detail: "unterminated string literal" },
    ]);
    expect(parseTsSource('const s = "eof-escape\\').issues).toEqual([
      { kind: "syntax-error", detail: "unterminated string literal" },
    ]);
    expect(parseTsSource("const t = `unterminated").issues).toEqual([
      { kind: "syntax-error", detail: "unterminated template literal" },
    ]);
    expect(parseTsSource("const t = `a ${x} unterminated").issues).toEqual([
      { kind: "syntax-error", detail: "unterminated template literal" },
    ]);
    expect(parseTsSource("const t = `escape\\").issues).toEqual([
      { kind: "syntax-error", detail: "unterminated template literal" },
    ]);
  });

  test("parseTsSource falls back cleanly on an unterminated regex literal and reports no issue", () => {
    expect(parseTsSource("const x = /unterminated\nconst y = 1;").issues).toEqual([]);
  });

  test("parseTsSource ignores export * or export { statements without a from clause", () => {
    expect(parseTsSource("export * ; export { a };").specifiers).toEqual([]);
  });

  test("parseTsSource reads a slash at BOF or after => as a regex literal with its flags, and a slash after a string or an identifier as division", () => {
    expect(parseTsSource('/import "fake"/gi; const fn = () => /import "fake2"/; import "./after-re.ts";')).toEqual({
      specifiers: [{ specifier: "./after-re.ts", kind: "import" }],
      issues: [],
      hasModuleSyntax: true,
      hasAmbientAugmentation: false,
    });
    expect(parseTsSource('const a = "return" / import("./div1.ts"); const b = foo / import("./div2.ts");')).toEqual({
      specifiers: [
        { specifier: "./div1.ts", kind: "import" },
        { specifier: "./div2.ts", kind: "import" },
      ],
      issues: [],
      hasModuleSyntax: false,
      hasAmbientAugmentation: false,
    });
  });

  test("parseTsSource tokenizes ASCII identifier, digit, decimal, and @ boundaries accurately", () => {
    const bounds = parseTsSource(
      'import(A0); import(Z9); import(a_1); import(z$); import(0.5); import(9); @dec import "./dec.ts";',
    );
    expect(bounds.specifiers).toEqual([{ specifier: "./dec.ts", kind: "import" }]);
    expect(bounds.issues.map((i: { detail: string }) => i.detail)).toEqual([
      "import(A0)",
      "import(Z9)",
      "import(a_1)",
      "import(z$)",
      "import(0)",
      "import(0)",
    ]);
  });

  test("parseTsSource detects unterminated strings and decodes escapes in strings and static templates", () => {
    expect(parseTsSource('const s = "cr\r').issues).toEqual([
      { kind: "syntax-error", detail: "unterminated string literal" },
    ]);
    expect(parseTsSource('const s = "eof').issues).toEqual([
      { kind: "syntax-error", detail: "unterminated string literal" },
    ]);
    expect(parseTsSource('import "./esc\\"q.ts"; import(`./esc\\`t.ts`);').specifiers).toEqual([
      { specifier: './esc"q.ts', kind: "import" },
      { specifier: "./esc`t.ts", kind: "import" },
    ]);
  });

  test("parseTsSource handles lone $, nested braces, and dynamic imports inside template interpolations", () => {
    const tplEdge = parseTsSource(
      'const t = `$plain ${ { k: 1 } } ${import({ a: 1 })} ${x} tail`; { import("./in-blk.ts"); }',
    );
    expect(tplEdge.specifiers).toEqual([{ specifier: "./in-blk.ts", kind: "import" }]);
    expect(tplEdge.issues).toEqual([{ kind: "dynamic-import", detail: "import({ a : 0 })" }]);
  });

  test("parseTsSource ends unterminated regexes at CR or EOF, skips escaped slashes, character classes, and comments, and reports division inside import()", () => {
    expect(parseTsSource('const r1 = /cr\rimport "./after-cr.ts";').specifiers).toEqual([
      { specifier: "./after-cr.ts", kind: "import" },
    ]);
    expect(parseTsSource("const r2 = /eof").specifiers).toEqual([]);
    expect(parseTsSource('const r3 = /\\/[a/b]import "no"/gm; import "./after-esc-re.ts";').specifiers).toEqual([
      { specifier: "./after-esc-re.ts", kind: "import" },
    ]);
    expect(parseTsSource('import(a / b); /*/ import "./no.ts"; */ import "./ok.ts"; // import "./eof.ts"')).toEqual({
      specifiers: [{ specifier: "./ok.ts", kind: "import" }],
      issues: [{ kind: "dynamic-import", detail: "import(a / b)" }],
      hasModuleSyntax: true,
      hasAmbientAugmentation: false,
    });
  });

  test("parseTsSource handles triple-slash directive spacing, quotes, non-directives, and dynamic snippet truncation", () => {
    const refs = parseTsSource(
      ["  /// <reference   path='./a.d.ts' />", '// <reference path="./not-triple.d.ts" />', "/// just a comment"].join(
        "\n",
      ),
    );
    expect(refs.specifiers).toEqual([{ specifier: "./a.d.ts", kind: "type" }]);
    const longDyn = parseTsSource('import(a + b + c + d + e + f); require("./x.cjs", opts);');
    expect(longDyn.issues).toEqual([
      { kind: "dynamic-import", detail: "import(a + b + c + d +)" },
      { kind: "dynamic-require", detail: 'require("./x.cjs" , opts)' },
    ]);
  });

  test("parseTsSource parses import type = require, braced from, malformed require, require.other, and trailing EOF keywords", () => {
    expect(parseTsSource('import type = require("./teq.cjs");').specifiers).toEqual([
      { specifier: "./teq.cjs", kind: "require" },
    ]);
    expect(parseTsSource('import { from } from "./fr.ts";').specifiers).toEqual([
      { specifier: "./fr.ts", kind: "import" },
    ]);
    expect(parseTsSource('import x = require("./no-close"; import "./next.ts";').specifiers).toEqual([
      { specifier: "./next.ts", kind: "import" },
    ]);
    expect(parseTsSource('import x = require(dyn); import "./after-dyn-eq.ts";').specifiers).toEqual([
      { specifier: "./after-dyn-eq.ts", kind: "import" },
    ]);
    expect(parseTsSource('import x = other("./o.ts"); import "./after-other.ts";').specifiers).toEqual([
      { specifier: "./after-other.ts", kind: "import" },
    ]);
    expect(parseTsSource('export const type = 1; export { a }; export { b } from "./b.ts";')).toEqual({
      specifiers: [{ specifier: "./b.ts", kind: "import" }],
      issues: [],
      hasModuleSyntax: true,
      hasAmbientAugmentation: false,
    });
    expect(parseTsSource('import "./only-import.ts";').hasModuleSyntax).toBe(true);
    expect(parseTsSource("export const onlyExport = 1;").hasModuleSyntax).toBe(true);
    expect(parseTsSource('import("./only-dyn.ts");').hasModuleSyntax).toBe(false);
    expect(parseTsSource('require.cache; require.other("./x.cjs");')).toEqual({
      specifiers: [],
      issues: [],
      hasModuleSyntax: false,
      hasAmbientAugmentation: false,
    });
    expect(parseTsSource("require.resolve;")).toEqual({
      specifiers: [],
      issues: [{ kind: "dynamic-require", detail: "aliased require.resolve" }],
      hasModuleSyntax: false,
      hasAmbientAugmentation: false,
    });
    for (const eofSnippet of [
      "import",
      "export",
      "require",
      "import(",
      "import(x",
      "export *",
      "export { a",
      "import.meta",
    ]) {
      expect(parseTsSource(eofSnippet).specifiers).toEqual([]);
    }
  });

  test("parseTsSource handles tab separators, string-literal import, import.meta, multi-expression templates, escaped quotes, and regex flags inside import()", () => {
    expect(parseTsSource('import\t"./tab.ts";import "./sp.ts";').specifiers).toEqual([
      { specifier: "./tab.ts", kind: "import" },
      { specifier: "./sp.ts", kind: "import" },
    ]);
    expect(
      parseTsSource('type T = { "import"("./fake.ts"): void }; import.meta.url; const from = "./fake2.ts";'),
    ).toEqual({
      specifiers: [],
      issues: [],
      hasModuleSyntax: false,
      hasAmbientAugmentation: false,
    });
    expect(
      parseTsSource(
        'import type Foo = Bar; const x = from "./fake1.ts"; export const y = 1; const z = { a: 1 }; from "./fake2.ts";',
      ),
    ).toEqual({
      specifiers: [],
      issues: [],
      hasModuleSyntax: true,
      hasAmbientAugmentation: false,
    });
    expect(parseTsSource('export * from "./star.ts"; export { a } from "./named.ts";').specifiers).toEqual([
      { specifier: "./star.ts", kind: "import" },
      { specifier: "./named.ts", kind: "import" },
    ]);
    expect(
      parseTsSource('import "single"; const r = /a/g; const c = "a" / 2; import "./after-div.ts";').specifiers,
    ).toEqual([
      { specifier: "single", kind: "import" },
      { specifier: "./after-div.ts", kind: "import" },
    ]);
    expect(parseTsSource("import(`${a}/${b}`);").issues).toEqual([
      { kind: "dynamic-import", detail: "import(`...` a `...` b)" },
    ]);
    expect(parseTsSource('/// <reference path="./eof-ref.d.ts" />').specifiers).toEqual([
      { specifier: "./eof-ref.d.ts", kind: "type" },
    ]);
    expect(parseTsSource('const x = /a/ / import("./re-div.ts");').specifiers).toEqual([
      { specifier: "./re-div.ts", kind: "import" },
    ]);
    expect(parseTsSource("import './esc\\'s.ts'; import(`./a\\ b.ts`);").specifiers).toEqual([
      { specifier: "./esc's.ts", kind: "import" },
      { specifier: "./a b.ts", kind: "import" },
    ]);
    expect(parseTsSource('const r = /[\\]/]import ".\\/fake.ts"/; import "./after-cls-esc.ts";').specifiers).toEqual([
      { specifier: "./after-cls-esc.ts", kind: "import" },
    ]);
    expect(parseTsSource("import(/a/g);").issues).toEqual([{ kind: "dynamic-import", detail: "import(/re/)" }]);
    expect(parseTsSource('export function f() {} from "./fake3.ts";').specifiers).toEqual([]);
  });
});

describe("tsResolve module, tsconfig, package exports/imports, workspace, and Deno resolution", () => {
  const resolutionCoreFiles: Record<string, string> = {
    "package.json": JSON.stringify({
      name: "root-pkg",
      workspaces: { packages: ["libs/*", "!libs/ignored"] },
      imports: {
        "#exact": "./src/exact.ts",
        "#priv/*": { import: "./src/priv/*.ts", require: "./src/priv/*.cjs" },
      },
      devDependencies: { vitest: "5.0.5" },
    }),
    "pnpm-workspace.yaml": [
      "# comment",
      "packages:",
      '  - "apps/*"',
      "  - '!apps/skip'",
      "otherSection:",
      "  - ignored",
    ].join("\n"),
    "tsconfig.base.json": JSON.stringify({
      compilerOptions: {
        baseUrl: "src",
        paths: {
          "@exact": ["exact.ts"],
          "@/*": ["*"],
          "@/special/*": ["special/*"],
        },
      },
    }),
    "tsconfig.json": JSON.stringify({
      extends: ["./tsconfig.base"],
      compilerOptions: { strict: true },
    }),
    "deno.jsonc": [
      "// local-only deno config",
      "{",
      '  "nodeModulesDir": "none",',
      '  "imports": { "@local": "./src/exact.ts", "@dir/": "./src/priv/" }',
      "}",
    ].join("\n"),
    "libs/str-exp/package.json": JSON.stringify({ name: "@w/str", exports: "./index.ts" }),
    "libs/str-exp/index.ts": "export const s = 1;\n",
    "libs/arr-exp/package.json": JSON.stringify({
      name: "@w/arr",
      exports: { ".": ["./missing.ts", "./ok.ts"], "./*": "./src/*.ts", "./blocked": null },
    }),
    "libs/arr-exp/ok.ts": "export const ok = 1;\n",
    "libs/arr-exp/src/sub.ts": "export const sub = 1;\n",
    "libs/cond-root/package.json": JSON.stringify({
      name: "@w/cond",
      exports: { types: "./types.d.ts", import: "./esm.ts", require: "./cjs.cjs" },
    }),
    "libs/cond-root/types.d.ts": "export type C = number;\n",
    "libs/cond-root/esm.ts": "export const e = 1;\n",
    "libs/cond-root/cjs.cjs": "module.exports = 1;\n",
    "libs/no-exp/package.json": JSON.stringify({ name: "@w/noexp", module: "./m.mts", main: "./c.cjs" }),
    "libs/no-exp/m.mts": "export const m = 1;\n",
    "libs/no-exp/c.cjs": "module.exports = 1;\n",
    "libs/no-exp/extra.ts": "export const x = 1;\n",
    "apps/web/package.json": JSON.stringify({ name: "@w/web" }),
    "apps/web/index.ts": "export const w = 1;\n",
    "src/exact.ts": "export const ex = 1;\n",
    "src/basefile.ts": "export const bf = 1;\n",
    "src/special/item.ts": "export const sp = 1;\n",
    "src/priv/a.ts": "export const pa = 1;\n",
    "src/priv/a.cjs": "module.exports = 1;\n",
    "src/dir/index.tsx": "export const idx = 1;\n",
    "src/jsxmod.tsx": "export const j = 1;\n",
    "src/mtsmod.mts": "export const m = 1;\n",
    "src/ctsmod.cts": "export const c = 1;\n",
    "src/entry.ts": "export const entry = 1;\n",
  };

  function buildResolutionCoreEnv() {
    return buildResolutionEnv(Object.keys(resolutionCoreFiles).sort(), async (p: string) => resolutionCoreFiles[p]);
  }

  test("dirOf and joinRepo normalize repository-relative paths and joinRepo refuses escaping or absolute ones", () => {
    expect(dirOf("a.ts")).toBe("");
    expect(dirOf("src/a.ts")).toBe("src");
    expect(joinRepo("src", "../outside/../../escape")).toBeUndefined();
    expect(joinRepo("", "..")).toBeUndefined();
    expect(joinRepo("", "/abs")).toBeUndefined();
    expect(joinRepo("src", "./x.ts")).toBe("src/x.ts");
  });

  test("resolveTsSpecifier in an environment without config issues treats Node built-ins and declared dependencies as external and https: and npm: specifiers as unsupported", async () => {
    const env = await buildResolutionCoreEnv();
    expect(env.configIssues).toEqual([]);
    expect(env.denoIssues).toEqual([]);

    expect(resolveTsSpecifier("src/entry.ts", "node:fs", "import", env)).toEqual({ status: "external" });
    expect(resolveTsSpecifier("src/entry.ts", "fs/promises", "import", env)).toEqual({ status: "external" });
    expect(resolveTsSpecifier("src/entry.ts", "vitest", "import", env)).toEqual({ status: "external" });
    expect(resolveTsSpecifier("src/entry.ts", "https://example.com/x.ts", "import", env).status).toBe("unsupported");
    expect(resolveTsSpecifier("src/entry.ts", "npm:chalk", "import", env).status).toBe("unsupported");
  });

  test("resolveTsSpecifier resolves relative, extension-rewritten, extensionless, and directory index imports", async () => {
    const env = await buildResolutionCoreEnv();
    expect(resolveTsSpecifier("src/entry.ts", "./jsxmod.jsx", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/jsxmod.tsx"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "./mtsmod.mjs", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/mtsmod.mts"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "./ctsmod.cjs", "require", env)).toEqual({
      status: "resolved",
      paths: ["src/ctsmod.cts"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "./dir", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/dir/index.tsx"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "./missing", "import", env).status).toBe("unresolved");
  });

  test("resolveTsSpecifier resolves package.json #imports subpath patterns", async () => {
    const env = await buildResolutionCoreEnv();
    expect(resolveTsSpecifier("src/entry.ts", "#exact", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/exact.ts"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "#priv/a", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/priv/a.ts"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "#priv/a", "require", env)).toEqual({
      status: "resolved",
      paths: ["src/priv/a.cjs"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "#unknown", "import", env).status).toBe("unresolved");
  });

  test("resolveTsSpecifier resolves local Deno import map aliases", async () => {
    const env = await buildResolutionCoreEnv();
    expect(resolveTsSpecifier("src/entry.ts", "@local", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/exact.ts"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "@dir/a.ts", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/priv/a.ts"],
    });
  });

  test("resolveTsSpecifier resolves tsconfig paths with longest-prefix preference and baseUrl", async () => {
    const env = await buildResolutionCoreEnv();
    expect(resolveTsSpecifier("src/entry.ts", "@exact", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/exact.ts"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "@/special/item", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/special/item.ts"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "basefile", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/basefile.ts"],
    });
  });

  test("resolveTsSpecifier resolves workspace package.json exports across string, conditional, and subpath forms", async () => {
    const env = await buildResolutionCoreEnv();
    expect(resolveTsSpecifier("src/entry.ts", "@w/str", "import", env)).toEqual({
      status: "resolved",
      paths: ["libs/str-exp/index.ts"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "@w/str/sub", "import", env).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/entry.ts", "@w/arr", "import", env)).toEqual({
      status: "resolved",
      paths: ["libs/arr-exp/ok.ts"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "@w/arr/sub", "import", env)).toEqual({
      status: "resolved",
      paths: ["libs/arr-exp/src/sub.ts"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "@w/arr/blocked", "import", env).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/entry.ts", "@w/cond", "type", env)).toEqual({
      status: "resolved",
      paths: ["libs/cond-root/cjs.cjs", "libs/cond-root/esm.ts", "libs/cond-root/types.d.ts"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "@w/cond", "import", env)).toEqual({
      status: "resolved",
      paths: ["libs/cond-root/esm.ts", "libs/cond-root/types.d.ts"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "@w/cond", "require", env)).toEqual({
      status: "resolved",
      paths: ["libs/cond-root/cjs.cjs", "libs/cond-root/types.d.ts"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "@w/cond/sub", "import", env).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/entry.ts", "@w/noexp", "import", env)).toEqual({
      status: "resolved",
      paths: ["libs/no-exp/m.mts"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "@w/noexp", "require", env)).toEqual({
      status: "resolved",
      paths: ["libs/no-exp/c.cjs"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "@w/noexp/extra", "import", env)).toEqual({
      status: "resolved",
      paths: ["libs/no-exp/extra.ts"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "@w/web", "import", env)).toEqual({
      status: "resolved",
      paths: ["apps/web/index.ts"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "undeclared-pkg", "import", env).status).toBe("unresolved");
  });

  test("records configIssues and denoIssues for malformed configs, cyclic/missing extends, and unsupported Deno features", async () => {
    const brokenFiles: Record<string, string> = {
      "package.json": "{bad json",
      "packages/arr/package.json": "[]",
      "tsconfig.a.json": JSON.stringify({ extends: "./tsconfig.b.json" }),
      "tsconfig.b.json": JSON.stringify({ extends: "./tsconfig.a.json" }),
      "tsconfig.missing.json": JSON.stringify({ extends: "./nope.json" }),
      "tsconfig.bad.json": "{not jsonc",
      "deno.json": JSON.stringify({
        nodeModulesDir: "auto",
        importMap: "./missing-map.json",
        imports: { a: "npm:chalk", b: 123 },
      }),
      "deno.bad.jsonc": "{broken",
    };
    const env = await buildResolutionEnv(Object.keys(brokenFiles).sort(), async (p: string) => brokenFiles[p]);
    expect(env.configIssues.some((m: string) => m.includes("malformed package.json"))).toBe(true);
    expect(env.configIssues.some((m: string) => m.includes("expected object"))).toBe(true);
    expect(env.configIssues.some((m: string) => m.includes("cyclic tsconfig extends"))).toBe(true);
    expect(env.configIssues.some((m: string) => m.includes("unresolvable tsconfig extends"))).toBe(true);
    expect(env.configIssues.some((m: string) => m.includes("malformed tsconfig JSONC"))).toBe(true);
    expect(env.denoIssues.some((m: string) => m.includes("nodeModulesDir"))).toBe(true);
    expect(env.denoIssues.some((m: string) => m.includes("missing deno importMap"))).toBe(true);
    expect(env.denoIssues.some((m: string) => m.includes("npm:chalk"))).toBe(true);
    expect(env.denoIssues.some((m: string) => m.includes("non-string deno import map"))).toBe(true);
  });

  const boundaryResolveFiles: Record<string, string> = {
    "package.json": JSON.stringify({
      name: "self-pkg",
      workspaces: ["pkgs/*", "   ", 123, "!pkgs/skip"],
      exports: {
        ".": "./src/root.ts",
        "./*": "./src/*.ts",
        "./pref/*": "./src/pref/*.ts",
        "./*.js": "./src/suf/*.ts",
        "./empty/*": {},
        "./nonstar": "./src/ns.ts",
      },
    }),
    "pnpm-workspace.yaml": [
      "before: true",
      "  - ignored-before",
      "packages:",
      "  - 'ws/*' # inline comment",
      "  - 'ws/trail/'",
      "  - '!ws/neg'",
      "  - ",
      "after:",
      "  - 'ignored-after/*'",
    ].join("\n"),
    "node_modules/fake/package.json": "{bad-nm-pkg",
    "node_modules/fake/tsconfig.json": "{bad",
    "node_modules/fake/deno.json": "{bad",
    ".scratch/deno.json": "{bad",
    ".scratch/tsconfig.json": "{bad",
    "package.json.bak": "{bad",
    "tsconfig.json.bak": "{bad",
    "deno.json.bak": "{bad",
    "ws/a/package.json": JSON.stringify({ name: "ws-a", typings: "./typ.d.ts" }),
    "ws/a/typ.d.ts": "export type A = 1;\n",
    "ws/neg/package.json": JSON.stringify({ name: "ws-neg" }),
    "ws/neg/index.ts": "export const n = 1;\n",
    "ignored-after/x/package.json": JSON.stringify({ name: "ws-after" }),
    "ignored-after/x/index.ts": "export const i = 1;\n",
    "pkgs/ok/package.json": JSON.stringify({ name: "pkg-ok" }),
    "pkgs/ok/index.ts": "export const p = 1;\n",
    "pkgs/skip/package.json": JSON.stringify({ name: "pkg-skip" }),
    "pkgs/skip/index.ts": "export const s = 1;\n",
    "pkgs/noname/package.json": JSON.stringify({ private: true }),
    "standalone/selfonly/package.json": JSON.stringify({ name: "self-only", main: "./entry.ts" }),
    "standalone/selfonly/entry.ts": "export const so = 1;\n",
    "standalone/selfonly/use.ts": "export const u = 1;\n",
    "tsconfig.common.json": JSON.stringify({
      compilerOptions: {
        strict: true,
        paths: { "bad-non-arr": "x", "empty-arr": [123], "@c/*": ["*"] },
      },
    }),
    "tsconfig.left.json": JSON.stringify({ extends: "./tsconfig.common.json" }),
    "tsconfig.right.json": JSON.stringify({ extends: ["./tsconfig.common.json", 42] }),
    "tsconfig.json": JSON.stringify({
      extends: ["./tsconfig.left.json", "./tsconfig.right.json"],
      compilerOptions: { baseUrl: "src" },
    }),
    "sub/jsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@js/*": ["*"] } } }),
    "sub/j.js": "export const j = 1;\n",
    "sub/use.js": "export const u = 1;\n",
    "import-map-v2.json": JSON.stringify({ imports: { "@m/": "./src/", "@up": "../outside.ts" } }),
    "deno.json": JSON.stringify({
      scopes: { "./": {} },
      importMap: "./import-map-v2.json",
      imports: { "@relup": "../nope.ts", "@bare": "bare-target" },
    }),
    "src/root.ts": "export const r = 1;\n",
    "src/x.ts": "export const x = 1;\n",
    "src/pref/x.ts": "export const px = 1;\n",
    "src/suf/foo.ts": "export const sf = 1;\n",
    "src/ns.ts": "export const ns = 1;\n",
    "src/index.ts": "export const idx = 1;\n",
    "src/index.json": "{}",
    "src/sub/u.ts": "export const u = 1;\n",
    "src/e.ts": "export const e = 1;\n",
  };

  function buildBoundaryResolveEnv() {
    const read = async (p: string) => (p === "pkgs/unreadable/tsconfig.json" ? undefined : boundaryResolveFiles[p]);
    const allFileList = [
      ...Object.keys(boundaryResolveFiles),
      "pkgs/unreadable/tsconfig.json",
      "pkgs/unreadable/package.json",
      "pkgs/unreadable/deno.json",
    ].sort();
    return buildResolutionEnv(allFileList, read);
  }

  const deepResolveFiles: Record<string, string> = {
    "package.json": JSON.stringify({
      name: "root-self",
      workspaces: ["  ws-inc/*  ", "   "],
      exports: {
        "./pref/deep/*": "./src/deep/*.ts",
        "./pref/*": "./src/pref/*.ts",
        "./*.js": "./src/suf/*.ts",
        "./*": "./src/*.ts",
        "./mid/*": { default: ["./src/missing.ts", "./src/mid/*.ts"] },
      },
    }),
    "pnpm-workspace.yaml": [
      "  packages:",
      "    - 'ignored-indented/*'",
      "packages:",
      '  - "ws-dq/*" # comment',
      "  - ws-plain/*",
      "  - '   '",
      "  not-dash",
    ].join("\n"),
    "badpkg/package.json": "{not-json",
    "badpkg/deno.json": "{not-json",
    "okdeno/deno.json": JSON.stringify({
      nodeModulesDir: "none",
      importMap: "../../escape.json",
      imports: { "@exact": "./x.ts", "@pref/": "./p/" },
    }),
    "okdeno/x.ts": "export const x = 1;",
    "okdeno/p/a.ts": "export const a = 1;",
    "baddeno/deno.json": JSON.stringify({ nodeModulesDir: "auto" }),
    "ws-inc/p1/package.json": JSON.stringify({ name: "p-inc", exports: 123 }),
    "ws-inc/p1/index.ts": "export const i = 1;",
    "ws-dq/p2/package.json": JSON.stringify({ name: "p-dq", main: "./missing.ts", types: "./t.d.ts" }),
    "ws-dq/p2/t.d.ts": "export type T = 1;",
    "ws-plain/p3/package.json": JSON.stringify({ name: "p-plain", exports: { import: "./m.ts", ".": "./dot.ts" } }),
    "ws-plain/p3/m.ts": "export const m = 1;",
    "ws-plain/p3/dot.ts": "export const d = 1;",
    "nested/tsconfig.base.json": JSON.stringify({
      compilerOptions: {
        baseUrl: "lib",
        paths: {
          "@s/*.js": ["s/*.ts"],
          "@s/*": ["fallback/*.ts"],
          "@e": ["exact.ts"],
          "@m/*": ["missing/*.ts", "alt/*.ts"],
        },
      },
    }),
    "nested/tsconfig.json": JSON.stringify({ extends: "./tsconfig.base" }),
    "nested/lib/s/foo.ts": "export const sf = 1;",
    "nested/lib/exact.ts": "export const ex = 1;",
    "nested/lib/alt/z.ts": "export const z = 1;",
    "nested/lib/plain.ts": "export const pl = 1;",
    "nested/deep/use.ts": "export const u = 1;",
    "nested/deep/index.ts": "export const idx = 1;",
    "jsononly/index.json": "{}",
    "src/deep/k.ts": "export const k = 1;",
    "src/pref/k.ts": "export const pk = 1;",
    "src/suf/k.ts": "export const sk = 1;",
    "src/k.ts": "export const rk = 1;",
    "src/mid/k.ts": "export const mk = 1;",
    "rootuse.ts": "export const r = 1;",
  };

  function buildDeepResolveEnv() {
    return buildResolutionEnv(Object.keys(deepResolveFiles).sort(), async (p: string) => deepResolveFiles[p]);
  }

  test("isTsJsFile and isDeclFile match exact TS/JS and declaration extensions without partial matches", () => {
    expect(isTsJsFile("a.ts")).toBe(true);
    expect(isTsJsFile("a.mts")).toBe(true);
    expect(isTsJsFile("a.cts")).toBe(true);
    expect(isTsJsFile("a.ts.bak")).toBe(false);
    expect(isTsJsFile("a.xts")).toBe(false);
    expect(isDeclFile("a.d.ts")).toBe(true);
    expect(isDeclFile("a.d.mts")).toBe(true);
    expect(isDeclFile("a.d.cts")).toBe(true);
    expect(isDeclFile("a.d.ts.bak")).toBe(false);
    expect(isDeclFile("a.d.xts")).toBe(false);
  });

  test("joinRepo returns undefined for a path that names the repository root", () => {
    expect(joinRepo("", ".")).toBeUndefined();
    expect(joinRepo("a", "..")).toBeUndefined();
  });

  test("buildResolutionEnv records unreadable manifests, ignores node_modules/.scratch, handles diamond extends, and shifts pathsBaseDir on child baseUrl override", async () => {
    const env = await buildBoundaryResolveEnv();
    expect(env.configIssues).toContain("unreadable tsconfig: pkgs/unreadable/tsconfig.json");
    expect(env.configIssues).toContain("unreadable package.json: pkgs/unreadable/package.json");
    expect(env.denoConfigs).toEqual(["deno.json", "import-map-v2.json", "pkgs/unreadable/deno.json"]);
    expect(env.denoIssues).toContain("unreadable deno configuration: pkgs/unreadable/deno.json");
    expect(env.denoIssues.some((m: string) => m.includes('feature "scopes"'))).toBe(true);
    expect(env.denoIssues.some((m: string) => m.includes("bare-target"))).toBe(true);
    expect(env.tsconfigs.get("tsconfig.json")?.extendsChain).toEqual(
      expect.arrayContaining(["tsconfig.common.json", "tsconfig.left.json", "tsconfig.right.json"]),
    );
    expect(env.tsconfigs.get("tsconfig.json")?.compilerOptions.strict).toBe(true);

    expect(resolveTsSpecifier("src/e.ts", "@c/x", "import", env)).toEqual({ status: "resolved", paths: ["src/x.ts"] });
  });

  test("resolveTsSpecifier handles jsconfig fallback, standalone self-reference, workspace inclusions/exclusions, and exports wildcard longest-prefix/suffix ordering", async () => {
    const env = await buildBoundaryResolveEnv();
    expect(resolveTsSpecifier("sub/use.js", "@js/j", "import", env)).toEqual({
      status: "resolved",
      paths: ["sub/j.js"],
    });
    expect(resolveTsSpecifier("standalone/selfonly/use.ts", "self-only", "import", env)).toEqual({
      status: "resolved",
      paths: ["standalone/selfonly/entry.ts"],
    });
    expect(resolveTsSpecifier("src/e.ts", "self-only", "import", env).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/e.ts", "ws-a", "import", env)).toEqual({
      status: "resolved",
      paths: ["ws/a/typ.d.ts"],
    });
    expect(resolveTsSpecifier("src/e.ts", "pkg-ok", "import", env)).toEqual({
      status: "resolved",
      paths: ["pkgs/ok/index.ts"],
    });
    expect(resolveTsSpecifier("src/e.ts", "ws-neg", "import", env).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/e.ts", "pkg-skip", "import", env).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/e.ts", "ws-after", "import", env).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/e.ts", "self-pkg/pref/x", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/pref/x.ts"],
    });
    expect(resolveTsSpecifier("src/e.ts", "self-pkg/foo.js", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/suf/foo.ts"],
    });
    expect(resolveTsSpecifier("src/e.ts", "self-pkg/empty/z", "import", env)).toEqual({
      status: "unresolved",
      reason: 'unresolved workspace package specifier "self-pkg/empty/z" in src/e.ts',
    });
  });

  test("resolveTsSpecifier handles relative dot/dotdot, http:, embedded npm:, external bare extends, and missing #import package.json", async () => {
    const env = await buildBoundaryResolveEnv();
    expect(resolveTsSpecifier("src/e.ts", ".", "import", env)).toEqual({ status: "resolved", paths: ["src/index.ts"] });
    expect(resolveTsSpecifier("src/sub/u.ts", "..", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/index.ts"],
    });
    expect(resolveTsSpecifier("src/e.ts", "http://example.com/a.ts", "import", env).status).toBe("unsupported");
    expect(resolveTsSpecifier("src/e.ts", "foo/npm:bar", "import", env).status).toBe("unresolved");
    expect(resolveTsSpecifier("src/e.ts", "@m/x.ts", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/x.ts"],
    });
    expect(resolveTsSpecifier("src/e.ts", "@m/missing.ts", "import", env).status).toBe("unresolved");
    const bareExtEnv = await buildResolutionEnv(["tsconfig.json", "a.ts"], async (p: string) =>
      p === "tsconfig.json" ? JSON.stringify({ extends: "@tsconfig/node/tsconfig.json" }) : "export const a = 1;",
    );
    expect(bareExtEnv.configIssues[0]).toContain("unresolvable tsconfig extends");
    expect(resolveTsSpecifier("a.ts", "#missing", "import", bareExtEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("a.ts", "plain", "import", bareExtEnv).status).toBe("unresolved");
  });

  test("isTsManifest matches package, tsconfig, jsconfig, Deno, import-map, and pnpm-workspace files and no look-alike names", () => {
    expect(isTsManifest("sub/package.json")).toBe(true);
    expect(isTsManifest("tsconfig.json")).toBe(true);
    expect(isTsManifest("tsconfig.build.json")).toBe(true);
    expect(isTsManifest("tsconfig-bad.json")).toBe(false);
    expect(isTsManifest("tsconfig.json.bak")).toBe(false);
    expect(isTsManifest("jsconfig.json")).toBe(true);
    expect(isTsManifest("deno.json")).toBe(true);
    expect(isTsManifest("deno.jsonc")).toBe(true);
    expect(isTsManifest("import_map.json")).toBe(true);
    expect(isTsManifest("import-map.dev.json")).toBe(true);
    expect(isTsManifest("importXmap.json")).toBe(false);
    expect(isTsManifest("pnpm-workspace.yaml")).toBe(true);
    expect(isTsManifest("README.md")).toBe(false);
  });

  test("buildResolutionEnv records malformed manifests, nodeModulesDir auto, and an escaping importMap, and resolveTsSpecifier resolves extends without .json, the longest wildcard export, and types behind a missing main, but no package with numeric exports", async () => {
    const deepEnv = await buildDeepResolveEnv();
    expect(deepEnv.configIssues).toContain("malformed package.json: badpkg/package.json");
    expect(deepEnv.denoIssues).toContain("malformed deno configuration JSONC: badpkg/deno.json");
    expect(
      deepEnv.denoIssues.some((m: string) => m.includes("nodeModulesDir") && m.includes("baddeno/deno.json")),
    ).toBe(true);
    expect(deepEnv.denoIssues.some((m: string) => m.includes("okdeno/deno.json") && m.includes("nodeModulesDir"))).toBe(
      false,
    );
    expect(deepEnv.denoIssues.some((m: string) => m.includes("missing deno importMap") && m.includes("escape"))).toBe(
      true,
    );
    expect(resolveTsSpecifier("rootuse.ts", "../escape", "import", deepEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("nested/deep/use.ts", ".", "import", deepEnv)).toEqual({
      status: "resolved",
      paths: ["nested/deep/index.ts"],
    });
    expect(resolveTsSpecifier("rootuse.ts", "./jsononly", "import", deepEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("nested/deep/use.ts", "@s/foo.js", "import", deepEnv)).toEqual({
      status: "resolved",
      paths: ["nested/lib/s/foo.ts"],
    });
    expect(resolveTsSpecifier("nested/deep/use.ts", "@e", "import", deepEnv)).toEqual({
      status: "resolved",
      paths: ["nested/lib/exact.ts"],
    });
    expect(resolveTsSpecifier("nested/deep/use.ts", "@m/z", "import", deepEnv)).toEqual({
      status: "resolved",
      paths: ["nested/lib/alt/z.ts"],
    });
    expect(resolveTsSpecifier("nested/deep/use.ts", "plain", "import", deepEnv)).toEqual({
      status: "resolved",
      paths: ["nested/lib/plain.ts"],
    });
    expect(resolveTsSpecifier("rootuse.ts", "root-self/pref/deep/k", "import", deepEnv)).toEqual({
      status: "resolved",
      paths: ["src/deep/k.ts"],
    });
    expect(resolveTsSpecifier("rootuse.ts", "root-self/k.js", "import", deepEnv)).toEqual({
      status: "resolved",
      paths: ["src/suf/k.ts"],
    });
    expect(resolveTsSpecifier("rootuse.ts", "root-self/mid/k", "import", deepEnv)).toEqual({
      status: "resolved",
      paths: ["src/mid/k.ts"],
    });
    expect(resolveTsSpecifier("rootuse.ts", "p-inc", "import", deepEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("rootuse.ts", "p-dq", "import", deepEnv)).toEqual({
      status: "resolved",
      paths: ["ws-dq/p2/t.d.ts"],
    });
    expect(resolveTsSpecifier("rootuse.ts", "p-plain", "import", deepEnv)).toEqual({
      status: "resolved",
      paths: ["ws-plain/p3/dot.ts"],
    });
    expect(resolveTsSpecifier("rootuse.ts", "ignored-indented", "import", deepEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("rootuse.ts", "@pref/a.ts", "import", deepEnv)).toEqual({
      status: "resolved",
      paths: ["okdeno/p/a.ts"],
    });
    expect(resolveTsSpecifier("rootuse.ts", "@exact/sub", "import", deepEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("rootuse.ts", "@onlyscope", "import", deepEnv).status).toBe("unresolved");
  });

  test("resolveTsSpecifier handles quote stripping, bare/escaping extends, mixed/empty paths arrays, wildcard overlaps, empty deno configs, and absent vs unreadable pnpm-workspace.yaml", async () => {
    const env = await buildBoundaryResolveEnv();
    const deepEnv = await buildDeepResolveEnv();
    expect(env.configIssues.some((m: string) => m.includes("node_modules") || m.includes(".scratch"))).toBe(false);
    expect(env.configIssues.some((m: string) => m.includes("unreadable/package.json"))).toBe(true);
    expect(env.denoIssues.some((m: string) => m.includes("unreadable/deno.json"))).toBe(true);
    expect(env.denoIssues.some((m: string) => m.includes("import-map-v2.json"))).toBe(false);
    expect(resolveTsSpecifier("src/e.ts", "nm-pkg", "import", env).status).toBe("unresolved");
    expect([...env.workspacePackages.keys()].every((k: string) => typeof k === "string")).toBe(true);
    expect(resolveTsSpecifier("ws-inc/p1/index.ts", "root-self/k.js", "import", deepEnv)).toEqual({
      status: "resolved",
      paths: ["src/suf/k.ts"],
    });

    const pinFiles: Record<string, string> = {
      "package.json": JSON.stringify({
        name: "pin-root",
        main: "./root.ts",
        dependencies: { "@onlyscope": "1.0.0" },
        workspaces: ["  !ws-trim/*  ", "! ws-sp/*", "ws-trim/*", "ws-sp/*"],
      }),
      "pnpm-workspace.yaml": [
        "  - 'before-pkg/*'",
        "xpackages:",
        "  - 'xpkg/*'",
        "packages:",
        "",
        "  # comment line inside packages",
        "  - 'after-blank/*'",
      ].join("\n"),
      "before-pkg/a/package.json": JSON.stringify({ name: "pkg-before" }),
      "before-pkg/a/index.ts": "export const b = 1;",
      "xpkg/a/package.json": JSON.stringify({ name: "pkg-x" }),
      "xpkg/a/index.ts": "export const x = 1;",
      "after-blank/a/package.json": JSON.stringify({ name: "pkg-after-blank" }),
      "after-blank/a/index.ts": "export const ab = 1;",
      "ws-trim/a/package.json": JSON.stringify({ name: "pkg-trim-neg" }),
      "ws-trim/a/index.ts": "export const t = 1;",
      "ws-sp/a/package.json": JSON.stringify({ name: "pkg-sp-neg" }),
      "ws-sp/a/index.ts": "export const s = 1;",
      "sub/deno.json": JSON.stringify({
        imports: {
          "@up": "../shared.ts",
          "@noslash": "./dir",
          "@dup/": "./miss/",
          "@dup/ok/": "./hit/",
        },
      }),
      "clean-deno/deno.json": JSON.stringify({}),
      "shared.ts": "export const sh = 1;",
      "sub/dir/child.ts": "export const ch = 1;",
      "sub/hit/a.ts": "export const ha = 1;",
      "tsconfig.local.json": JSON.stringify({ compilerOptions: { strict: true } }),
      "tsconfig.bad.json": "{bad",
      "tsconfig.empty.json": JSON.stringify({ compilerOptions: {} }),
      "pdir/tsconfig.p1.json": JSON.stringify({
        compilerOptions: {
          paths: {
            "@p/*": ["*"],
            "@mix/*": [123, "*.ts"],
            "@empty/*": [],
            "ab*bc": ["overlap.ts"],
            "pre*suf": ["emptywild*.ts"],
            x: ["wrong.ts"],
            "*.alt": ["alt/*.ts"],
            "*": ["catch/*.ts"],
            "~/*.longsuf": ["ls/*.ts"],
            "~/longer/*": ["lg/*.ts"],
          },
        },
      }),
      "pdir/tsconfig.base1.json": JSON.stringify({
        compilerOptions: { baseUrl: "b1", paths: { "@b1/*": ["*"] } },
      }),
      "pdir/tsconfig.child-empty-paths.json": JSON.stringify({
        extends: ["./tsconfig.base1.json", "../tsconfig.empty.json"],
        compilerOptions: { paths: { "@none": [] } },
      }),
      "pdir/use/tsconfig.json": JSON.stringify({
        extends: ["../tsconfig.p1.json", "../../tsconfig.bad.json"],
      }),
      "pdir/b1/ok.ts": "export const b1 = 1;",
      "pdir/v.ts": "export const v = 1;",
      "pdir/overlap.ts": "export const ov = 1;",
      "pdir/emptywild.ts": "export const ew = 1;",
      "pdir/wrong.ts": "export const wr = 1;",
      "pdir/alt/a.ts": "export const al = 1;",
      "pdir/catch/sub/x.ts": "export const cx = 1;",
      "pdir/catch/empty/z.ts": "export const ez = 1;",
      "pdir/ls/longer/a.ts": "export const ls = 1;",
      "pdir/lg/a.longsuf.ts": "export const lg = 1;",
      "pdir/use/a.ts": "export const a = 1;",
      "badext/tsconfig.local.json": JSON.stringify({ compilerOptions: { strict: true } }),
      "badext/tsconfig.json": JSON.stringify({
        extends: ["tsconfig.local.json", "../../escape.json", "./missing"],
      }),
      "nobase/tsconfig.json": JSON.stringify({ compilerOptions: {} }),
      "nobase/a.ts": "export const a = 1;",
      "rootplain.ts": "export const rp = 1;",
      "root.ts": "export const r = 1;",
    };
    const pinEnv = await buildResolutionEnv(Object.keys(pinFiles).sort(), async (p: string) => pinFiles[p]);
    expect(pinEnv.denoIssues).toEqual([]);
    expect(resolveTsSpecifier("root.ts", "pkg-before", "import", pinEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("root.ts", "pkg-x", "import", pinEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("root.ts", "pkg-after-blank", "import", pinEnv)).toEqual({
      status: "resolved",
      paths: ["after-blank/a/index.ts"],
    });
    expect(resolveTsSpecifier("root.ts", "pkg-trim-neg", "import", pinEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("root.ts", "pkg-sp-neg", "import", pinEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("root.ts", "@onlyscope", "import", pinEnv)).toEqual({ status: "external" });
    expect(resolveTsSpecifier("after-blank/a/index.ts", "pin-root", "import", pinEnv)).toEqual({
      status: "resolved",
      paths: ["root.ts"],
    });
    expect(resolveTsSpecifier("root.ts", "@up", "import", pinEnv)).toEqual({
      status: "resolved",
      paths: ["shared.ts"],
    });
    expect(resolveTsSpecifier("root.ts", "@noslash/child.ts", "import", pinEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("root.ts", "@dup/ok/a.ts", "import", pinEnv)).toEqual({
      status: "resolved",
      paths: ["sub/hit/a.ts"],
    });
    expect(
      pinEnv.configIssues.some((m: string) => m.includes('unresolvable tsconfig extends "tsconfig.local.json"')),
    ).toBe(true);
    expect(
      pinEnv.configIssues.some((m: string) => m.includes('unresolvable tsconfig extends "../../escape.json"')),
    ).toBe(true);
    expect(pinEnv.configIssues.some((m: string) => m.includes('unresolvable tsconfig extends "./missing"'))).toBe(true);
    expect(resolveTsSpecifier("pdir/use/a.ts", "@p/v", "import", pinEnv)).toEqual({
      status: "resolved",
      paths: ["pdir/v.ts"],
    });
    expect(resolveTsSpecifier("pdir/use/a.ts", "@mix/v", "import", pinEnv)).toEqual({
      status: "resolved",
      paths: ["pdir/v.ts"],
    });
    expect(resolveTsSpecifier("pdir/use/a.ts", "@empty/z", "import", pinEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("pdir/use/a.ts", "abc", "import", pinEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("pdir/use/a.ts", "presuf", "import", pinEnv)).toEqual({
      status: "resolved",
      paths: ["pdir/emptywild.ts"],
    });
    expect(resolveTsSpecifier("pdir/use/a.ts", "sub/x", "import", pinEnv)).toEqual({
      status: "resolved",
      paths: ["pdir/catch/sub/x.ts"],
    });
    expect(resolveTsSpecifier("pdir/use/a.ts", "a.alt", "import", pinEnv)).toEqual({
      status: "resolved",
      paths: ["pdir/alt/a.ts"],
    });
    expect(resolveTsSpecifier("pdir/use/a.ts", "~/longer/a.longsuf", "import", pinEnv)).toEqual({
      status: "resolved",
      paths: ["pdir/lg/a.longsuf.ts"],
    });
    const childEmpty = pinEnv.tsconfigs.get("pdir/tsconfig.child-empty-paths.json");
    expect(childEmpty?.baseUrlDir).toBe("pdir/b1");
    expect(childEmpty?.paths?.["@b1/*"]).toEqual(["*"]);
    expect(resolveTsSpecifier("nobase/a.ts", "rootplain", "import", pinEnv).status).toBe("unresolved");
    const unreadableWsEnv = await buildResolutionEnv(["pnpm-workspace.yaml"], async () => undefined);
    expect(unreadableWsEnv.configIssues).toEqual(["unreadable pnpm-workspace.yaml"]);
    const noWsEnv = await buildResolutionEnv(["a.ts"], async (p: string) => {
      if (p === "pnpm-workspace.yaml") throw new Error("must not read absent pnpm-workspace.yaml");
      return "export const a = 1;";
    });
    expect(noWsEnv.configIssues).toEqual([]);
  });
});

describe("tsProjects independent verification edge cases", () => {
  const defaultProjCfg = makeConfig();
  async function evalProj(
    files: Record<string, string>,
    touches: { path: string; tag: "changed" | "deleted" | "renamed-from" | "renamed-to" }[] = [
      { path: "packages/a/a.ts", tag: "changed" },
    ],
    forwardEdges: Map<string, Set<string>> = new Map(),
    config: SupermanConfig = defaultProjCfg,
  ) {
    const all = Object.keys(files).sort();
    const env = await buildResolutionEnv(all, async (p: string) => files[p]);
    return evaluateTsCompilerProjects({ env, allFiles: all, forwardEdges, touches, config });
  }

  test("evaluateTsCompilerProjects rejects cyclic references, missing referenced tsconfigs, malformed references, and fewer than two concrete projects", async () => {
    const cyc = await evalProj({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, references: [{ path: "../b" }] }),
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, references: [{ path: "../a" }] }),
    });
    expect(cyc.status).toBe("unavailable");
    expect(cyc.reason).toContain("cyclic");

    const miss = await evalProj({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./missing" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
    });
    expect(miss.status).toBe("unavailable");
    expect(miss.reason).toContain("missing tsconfig");

    const malRef = await evalProj({
      "tsconfig.json": JSON.stringify({ files: [], references: [{}] }),
    });
    expect(malRef.status).toBe("unavailable");
    expect(malRef.reason).toContain("malformed references");

    const oneProj = await evalProj({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
    });
    expect(oneProj.status).toBe("unavailable");
    expect(oneProj.reason).toContain("fewer than two");
  });

  test("evaluateTsCompilerProjects rejects noEmit, typeRoots, rootDirs, path escapes, overlapping project ownership, and outside ambient .d.ts files", async () => {
    const noEmit = await evalProj({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true, noEmit: true } }),
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
    });
    expect(noEmit.reason).toContain("noEmit");

    const typeRoots = await evalProj({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true, typeRoots: ["./types"] } }),
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
    });
    expect(typeRoots.reason).toContain("typeRoots");

    const rootDirs = await evalProj({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true, rootDirs: ["./a", "./b"] } }),
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
    });
    expect(rootDirs.reason).toContain("rootDirs");

    const pathEscape = await evalProj({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, include: ["../shared/**/*.ts"] }),
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
    });
    expect(pathEscape.reason).toContain("out-of-project");

    const overlap = await evalProj({
      "tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "./a/tsconfig.one.json" }, { path: "./a/tsconfig.two.json" }],
      }),
      "a/tsconfig.one.json": JSON.stringify({ compilerOptions: { composite: true }, files: ["shared.ts"] }),
      "a/tsconfig.two.json": JSON.stringify({ compilerOptions: { composite: true }, files: ["shared.ts"] }),
      "a/shared.ts": "export const x = 1;\n",
    });
    expect(overlap.reason).toContain("overlapping");

    const ambient = await evalProj(
      {
        "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
        "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, include: ["*.ts"] }),
        "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, include: ["*.ts"] }),
        "a/x.ts": "export const x = 1;\n",
        "b/y.ts": "export const y = 1;\n",
        "global.d.ts": "declare const G: number;\n",
      },
      [{ path: "global.d.ts", tag: "changed" }],
    );
    expect(ambient.status).toBe("unavailable");
    expect(ambient.reason).toContain("ambient declaration");
  });

  test("evaluateTsCompilerProjects validates alignment between discovered tsconfigs and configured affected.typecheck.projects", async () => {
    const configuredGood = makeConfig({
      affected: {
        typecheck: {
          mode: "verified-projects",
          projects: [
            {
              id: "a",
              root: "a",
              match: ["a/**"],
              command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "a/tsconfig.json"],
            },
            {
              id: "b",
              root: "b",
              match: ["b/**"],
              command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "b/tsconfig.json"],
            },
          ],
        },
      },
    });
    const ok = await evalProj(
      {
        "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
        "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, exclude: ["ignored.ts"] }),
        "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, references: [{ path: "../a" }] }),
        "a/x.ts": "export const x = 1;\n",
        "a/ignored.ts": "export const i = 1;\n",
        "b/y.ts": "export const y = 1;\n",
      },
      [{ path: "a/x.ts", tag: "deleted" }],
      new Map(),
      configuredGood,
    );
    expect(ok.status).toBe("verified");
    expect(ok.targets.map((t: { id: string }) => t.id)).toEqual(["ts:project:a", "ts:project:b"]);
    expect(ok.targets[0]?.files).not.toContain("a/ignored.ts");
    expect(ok.targets[1]?.reasons[0]).toContain("project-reference, deleted");

    const configuredBad = makeConfig({
      affected: {
        typecheck: {
          mode: "verified-projects",
          projects: [{ id: "a", root: "a", match: ["a/**"], command: ["tsc", "--noEmit"] }],
        },
      },
    });
    const badCfg = await evalProj(
      {
        "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
        "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
        "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      },
      [{ path: "a/x.ts", tag: "changed" }],
      new Map(),
      configuredBad,
    );
    expect(badCfg.status).toBe("unavailable");
    expect(badCfg.reason).toContain("tsrs");
  });

  const diamondProjFiles: Record<string, string> = {
    "tsconfig.json": JSON.stringify({
      files: [],
      references: [{ path: "./z/tsconfig.build.json" }, { path: "./b" }, { path: "./c" }, { path: "./a" }],
    }),
    "z/tsconfig.build.json": JSON.stringify({
      compilerOptions: { composite: true },
      include: ["./*.ts"],
    }),
    "z/z1.ts": "export const z1 = 1;\n",
    "z/a0.ts": "export const a0 = 1;\n",
    "z/README.md": "# ignored non-ts\n",
    "tsconfig.shared.json": JSON.stringify({ compilerOptions: { composite: true } }),
    "b/tsconfig.json": JSON.stringify({
      extends: "../tsconfig.shared.json",
      references: [{ path: "../z/tsconfig.build.json" }],
    }),
    "b/b.ts": "export const b = 1;\n",
    "b/README.md": "# ignored non-ts inside default-include project\n",
    "c/tsconfig.json": JSON.stringify({
      extends: "../tsconfig.shared.json",
      references: [{ path: "../z/tsconfig.build.json" }],
    }),
    "c/c.ts": "export const c = 1;\n",
    "a/tsconfig.json": JSON.stringify({
      compilerOptions: { composite: true },
      references: [{ path: "../b" }, { path: "../c" }],
    }),
    "a/a.ts": "export const a = 1;\n",
    "outside/meta.json": '{"v":1}\n',
    "outside/note.txt": "plain\n",
  };

  test("evaluateTsCompilerProjects blocks verified narrowing when a Deno config without issues or a Deno issue without a config is present", async () => {
    const withDeno = await evalProj(
      {
        "deno.json": JSON.stringify({ nodeModulesDir: "none" }),
        "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
        "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
        "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      },
      [{ path: "a/x.ts", tag: "changed" }],
    );
    expect(withDeno.status).toBe("unavailable");
    expect(withDeno.reason).toContain("deno");

    const synthEnv = await buildResolutionEnv(["a.ts"], async () => "");
    synthEnv.denoIssues.push("bad deno");
    const synthDenoRes = evaluateTsCompilerProjects({
      env: synthEnv,
      allFiles: ["a.ts"],
      forwardEdges: new Map(),
      touches: [],
      config: defaultProjCfg,
    });
    expect(synthDenoRes.status).toBe("unavailable");
    expect(synthDenoRes.reason).toContain("deno");
  });

  test("evaluateTsCompilerProjects names an invalid TypeScript configuration when tsconfig.json is malformed", async () => {
    const badJsonEnv = await buildResolutionEnv(["tsconfig.json"], async () => "{bad");
    expect(
      evaluateTsCompilerProjects({
        env: badJsonEnv,
        allFiles: ["tsconfig.json"],
        forwardEdges: new Map(),
        touches: [],
        config: defaultProjCfg,
      }).reason,
    ).toContain("invalid TypeScript configuration");
  });

  test("evaluateTsCompilerProjects traverses transitive diamond references, handles non-default tsconfig names, and selects directly edited tsconfigs", async () => {
    const fwd = new Map<string, Set<string>>([["a/a.ts", new Set(["z/a0.ts", "a/a.ts", "outside/meta.json"])]]);
    const diamondRes = await evalProj(
      diamondProjFiles,
      [
        { path: "z/z1.ts", tag: "changed" },
        { path: "z/a0.ts", tag: "changed" },
        { path: "outside/note.txt", tag: "changed" },
      ],
      fwd,
      makeConfig({ gates: { typecheck: ["/usr/local/bin/tsrs", "--noEmit"] } }),
    );
    expect(diamondRes.status).toBe("verified");
    expect(diamondRes.claimed).toEqual(["z/a0.ts", "z/z1.ts"]);
    expect(diamondRes.targets.map((t: { id: string }) => t.id)).toEqual([
      "ts:project:a",
      "ts:project:b",
      "ts:project:c",
      "ts:project:z/tsconfig.build",
    ]);
    const zTarget = diamondRes.targets.find((t: { id: string }) => t.id === "ts:project:z/tsconfig.build");
    expect(zTarget?.files).toEqual(["z/a0.ts", "z/tsconfig.build.json", "z/z1.ts"]);
    expect(zTarget?.reasons).toEqual([
      "z/a0.ts → z/tsconfig.build.json (compiler-project)",
      "z/z1.ts → z/tsconfig.build.json (compiler-project)",
    ]);
    const cfgTouch = await evalProj(diamondProjFiles, [{ path: "b/tsconfig.json", tag: "changed" }], fwd);
    expect(cfgTouch.status).toBe("verified");
    expect(cfgTouch.targets.map((t: { id: string }) => t.id)).toEqual(["ts:project:a", "ts:project:b"]);
    expect(cfgTouch.targets.find((t: { id: string }) => t.id === "ts:project:b")?.files).toEqual([
      "b/b.ts",
      "b/tsconfig.json",
      "tsconfig.shared.json",
    ]);
  });

  test("evaluateTsCompilerProjects fails closed on unreferenced cross-project imports and leaf branches feeding into a cycle", async () => {
    const badCross = await evalProj(
      diamondProjFiles,
      [{ path: "b/b.ts", tag: "changed" }],
      new Map([["b/b.ts", new Set(["c/c.ts"])]]),
    );
    expect(badCross.status).toBe("unavailable");
    expect(badCross.reason).toContain("cross-project import b/b.ts");

    const cyc3 = await evalProj(
      {
        "tsconfig.json": JSON.stringify({
          files: [],
          references: [{ path: "./ok" }, { path: "./a" }, { path: "./b" }],
        }),
        "ok/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
        "a/tsconfig.json": JSON.stringify({
          compilerOptions: { composite: true },
          references: [{ path: "../ok" }, { path: "../b" }],
        }),
        "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, references: [{ path: "../a" }] }),
      },
      [{ path: "a/x.ts", tag: "changed" }],
    );
    expect(cyc3.status).toBe("unavailable");
    expect(cyc3.reason).toContain("cyclic");
  });

  test("evaluateTsCompilerProjects returns not-applicable for a single root project with empty references, because no compiler project graph exists to verify and the provider owns no typecheck scope", async () => {
    const emptyRefsRes = await evalProj(
      { "tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, references: [] }) },
      [{ path: "a.ts", tag: "changed" }],
    );
    expect(emptyRefsRes.status).toBe("not-applicable");
    expect(emptyRefsRes.reason).toContain("single-root-project");
  });

  test("evaluateTsCompilerProjects returns unavailable for a project without composite, a nested reference to a missing tsconfig, and non-array child references", async () => {
    const noCompositeRes = await evalProj(
      {
        "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
        "a/tsconfig.json": JSON.stringify({ compilerOptions: {} }),
        "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      },
      [{ path: "a/a.ts", tag: "changed" }],
    );
    expect(noCompositeRes.status).toBe("unavailable");
    expect(noCompositeRes.reason).toContain("composite: true");

    const nestedMissingRef = await evalProj(
      {
        "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
        "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, references: [{ path: "../nope" }] }),
        "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      },
      [{ path: "a/a.ts", tag: "changed" }],
    );
    expect(nestedMissingRef.status).toBe("unavailable");
    expect(nestedMissingRef.reason).toContain('missing tsconfig "../nope"');

    const childNonArrayRefs = await evalProj(
      {
        "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
        "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, references: "" }),
        "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      },
      [{ path: "a/a.ts", tag: "changed" }],
    );
    expect(childNonArrayRefs.status).toBe("unavailable");
    expect(childNonArrayRefs.reason).toContain("malformed references");
  });

  test("evaluateTsCompilerProjects rejects malformed gates.typecheck argvs, escaping or invalid includes/references, and handles explicit files-only projects with internal ambient .d.ts", async () => {
    const twoProj = {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "a/a.ts": "export const a = 1;\n",
      "b/b.ts": "export const b = 1;\n",
    };
    for (const badArgv of [
      [],
      ["pnpm", "exec", "tsc", "--noEmit"],
      ["pnpm", "exec", "tsrs", "--fast", "--noEmit"],
      ["pnpm", "exec", "tsrs", "-p", "tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--project", "tsconfig.json"],
    ]) {
      const r = await evalProj(
        twoProj,
        [{ path: "a/a.ts", tag: "changed" }],
        new Map(),
        makeConfig({ gates: { typecheck: badArgv } }),
      );
      expect(r.status).toBe("unavailable");
    }
    const noAffectedCfg = { ...makeConfig(), affected: undefined } as SupermanConfig;
    expect((await evalProj(twoProj, [{ path: "a/a.ts", tag: "changed" }], new Map(), noAffectedCfg)).status).toBe(
      "verified",
    );
    const rootMatchCfg = makeConfig({
      affected: {
        typecheck: {
          mode: "verified-projects",
          projects: [
            {
              id: "pkg-a",
              root: "./a",
              match: ["a/**"],
              command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "a/tsconfig.json"],
            },
            {
              id: "b",
              root: "other-root",
              match: ["b/**"],
              command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "b/tsconfig.json"],
            },
          ],
        },
      },
    });
    const rootMatchRes = await evalProj(
      twoProj,
      [
        { path: "a/a.ts", tag: "changed" },
        { path: "b/b.ts", tag: "changed" },
      ],
      new Map(),
      rootMatchCfg,
    );
    expect(rootMatchRes.status).toBe("verified");
    expect(rootMatchRes.targets.find((t: { id: string }) => t.id === "ts:project:a")?.commands.typecheck).toEqual([
      "pnpm",
      "exec",
      "tsrs",
      "--noEmit",
      "-p",
      "a/tsconfig.json",
    ]);
    expect(rootMatchRes.targets.find((t: { id: string }) => t.id === "ts:project:b")?.commands.typecheck).toEqual([
      "pnpm",
      "exec",
      "tsrs",
      "--noEmit",
      "-p",
      "b/tsconfig.json",
    ]);

    for (const badFiles of [
      { "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "../../escape" }] }) },
      { "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./missing.json" }] }) },
      { "tsconfig.json": JSON.stringify({ files: [], references: "not-array" }) },
      { "tsconfig.json": JSON.stringify({ files: [], references: [null] }) },
      {
        "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
        "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, include: ["/abs/*.ts"] }),
        "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      },
      {
        "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
        "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, include: [".."] }),
        "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      },
      {
        "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
        "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, include: ["sub/../x.ts"] }),
        "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      },
    ]) {
      expect((await evalProj(badFiles as Record<string, string>, [{ path: "a/a.ts", tag: "changed" }])).status).toBe(
        "unavailable",
      );
    }
    const filesOnlyRes = await evalProj(
      {
        "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./tsconfig.root.json" }] }),
        "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, files: ["only.ts", "env.d.ts"] }),
        "a/only.ts": "export const o = 1;\n",
        "a/env.d.ts": "declare const E: number;\n",
        "a/extra.ts": "export const e = 1;\n",
        "tsconfig.root.json": JSON.stringify({ compilerOptions: { composite: true }, files: [".", "b/b.ts"] }),
        "b/b.ts": "export const b = 1;\n",
      },
      [
        { path: "a/env.d.ts", tag: "changed" },
        { path: "b/b.ts", tag: "changed" },
      ],
    );
    expect(filesOnlyRes.status).toBe("verified");
    expect(filesOnlyRes.targets.find((t: { id: string }) => t.id === "ts:project:a")?.files).toEqual([
      "a/env.d.ts",
      "a/only.ts",
      "a/tsconfig.json",
    ]);
    expect(filesOnlyRes.targets.find((t: { id: string }) => t.id === "ts:project:tsconfig.root")?.files).toEqual([
      "b/b.ts",
      "tsconfig.root.json",
    ]);
  });
});

describe("ts provider, model forceFullReasons, and gitDiff OID blob reader edge cases", () => {
  test("ts affected provider detect returns true only when manifests exist in auto mode or TS files exist in explicit mode", async () => {
    const provider = createTsProvider();
    const autoCfg = makeConfig({ affected: { providers: "auto" } });
    expect(await provider.detect(makeMemRepo({ "src/a.ts": "export const a = 1;" }, autoCfg))).toBe(false);
    expect(await provider.detect(makeMemRepo({ "src/a.ts": "export const a = 1;" }, makeConfig()))).toBe(true);
    expect(await provider.detect(makeMemRepo({ "README.md": "# hi" }, makeConfig()))).toBe(false);
    expect(await provider.detect(makeMemRepo({ "node_modules/x/package.json": "{}" }, autoCfg))).toBe(false);
  });

  test("ts affected provider returns no targets with exact confidence on docs-only changes without parsing broken TS files", async () => {
    const provider = createTsProvider();
    const docsOut = await provider.affected({
      changed: [{ path: "docs/guide.md", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(
        { "package.json": "{}", "docs/guide.md": "# hi", "src/broken.ts": "import(dyn);" },
        makeConfig(),
      ),
    });
    expect(docsOut.targets).toEqual([]);
    expect(docsOut.confidence).toBe("exact");
  });

  test("ts affected provider terminates cleanly on cyclic imports with tail graphs and forces full on ambient .d.ts files", async () => {
    const provider = createTsProvider();
    const cycFiles: Record<string, string> = {
      "package.json": "{}",
      "src/a.ts": 'import { b } from "./b.ts"; import "node:path"; export const a = () => b;',
      "src/b.ts": 'import { a } from "./a.ts"; import { e } from "./e.ts"; export const b = () => [a, e];',
      "src/c.ts": 'import { b } from "./b.ts"; export const c = () => b;',
      "src/e.ts": 'import { f } from "./f.ts"; export const e = () => f;',
      "src/f.ts": 'import { g } from "./g.ts"; export const f = () => g;',
      "src/g.ts": "export const g = 1;",
      "test/ab.test.ts": 'import { c } from "../src/c.ts"; void c;',
      "test/proc.test.ts": "export const proc = true;",
      "test/proc2.test.ts": "export const proc2 = true;",
      "assets/tpl.md": "# template",
    };
    const linkCfg = makeConfig({
      pathsTests: ["test/**/*.test.ts"],
      affected: {
        providers: ["ts"],
        links: [
          { from: "unused/**", to: ["test/ab.test.ts"] },
          { from: "assets/**/*.md", to: ["test/ab.test.ts", "not-a-test.txt", "test/missing.test.ts"] },
        ],
        globs: [
          { match: "test/proc*.test.ts", target: "proc", kind: "cli-process" },
          {
            match: "test/ab.test.ts",
            target: "ts:test/ab.test.ts",
            kind: "cli-process",
            runtimeAssets: ["assets/tpl.md"],
            nonImportInputs: ["assets/tpl.md"],
            test: ["pnpm", "exec", "vitest", "run", "test/ab.test.ts"],
          },
        ],
      },
    });
    const unbornRepo = makeMemRepo(cycFiles, linkCfg, { "src/stale.ts": "import(stale);" });
    const origReadBlob = unbornRepo.readBlob;
    unbornRepo.readBlob = async (rev: string, p: string) => {
      if (rev === "UNBORN") throw new Error("UNBORN base must not be read");
      return origReadBlob(rev, p);
    };
    const cycOut = await provider.affected({
      changed: [
        { path: "src/a.ts", status: "A" },
        { path: "assets/tpl.md", status: "D" },
      ],
      base: "UNBORN",
      head: "HEAD",
      repo: unbornRepo,
    });
    expect(cycOut.confidence).toBe("exact");
    expect(cycOut.targets.map((t: { id: string }) => t.id)).toEqual(["glob:proc", "ts:test/ab.test.ts"]);
    expect(cycOut.targets[0]?.commands.test).toEqual([
      "pnpm",
      "exec",
      "vitest",
      "run",
      "test/proc.test.ts",
      "test/proc2.test.ts",
    ]);
    expect(cycOut.targets[0]?.runtimeAssets).toBeUndefined();
    expect(cycOut.targets[0]?.nonImportInputs).toBeUndefined();
    expect(cycOut.targets[1]?.kind).toBe("cli-process");
    expect(cycOut.targets[1]?.files).toContain("src/g.ts");
    expect(cycOut.targets[1]?.files).toContain("assets/tpl.md");
    expect(cycOut.targets[1]?.runtimeAssets).toEqual(["assets/tpl.md"]);
    expect(cycOut.targets[1]?.nonImportInputs).toEqual(["assets/tpl.md"]);
    expect(cycOut.targets[1]?.reasons.some((r: string) => r.includes("(link: assets/**/*.md, deleted)"))).toBe(true);

    const ambFiles: Record<string, string> = {
      "package.json": "{}",
      "src/global.d.ts": "declare const FOO: string;\n",
      "test/a.test.ts": "export const a = 1;\n",
      "test/b.test.ts": "export const b = 2;\n",
    };
    const ambOut = await provider.affected({
      changed: [{ path: "src/global.d.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(ambFiles, makeConfig({ pathsTests: ["test/**/*.test.ts"] })),
    });
    expect(ambOut.confidence).toBe("heuristic");
    expect(ambOut.conservativeCoverage).toBe(false);
    expect(ambOut.forceFullReasons?.[0]).toContain("ambient declaration");
    expect(ambOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/a.test.ts", "ts:test/b.test.ts"]);
  });

  test("evaluateChangeModel falls back to heuristic reason when forceFullReasons are blank and falls back to full typecheck when any verified target lacks a command", async () => {
    const blankReasonProvider: AffectedProvider = {
      id: "blank",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [{ id: "blank:t", files: ["a.ts"], commands: { test: ["vitest", "a.ts"] }, reasons: ["r"] }],
          claimed: ["a.ts"],
          precision: "file",
          confidence: "heuristic",
          forceFullReasons: ["   "],
          typecheckGraph: { status: "unavailable", reason: "none" },
        };
      },
    };
    const blankDiff: DiffCollection = {
      base: "1".repeat(40),
      head: "2".repeat(40),
      branch: "ticket/t-14",
      baseBranchPush: false,
      staged: false,
      changedFiles: [{ path: "a.ts", status: "M" }],
      baseFiles: ["a.ts"],
      candidateFiles: ["a.ts"],
      evaluatedFiles: ["a.ts"],
      snapshotHash: `sha256-${"a".repeat(64)}`,
      readContent: async () => undefined,
      readBlob: async () => undefined,
    };
    const blankModel = await evaluateChangeModel({
      root: "/mem",
      config: makeConfig({ affected: { providers: [] } }),
      diff: blankDiff,
      providers: [blankReasonProvider],
    });
    expect(blankModel.forceFull?.reason).toContain("heuristic confidence without proved conservative coverage");

    const mixedCmdlessProvider: AffectedProvider = {
      id: "mixed-tc",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [
            { id: "mixed-tc:ok", files: ["a.ts"], commands: { typecheck: ["tsrs", "-p", "a"] }, reasons: ["r1"] },
            { id: "mixed-tc:bad", files: ["b.ts"], commands: {}, reasons: ["r2"] },
          ],
          claimed: ["a.ts", "b.ts"],
          precision: "project",
          confidence: "exact",
          typecheckGraph: { status: "verified", reason: "ok" },
        };
      },
    };
    const mixedModel = await evaluateChangeModel({
      root: "/mem",
      config: makeConfig({ affected: { providers: [] } }),
      diff: blankDiff,
      providers: [mixedCmdlessProvider],
    });
    expect(mixedModel.mode).toBe("full");
    expect(mixedModel.typecheckFallback?.reason).toContain("no executable test or verified typecheck command");
  });

  const tsExclCfg = makeConfig({
    pathsTests: ["test/**/*.test.ts"],
    affected: { providers: ["ts"], ignore: ["docs/**"] },
  });
  const tsRuleCfg = makeConfig({
    pathsTests: ["test/**/*.test.ts"],
    affected: {
      providers: ["ts"],
      globs: [
        {
          match: "test/skills.test.ts",
          target: "ts:test/skills.test.ts",
          runtimeAssets: ["skills/**/*.md"],
          test: ["pnpm", "exec", "vitest", "run", "test/skills.test.ts"],
        },
        {
          match: "test/boot.test.ts",
          target: "ts:test/boot.test.ts",
          kind: "bootstrap-process",
          sourceDependencies: ["src/boot/**"],
          nonImportInputs: ["schema/*.json"],
          test: ["pnpm", "exec", "vitest", "run", "test/boot.test.ts"],
        },
        {
          match: "test/no-match.test.ts",
          target: "empty-rule",
          kind: "cli-process",
        },
      ],
      links: [{ from: "assets/**", to: ["ts:test/skills.test.ts"] }],
    },
  });
  const tsRuleFiles: Record<string, string> = {
    "package.json": "{}",
    "skills/z.md": "z",
    "skills/a.md": "a",
    "schema/z.json": "{}",
    "schema/a.json": "{}",
    "assets/note.txt": "n",
    "src/boot/run.ts": "export const r = 1;",
    "test/skills.test.ts": "export const s = 1;",
    "test/boot.test.ts": "export const b = 1;",
    "test/other.test.ts": "export const o = 1;",
  };

  test("ts affected provider excludes node_modules, .git, .archgate, .superman, and docs while keeping tests and testSupport", async () => {
    const provider = createTsProvider();
    const exclFiles: Record<string, string> = {
      "package.json": "{}",
      "node_modules/pkg/evil.ts": "import(evil);",
      ".git/hooks/evil.ts": "import(evil);",
      ".archgate/adrs/r.ts": "import(evil);",
      ".superman/ci/b.ts": "import(evil);",
      "docs/example.ts": "import(evil);",
      "src/a.ts": "export const a = 1;",
      "test/support/h.ts": 'import { a } from "../../src/a.ts"; export const h = a;',
      "test/a.test.ts": 'import { h } from "./support/h.ts"; void h;',
      "test/z.test.ts": "export const z = 1;",
    };
    const exclOut = await provider.affected({
      changed: [{ path: "src/a.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(exclFiles, tsExclCfg),
    });
    expect(exclOut.confidence).toBe("exact");
    expect(exclOut.claimed).toEqual(["src/a.ts"]);
    expect(exclOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/a.test.ts"]);
    expect(exclOut.targets[0]?.files).toEqual(["src/a.ts", "test/a.test.ts", "test/support/h.ts"]);
    expect(exclOut.targets[0]?.reasons).toEqual(["src/a.ts → test/support/h.ts → test/a.test.ts"]);

    expect(
      (await provider.affected({ changed: [], base: "BASE", head: "HEAD", repo: makeMemRepo(exclFiles, tsExclCfg) }))
        .targets,
    ).toEqual([]);
    expect(await provider.detect(makeMemRepo({ "docs/a.ts": "export const a = 1;" }, tsExclCfg))).toBe(false);
    expect(await provider.detect(makeMemRepo({ "package.json": "{}" }, { ...makeConfig(), affected: undefined }))).toBe(
      true,
    );
    expect(
      await provider.detect(
        makeMemRepo({ "src/a.ts": "export const a = 1;" }, { ...makeConfig(), affected: undefined }),
      ),
    ).toBe(false);
  });

  test("ts affected provider handles runtimeAssets, nonImportInputs, bootstrap-process rules, direct process edits, and ts: links", async () => {
    const provider = createTsProvider();
    const ruleOut = await provider.affected({
      changed: [
        { path: "skills/z.md", status: "D" },
        { path: "schema/a.json", status: "M" },
        { path: "src/boot/run.ts", status: "M" },
        { path: "assets/note.txt", status: "M" },
        { path: "test/boot.test.ts", status: "M" },
      ],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(tsRuleFiles, tsRuleCfg),
    });
    expect(ruleOut.confidence).toBe("exact");
    expect(ruleOut.claimed).toEqual([
      "assets/note.txt",
      "schema/a.json",
      "skills/z.md",
      "src/boot/run.ts",
      "test/boot.test.ts",
    ]);
    expect(ruleOut.targets.map((t: { id: string }) => t.id)).toEqual([
      "ts:test/boot.test.ts",
      "ts:test/skills.test.ts",
    ]);
    expect(ruleOut.targets[1]?.runtimeAssets).toEqual(["skills/a.md", "skills/z.md"]);
    expect(ruleOut.targets[1]?.nonImportInputs).toEqual(["assets/note.txt"]);
    expect(ruleOut.targets[0]?.nonImportInputs).toEqual(["schema/a.json", "schema/z.json"]);
    expect(ruleOut.targets[0]?.reasons).toEqual([
      "schema/a.json → ts:test/boot.test.ts (non-import-input)",
      "src/boot/run.ts → ts:test/boot.test.ts (bootstrap-process: source-dependency)",
      "test/boot.test.ts",
      "test/boot.test.ts → ts:test/boot.test.ts (bootstrap-process)",
    ]);
  });

  test("ts affected provider keeps deleted source imports exact via base graph and claims deleted test files without emitting dead test commands", async () => {
    const provider = createTsProvider();
    const delBase: Record<string, string> = {
      "package.json": "{}",
      "src/a.ts": "export const a = 1;",
      "src/b.ts": 'import { a } from "./a.ts"; export const b = a;',
      "test/b.test.ts": 'import { b } from "../src/b.ts"; void b;',
      "test/c.test.ts": "export const c = 1;",
    };
    const delCand: Record<string, string> = {
      "package.json": "{}",
      "src/b.ts": 'import { a } from "./a.ts"; export const b = a;',
      "test/b.test.ts": 'import { b } from "../src/b.ts"; void b;',
      "test/c.test.ts": "export const c = 1;",
    };
    const delOut = await provider.affected({
      changed: [{ path: "src/a.ts", status: "D" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(delCand, tsExclCfg, delBase),
    });
    expect(delOut.confidence).toBe("exact");
    expect(delOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/b.test.ts"]);
    expect(delOut.targets[0]?.reasons).toEqual(["src/a.ts → src/b.ts → test/b.test.ts (deleted)"]);

    const delTestOut = await provider.affected({
      changed: [{ path: "test/c.test.ts", status: "D" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo({ "package.json": "{}" }, tsExclCfg, delBase),
    });
    expect(delTestOut.claimed).toEqual(["test/c.test.ts"]);
    expect(delTestOut.targets).toEqual([]);
  });

  test("ts affected provider fails closed on dynamic import, dynamic require, syntax error, unresolved import, and unsupported specifiers", async () => {
    const provider = createTsProvider();
    const issueCases: [string, string, string][] = [
      ["src/dyn.ts", "export const f = (n: string) => import(n);", "non-literal dynamic import"],
      ["src/req.ts", "export const f = (n: string) => require(n);", "non-literal dynamic require"],
      ["src/syn.ts", "/* unterminated", "syntax error"],
      ["src/unres.ts", 'import "./nope.ts";', "unresolved relative specifier"],
      ["src/rem.ts", 'import "jsr:@std/path";', "unsupported runtime specifier"],
    ];
    for (const [file, code, expectedMsg] of issueCases) {
      const out = await provider.affected({
        changed: [{ path: file, status: "M" }],
        base: "BASE",
        head: "HEAD",
        repo: makeMemRepo(
          {
            "package.json": "{}",
            [file]: code,
            "test/z.test.ts": "export const z = 1;",
            "test/a.test.ts": "export const a = 1;",
            "test/boot.test.ts": "export const b = 1;",
          },
          tsRuleCfg,
        ),
      });
      expect(out.confidence).toBe("heuristic");
      expect(out.conservativeCoverage).toBe(false);
      expect(out.forceFullReasons?.some((r: string) => r.includes(expectedMsg))).toBe(true);
      expect(out.claimed).toEqual([file]);
      expect(out.targets.map((t: { id: string }) => t.id)).toEqual([
        "ts:test/a.test.ts",
        "ts:test/boot.test.ts",
        "ts:test/z.test.ts",
      ]);
      expect(out.targets[1]?.reasons.some((r: string) => r.includes(expectedMsg))).toBe(true);
    }
  });

  test("ts affected provider keeps an imported modular .d.ts exact and fails closed on a deleted ambient .d.ts", async () => {
    const provider = createTsProvider();
    const modDeclOut = await provider.affected({
      changed: [{ path: "src/types.d.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(
        {
          "package.json": "{}",
          "src/types.d.ts": "export type Id = string;\n",
          "test/a.test.ts": 'import type { Id } from "../src/types.d.ts"; const x: Id = "1"; void x;',
          "test/b.test.ts": "export const b = 1;",
        },
        tsExclCfg,
      ),
    });
    expect(modDeclOut.confidence).toBe("exact");
    expect(modDeclOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/a.test.ts"]);

    const delAmbOut = await provider.affected({
      changed: [{ path: "src/amb.d.ts", status: "D" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo({ "package.json": "{}", "test/a.test.ts": "export const a = 1;" }, tsExclCfg, {
        "package.json": "{}",
        "src/amb.d.ts": "declare const A: number;\n",
        "test/a.test.ts": "export const a = 1;",
      }),
    });
    expect(delAmbOut.confidence).toBe("heuristic");
    expect(delAmbOut.forceFullReasons?.[0]).toContain("ambient declaration");
  });

  test("ts affected provider claims and targets verified compiler projects when gates.test is empty", async () => {
    const provider = createTsProvider();
    const emptyTestGateOut = await provider.affected({
      changed: [{ path: "packages/a/a.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(
        {
          "package.json": "{}",
          "tsconfig.json": JSON.stringify({
            files: [],
            references: [{ path: "./packages/a" }, { path: "./packages/b" }],
          }),
          "packages/a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
          "packages/a/a.ts": "export const a = 1;",
          "packages/b/tsconfig.json": JSON.stringify({
            compilerOptions: { composite: true },
            references: [{ path: "../a" }],
          }),
          "packages/b/b.ts": "export const b = 1;",
        },
        makeConfig({ gates: { test: [] } }),
      ),
    });
    expect(emptyTestGateOut.typecheckGraph.status).toBe("verified");
    expect(emptyTestGateOut.claimed).toEqual(["packages/a/a.ts"]);
    expect(emptyTestGateOut.targets.map((t: { id: string }) => t.id)).toEqual([
      "ts:project:packages/a",
      "ts:project:packages/b",
    ]);
  });

  test("ts affected provider without config.affected ignores docs except tests and testSupport there, narrows to importing tests, and fails closed on a dynamic import", async () => {
    const provider = createTsProvider();
    const baseNoAff = makeConfig({ pathsTests: ["test/**/*.test.ts"] });
    const noAffCfg: SupermanConfig = {
      ...baseNoAff,
      paths: {
        ...baseNoAff.paths,
        tests: ["docs/t.test.ts", "test/**/*.test.ts"],
        testSupport: ["docs/support.ts"],
      },
      affected: undefined,
    };
    const noAffFiles: Record<string, string> = {
      "package.json": "{}",
      "src/a.ts": "export const a = 1;",
      "docs/support.ts": 'import { a } from "../src/a.ts"; export const s = a;',
      "docs/t.test.ts": 'import { s } from "./support.ts"; void s;',
      "docs/ignored.ts": "import(dyn);",
    };
    const noAffOut = await provider.affected({
      changed: [{ path: "src/a.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(noAffFiles, noAffCfg),
    });
    expect(noAffOut.confidence).toBe("exact");
    expect(noAffOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:docs/t.test.ts"]);
    expect(
      (
        await provider.affected({
          changed: [{ path: "docs/ignored.ts", status: "M" }],
          base: "BASE",
          head: "HEAD",
          repo: makeMemRepo(noAffFiles, noAffCfg),
        })
      ).targets,
    ).toEqual([]);
    const noAffFail = await provider.affected({
      changed: [{ path: "src/a.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo({ ...noAffFiles, "src/a.ts": "import(dyn);" }, noAffCfg),
    });
    expect(noAffFail.confidence).toBe("heuristic");
  });

  test("ts affected provider reads an unchanged importer at HEAD, selects tests through a renamed file's old path and an edited import, and fails closed on an unreadable source file", async () => {
    const provider = createTsProvider();
    const readHeadLog: string[] = [];
    const baseRev: Record<string, string> = {
      "package.json": "{}",
      "src/old.ts": "export const o = 1;",
      "src/new.ts": "export const n = 1;",
      "src/u.ts": 'import { o } from "./old.ts"; export const u = o;',
      "src/edit.ts": 'import { o } from "./old.ts"; export const e = o;',
      "test/old.test.ts": 'import { u } from "../src/u.ts"; void u;',
      "test/new.test.ts": 'import { e } from "../src/edit.ts"; void e;',
    };
    const headRev: Record<string, string> = {
      "package.json": "{}",
      "src/moved.ts": "export const o = 1;",
      "src/new.ts": "export const n = 1;",
      "src/u.ts": 'import { o } from "./old.ts"; export const u = o;',
      "src/edit.ts": 'import { n } from "./new.ts"; export const e = n;',
      "test/old.test.ts": 'import { u } from "../src/u.ts"; void u;',
      "test/new.test.ts": 'import { e } from "../src/edit.ts"; void e;',
    };
    const cacheRepo = makeMemRepo(headRev, tsExclCfg, baseRev);
    const cacheOrigRead = cacheRepo.readBlob;
    cacheRepo.readBlob = async (rev: string, p: string) => {
      if (rev === "HEAD") readHeadLog.push(p);
      return cacheOrigRead(rev, p);
    };
    const cacheOut = await provider.affected({
      changed: [
        { path: "src/moved.ts", oldPath: "src/old.ts", status: "R" },
        { path: "src/edit.ts", status: "M" },
        { path: "src/new.ts", status: "M" },
      ],
      base: "BASE",
      head: "HEAD",
      repo: cacheRepo,
    });
    expect(cacheOut.confidence).toBe("exact");
    expect(readHeadLog).toContain("src/u.ts");
    expect(cacheOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/new.test.ts", "ts:test/old.test.ts"]);
    const ghostRepo = makeMemRepo(headRev, tsExclCfg, baseRev);
    const ghostOrigRead = ghostRepo.readBlob;
    ghostRepo.candidateFiles = [...ghostRepo.candidateFiles, "src/ghost.ts"];
    ghostRepo.readBlob = async (rev: string, p: string) => (p === "src/ghost.ts" ? undefined : ghostOrigRead(rev, p));
    const ghostOut = await provider.affected({
      changed: [{ path: "src/edit.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: ghostRepo,
    });
    expect(ghostOut.confidence).toBe("heuristic");
    expect(ghostOut.forceFullReasons?.some((r: string) => r.includes("unreadable source file: src/ghost.ts"))).toBe(
      true,
    );
  });

  test("ts affected provider emits no target for an empty gates.test or for changes outside src/, and on a failure sorts the issues and claims only TS files that are not ignored", async () => {
    const provider = createTsProvider();
    const emptyGateCfg = makeConfig({
      gates: { test: [] },
      pathsTests: ["test/**/*.test.ts"],
      affected: {
        providers: ["ts"],
        globs: [
          { match: "test/cli.test.ts", target: "cli", kind: "cli-process" },
          { match: "test/ord.test.ts", target: "ord", kind: "ordinary" },
        ],
        links: [{ from: "assets/**", to: ["test/cli.test.ts"] }],
      },
    });
    const emptyGateFiles: Record<string, string> = {
      "package.json": "{}",
      "src/a.ts": "export const a = 1;",
      "lib/other.ts": "export const l = 1;",
      "test/cli.test.ts": 'import { a } from "../src/a.ts"; void a;',
      "test/support/h.ts": "export const h = 1;",
      "assets/x.txt": "x",
    };
    const emptyGateOut = await provider.affected({
      changed: [
        { path: "src/a.ts", status: "M" },
        { path: "assets/x.txt", status: "M" },
      ],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(emptyGateFiles, emptyGateCfg),
    });
    expect(emptyGateOut.targets).toEqual([]);
    const nonSrcCliCfg = makeConfig({
      pathsTests: ["test/**/*.test.ts"],
      affected: {
        providers: ["ts"],
        globs: [
          { match: "test/cli.test.ts", target: "cli", kind: "cli-process" },
          { match: "test/ord.test.ts", target: "ord", kind: "ordinary" },
        ],
      },
    });
    const nonSrcOut = await provider.affected({
      changed: [
        { path: "lib/other.ts", status: "M" },
        { path: "test/support/h.ts", status: "M" },
      ],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(emptyGateFiles, nonSrcCliCfg),
    });
    expect(nonSrcOut.targets).toEqual([]);
    expect(nonSrcOut.claimed).toEqual([]);
    const multiIssueOut = await provider.affected({
      changed: [
        { path: "src/z.ts", status: "M" },
        { path: "src/a.ts", status: "M" },
        { path: "docs/note.md", status: "M" },
        { path: "docs/ex.ts", status: "M" },
      ],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(
        {
          "package.json": "{}",
          "src/z.ts": "import(z);",
          "src/a.ts": "import(a);",
          "docs/note.md": "hi",
          "docs/ex.ts": "import(ex);",
          "test/z.test.ts": "export const z = 1;",
          "test/a.test.ts": "export const a = 1;",
          "test/cli.test.ts": "export const c = 1;",
        },
        nonSrcCliCfg,
      ),
    });
    expect(multiIssueOut.confidence).toBe("heuristic");
    expect(multiIssueOut.claimed).toEqual(["src/a.ts", "src/z.ts"]);
    expect(multiIssueOut.forceFullReasons?.[0]).toContain("src/a.ts");
    expect(multiIssueOut.forceFullReasons?.[1]).toContain("src/z.ts");
    expect(multiIssueOut.targets.map((t: { id: string }) => t.id)).toEqual([
      "glob:cli",
      "ts:test/a.test.ts",
      "ts:test/cli.test.ts",
      "ts:test/z.test.ts",
    ]);
    expect(multiIssueOut.targets[0]?.reasons.length).toBe(4);
    expect(
      multiIssueOut.targets[0]?.reasons.some((r: string) => r.includes("non-literal dynamic import in src/a.ts")),
    ).toBe(true);
    expect(multiIssueOut.targets[1]?.reasons.length).toBe(2);
  });

  test("ts affected provider detect distinguishes mixed manifest/excluded sets, ignores unreferenced modular .d.ts, and responds to direct link/glob asset edits", async () => {
    const provider = createTsProvider();
    expect(
      await provider.detect(
        makeMemRepo({ "README.md": "hi", "package.json": "{}" }, makeConfig({ affected: { providers: "auto" } })),
      ),
    ).toBe(true);
    expect(
      await provider.detect(makeMemRepo({ "README.md": "hi", "src/a.ts": "export const a = 1;" }, makeConfig())),
    ).toBe(true);
    const unrefModDecl = await provider.affected({
      changed: [{ path: "src/m.d.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo({ "package.json": "{}", "src/m.d.ts": "export type M = 1;", "test/a.test.ts": "" }, tsExclCfg),
    });
    expect(unrefModDecl.confidence).toBe("exact");
    const linkOnlyOut = await provider.affected({
      changed: [{ path: "assets/note.txt", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(tsRuleFiles, tsRuleCfg),
    });
    expect(linkOnlyOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/skills.test.ts"]);
    const globOnlyOut = await provider.affected({
      changed: [{ path: "skills/a.md", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(tsRuleFiles, tsRuleCfg),
    });
    expect(globOnlyOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/skills.test.ts"]);
  });

  test("ts affected provider sorts reversed base/candidate files, runs custom rule.test argv, excludes src/ tests from cli-process, handles broken aliases, minimal cycles, unborn/referenced ambient .d.ts, and non-relevant changes", async () => {
    const provider = createTsProvider();
    const customRuleCfg = makeConfig({
      pathsTests: ["src/**/*.test.ts", "test/**/*.test.ts"],
      affected: {
        providers: ["ts"],
        globs: [
          {
            match: "test/custom*.test.ts",
            target: "ts:test/custom-a.test.ts",
            kind: "cli-process",
            runtimeAssets: ["skills/*.md"],
            nonImportInputs: ["schema/*.json"],
            test: ["pnpm", "exec", "vitest", "run", "--custom-flag", "test/custom-a.test.ts"],
          },
          { match: "test/unsorted*.test.ts", target: "unsorted", kind: "cli-process" },
          { match: "test/ord.test.ts", target: "ord", kind: "ordinary" },
          { match: "test/boot-nosrc.test.ts", target: "boot-nosrc", kind: "bootstrap-process" },
          {
            match: "test/cli-scoped.test.ts",
            target: "cli-scoped",
            kind: "cli-process",
            sourceDependencies: ["src/scoped/**"],
          },
        ],
        links: [{ from: "assets/**", to: ["ts:test/link-only.test.ts"] }],
      },
    });
    customRuleCfg.paths.testSupport = ["src/support/**"];
    const customFiles: Record<string, string> = {
      "package.json": "{}",
      "skills/z.md": "z",
      "skills/a.md": "a",
      "schema/z.json": "{}",
      "schema/a.json": "{}",
      "assets/only.txt": "x",
      "src/x.ts": "export const x = 1;",
      "src/in-src.test.ts": "export const t = 1;",
      "src/support/h.ts": "export const h = 1;",
      "test/custom-a.test.ts": 'import { x } from "../src/x.ts"; void x;',
      "test/custom-b.test.ts": "export const cb = 1;",
      "test/unsorted-z.test.ts": "export const uz = 1;",
      "test/unsorted-a.test.ts": "export const ua = 1;",
      "test/ord.test.ts": "export const o = 1;",
      "test/boot-nosrc.test.ts": "export const bn = 1;",
      "test/cli-scoped.test.ts": "export const cs = 1;",
      "test/link-only.test.ts": "export const lo = 1;",
    };
    const customRepo = makeMemRepo(customFiles, customRuleCfg);
    customRepo.baseFiles = [...customRepo.baseFiles].reverse();
    customRepo.candidateFiles = [...customRepo.candidateFiles].reverse();
    const customOut = await provider.affected({
      changed: [
        { path: "src/x.ts", status: "M" },
        { path: "assets/only.txt", status: "M" },
        { path: "test/ord.test.ts", status: "M" },
      ],
      base: "BASE",
      head: "HEAD",
      repo: customRepo,
    });
    expect(customOut.confidence).toBe("exact");
    expect(customOut.targets.map((t: { id: string }) => t.id)).toEqual([
      "glob:boot-nosrc",
      "glob:unsorted",
      "ts:test/custom-a.test.ts",
      "ts:test/link-only.test.ts",
      "ts:test/ord.test.ts",
    ]);
    const customTarget = customOut.targets.find((t: { id: string }) => t.id === "ts:test/custom-a.test.ts");
    expect(customTarget?.files).toContain("test/custom-b.test.ts");
    expect(customTarget?.runtimeAssets).toEqual(["skills/a.md", "skills/z.md"]);
    expect(customTarget?.nonImportInputs).toEqual(["schema/a.json", "schema/z.json"]);
    const unsortedTarget = customOut.targets.find((t: { id: string }) => t.id === "glob:unsorted");
    expect(unsortedTarget?.commands.test).toEqual([
      "pnpm",
      "exec",
      "vitest",
      "run",
      "test/unsorted-a.test.ts",
      "test/unsorted-z.test.ts",
    ]);
    expect(unsortedTarget?.files).toContain("src/x.ts");
    const linkOnlyTarget = customOut.targets.find((t: { id: string }) => t.id === "ts:test/link-only.test.ts");
    expect(linkOnlyTarget?.files).toContain("assets/only.txt");
    const customAssetOut = await provider.affected({
      changed: [{ path: "skills/a.md", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: customRepo,
    });
    expect(customAssetOut.targets[0]?.commands.test).toEqual([
      "pnpm",
      "exec",
      "vitest",
      "run",
      "--custom-flag",
      "test/custom-a.test.ts",
    ]);
    const srcTestOut = await provider.affected({
      changed: [
        { path: "src/in-src.test.ts", status: "M" },
        { path: "src/support/h.ts", status: "M" },
      ],
      base: "BASE",
      head: "HEAD",
      repo: customRepo,
    });
    expect(srcTestOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:src/in-src.test.ts"]);

    const brokenAliasBase: Record<string, string> = {
      "package.json": "{}",
      "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@old/*": ["src/*"] } } }),
      "src/a.ts": "export const a = 1;",
      "src/b.ts": 'import { a } from "@old/a"; export const b = a;',
      "test/b.test.ts": 'import { b } from "../src/b.ts"; void b;',
    };
    const brokenAliasHead: Record<string, string> = {
      "package.json": "{}",
      "tsconfig.json": JSON.stringify({ compilerOptions: {} }),
      "src/a.ts": "export const a = 2;",
      "src/b.ts": 'import { a } from "@old/a"; export const b = a;',
      "test/b.test.ts": 'import { b } from "../src/b.ts"; void b;',
    };
    const brokenAliasOut = await provider.affected({
      changed: [
        { path: "tsconfig.json", status: "M" },
        { path: "src/a.ts", status: "M" },
      ],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(brokenAliasHead, tsExclCfg, brokenAliasBase),
    });
    expect(brokenAliasOut.confidence).toBe("heuristic");
    expect(brokenAliasOut.forceFullReasons?.some((r: string) => r.includes("@old/a"))).toBe(true);

    const newUnresOut = await provider.affected({
      changed: [{ path: "src/newfile.ts", status: "A" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo({ ...brokenAliasBase, "src/newfile.ts": 'import "./nope.ts";' }, tsExclCfg, brokenAliasBase),
    });
    expect(newUnresOut.confidence).toBe("heuristic");

    const minCycForward: Record<string, string> = {
      "package.json": "{}",
      "src/a.ts": 'import { b } from "./b.ts"; export const a = () => b;',
      "src/b.ts": 'import { a } from "./a.ts"; import { e } from "./e.ts"; export const b = () => [a, e];',
      "src/c.ts": 'import { b } from "./b.ts"; export const c = () => b;',
      "src/e.ts": 'import { f } from "./f.ts"; export const e = () => f;',
      "src/f.ts": 'import { g } from "./g.ts"; export const f = () => g;',
      "src/g.ts": "export const g = 1;",
      "test/ab.test.ts": 'import { c } from "../src/c.ts"; void c;',
    };
    const minCycFwdOut = await provider.affected({
      changed: [{ path: "src/a.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(minCycForward, tsExclCfg),
    });
    expect(minCycFwdOut.targets[0]?.files).toContain("src/g.ts");

    const minCycReverse: Record<string, string> = {
      "package.json": "{}",
      "src/start.ts": "export const s = 1;",
      "src/a.ts": 'import { s } from "./start.ts"; import { b } from "./b.ts"; export const a = () => [s, b];',
      "src/b.ts": 'import { a } from "./a.ts"; export const b = () => a;',
      "src/c.ts": 'import { b } from "./b.ts"; export const c = () => b;',
      "src/d.ts": 'import { c } from "./c.ts"; export const d = () => c;',
      "src/e.ts": 'import { d } from "./d.ts"; export const e = () => d;',
      "test/e.test.ts": 'import { e } from "../src/e.ts"; void e;',
    };
    const minCycRevOut = await provider.affected({
      changed: [{ path: "src/start.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(minCycReverse, tsExclCfg),
    });
    expect(minCycRevOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/e.test.ts"]);

    const emptyFailOut = await provider.affected({
      changed: [{ path: "src/dyn.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(
        { "package.json": "{}", "src/dyn.ts": "import(x);", "test/a.test.ts": "" },
        makeConfig({ gates: { test: [] }, pathsTests: ["test/**/*.test.ts"] }),
      ),
    });
    expect(emptyFailOut.confidence).toBe("heuristic");
    expect(emptyFailOut.targets).toEqual([]);

    const sortFailCfg = makeConfig({
      pathsTests: ["test/**/*.test.ts"],
      affected: {
        providers: ["ts"],
        globs: [
          {
            match: "test/cli.test.ts",
            target: "z:cli-proc",
            kind: "cli-process",
            test: ["pnpm", "exec", "vitest", "run", "test/cli.test.ts"],
          },
          {
            match: "test/boot.test.ts",
            target: "z:boot-proc",
            kind: "bootstrap-process",
            test: ["pnpm", "exec", "vitest", "run", "test/boot.test.ts"],
          },
        ],
      },
    });
    const sortFailOut = await provider.affected({
      changed: [{ path: "src/z.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(
        {
          "package.json": "{}",
          "src/z.ts": "import(z);",
          "test/a.test.ts": "",
          "test/boot.test.ts": "",
          "test/cli.test.ts": "",
        },
        sortFailCfg,
        {
          "package.json": "{}",
          "src/a.ts": "import(a);",
          "test/a.test.ts": "",
          "test/boot.test.ts": "",
          "test/cli.test.ts": "",
        },
      ),
    });
    expect(sortFailOut.forceFullReasons?.[0]).toContain("src/a.ts");
    expect(sortFailOut.forceFullReasons?.[1]).toContain("src/z.ts");
    expect(sortFailOut.targets.map((t: { id: string }) => t.id)).toEqual([
      "ts:test/a.test.ts",
      "ts:test/boot.test.ts",
      "ts:test/cli.test.ts",
      "z:boot-proc",
      "z:cli-proc",
    ]);

    const unbornDelDecl = await provider.affected({
      changed: [{ path: "src/gone.d.ts", status: "D" }],
      base: "UNBORN",
      head: "HEAD",
      repo: makeMemRepo({ "package.json": "{}", "test/a.test.ts": "" }, tsExclCfg, {}),
    });
    expect(unbornDelDecl.confidence).toBe("heuristic");

    const candOnlyModDecl = await provider.affected({
      changed: [{ path: "src/newmod.d.ts", status: "A" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(
        { "package.json": "{}", "src/newmod.d.ts": "export type N = 1;", "test/a.test.ts": "" },
        tsExclCfg,
        { "package.json": "{}", "test/a.test.ts": "" },
      ),
    });
    expect(candOnlyModDecl.confidence).toBe("exact");

    const refNonModDecl = await provider.affected({
      changed: [{ path: "src/ref.d.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(
        {
          "package.json": "{}",
          "src/ref.d.ts": "declare const REF: number;\n",
          "test/a.test.ts": '/// <reference path="../src/ref.d.ts" />\nvoid 0;\n',
        },
        tsExclCfg,
      ),
    });
    expect(refNonModDecl.confidence).toBe("heuristic");
    expect(refNonModDecl.forceFullReasons?.some((r: string) => r.includes("ambient declaration src/ref.d.ts"))).toBe(
      true,
    );

    const nonIgnoredTxtOut = await provider.affected({
      changed: [{ path: "notes/readme.txt", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(
        { "package.json": "{}", "notes/readme.txt": "hi", "src/broken.ts": "import(dyn);" },
        makeConfig({
          affected: {
            providers: ["ts"],
            globs: [{ match: "test/x.test.ts", target: "x", kind: "ordinary" }],
          },
        }),
      ),
    });
    expect(nonIgnoredTxtOut.confidence).toBe("exact");
    expect(nonIgnoredTxtOut.targets).toEqual([]);
  });

  function createOidGitRepo() {
    const cwd = mkdtempSync(join(tmpdir(), "superman-gitdiff-oid-"));
    dirs.push(cwd);
    gitIn(cwd, "init", "-b", "main");
    mkdirSync(dirname(join(cwd, "src/a.ts")), { recursive: true });
    writeFileSync(join(cwd, "src/a.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(join(cwd, "src/b.ts"), "export const b = 1;\n", "utf8");
    gitIn(cwd, "add", "-A");
    gitIn(cwd, "commit", "-m", "base");
    const baseSha = gitIn(cwd, "rev-parse", "HEAD");
    gitIn(cwd, "checkout", "-b", "ticket/oid-01");
    writeFileSync(join(cwd, "src/a.ts"), "export const a = 2;\n", "utf8");
    gitIn(cwd, "add", "src/a.ts");
    gitIn(cwd, "commit", "-m", "head");
    const headSha = gitIn(cwd, "rev-parse", "HEAD");
    return { cwd, baseSha, headSha };
  }

  test("collectBranchDiff serves OID-matched worktree files without git show and reuses cached OID promises across subsequent disk mutations", async () => {
    const { cwd, baseSha, headSha } = createOidGitRepo();
    writeFileSync(join(cwd, "src/a.ts"), "export const a = 999;\n", "utf8");
    const recorded: string[] = [];
    const branchRes = await collectBranchDiff({
      root: cwd,
      baseSha,
      headSha,
      baseBranch: "main",
      target: { host: nodeHost(recorded), env: cleanAffectedEnv() },
    });
    expect(branchRes.ok).toBe(true);
    if (!branchRes.ok) return;

    expect(await branchRes.diff.readBlob(headSha, "src/b.ts")).toBe("export const b = 1;\n");
    writeFileSync(join(cwd, "src/b.ts"), "export const b = 999;\n", "utf8");
    expect(await branchRes.diff.readBlob(baseSha, "src/b.ts")).toBe("export const b = 1;\n");
    expect(recorded.filter((c: string) => c.startsWith("git show "))).toHaveLength(0);
    writeFileSync(join(cwd, "src/b.ts"), "export const b = 1;\n", "utf8");
    expect(await branchRes.diff.readBlob("HEAD", "src/b.ts")).toBe("export const b = 1;\n");
    expect(recorded.filter((c: string) => c.startsWith("git show "))).toHaveLength(1);
  });

  test("collectBranchDiff falls back to git show on dirty worktree OID mismatch, once per revision", async () => {
    const { cwd, baseSha, headSha } = createOidGitRepo();
    writeFileSync(join(cwd, "src/a.ts"), "export const a = 999;\n", "utf8");
    const recorded: string[] = [];
    const branchRes = await collectBranchDiff({
      root: cwd,
      baseSha,
      headSha,
      baseBranch: "main",
      target: { host: nodeHost(recorded), env: cleanAffectedEnv() },
    });
    expect(branchRes.ok).toBe(true);
    if (!branchRes.ok) return;

    expect(await branchRes.diff.readBlob(headSha, "src/a.ts")).toBe("export const a = 2;\n");
    expect(await branchRes.diff.readBlob(headSha, "src/a.ts")).toBe("export const a = 2;\n");
    expect(await branchRes.diff.readBlob(baseSha, "src/a.ts")).toBe("export const a = 1;\n");
    expect(recorded.filter((c: string) => c.startsWith("git show "))).toHaveLength(2);
  });

  test("collectBranchDiff serves an unchanged file of an evaluatedSha distinct from headSha without git show", async () => {
    const { cwd, baseSha, headSha } = createOidGitRepo();
    writeFileSync(join(cwd, "src/a.ts"), "export const a = 999;\n", "utf8");
    const evalRec: string[] = [];
    const evalRes = await collectBranchDiff({
      root: cwd,
      baseSha,
      headSha: baseSha,
      evaluatedSha: headSha,
      baseBranch: "main",
      target: { host: nodeHost(evalRec), env: cleanAffectedEnv() },
    });
    expect(evalRes.ok).toBe(true);
    if (evalRes.ok) {
      expect(await evalRes.diff.readContent("src/b.ts")).toBe("export const b = 1;\n");
      expect(evalRec.filter((c: string) => c.startsWith("git show "))).toHaveLength(0);
    }
  });

  test("collectStagedDiff reads STAGED blobs even after further working-tree edits and verifies 64-character SHA-256 OIDs", async () => {
    const { cwd } = createOidGitRepo();
    writeFileSync(join(cwd, "src/a.ts"), "export const a = 3;\n", "utf8");
    gitIn(cwd, "add", "src/a.ts");
    writeFileSync(join(cwd, "src/a.ts"), "export const a = 4;\n", "utf8");
    const stagedRec: string[] = [];
    const stagedRes = await collectStagedDiff(cwd, { host: nodeHost(stagedRec), env: cleanAffectedEnv() });
    expect(stagedRes.ok).toBe(true);
    if (!stagedRes.ok) return;
    expect(await stagedRes.diff.readBlob(stagedRes.diff.base, "src/b.ts")).toBe("export const b = 1;\n");
    expect(stagedRec.filter((c: string) => c.startsWith("git show "))).toHaveLength(0);
    expect(await stagedRes.diff.readBlob("STAGED", "src/a.ts")).toBe("export const a = 3;\n");
    expect(await stagedRes.diff.readBlob(stagedRes.diff.base, "src/a.ts")).toBe("export const a = 2;\n");

    const sha256Dir = mkdtempSync(join(tmpdir(), "superman-sha256-oid-"));
    dirs.push(sha256Dir);
    const body = "export const sha256 = true;\n";
    writeFileSync(join(sha256Dir, "x.ts"), body, "utf8");
    const buf = Buffer.from(body, "utf8");
    const oid256 = createHash("sha256")
      .update(`blob ${String(buf.byteLength)}\0`)
      .update(buf)
      .digest("hex");
    const fakeRev = "b".repeat(64);
    const host256 = responderHost(
      [
        [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: "ticket/x-01\n" }],
        [({ args }: { args: string[] }) => args[0] === "rev-parse", { stdout: `${fakeRev}\n` }],
        [({ args }: { args: string[] }) => args[0] === "diff", { stdout: "M\0x.ts\0" }],
        [({ args }: { args: string[] }) => args[0] === "ls-files", { stdout: `100644 ${oid256} 0\tx.ts\0` }],
        [({ args }: { args: string[] }) => args[0] === "ls-tree", { stdout: `100644 blob ${oid256}\tx.ts\0` }],
      ],
      sha256Dir,
    );
    const staged256 = await collectStagedDiff(sha256Dir, { host: host256.host, env: cleanAffectedEnv() });
    expect(staged256.ok).toBe(true);
    if (staged256.ok) {
      expect(await staged256.diff.readBlob("STAGED", "x.ts")).toBe(body);
    }
  });

  function createBootstrapDefaultFixture() {
    const cfg = makeConfig({
      pathsTests: ["test/**/*.test.ts", "src/**/*.test.ts", ".superman/deno-bootstrap/tests/**/*.test.ts"],
      affected: {
        providers: ["ts"],
        globs: [
          {
            match: "test/boot-default.test.ts",
            target: "boot-default",
            kind: "bootstrap-process",
            test: ["pnpm", "exec", "vitest", "run", "test/boot-default.test.ts"],
          },
          {
            match: "test/cli-default.test.ts",
            target: "cli-default",
            kind: "cli-process",
            test: ["pnpm", "exec", "vitest", "run", "test/cli-default.test.ts"],
          },
        ],
      },
    });
    cfg.paths.testSupport = ["src/support/**"];
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "boot-default-test", type: "module" }),
      "src/app.ts": "export const app = 1;\n",
      "src/in-src.test.ts": "export const t = 1;\n",
      "src/support/helper.ts": "export const h = 1;\n",
      ".superman/deno-bootstrap/raw-gates.ts": "export const g = 1;\n",
      ".superman/deno-bootstrap/tests/boot.test.ts": "export const bt = 1;\n",
      ".superman/ci/bootstrap.json": "{}\n",
      ".superman/hooks/pre-commit.sh": "#!/bin/sh\n",
      ".superman/vault/note.md": "# note\n",
      "scripts/unrelated.ts": "export const u = 1;\n",
      "test/boot-default.test.ts": "export const boot = 1;\n",
      "test/cli-default.test.ts": "export const cli = 1;\n",
    };
    const expectedBootFiles = [
      ".superman/ci/bootstrap.json",
      ".superman/hooks/pre-commit.sh",
      "src/app.ts",
      "test/boot-default.test.ts",
    ];
    return { repo: makeMemRepo(files, cfg), expectedBootFiles };
  }

  test("ts affected provider populates default three-prefix files when editing a bootstrap-process test directly", async () => {
    const provider = createTsProvider();
    const { repo, expectedBootFiles } = createBootstrapDefaultFixture();
    const directOut = await provider.affected({
      changed: [{ path: "test/boot-default.test.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo,
    });
    expect(directOut.confidence).toBe("exact");
    expect(directOut.targets.find((t: { id: string }) => t.id === "glob:boot-default")?.files).toEqual(
      expectedBootFiles,
    );
  });

  test("ts affected provider selects bootstrap-process targets when a file under src/, .superman/ci/, or .superman/hooks/ changes", async () => {
    const provider = createTsProvider();
    const { repo, expectedBootFiles } = createBootstrapDefaultFixture();
    for (const defaultPath of ["src/app.ts", ".superman/ci/bootstrap.json", ".superman/hooks/pre-commit.sh"]) {
      const out = await provider.affected({
        changed: [{ path: defaultPath, status: "M" }],
        base: "BASE",
        head: "HEAD",
        repo,
      });
      expect(out.confidence, defaultPath).toBe("exact");
      const bootTarget = out.targets.find((t: { id: string }) => t.id === "glob:boot-default");
      expect(bootTarget?.files, defaultPath).toEqual(expectedBootFiles);
      expect(bootTarget?.reasons, defaultPath).toEqual([
        `${defaultPath} → glob:boot-default (bootstrap-process: source change)`,
      ]);
    }
  });

  test("ts affected provider scopes default cli-process rules to src/ only and excludes .superman/deno-bootstrap/, tests, testSupport, vault, and scripts from bootstrap-process defaults", async () => {
    const provider = createTsProvider();
    const { repo } = createBootstrapDefaultFixture();
    for (const defaultPath of ["src/app.ts", ".superman/ci/bootstrap.json", ".superman/hooks/pre-commit.sh"]) {
      const out = await provider.affected({
        changed: [{ path: defaultPath, status: "M" }],
        base: "BASE",
        head: "HEAD",
        repo,
      });
      const cliTarget = out.targets.find((t: { id: string }) => t.id === "glob:cli-default");
      if (defaultPath.startsWith("src/")) {
        expect(cliTarget?.files, defaultPath).toEqual(["src/app.ts", "test/cli-default.test.ts"]);
      } else {
        expect(cliTarget, defaultPath).toBeUndefined();
      }
    }

    for (const nonDefaultPath of [
      "src/in-src.test.ts",
      "src/support/helper.ts",
      ".superman/deno-bootstrap/raw-gates.ts",
      ".superman/deno-bootstrap/tests/boot.test.ts",
      ".superman/vault/note.md",
      "scripts/unrelated.ts",
    ]) {
      const out = await provider.affected({
        changed: [{ path: nonDefaultPath, status: "M" }],
        base: "BASE",
        head: "HEAD",
        repo,
      });
      expect(
        out.targets.find((t: { id: string }) => t.id === "glob:boot-default"),
        nonDefaultPath,
      ).toBeUndefined();
    }
  });
});

describe("ts provider snapshot availability and typecheck ownership", () => {
  const FILES: Record<string, string> = {
    "package.json": "{}",
    "src/a.ts": "export const a = 1;\n",
    "test/a.test.ts": 'import { a } from "../src/a.ts"; void a;\n',
  };

  function repoFor(
    config: SupermanConfig,
    files: Record<string, string>,
    read: (revision: string, path: string) => string | undefined,
  ): RepoContext {
    const paths = Object.keys(files).sort();
    return {
      root: "/mem",
      config,
      baseFiles: paths,
      candidateFiles: paths,
      readBlob: async (revision, path) => read(revision, path),
    };
  }

  test("a base revision that cannot be read at all is absent, so a change still narrows to its importer's test", async () => {
    const out = await createTsProvider().affected({
      changed: [{ path: "src/a.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: repoFor(makeConfig(), FILES, (revision, path) => (revision === "HEAD" ? FILES[path] : undefined)),
    });
    expect(out.confidence).toBe("exact");
    expect(out.forceFullReasons).toBeUndefined();
    expect(out.targets.map((target: { id: string }) => target.id)).toEqual(["ts:test/a.test.ts"]);
  });

  test("an unprovable base revision is not absent when a deleted TS input needs it", async () => {
    const files: Record<string, string> = { ...FILES, "src/orphan.ts": "export const orphan = 1;\n" };
    const out = await createTsProvider().affected({
      changed: [{ path: "src/orphan.ts", status: "D" }],
      base: "BASE",
      head: "HEAD",
      repo: repoFor(makeConfig(), files, (revision, path) => (revision === "HEAD" ? files[path] : undefined)),
    });
    expect(out.confidence).toBe("heuristic");
    expect(out.forceFullReasons).toEqual(
      expect.arrayContaining([expect.stringContaining("unreadable source file: src/orphan.ts")]),
    );
  });

  test("a partially readable base revision is unprovable rather than absent", async () => {
    const files: Record<string, string> = { ...FILES, "src/b.ts": "export const b = 1;\n" };
    const out = await createTsProvider().affected({
      changed: [{ path: "src/a.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: repoFor(makeConfig(), files, (revision, path) =>
        revision === "HEAD" ? files[path] : path === "src/b.ts" ? undefined : files[path],
      ),
    });
    expect(out.confidence).toBe("heuristic");
    expect(out.forceFullReasons).toEqual(
      expect.arrayContaining([expect.stringContaining("unreadable source file: src/b.ts")]),
    );
  });

  test("an unreadable candidate source file is reported and forces full selection", async () => {
    const files: Record<string, string> = { ...FILES, "src/broken.ts": "export const broken = 1;\n" };
    const out = await createTsProvider().affected({
      changed: [{ path: "src/a.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: repoFor(makeConfig(), files, (revision, path) =>
        path === "src/broken.ts" ? undefined : revision === "HEAD" || revision === "BASE" ? files[path] : undefined,
      ),
    });
    expect(out.confidence).toBe("heuristic");
    expect(out.forceFullReasons).toEqual(
      expect.arrayContaining([expect.stringContaining("unreadable source file: src/broken.ts")]),
    );
  });

  test("a declared verified-project typecheck leaves the ts provider without typecheck scope", async () => {
    const config = makeConfig({
      affected: {
        typecheck: {
          mode: "verified-projects",
          projects: [
            {
              id: "a",
              root: "src",
              match: ["src/**"],
              command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "tsconfig.json"],
            },
          ],
        },
      },
    });
    const out = await createTsProvider().affected({
      changed: [{ path: "src/a.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: repoFor(config, FILES, (revision, path) => (revision === "HEAD" ? FILES[path] : undefined)),
    });
    expect(out.typecheckGraph).toEqual({ status: "not-applicable", reason: "" });
  });

  test("a force-full selection promotes declared process targets without promoting ordinary glob rules", async () => {
    const config = makeConfig({
      affected: {
        globs: [
          { match: "test/order.test.ts", target: "order-tests", test: ["pnpm", "exec", "vitest", "run"] },
          {
            match: "test/cli.test.ts",
            target: "cli.process",
            kind: "cli-process",
            test: ["pnpm", "exec", "vitest", "run", "test/cli.test.ts"],
          },
          {
            match: "test/boot.test.ts",
            target: "boot.process",
            kind: "bootstrap-process",
            test: ["pnpm", "exec", "vitest", "run", ".superman/deno-bootstrap/tests/boot.test.ts"],
          },
        ],
      },
    });
    const files: Record<string, string> = {
      ...FILES,
      "src/x.ts": 'import { join } from "left-pad";\nexport const x = join;\n',
      "test/cli.test.ts": "// spawns the CLI without a static src import\nexport const ok = true;\n",
      ".superman/deno-bootstrap/tests/boot.test.ts": "export const boot = true;\n",
      "test/order.test.ts": "export const ordered = true;\n",
    };
    const out = await createTsProvider().affected({
      changed: [{ path: "src/x.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: repoFor(config, files, (revision, path) => (revision === "HEAD" ? files[path] : undefined)),
    });
    const ids = out.targets.map((target: { id: string }) => target.id);
    expect(ids).not.toContain("glob:order-tests");
    for (const id of ["glob:cli.process", "glob:boot.process"]) {
      const processTarget = out.targets.find((target: { id: string }) => target.id === id);
      expect(processTarget?.reasons, id).toEqual(expect.arrayContaining([expect.stringContaining("left-pad")]));
    }
  });

  test("a self-referencing tsconfig is reported as a cycle instead of dereferencing forever", async () => {
    const files: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        references: [{ path: "./tsconfig.json" }],
      }),
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "a/x.ts": "export const a = 1;\n",
      "b/y.ts": "export const b = 1;\n",
    };
    const all = Object.keys(files).sort();
    const env = await buildResolutionEnv(all, async (path: string) => files[path]);
    const res = evaluateTsCompilerProjects({
      env,
      allFiles: all,
      forwardEdges: new Map(),
      touches: [{ path: "a/x.ts", tag: "changed" }],
      config: makeConfig(),
    });
    expect(res.status).toBe("unavailable");
    expect(res.reason).toContain("cyclic");
  });

  test("reverse dependents are walked in a stable order, so a shared dependent keeps the first chain", async () => {
    const composite = JSON.stringify({ compilerOptions: { composite: true }, include: ["src/**/*.ts"] });
    const files: Record<string, string> = {
      "tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "./x" }, { path: "./z" }, { path: "./m" }],
      }),
      "x/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        include: ["src/**/*.ts"],
        references: [{ path: "../a" }],
      }),
      "z/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        include: ["src/**/*.ts"],
        references: [{ path: "../core" }],
      }),
      "a/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        include: ["src/**/*.ts"],
        references: [{ path: "../core" }],
      }),
      "m/tsconfig.json": JSON.stringify({
        compilerOptions: { composite: true },
        include: ["src/**/*.ts"],
        references: [{ path: "../a" }, { path: "../z" }],
      }),
      "core/tsconfig.json": composite,
      "core/src/c.ts": "export const c = 1;\n",
      "x/src/x.ts": "export const x = 1;\n",
      "z/src/z.ts": "export const z = 1;\n",
      "a/src/a.ts": "export const a = 1;\n",
      "m/src/m.ts": "export const m = 1;\n",
    };
    const all = Object.keys(files).sort();
    const env = await buildResolutionEnv(all, async (path: string) => files[path]);
    const res = evaluateTsCompilerProjects({
      env,
      allFiles: all,
      forwardEdges: new Map(),
      touches: [{ path: "core/src/c.ts", tag: "changed" }],
      config: makeConfig(),
    });
    expect(res.status).toBe("verified");
    const shared = res.targets.find((target: { id: string }) => target.id === "ts:project:m");
    expect(shared?.reasons).toEqual([
      "core/src/c.ts → core/tsconfig.json → a/tsconfig.json → m/tsconfig.json (project-reference)",
    ]);
  });

  test("a reference to a JSON file that is not a compiler config is refused as not loaded", async () => {
    const files: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./shared.json" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "shared.json": JSON.stringify({ compilerOptions: { composite: true } }),
    };
    const all = Object.keys(files).sort();
    const env = await buildResolutionEnv(all, async (path: string) => files[path]);
    const res = evaluateTsCompilerProjects({
      env,
      allFiles: all,
      forwardEdges: new Map(),
      touches: [{ path: "a/x.ts", tag: "changed" }],
      config: makeConfig(),
    });
    expect(res.status).toBe("unavailable");
    expect(res.reason).toContain("is not loaded in tsconfig set");
  });

  test("a typecheck configured as one argv per project cannot be narrowed for a single project", async () => {
    const files: Record<string, string> = {
      "tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "./a" }, { path: "./b" }],
      }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      "a/x.ts": "export const a = 1;\n",
      "b/y.ts": "export const b = 1;\n",
    };
    const config = makeConfig({
      gates: {
        typecheck: [
          ["pnpm", "exec", "tsrs", "--noEmit"],
          ["pnpm", "exec", "tsrs", "--noEmit", "-p", "b/tsconfig.json"],
        ],
      },
    });
    const all = Object.keys(files).sort();
    const env = await buildResolutionEnv(all, async (path: string) => files[path]);
    const res = evaluateTsCompilerProjects({
      env,
      allFiles: all,
      forwardEdges: new Map(),
      touches: [{ path: "a/x.ts", tag: "changed" }],
      config,
    });
    expect(res.status).toBe("unavailable");
    expect(res.reason).toContain("missing or incompatible explicit tsrs typecheck argv");
  });
});

describe("static string concatenation specifiers and Biome virtual plugin runtime resolution", () => {
  test("folds constant string-literal concatenation in dynamic import and require calls while failing closed on non-literals", () => {
    const valid = parseTsSource(
      [
        'const runtime = import("@biomejs/" + "runtime/plugin");',
        'const triple = import("./a" + "/b" + ".ts");',
        'const emptyHead = import("" + "./empty-head.ts");',
        'const withAttr = import("./data" + ".json", { with: { type: "json" } });',
        'const cjs = require("./mod" + ".cjs");',
        "void [runtime, triple, emptyHead, withAttr, cjs];",
      ].join("\n"),
    );
    expect(valid.issues).toEqual([]);
    expect(valid.specifiers).toEqual([
      { specifier: "@biomejs/runtime/plugin", kind: "import" },
      { specifier: "./a/b.ts", kind: "import" },
      { specifier: "./empty-head.ts", kind: "import" },
      { specifier: "./data.json", kind: "import" },
      { specifier: "./mod.cjs", kind: "require" },
    ]);

    for (const [source, expectedKind] of [
      ['import("./a" + dynamicPart)', "dynamic-import"],
      ['import("./a" + "/b" + dynamicPart)', "dynamic-import"],
      ['import("./a" + )', "dynamic-import"],
      ['import("./a" - ".ts")', "dynamic-import"],
      ['require("./a" + ".cjs", extra)', "dynamic-require"],
    ] as const) {
      const parsed = parseTsSource(source);
      expect(parsed.specifiers).toEqual([]);
      expect(parsed.issues).toHaveLength(1);
      expect(parsed.issues[0]?.kind).toBe(expectedKind);
    }
  });

  test("resolves @biomejs/runtime/plugin as external only when @biomejs/biome is declared", async () => {
    const withBiomeFiles: Record<string, string> = {
      "package.json": JSON.stringify({
        name: "with-biome",
        private: true,
        devDependencies: { "@biomejs/biome": "2.6.11" },
      }),
      "src/biome/no-comments.ts": 'export const load = () => import("@biomejs/" + "runtime/plugin");\n',
    };
    const withBiomeEnv = await buildResolutionEnv(
      Object.keys(withBiomeFiles).sort(),
      async (path: string) => withBiomeFiles[path],
    );
    expect(resolveTsSpecifier("src/biome/no-comments.ts", "@biomejs/runtime/plugin", "import", withBiomeEnv)).toEqual({
      status: "external",
    });
    expect(
      resolveTsSpecifier("src/biome/no-comments.ts", "@biomejs/runtime/other", "import", withBiomeEnv).status,
    ).toBe("unresolved");

    const withoutBiomeFiles: Record<string, string> = {
      "package.json": JSON.stringify({ name: "without-biome", private: true }),
      "src/biome/no-comments.ts": 'export const load = () => import("@biomejs/" + "runtime/plugin");\n',
    };
    const withoutBiomeEnv = await buildResolutionEnv(
      Object.keys(withoutBiomeFiles).sort(),
      async (path: string) => withoutBiomeFiles[path],
    );
    expect(
      resolveTsSpecifier("src/biome/no-comments.ts", "@biomejs/runtime/plugin", "import", withoutBiomeEnv).status,
    ).toBe("unresolved");
  });
});
