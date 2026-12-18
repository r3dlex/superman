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

  test("detects non-literal dynamic import/require, dynamic templates, require.resolve(expr), and unterminated lexical errors", () => {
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
    // Unterminated regex falls back cleanly without hanging
    expect(parseTsSource("const x = /unterminated\nconst y = 1;").issues).toEqual([]);
    // Export without `from` after `*` or `{`
    expect(parseTsSource("export * ; export { a };").specifiers).toEqual([]);
  });

  test("kills exact lexical and parser boundary mutants in tsParser", () => {
    // Regex at very start of file (!prev -> true) + regex with flags followed by import + arrow => regex
    expect(parseTsSource('/import "fake"/gi; const fn = () => /import "fake2"/; import "./after-re.ts";')).toEqual({
      specifiers: [{ specifier: "./after-re.ts", kind: "import" }],
      issues: [],
      hasModuleSyntax: true,
      hasAmbientAugmentation: false,
    });
    // Non-id ("return") and non-kw identifier (foo) precede division (/), NOT regex literal
    expect(parseTsSource('const a = "return" / import("./div1.ts"); const b = foo / import("./div2.ts");')).toEqual({
      specifiers: [
        { specifier: "./div1.ts", kind: "import" },
        { specifier: "./div2.ts", kind: "import" },
      ],
      issues: [],
      hasModuleSyntax: false,
      hasAmbientAugmentation: false,
    });
    // Exact identifier/digit boundaries: A, Z, a, z, _, $, 0, 9, decimal, and non-punct char @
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
    // Unterminated strings: \r, EOF, trailing escape; decoded escape in string & static template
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
    // Template edge cases: lone $ without {, nested {} inside ${}, import({ a: 1 }) inside ${}, and outer {} block
    const tplEdge = parseTsSource(
      'const t = `$plain ${ { k: 1 } } ${import({ a: 1 })} ${x} tail`; { import("./in-blk.ts"); }',
    );
    expect(tplEdge.specifiers).toEqual([{ specifier: "./in-blk.ts", kind: "import" }]);
    expect(tplEdge.issues).toEqual([{ kind: "dynamic-import", detail: "import({ a : 0 })" }]);
    // Regex edge cases: \r unterminated, EOF unterminated, escaped \/ inside regex, [/] char class, flags + semicolon
    expect(parseTsSource('const r1 = /cr\rimport "./after-cr.ts";').specifiers).toEqual([
      { specifier: "./after-cr.ts", kind: "import" },
    ]);
    expect(parseTsSource("const r2 = /eof").specifiers).toEqual([]);
    expect(parseTsSource('const r3 = /\\/[a/b]import "no"/gm; import "./after-esc-re.ts";').specifiers).toEqual([
      { specifier: "./after-esc-re.ts", kind: "import" },
    ]);
    // Division token '/' inside dynamic import snippet AND block comment `/*/` edge case AND EOF line comment
    expect(parseTsSource('import(a / b); /*/ import "./no.ts"; */ import "./ok.ts"; // import "./eof.ts"')).toEqual({
      specifiers: [{ specifier: "./ok.ts", kind: "import" }],
      issues: [{ kind: "dynamic-import", detail: "import(a / b)" }],
      hasModuleSyntax: true,
      hasAmbientAugmentation: false,
    });
    // Triple-slash edge cases: leading spaces, single quotes, non-triple-slash, plain /// comment
    const refs = parseTsSource(
      ["  /// <reference   path='./a.d.ts' />", '// <reference path="./not-triple.d.ts" />', "/// just a comment"].join(
        "\n",
      ),
    );
    expect(refs.specifiers).toEqual([{ specifier: "./a.d.ts", kind: "type" }]);
    // Dynamic snippet > 8 tokens truncation + require with 2nd arg comma (not allowed unlike import)
    const longDyn = parseTsSource('import(a + b + c + d + e + f); require("./x.cjs", opts);');
    expect(longDyn.issues).toEqual([
      { kind: "dynamic-import", detail: "import(a + b + c + d +)" },
      { kind: "dynamic-require", detail: 'require("./x.cjs" , opts)' },
    ]);
    // Import/export/require edge cases: import type = require, braced `from`, malformed `= require`, trailing EOF keywords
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
    // require.other, aliased require.resolve without (, and trailing EOF keywords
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
    // Space vs tab/newline separator, string-literal "import"(...), import.meta, export non-brace, import; followed by fake from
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
    // Kill remaining 9 tsParser survivors: multi-expr template snippet, EOF triple-slash ref, regex followed by division,
    // escaped single-quote, escaped whitespace in template, escaped ] in regex class, regex flag inside import(), export non-brace before `from`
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
  test("covers dirOf, joinRepo, package exports forms, #imports, workspaces object, tsconfig paths/baseUrl/extends, and Deno aliases", async () => {
    expect(dirOf("a.ts")).toBe("");
    expect(dirOf("src/a.ts")).toBe("src");
    expect(joinRepo("src", "../outside/../../escape")).toBeUndefined();
    expect(joinRepo("", "..")).toBeUndefined();
    expect(joinRepo("", "/abs")).toBeUndefined();
    expect(joinRepo("src", "./x.ts")).toBe("src/x.ts");

    const files: Record<string, string> = {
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

    const env = await buildResolutionEnv(Object.keys(files).sort(), async (p: string) => files[p]);
    expect(env.configIssues).toEqual([]);
    expect(env.denoIssues).toEqual([]);

    expect(resolveTsSpecifier("src/entry.ts", "node:fs", "import", env)).toEqual({ status: "external" });
    expect(resolveTsSpecifier("src/entry.ts", "fs/promises", "import", env)).toEqual({ status: "external" });
    expect(resolveTsSpecifier("src/entry.ts", "vitest", "import", env)).toEqual({ status: "external" });
    expect(resolveTsSpecifier("src/entry.ts", "https://example.com/x.ts", "import", env).status).toBe("unsupported");
    expect(resolveTsSpecifier("src/entry.ts", "npm:chalk", "import", env).status).toBe("unsupported");

    // Relative, extension rewrites, extensionless, and directory index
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

    // Package #imports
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

    // Deno local aliases
    expect(resolveTsSpecifier("src/entry.ts", "@local", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/exact.ts"],
    });
    expect(resolveTsSpecifier("src/entry.ts", "@dir/a.ts", "import", env)).toEqual({
      status: "resolved",
      paths: ["src/priv/a.ts"],
    });

    // tsconfig paths + longest prefix + baseUrl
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

    // Workspace exports forms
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

  test("kills exact tsResolve boundary, regex, workspace, tsconfig extends/baseUrl, exports wildcard, and Deno edge mutants", async () => {
    // isTsJsFile & isDeclFile boundary checks (anchors, .d.ts vs .d.xts, .ts.bak)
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
    expect(joinRepo("", ".")).toBeUndefined();
    expect(joinRepo("a", "..")).toBeUndefined();

    // Workspace pnpm-workspace.yaml + root package.json + diamond tsconfig extends + child baseUrl override + exports wildcard with suffix
    const files: Record<string, string> = {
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

    const read = async (p: string) => (p === "pkgs/unreadable/tsconfig.json" ? undefined : files[p]);
    const allFileList = [
      ...Object.keys(files),
      "pkgs/unreadable/tsconfig.json",
      "pkgs/unreadable/package.json",
      "pkgs/unreadable/deno.json",
    ].sort();
    const env = await buildResolutionEnv(allFileList, read);

    // Unreadable tsconfig/package.json/deno.json recorded, node_modules/.scratch/*.bak ignored, diamond extends succeeded without false cycle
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

    // Child baseUrl override shifts inherited pathsBaseDir from root to "src"
    expect(resolveTsSpecifier("src/e.ts", "@c/x", "import", env)).toEqual({ status: "resolved", paths: ["src/x.ts"] });
    // jsconfig fallback in sub/
    expect(resolveTsSpecifier("sub/use.js", "@js/j", "import", env)).toEqual({
      status: "resolved",
      paths: ["sub/j.js"],
    });
    // Self-reference from inside standalone/selfonly (not a workspace pkg!) vs outside
    expect(resolveTsSpecifier("standalone/selfonly/use.ts", "self-only", "import", env)).toEqual({
      status: "resolved",
      paths: ["standalone/selfonly/entry.ts"],
    });
    expect(resolveTsSpecifier("src/e.ts", "self-only", "import", env).status).toBe("unresolved");
    // Workspace inclusions & exclusions (!ws/neg, !pkgs/skip, after:, before:)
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
    // Exports wildcard longest-prefix (`./pref/*` beats `./*`), suffix (`./*.js`), empty condition object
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
    // Relative "." and ".." specifiers, http: protocol, embedded "npm:" non-prefix, Deno prefix miss fallback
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
    // External bare extends + missing package.json for #import
    const bareExtEnv = await buildResolutionEnv(["tsconfig.json", "a.ts"], async (p: string) =>
      p === "tsconfig.json" ? JSON.stringify({ extends: "@tsconfig/node/tsconfig.json" }) : "export const a = 1;",
    );
    expect(bareExtEnv.configIssues[0]).toContain("unresolvable tsconfig extends");
    expect(resolveTsSpecifier("a.ts", "#missing", "import", bareExtEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("a.ts", "plain", "import", bareExtEnv).status).toBe("unresolved");

    // Comprehensive tsResolve killer checks: isTsManifest variants, malformed deno.json, index.json rejection,
    // parentDirs 2-level inheritance, wildcard ordering (longer before shorter), paths with suffix, "." without baseUrl,
    // pnpm-workspace.yaml quotes & indented header, package.json malformed JSON, deno nodeModulesDir: "none" vs "auto"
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

    const deepFiles: Record<string, string> = {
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
    const deepEnv = await buildResolutionEnv(Object.keys(deepFiles).sort(), async (p: string) => deepFiles[p]);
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
    // Relative escape, "." without baseUrl interference, jsononly/index.json must NOT resolve as directory index
    expect(resolveTsSpecifier("rootuse.ts", "../escape", "import", deepEnv).status).toBe("unresolved");
    expect(resolveTsSpecifier("nested/deep/use.ts", ".", "import", deepEnv)).toEqual({
      status: "resolved",
      paths: ["nested/deep/index.ts"],
    });
    expect(resolveTsSpecifier("rootuse.ts", "./jsononly", "import", deepEnv).status).toBe("unresolved");
    // 2-level nested file inherits nested/tsconfig.json -> nested/tsconfig.base.json (without .json ext!)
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
    // Wildcard ordering: longer prefix (`./pref/deep/*`) beats later shorter (`./pref/*`, `./*`), longer suffix (`./*.js`) beats later (`./*`), fallback array works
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
    // Non-object exports returns unresolved; main fallback -> types; mixed exports keys treats as subpath map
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
    // Deno prefix alias hit vs non-prefix exact alias miss
    expect(resolveTsSpecifier("rootuse.ts", "@pref/a.ts", "import", deepEnv)).toEqual({
      status: "resolved",
      paths: ["okdeno/p/a.ts"],
    });
    expect(resolveTsSpecifier("rootuse.ts", "@exact/sub", "import", deepEnv).status).toBe("unresolved");
    // Scoped bare specifier without slash ("@scope")
    expect(resolveTsSpecifier("rootuse.ts", "@onlyscope", "import", deepEnv).status).toBe("unresolved");

    // Final pinpoint tsResolve killers:
    // 1. stripWrappingQuotes boundaries (1-char quote, mismatched quotes), space after !, blank/comment inside packages:, xpackages:, before packages:
    // 2. resolveExtendsPath bare name matching local file, ../../escape, missing without .json
    // 3. extractPathsMap mixed non-string + empty array + child empty paths preserving parent
    // 4. mergeTsconfigEntry malformed parent, 2nd empty parent preserving 1st baseUrl/paths, child without baseUrl preserving parent pathsBaseDir
    // 5. loadDenoConfig unreadable deno.json, clean {} deno.json (no nodeModulesDir), valid importMap no error, ../ local target
    // 6. buildResolutionEnv node_modules/.scratch exclusion assertions, unreadable package.json/pnpm-workspace.yaml, absent pnpm-workspace.yaml no read, noname pkg, root pkg from other pkg dir
    // 7. splitBareSpecifier @onlyscope declared dep, matchWildcardKey overlap/exact-empty/star=0/non-wildcard-key/prefix-vs-suffix, no-baseUrl rootplain, Deno non-slash prefix & 2-prefix fallback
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
    // Bare extends "tsconfig.local.json" (no leading "."), "../../escape.json", "./missing" all fail cleanly
    expect(
      pinEnv.configIssues.some((m: string) => m.includes('unresolvable tsconfig extends "tsconfig.local.json"')),
    ).toBe(true);
    expect(
      pinEnv.configIssues.some((m: string) => m.includes('unresolvable tsconfig extends "../../escape.json"')),
    ).toBe(true);
    expect(pinEnv.configIssues.some((m: string) => m.includes('unresolvable tsconfig extends "./missing"'))).toBe(true);
    // Child without baseUrl inherits parent pathsBaseDir ("pdir"); mixed targets filter out 123; empty targets don't shadow "*";
    // wildcard overlap ("abc"), empty wildcard ("presuf"), non-wildcard "x", star=0 "*.alt", prefix beats suffix ("./longer/a.longsuf")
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
    // Multi-parent preserves 1st parent baseUrl + paths when 2nd parent has neither and child has only empty paths
    const childEmpty = pinEnv.tsconfigs.get("pdir/tsconfig.child-empty-paths.json");
    expect(childEmpty?.baseUrlDir).toBe("pdir/b1");
    expect(childEmpty?.paths?.["@b1/*"]).toEqual(["*"]);
    // No baseUrl does NOT resolve rootplain.ts
    expect(resolveTsSpecifier("nobase/a.ts", "rootplain", "import", pinEnv).status).toBe("unresolved");
    // Unreadable pnpm-workspace.yaml fails closed; absent pnpm-workspace.yaml never invokes read()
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
  test("rejects cycles, missing refs, malformed refs, <2 projects, noEmit, typeRoots, rootDirs, path escapes, overlaps, ambient .d.ts, and bad configured commands", async () => {
    const cfg = makeConfig();
    const runEval = async (
      files: Record<string, string>,
      touches: { path: string; tag: "changed" | "deleted" | "renamed-from" | "renamed-to" }[] = [
        { path: "packages/a/a.ts", tag: "changed" },
      ],
      customCfg = cfg,
    ) => {
      const env = await buildResolutionEnv(Object.keys(files).sort(), async (p: string) => files[p]);
      return evaluateTsCompilerProjects({
        env,
        allFiles: Object.keys(files).sort(),
        forwardEdges: new Map(),
        touches,
        config: customCfg,
      });
    };

    // Cyclic references
    const cyc = await runEval({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, references: [{ path: "../b" }] }),
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, references: [{ path: "../a" }] }),
    });
    expect(cyc.status).toBe("unavailable");
    expect(cyc.reason).toContain("cyclic");

    // Missing referenced tsconfig
    const miss = await runEval({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./missing" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
    });
    expect(miss.status).toBe("unavailable");
    expect(miss.reason).toContain("missing tsconfig");

    // Malformed references entry
    const malRef = await runEval({
      "tsconfig.json": JSON.stringify({ files: [], references: [{}] }),
    });
    expect(malRef.status).toBe("unavailable");
    expect(malRef.reason).toContain("malformed references");

    // Fewer than two concrete projects
    const oneProj = await runEval({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
    });
    expect(oneProj.status).toBe("unavailable");
    expect(oneProj.reason).toContain("fewer than two");

    // Incompatible noEmit, typeRoots, rootDirs, path escape, overlapping ownership
    const noEmit = await runEval({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true, noEmit: true } }),
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
    });
    expect(noEmit.reason).toContain("noEmit");

    const typeRoots = await runEval({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true, typeRoots: ["./types"] } }),
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
    });
    expect(typeRoots.reason).toContain("typeRoots");

    const rootDirs = await runEval({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true, rootDirs: ["./a", "./b"] } }),
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
    });
    expect(rootDirs.reason).toContain("rootDirs");

    const pathEscape = await runEval({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
      "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, include: ["../shared/**/*.ts"] }),
      "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
    });
    expect(pathEscape.reason).toContain("out-of-project");

    const overlap = await runEval({
      "tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "./a/tsconfig.one.json" }, { path: "./a/tsconfig.two.json" }],
      }),
      "a/tsconfig.one.json": JSON.stringify({ compilerOptions: { composite: true }, files: ["shared.ts"] }),
      "a/tsconfig.two.json": JSON.stringify({ compilerOptions: { composite: true }, files: ["shared.ts"] }),
      "a/shared.ts": "export const x = 1;\n",
    });
    expect(overlap.reason).toContain("overlapping");

    // Ambient .d.ts outside verified projects
    const ambient = await runEval(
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

    // Configured affected.typecheck.projects alignment (valid vs invalid)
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
    const ok = await runEval(
      {
        "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
        "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, exclude: ["ignored.ts"] }),
        "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, references: [{ path: "../a" }] }),
        "a/x.ts": "export const x = 1;\n",
        "a/ignored.ts": "export const i = 1;\n",
        "b/y.ts": "export const y = 1;\n",
      },
      [{ path: "a/x.ts", tag: "deleted" }],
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
    const badCfg = await runEval(
      {
        "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./a" }, { path: "./b" }] }),
        "a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
        "b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true } }),
      },
      [{ path: "a/x.ts", tag: "changed" }],
      configuredBad,
    );
    expect(badCfg.status).toBe("unavailable");
    expect(badCfg.reason).toContain("tsrs");
  });

  test("kills exact tsProjects verification, transitive refs, diamond cycles, sorting, and Deno/config guard mutants", async () => {
    const baseCfg = makeConfig();
    const evalProj = async (
      files: Record<string, string>,
      touches: { path: string; tag: "changed" | "deleted" | "renamed-from" | "renamed-to" }[],
      forwardEdges: Map<string, Set<string>> = new Map(),
      config: SupermanConfig = baseCfg,
    ) => {
      const all = Object.keys(files).sort();
      const env = await buildResolutionEnv(all, async (p: string) => files[p]);
      return evaluateTsCompilerProjects({ env, allFiles: all, forwardEdges, touches, config });
    };

    // Valid deno.json (0 denoIssues, 1 denoConfig) still blocks verified narrowing; denoIssues with 0 denoConfigs also blocks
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
      config: baseCfg,
    });
    expect(synthDenoRes.status).toBe("unavailable");
    expect(synthDenoRes.reason).toContain("deno");

    const badJsonEnv = await buildResolutionEnv(["tsconfig.json"], async () => "{bad");
    expect(
      evaluateTsCompilerProjects({
        env: badJsonEnv,
        allFiles: ["tsconfig.json"],
        forwardEdges: new Map(),
        touches: [],
        config: baseCfg,
      }).reason,
    ).toContain("invalid TypeScript configuration");

    // 3-node transitive chain + diamond (a <- b, a <- c, b <- d, c <- d) + non-default tsconfig.build.json + ./include + non-TS file + sorting
    const diamondFiles: Record<string, string> = {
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
    const fwd = new Map<string, Set<string>>([["a/a.ts", new Set(["z/a0.ts", "a/a.ts", "outside/meta.json"])]]);
    const diamondRes = await evalProj(
      diamondFiles,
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
    // Also verify touching a project's tsconfig directly selects it and excludes non-TS files
    const cfgTouch = await evalProj(diamondFiles, [{ path: "b/tsconfig.json", tag: "changed" }], fwd);
    expect(cfgTouch.status).toBe("verified");
    expect(cfgTouch.targets.map((t: { id: string }) => t.id)).toEqual(["ts:project:a", "ts:project:b"]);
    expect(cfgTouch.targets.find((t: { id: string }) => t.id === "ts:project:b")?.files).toEqual([
      "b/b.ts",
      "b/tsconfig.json",
      "tsconfig.shared.json",
    ]);

    // Unreferenced cross-project import fails closed with explicit cross-project reason
    const badCross = await evalProj(
      diamondFiles,
      [{ path: "b/b.ts", tag: "changed" }],
      new Map([["b/b.ts", new Set(["c/c.ts"])]]),
    );
    expect(badCross.status).toBe("unavailable");
    expect(badCross.reason).toContain("cross-project import b/b.ts");

    // Cycle with a leaf branch feeding into the cycle (a -> ok, a -> b, b -> a): kills `if (next === 0)` -> `if (true)`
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

    // Single-root-project & empty references[] reason check + missing composite + --fast + nested missing ref + non-array refs on child
    const emptyRefsRes = await evalProj(
      { "tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, references: [] }) },
      [{ path: "a.ts", tag: "changed" }],
    );
    // No compiler project graph exists to verify, so the provider owns no typecheck scope for the change.
    expect(emptyRefsRes.status).toBe("not-applicable");
    expect(emptyRefsRes.reason).toContain("single-root-project");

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

    // Argv edge rejections: empty [], pre-pinned -p, pre-pinned --project, missing tsrs; plus matching configured project by root != id & undefined config.affected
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

    // Reference path escapes, non-array references, null entry, /abs include, ".." include, "sub/../x" include, and explicit files only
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
    // Project with explicit `files` only (no include) + ambient .d.ts INSIDE project + "." unresolvable file entry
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
  test("covers detect(), docs-only no-op, cyclic imports, ambient .d.ts fail-closed, links, unborn base, and rule fallback argv", async () => {
    const provider = createTsProvider();

    // detect(): auto without manifests -> false; explicit ts with source -> true; empty -> false
    const autoCfg = makeConfig({ affected: { providers: "auto" } });
    expect(await provider.detect(makeMemRepo({ "src/a.ts": "export const a = 1;" }, autoCfg))).toBe(false);
    expect(await provider.detect(makeMemRepo({ "src/a.ts": "export const a = 1;" }, makeConfig()))).toBe(true);
    expect(await provider.detect(makeMemRepo({ "README.md": "# hi" }, makeConfig()))).toBe(false);
    expect(await provider.detect(makeMemRepo({ "node_modules/x/package.json": "{}" }, autoCfg))).toBe(false);

    // Docs-only change returns empty targets & exact confidence WITHOUT parsing unrelated broken TS files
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

    // Cyclic imports WITH tail (`ab.test.ts -> c -> b`, `b <-> a`, `b -> e -> f -> g`) kills BFS visited/seen & budget mutants with 0 Timeouts!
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

    // Ambient .d.ts without module syntax forces full required-test selection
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

    // Model forceFullReasons whitespace filtering falls back to heuristic trigger when all entries blank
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

    // Verified provider emitting one typecheck target AND one commandless target must fall back to full typecheck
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

  test("kills exact ts.ts provider mutants: exclusions, process/asset/link rules, base+candidate deletions, dynamic/syntax issues, ambient vs modular .d.ts, and verified projects", async () => {
    const provider = createTsProvider();

    // Exclusions: node_modules, .git, .archgate, .superman, docs ignored; tests & testSupport never excluded
    const exclCfg = makeConfig({
      pathsTests: ["test/**/*.test.ts"],
      affected: { providers: ["ts"], ignore: ["docs/**"] },
    });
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
      repo: makeMemRepo(exclFiles, exclCfg),
    });
    expect(exclOut.confidence).toBe("exact");
    expect(exclOut.claimed).toEqual(["src/a.ts"]);
    expect(exclOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/a.test.ts"]);
    expect(exclOut.targets[0]?.files).toEqual(["src/a.ts", "test/a.test.ts", "test/support/h.ts"]);
    expect(exclOut.targets[0]?.reasons).toEqual(["src/a.ts → test/support/h.ts → test/a.test.ts"]);

    // Empty changed list & non-excluded source under explicit detect
    expect(
      (await provider.affected({ changed: [], base: "BASE", head: "HEAD", repo: makeMemRepo(exclFiles, exclCfg) }))
        .targets,
    ).toEqual([]);
    expect(await provider.detect(makeMemRepo({ "docs/a.ts": "export const a = 1;" }, exclCfg))).toBe(false);
    expect(await provider.detect(makeMemRepo({ "package.json": "{}" }, { ...makeConfig(), affected: undefined }))).toBe(
      true,
    );
    expect(
      await provider.detect(
        makeMemRepo({ "src/a.ts": "export const a = 1;" }, { ...makeConfig(), affected: undefined }),
      ),
    ).toBe(false);

    // Declared rules: runtimeAssets, nonImportInputs, bootstrap-process with sourceDependencies, direct process test edit, ts: link prefix, sorting
    const ruleCfg = makeConfig({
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
    const ruleFiles: Record<string, string> = {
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
      repo: makeMemRepo(ruleFiles, ruleCfg),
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

    // Base+candidate deletion: deleting a.ts where b.ts still imports a.ts stays exact (NOT unresolved), selects only b.test.ts with (deleted)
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
      repo: makeMemRepo(delCand, exclCfg, delBase),
    });
    expect(delOut.confidence).toBe("exact");
    expect(delOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/b.test.ts"]);
    expect(delOut.targets[0]?.reasons).toEqual(["src/a.ts → src/b.ts → test/b.test.ts (deleted)"]);

    // Deleted test file itself is claimed (reachedAny=true) without emitting a nonexistent test command
    const delTestOut = await provider.affected({
      changed: [{ path: "test/c.test.ts", status: "D" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo({ "package.json": "{}" }, exclCfg, delBase),
    });
    expect(delTestOut.claimed).toEqual(["test/c.test.ts"]);
    expect(delTestOut.targets).toEqual([]);

    // Dynamic import, dynamic require, syntax error, unresolved import, and unsupported specifier each force all required tests + declared process rules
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
          ruleCfg,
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

    // Modular .d.ts (has `export`) imported by a test is exact, NOT ambient fail-closed; deleted ambient .d.ts falls back to baseGraph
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
        exclCfg,
      ),
    });
    expect(modDeclOut.confidence).toBe("exact");
    expect(modDeclOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/a.test.ts"]);

    const delAmbOut = await provider.affected({
      changed: [{ path: "src/amb.d.ts", status: "D" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo({ "package.json": "{}", "test/a.test.ts": "export const a = 1;" }, exclCfg, {
        "package.json": "{}",
        "src/amb.d.ts": "declare const A: number;\n",
        "test/a.test.ts": "export const a = 1;",
      }),
    });
    expect(delAmbOut.confidence).toBe("heuristic");
    expect(delAmbOut.forceFullReasons?.[0]).toContain("ambient declaration");

    // Empty gates.test skips test command emission safely; verified compiler project merges tcResult.claimed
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

    // Additional ts.ts killer checks:
    // 1. config.affected = undefined (docs-only, narrow, fail-closed, default ignore, testSupport inside ignored dir)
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

    // 2. sharedParsed cache reuse on identical text + re-parse on changed file + unreadable TS file fails closed + rename `status: "R"`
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
    const cacheRepo = makeMemRepo(headRev, exclCfg, baseRev);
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
    // Unreadable source blob in candidate fails closed
    const ghostRepo = makeMemRepo(headRev, exclCfg, baseRev);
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

    // 3. Empty gates.test omits test commands cleanly; non-src/ & test/ files do not trigger default cli-process; non-TS files not claimed in fail-closed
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
    // Unordered multiple issues + non-TS file + excluded TS file in fail-closed run -> sorted issues & only non-excluded TS claimed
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
    // detect() with mixed files (manifest + non-manifest; excluded + non-excluded) kills .some -> .every
    expect(
      await provider.detect(
        makeMemRepo({ "README.md": "hi", "package.json": "{}" }, makeConfig({ affected: { providers: "auto" } })),
      ),
    ).toBe(true);
    expect(
      await provider.detect(makeMemRepo({ "README.md": "hi", "src/a.ts": "export const a = 1;" }, makeConfig())),
    ).toBe(true);
    // Unreferenced .d.ts with module syntax (has `export`) is NOT ambient fail-closed
    const unrefModDecl = await provider.affected({
      changed: [{ path: "src/m.d.ts", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo({ "package.json": "{}", "src/m.d.ts": "export type M = 1;", "test/a.test.ts": "" }, exclCfg),
    });
    expect(unrefModDecl.confidence).toBe("exact");
    // Direct change to link-only / glob-only asset (no TS file changed) still triggers relevant changes
    const linkOnlyOut = await provider.affected({
      changed: [{ path: "assets/note.txt", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(ruleFiles, ruleCfg),
    });
    expect(linkOnlyOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/skills.test.ts"]);
    const globOnlyOut = await provider.affected({
      changed: [{ path: "skills/a.md", status: "M" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(ruleFiles, ruleCfg),
    });
    expect(globOnlyOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/skills.test.ts"]);

    // Final pinpoint ts.ts killers:
    // 1. Custom rule.test argv differs from gates.test + matched; unsorted candidateFiles kills .sort on matched/runtimeAssets/nonImportInputs;
    //    ensureDraft merges new init.files; draft.files contains touch.path for both glob and link rules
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
    // Deliberately reverse BOTH baseFiles and candidateFiles so sorting is genuinely observable!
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
    // Direct change to skills/a.md invokes custom rule.test argv directly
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
    // Tests and testSupport located inside src/ do NOT trigger default cli-process source match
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

    // 2. Broken tsconfig alias (priorTarget exists AND is in touches as "changed", NOT "deleted") + brand-new file with unresolved import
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
      repo: makeMemRepo(brokenAliasHead, exclCfg, brokenAliasBase),
    });
    expect(brokenAliasOut.confidence).toBe("heuristic");
    expect(brokenAliasOut.forceFullReasons?.some((r: string) => r.includes("@old/a"))).toBe(true);

    const newUnresOut = await provider.affected({
      changed: [{ path: "src/newfile.ts", status: "A" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo({ ...brokenAliasBase, "src/newfile.ts": 'import "./nope.ts";' }, exclCfg, brokenAliasBase),
    });
    expect(newUnresOut.confidence).toBe("heuristic");

    // 3. Minimal cyclic+tail graphs (exact node count, no padding!) kill forward & reverse BFS seen/visited/budget mutants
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
      repo: makeMemRepo(minCycForward, exclCfg),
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
      repo: makeMemRepo(minCycReverse, exclCfg),
    });
    expect(minCycRevOut.targets.map((t: { id: string }) => t.id)).toEqual(["ts:test/e.test.ts"]);

    // 4. Fail-closed with empty gates.test + distinct bootstrap-process target + unsorted target/issue sorting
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

    // 5. Ambient .d.ts edge cases: UNBORN deleted .d.ts, candidate-only modular .d.ts, referenced non-modular .d.ts
    const unbornDelDecl = await provider.affected({
      changed: [{ path: "src/gone.d.ts", status: "D" }],
      base: "UNBORN",
      head: "HEAD",
      repo: makeMemRepo({ "package.json": "{}", "test/a.test.ts": "" }, exclCfg, {}),
    });
    expect(unbornDelDecl.confidence).toBe("heuristic");

    const candOnlyModDecl = await provider.affected({
      changed: [{ path: "src/newmod.d.ts", status: "A" }],
      base: "BASE",
      head: "HEAD",
      repo: makeMemRepo(
        { "package.json": "{}", "src/newmod.d.ts": "export type N = 1;", "test/a.test.ts": "" },
        exclCfg,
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
        exclCfg,
      ),
    });
    // Ambient non-module .d.ts ALWAYS fails closed even if referenced via /// <reference> (Finding 10)
    expect(refNonModDecl.confidence).toBe("heuristic");
    expect(refNonModDecl.forceFullReasons?.some((r: string) => r.includes("ambient declaration src/ref.d.ts"))).toBe(
      true,
    );

    // 6. hasRelevantChanges: non-ignored non-TS file + unmatching glob rule still returns exact [] without parsing src/broken.ts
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

  test("gitDiff blob reader uses OID-verified worktree fast path, caches identical OIDs, falls back on mismatch, and reads STAGED blobs", async () => {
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

    // Mutate working tree so src/a.ts mismatches headSha OID, while src/b.ts matches both base & head OID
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

    // Unchanged src/b.ts served from verified worktree with ZERO git show calls and cached across base & head
    expect(await branchRes.diff.readBlob(headSha, "src/b.ts")).toBe("export const b = 1;\n");
    // Mutating src/b.ts on disk AFTER caching still hits cached OID promise with ZERO git show calls
    writeFileSync(join(cwd, "src/b.ts"), "export const b = 999;\n", "utf8");
    expect(await branchRes.diff.readBlob(baseSha, "src/b.ts")).toBe("export const b = 1;\n");
    expect(recorded.filter((c: string) => c.startsWith("git show "))).toHaveLength(0);
    // Restore src/b.ts for subsequent staged test and exercise unmapped revision fallback ("HEAD")
    writeFileSync(join(cwd, "src/b.ts"), "export const b = 1;\n", "utf8");
    expect(await branchRes.diff.readBlob("HEAD", "src/b.ts")).toBe("export const b = 1;\n");
    expect(recorded.filter((c: string) => c.startsWith("git show "))).toHaveLength(1);

    // Dirty src/a.ts mismatches worktree OID -> falls back to git show for exact snapshot bytes (and caches OID)
    expect(await branchRes.diff.readBlob(headSha, "src/a.ts")).toBe("export const a = 2;\n");
    expect(await branchRes.diff.readBlob(headSha, "src/a.ts")).toBe("export const a = 2;\n");
    expect(await branchRes.diff.readBlob(baseSha, "src/a.ts")).toBe("export const a = 1;\n");
    expect(recorded.filter((c: string) => c.startsWith("git show "))).toHaveLength(3);

    // Distinct evaluatedSha !== headSha populates revObjects for evaluatedSha so readContent hits disk with 0 git show calls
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

    // Staged diff reads STAGED blob even when working tree is further modified, and serves unchanged base blob via OID cache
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

    // SHA-256 64-char OID verification path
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

  test("bootstrap-process rule with omitted sourceDependencies defaults to src/, .superman/deno-bootstrap/, .superman/ci/, and .superman/hooks/", async () => {
    const provider = createTsProvider();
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
    const repo = makeMemRepo(files, cfg);

    const expectedBootFiles = [
      ".superman/ci/bootstrap.json",
      ".superman/deno-bootstrap/raw-gates.ts",
      ".superman/hooks/pre-commit.sh",
      "src/app.ts",
      "test/boot-default.test.ts",
    ];

    // Editing the bootstrap-process test directly populates files with all 4 default prefixes (excluding tests & testSupport & unrelated paths)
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

    // Editing any file under each of the 4 default prefixes selects glob:boot-default with source change reason & full 4-prefix inputs
    for (const defaultPath of [
      "src/app.ts",
      ".superman/deno-bootstrap/raw-gates.ts",
      ".superman/ci/bootstrap.json",
      ".superman/hooks/pre-commit.sh",
    ]) {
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
      // cli-process default only maps src/, never .superman/* prefixes
      const cliTarget = out.targets.find((t: { id: string }) => t.id === "glob:cli-default");
      if (defaultPath.startsWith("src/")) {
        expect(cliTarget?.files, defaultPath).toEqual(["src/app.ts", "test/cli-default.test.ts"]);
      } else {
        expect(cliTarget, defaultPath).toBeUndefined();
      }
    }

    // Excluded paths (tests, testSupport, unrelated .superman/vault, scripts/) must not trigger bootstrap-process default
    for (const nonDefaultPath of [
      "src/in-src.test.ts",
      "src/support/helper.ts",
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
