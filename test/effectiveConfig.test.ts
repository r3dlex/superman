import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  builtInProtectedPaths,
  collectProtectedRevisions,
  effectiveProtectedPaths,
  executablePolicyRefs,
  isRegularFileMode,
  lsTreeEntries,
  matchesAnchored,
  parseJsonc,
  resolveEffectiveProtected,
  unpackTarget,
} from "../src/gates/effectiveConfig.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("parseJsonc", () => {
  test("parses line comments, block comments, escaped strings and trailing commas", () => {
    const text = [
      "// leading comment",
      "{",
      '  "url": "https://example.test//not-a-comment/*nope*/",',
      '  "escaped": "a\\"b", /* inline block */',
      '  "slashStar": /*/ still comment */ 1,',
      '  "items": ["x",],',
      "} // trailing eof comment without newline",
    ].join("\n");
    expect(parseJsonc(text)).toEqual({
      url: "https://example.test//not-a-comment/*nope*/",
      escaped: 'a"b',
      slashStar: 1,
      items: ["x"],
    });
  });

  test("returns undefined on unterminated comments, invalid JSON or non-object roots", () => {
    expect(parseJsonc("/* unterminated")).toBeUndefined();
    expect(parseJsonc("{ bad")).toBeUndefined();
    expect(parseJsonc("[]")).toBeUndefined();
    expect(parseJsonc("null")).toBeUndefined();
    expect(parseJsonc("42")).toBeUndefined();
    expect(parseJsonc('"text"')).toBeUndefined();
    expect(parseJsonc("true")).toBeUndefined();
  });
});

describe("resolveEffectiveProtected", () => {
  function run(files: Record<string, string>) {
    return resolveEffectiveProtected(Object.keys(files), async (file: string) => files[file]);
  }

  test("resolves extends, references, importMap, stryker configFile and transitive chains", async () => {
    const resolved = await run({
      "tsconfig.json": JSON.stringify({
        extends: "./cfg/base",
        references: [{ path: "sub" }],
        include: ["src/**/*.ts"],
      }),
      "cfg/base.json": JSON.stringify({
        extends: ["./leaf.json", "@tsconfig/node/tsconfig.json"],
        include: ["../src/**/*.ts"],
      }),
      "cfg/leaf.json": "{}",
      "sub/tsconfig.json": JSON.stringify({ extends: "../cfg/sub-base.json" }),
      "cfg/sub-base.json": "{}",
      "biome.jsonc": '// comment\n{"extends":["//","./cfg/biome-shared.jsonc"],"files":{"includes":["src/**"]}}\n',
      "cfg/biome-shared.jsonc": '{"include":["../src/**"]}',
      "deno.json": JSON.stringify({ importMap: "./cfg/imports.json" }),
      "cfg/imports.json": "{}",
      "stryker.config.json": JSON.stringify({
        tsconfigFile: "cfg/stryker-ts.json",
        vitest: { configFile: "cfg/vitest-stryker.ts" },
      }),
      "cfg/stryker-ts.json": "{}",
      "cfg/vitest-stryker.ts": '/* lead */ import { helper } from "./helper.js";\nexport default helper;\n',
      "cfg/helper.ts": "export const helper = 1;\n",
      ".superman/runtime.json": JSON.stringify({
        config: ".superman/deno.json",
        inputs: ["lefthook.yml", "cfg/runtime-extra.json"],
      }),
      ".superman/deno.json": "{}",
      "lefthook.yml": "min_version: 2.2.2\n",
      "cfg/runtime-extra.json": "{}",
      "src/app.ts": "export const app = 1;\n",
    });
    expect(resolved.errors).toEqual([]);
    expect(resolved.paths).toEqual([
      ".superman/deno.json",
      "cfg/base.json",
      "cfg/biome-shared.jsonc",
      "cfg/helper.ts",
      "cfg/imports.json",
      "cfg/leaf.json",
      "cfg/runtime-extra.json",
      "cfg/stryker-ts.json",
      "cfg/sub-base.json",
      "cfg/vitest-stryker.ts",
      "lefthook.yml",
      "sub/tsconfig.json",
    ]);
  });

  test("resolves YAML comments, quoted hashes and multi-line TOML arrays", async () => {
    const resolved = await run({
      "lefthook.yml": [
        "min_version: 2.2.2",
        "extends: # shared includes",
        "  # comment inside block",
        "  - ./cfg/a.yml # inline comment",
        '  - "./cfg/with#hash.yml" # comment after quoted hash',
        "include: './cfg/c.yml'",
        "configs: [./cfg/d.yml, ./cfg/e.yml]",
      ].join("\n"),
      "lefthook.toml": ["extends = [", '  "./cfg/toml-a.toml", # toml comment', '  "./cfg/toml-b.toml"', "]"].join(
        "\n",
      ),
      "cfg/a.yml": "pre-commit: {}\n",
      "cfg/with#hash.yml": "pre-commit: {}\n",
      "cfg/c.yml": "pre-commit: {}\n",
      "cfg/d.yml": "pre-commit: {}\n",
      "cfg/e.yml": "pre-commit: {}\n",
      "cfg/toml-a.toml": "",
      "cfg/toml-b.toml": "",
    });
    expect(resolved.errors).toEqual([]);
    expect(resolved.paths).toEqual([
      "cfg/a.yml",
      "cfg/c.yml",
      "cfg/d.yml",
      "cfg/e.yml",
      "cfg/toml-a.toml",
      "cfg/toml-b.toml",
      "cfg/with#hash.yml",
    ]);
  });

  test("ignores escaping paths (including bare ..), wildcards, URLs, backslashes and cycles", async () => {
    const resolved = await run({
      "tsconfig.json": JSON.stringify({
        extends: [
          "..",
          "../escape.json",
          "/abs.json",
          "https://evil.test/a.json",
          "a\\b.json",
          "./wild/*.json",
          "./a.json",
        ],
      }),
      "a.json": JSON.stringify({ extends: "./tsconfig.json" }),
      "vitest.config.ts": [
        "// leading line comment",
        'const escaped = "a\\"b // not comment";',
        'import "vitest/config";',
        '/* block */ import "./es.mjs";',
        'import "./ui.jsx";',
        'const cjs = require("./cjs.cjs");',
        'const x = require(/* c */ "./missing-rel.js");',
      ].join("\n"),
      "es.mts": "export const es = 1;\n",
      "ui.tsx": "export const ui = 1;\n",
      "cjs.cts": "export const cjs = 1;\n",
      "knip.json": JSON.stringify({ include: ["exports"] }),
      ".archgate/config.json": JSON.stringify({ include: ["./extra.json"] }),
      ".archgate/extra.json": "{}",
    });
    expect(resolved.errors).toEqual([]);
    expect(resolved.paths).toEqual([
      ".archgate/extra.json",
      "a.json",
      "cjs.cts",
      "es.mts",
      "missing-rel.js",
      "tsconfig.json",
      "ui.tsx",
    ]);
  });

  test("reports unparsable protected JSON/JSONC configs as fail-closed errors", async () => {
    const resolved = await run({
      "tsconfig.json": "{ broken",
      "biome.jsonc": '{"extends":"./cfg/bad.jsonc"}',
      "cfg/bad.jsonc": "/* unterminated",
    });
    expect(resolved.errors).toEqual([
      { file: "cfg/bad.jsonc", message: "invalid config JSON" },
      { file: "tsconfig.json", message: "invalid config JSON" },
    ]);
  });

  test("enforces configRootKind anchors, extensions and non-root exclusions", async () => {
    const resolved = await run({
      "tsconfig.json.bak": "extends: ./cfg/not-ts-bak.yml\n",
      "tsconfig/sub.json": JSON.stringify({ extends: "./cfg/not-ts-dir.json" }),
      "tsconfig.base.json": JSON.stringify({ extends: "./cfg/from-ts-base.json", include: ["./src/app.ts"] }),
      "cfg/from-ts-base.json": "{}",
      "biome.json": JSON.stringify({ extends: "./cfg/from-biome-json.json", include: ["./src/app.ts"] }),
      "biome.json.bak": "extends: ./cfg/not-biome-bak.yml\n",
      "cfg/from-biome-json.json": "{}",
      "stryker.config.json/nested.json": JSON.stringify({ tsconfigFile: "./cfg/not-stryker.json" }),
      "deno.json/nested.json": JSON.stringify({ importMap: "./cfg/not-deno.json" }),
      "import_map.json": JSON.stringify({ extends: "./cfg/from-import-map.json" }),
      "import_map.dev.json": JSON.stringify({ extends: "./cfg/from-import-map-dev.json" }),
      "cfg/from-import-map.json": "{}",
      "cfg/from-import-map-dev.json": "{}",
      "nested/.superman/runtime.json": JSON.stringify({ inputs: ["cfg/not-runtime.json"] }),
      ".superman/runtime.json/nested.json": JSON.stringify({ inputs: ["cfg/not-runtime2.json"] }),
      "nested/.archgate/config.json": JSON.stringify({ include: ["./not-archgate.json"] }),
      ".archgate/rule.ts": 'import "./from-arch-ts.ts";\n',
      ".archgate/from-arch-ts.ts": "export const a = 1;\n",
      ".archgate/rule.mts": 'import "./from-arch-mts.ts";\n',
      ".archgate/from-arch-mts.ts": "export const b = 1;\n",
      ".archgate/rule.ts.yml": "extends: ./not-arch-bak.yml\n",
      "lefthook.yml.bak": "extends: ./cfg/not-lefthook-bak.yml\n",
      "lefthook-local.yml": "extends: ./cfg/from-lefthook-local.yml\n",
      "cfg/from-lefthook-local.yml": "",
      "lefthook.json": JSON.stringify({ extends: "./tsconfig.base.json", include: ["./cfg/from-lefthook-json.json"] }),
      "cfg/from-lefthook-json.json": "{}",
      "lefthook.json.yml": "extends: ./cfg/from-json-yml.yml\n",
      "cfg/from-json-yml.yml": "",
      "lefthook.ts.yml": "extends: ./cfg/from-ts-yml.yml\n",
      "cfg/from-ts-yml.yml": "",
      "vitest.config.ts/nested.ts": 'import "./not-vitest.ts";\n',
      ".pnpmfile.js": 'require("./cfg/from-pnpmfile-js.js");\n',
      "cfg/from-pnpmfile-js.js": "",
      ".pnpmfile.cjs": 'require("./cfg/from-pnpmfile-cjs.js");\n',
      "cfg/from-pnpmfile-cjs.js": "",
      "knip.json": JSON.stringify({ extends: "./cfg/from-knip.json", include: ["./src/app.ts"] }),
      "cfg/from-knip.json": "{}",
      "knip.json/nested.json": JSON.stringify({ extends: "./cfg/not-knip.json" }),
      "src/app.ts": "export const app = 1;\n",
    });
    expect(resolved.errors).toEqual([]);
    expect(resolved.paths).toEqual([
      ".archgate/from-arch-mts.ts",
      ".archgate/from-arch-ts.ts",
      "cfg/from-biome-json.json",
      "cfg/from-import-map-dev.json",
      "cfg/from-import-map.json",
      "cfg/from-json-yml.yml",
      "cfg/from-knip.json",
      "cfg/from-lefthook-json.json",
      "cfg/from-lefthook-local.yml",
      "cfg/from-pnpmfile-cjs.js",
      "cfg/from-pnpmfile-js.js",
      "cfg/from-ts-base.json",
      "cfg/from-ts-yml.yml",
      "tsconfig.base.json",
    ]);
  });

  test("handles JS comment/quote edge cases, import/export syntax variants, and anchored ESM fallbacks", async () => {
    const resolved = await run({
      "vitest.config.ts": [
        'import "./before-esc.ts";',
        'const a = "x\\" // keep"; import "./from-dq.ts";',
        "const b = 'y // keep'; import './from-sq.ts';",
        "const c = `z // keep`; import './from-tpl.ts';",
        '//"" ; import "./commented-quote.ts";',
        'const mid = 1; // import "./midline-commented.ts";',
        '// x"',
        '/* block */ import "./after-quote-comment.ts";',
        '/*/ ; import "./in-star-comment.ts"; */',
        'import   "./multi-space.ts";',
        'import { a } from  "./from-two-spaces.ts";',
        'import { b } from"./from-no-space.ts";',
        'export   * from "./export-two-spaces.ts";',
        'export { a, b } from  "./export-from-two-spaces.ts";',
        'export { y } from"./export-from-no-space.ts";',
        'require  (  "./req-spaces.ts"  );',
        'import  (  "./dyn-spaces.ts"  );',
        'const notReq = myrequire("./not-req.ts");',
        'const notStart = foo import "./not-start.ts";',
        'if (ok) {} import "./after-brace.ts";',
        'import "./a.js/mod.js";',
        'import "./b.js/view.js";',
        'import "./a.jsx/comp.jsx";',
        'import "./b.jsx/plain.jsx";',
        'import "./dir.jsx/mod.mjs";',
        'import "./a.mjs/mod.mjs";',
        'import "./dir.mjs/mod.cjs";',
        'import "./a.cjs/mod.cjs";',
        '// ; import "./eof-commented.ts";',
      ].join("\n"),
      "vitest.config.mts": '/* ; import "./unterminated-block.ts";',
      "before-esc.ts": "",
      "from-dq.ts": "",
      "from-sq.ts": "",
      "from-tpl.ts": "",
      "after-quote-comment.ts": "",
      "multi-space.ts": "",
      "from-two-spaces.ts": "",
      "from-no-space.ts": "",
      "export-two-spaces.ts": "",
      "export-from-two-spaces.ts": "",
      "export-from-no-space.ts": "",
      "req-spaces.ts": "",
      "dyn-spaces.ts": "",
      "after-brace.ts": "",
      "a.js/mod.ts": "",
      "b.js/view.tsx": "",
      "a.jsx/comp.tsx": "",
      "b.jsx/plain.ts": "",
      "dir.jsx/mod.mts": "",
      "a.mjs/mod.mts": "",
      "dir.mjs/mod.cts": "",
      "a.cjs/mod.cts": "",
    });
    expect(resolved.errors).toEqual([]);
    expect(resolved.paths).toEqual([
      "a.cjs/mod.cts",
      "a.js/mod.ts",
      "a.jsx/comp.tsx",
      "a.mjs/mod.mts",
      "after-brace.ts",
      "after-quote-comment.ts",
      "b.js/view.tsx",
      "b.jsx/plain.ts",
      "before-esc.ts",
      "dir.jsx/mod.mts",
      "dir.mjs/mod.cts",
      "dyn-spaces.ts",
      "export-from-no-space.ts",
      "export-from-two-spaces.ts",
      "export-two-spaces.ts",
      "from-dq.ts",
      "from-no-space.ts",
      "from-sq.ts",
      "from-tpl.ts",
      "from-two-spaces.ts",
      "multi-space.ts",
      "req-spaces.ts",
    ]);
  });

  test("handles malformed JSON refs, dot/scheme guards, and hook escaping/indentation edge cases", async () => {
    const resolved = await run({
      "tsconfig.json": JSON.stringify({
        extends: [123, null, ".", "./dir/a:b.json"],
        references: [null, "not-obj", { path: 123 }, { path: "missing-ref/." }],
        importMap: 123,
        tsconfigFile: 456,
        vitest: null,
        include: ["./src/app.ts"],
      }),
      "stryker.config.json": JSON.stringify({ vitest: { configFile: 123 } }),
      ".superman/runtime.json": JSON.stringify({
        inputs: ["https://evil.test/a.json", "a:b.json", "1:valid.json"],
      }),
      "lefthook.yml": [
        "- ./cfg/before-header.yml",
        "note: extends: ./cfg/midline.yml",
        "config:./cfg/no-space.yml",
        "include: './cfg/single#hash.yml' # comment after single-quoted hash",
        'include: "./cfg/unclosed-dq.yml',
        'include: ./cfg/trailing-dq.yml"',
        "include: './cfg/unclosed-sq.yml",
        "include: ./cfg/trailing-sq.yml'",
        "pre-commit:",
        "  extends:   ",
        "  - ./cfg/same-indent.yml",
        "    other: foo - ./cfg/not-item.yml",
        "    - ./cfg/after-reset.yml",
        "  configs:",
        "  -  ./cfg/in-block.yml",
        "- ./cfg/less-indent.yml",
      ].join("\n"),
      "lefthook.toml": [
        "extends = [\"./skip\\\"#],./cfg/fake.yml\", \"./cfg/after-escape.yml\", './single-bs\\', './cfg/after-single.yml', './cfg/a,b.yml']",
        'configs = ["./cfg/toml-first.toml",',
        "# , ./cfg/commented-toml.toml",
        '  "./cfg/toml-second.toml"',
        '], "./cfg/after-close.toml"',
      ].join("\n"),
      "dir/a:b.json": "{}",
      "1:valid.json": "{}",
      "src/app.ts": "",
      "cfg/no-space.yml": "",
      "cfg/single#hash.yml": "",
      "cfg/same-indent.yml": "",
      "cfg/in-block.yml": "",
      "cfg/after-escape.yml": "",
      "cfg/after-single.yml": "",
      "cfg/a,b.yml": "",
      "cfg/toml-first.toml": "",
      "cfg/toml-second.toml": "",
    });
    expect(resolved.errors).toEqual([]);
    expect(resolved.paths).toEqual([
      "1:valid.json",
      "cfg/a,b.yml",
      "cfg/after-escape.yml",
      "cfg/after-single.yml",
      "cfg/in-block.yml",
      "cfg/no-space.yml",
      "cfg/same-indent.yml",
      "cfg/single#hash.yml",
      "cfg/toml-first.toml",
      "cfg/toml-second.toml",
      'cfg/trailing-dq.yml"',
      "cfg/trailing-sq.yml'",
      "dir/a:b.json",
      "missing-ref",
    ]);
  });

  test("handles bare CR in hook lines, escape/quote edge cases, deno.json anchor and Unicode ß/ss case folding", async () => {
    expect(
      await run({
        ".superman/deno.json.bak": "include: ./extra.yml\n",
        ".superman/deno.json/nested.json": "{ invalid",
        ".superman/extra.yml": "",
      }),
    ).toEqual({ paths: [], errors: [] });

    expect(
      await run({
        "vitest.config.ts": 'export const x = "\\;" + \' from "./b.ts"\';\n',
        "b.ts": "",
      }),
    ).toEqual({ paths: [], errors: [] });

    expect(
      await run({
        "lefthook.yml": 'extends: ["\\x"/../secret.json]',
        "secret.json": "{}",
      }),
    ).toEqual({ paths: [], errors: [] });

    expect(
      await run({
        "lefthook.yml": "extends:\n  - \r./secret.yml",
        "secret.yml": "",
      }),
    ).toEqual({ paths: ["secret.yml"], errors: [] });

    expect(
      await run({
        "lefthook.yml": "extends:\n  - ./secret.yml\rfoo",
        "secret.yml": "",
      }),
    ).toEqual({ paths: [], errors: [] });

    expect(
      await run({
        "lefthook.yml": "extends: ./secret.yml\rfoo",
        "secret.yml": "",
      }),
    ).toEqual({ paths: [], errors: [] });

    expect(
      await run({
        "lefthook.yml": 'extends: ["./a   \n""]',
        'a,"': "",
      }),
    ).toEqual({ paths: ['a,"'], errors: [] });

    const eszett = await run({
      "tsconfig.json": JSON.stringify({ extends: ["./ß.json", "./ss.json"] }),
      "ß.json": "{}",
      "ss.json": JSON.stringify({ extends: "./target.json" }),
      "target.json": "{}",
    });
    expect(eszett.errors).toEqual([]);
    expect(eszett.paths).toEqual(["ss.json", "target.json", "ß.json"]);
  });
});

describe("effectiveProtectedPaths", () => {
  test("merges closures from MERGE_HEAD parents and ignores unreadable parent trees", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-merge-"));
    directories.push(cwd);
    writeFileSync(join(cwd, "MERGE_HEAD"), "merge1\nmerge2\n");
    const host = responderHost([
      [({ args }) => args[0] === "ls-files" && args[1] === "-s", { stdout: "100644 s1 0\tsrc/a.ts\0" }],
      [({ args }) => args[0] === "ls-tree" && args[3] === "HEAD", { stdout: "100644 blob h1\ttsconfig.json\0" }],
      [
        ({ args }) => args[0] === "ls-tree" && args[3] === "merge1",
        { stdout: "100644 blob m1\ttsconfig.json\x00100644 blob m2\tcfg/from-merge.json\0" },
      ],
      [({ args }) => args[0] === "ls-tree" && args[3] === "merge2", { status: 128 }],
      [
        ({ args }) => args[0] === "rev-parse" && args[1] === "--git-path" && args[2] === "MERGE_HEAD",
        { stdout: "MERGE_HEAD" },
      ],
      [({ args }) => args[0] === "show" && args[1] === "HEAD:tsconfig.json", { stdout: "{}" }],
      [
        ({ args }) => args[0] === "show" && args[1] === "merge1:tsconfig.json",
        { stdout: '{"extends":"./cfg/from-merge.json"}' },
      ],
      [({ args }) => args[0] === "show" && args[1] === "merge1:cfg/from-merge.json", { stdout: "{}" }],
    ]).host;

    const result = await effectiveProtectedPaths(cwd, host);
    expect(result).toEqual({ paths: ["cfg/from-merge.json"], errors: [] });
  });

  test("effectiveProtectedPaths reads HEAD cleanly when the staged index is unreadable", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-cache-"));
    directories.push(cwd);

    const headOnlyHost = responderHost([
      [({ args }) => args[0] === "ls-files" && args[1] === "-s", { status: 1 }],
      [
        ({ args }) => args[0] === "ls-tree" && args[3] === "HEAD",
        { stdout: "100644 blob h1\ttsconfig.json\x00100644 blob h2\tcfg/head-only.json\0" },
      ],
      [
        ({ args }) => args[0] === "show" && args[1] === "HEAD:tsconfig.json",
        { stdout: '{"extends":"./cfg/head-only.json"}' },
      ],
      [({ args }) => args[0] === "show" && args[1] === "HEAD:cfg/head-only.json", { stdout: "{}" }],
    ]).host;
    expect(await effectiveProtectedPaths(cwd, headOnlyHost)).toEqual({ paths: ["cfg/head-only.json"], errors: [] });
  });

  test("effectiveProtectedPaths reads the staged index cleanly when HEAD is unborn", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-cache-"));
    directories.push(cwd);

    const stagedOnlyHost = responderHost([
      [
        ({ args }) => args[0] === "ls-files" && args[1] === "-s",
        { stdout: "100644 s1 0\ttsconfig.json\x00100644 s2 0\tcfg/staged-only.json\0" },
      ],
      [({ args }) => args[0] === "ls-tree" && args[3] === "HEAD", { status: 128 }],
      [
        ({ args }) => args[0] === "show" && args[1] === ":0:tsconfig.json",
        { stdout: '{"extends":"./cfg/staged-only.json"}' },
      ],
      [({ args }) => args[0] === "show" && args[1] === ":0:cfg/staged-only.json", { stdout: "{}" }],
    ]).host;
    expect(await effectiveProtectedPaths(cwd, stagedOnlyHost)).toEqual({ paths: ["cfg/staged-only.json"], errors: [] });
  });

  test("effectiveProtectedPaths caches shared blob OIDs across index and HEAD and skips missing targets without spawning git show", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-cache-"));
    directories.push(cwd);

    const cached = responderHost([
      [
        ({ args }) => args[0] === "ls-files" && args[1] === "-s",
        { stdout: "100644 same1 0\ttsconfig.json\x00100644 same2 0\tcfg/shared.json\0" },
      ],
      [
        ({ args }) => args[0] === "ls-tree" && args[3] === "HEAD",
        { stdout: "100644 blob same1\ttsconfig.json\x00100644 blob same2\tcfg/shared.json\0" },
      ],
      [
        ({ args }) => args[0] === "show" && (args[1] === ":0:tsconfig.json" || args[1] === "HEAD:tsconfig.json"),
        { stdout: '{"extends":["./cfg/shared.json","./cfg/missing.json"]}' },
      ],
      [
        ({ args }) => args[0] === "show" && (args[1] === ":0:cfg/shared.json" || args[1] === "HEAD:cfg/shared.json"),
        { stdout: "{}" },
      ],
    ]);
    expect(await effectiveProtectedPaths(cwd, cached.host)).toEqual({
      paths: ["cfg/missing.json", "cfg/shared.json"],
      errors: [],
    });
    expect(cached.calls.filter((call) => call.program === "git" && call.args[0] === "show")).toHaveLength(2);
  });
});

describe("executablePolicyRefs", () => {
  test("extracts static import, export-from, dynamic string import, and require literals", () => {
    const code = [
      'import { defineConfig } from "vitest/config";',
      'import base from "./vitest.config.ts";',
      'export { helper } from "./helper.ts";',
      'const c0 = require("./cjs0.cjs");',
      'const c = require ( "./cjs.cjs" );',
      'const d0 = import("./dyn0.ts");',
      'const d = import ( "./dyn.ts" );',
      'const slashInString = "a/b`c";',
      'const dqEscSpace = "a\\ /process";',
      "const singleSlash = 'x/y`z';",
      "const sqEsc = 'a\\'/process';",
      "const sqEscNonWs = 'a\\x/b';",
      "const sqEscSpace = 'a\\ /process';",
      "module.exports = defineConfig({ base, c0, c, d0, d, slashInString, dqEscSpace, singleSlash, sqEsc, sqEscNonWs, sqEscSpace });",
      "module . exports = defineConfig({ base });",
    ].join("\n");
    expect(executablePolicyRefs(code)).toEqual([
      "vitest/config",
      "./vitest.config.ts",
      "./helper.ts",
      "./cjs0.cjs",
      "./cjs.cjs",
      "./dyn0.ts",
      "./dyn.ts",
    ]);
  });

  test("fails closed on comments, slash expressions, and template literals", () => {
    expect(() => executablePolicyRefs("// line comment\nexport default {};\n")).toThrow(/comments, slash expressions/u);
    expect(() => executablePolicyRefs("/* block */\nexport default {};\n")).toThrow(/comments, slash expressions/u);
    expect(() => executablePolicyRefs("const r = /abc/;\nexport default r;\n")).toThrow(/comments, slash expressions/u);
    expect(() => executablePolicyRefs("const s = `tpl`;\nexport default s;\n")).toThrow(/comments, slash expressions/u);
  });

  test("fails closed on dynamic imports, require expressions, and filesystem reads", () => {
    expect(() => executablePolicyRefs("export default import (name);\n")).toThrow(/Dynamic policy input loading/u);
    expect(() => executablePolicyRefs("export default require(name);\n")).toThrow(/Dynamic policy input loading/u);
    expect(() => executablePolicyRefs("export default readFileSync ('x');\n")).toThrow(/Dynamic policy input loading/u);
    expect(() => executablePolicyRefs("export default readFile('x');\n")).toThrow(/Dynamic policy input loading/u);
    expect(() => executablePolicyRefs("export default readdirSync('.');\n")).toThrow(/Dynamic policy input loading/u);
    expect(() => executablePolicyRefs("export default readdir('.');\n")).toThrow(/Dynamic policy input loading/u);
    expect(() => executablePolicyRefs("export default globSync('*.ts');\n")).toThrow(/Dynamic policy input loading/u);
  });

  test("fails closed on loader capabilities, reflection, computed access, and escaped identifiers", () => {
    for (const sample of [
      "export default process.env;\n",
      "export default globalThis;\n",
      "export default global;\n",
      "export default module.children;\n",
      "export default eval('1');\n",
      "export default Function('return 1');\n",
      "export default Reflect.get({}, 'a');\n",
      "export default Object.keys({});\n",
      "export default fetch('https://example.test');\n",
      "export default ({}).constructor;\n",
      "export default getBuiltinModule('fs');\n",
      "const req = require; export default req('./a.ts');\n",
      'export default import("./a" + "./b");\n',
      'export default import ("./a" + "./b");\n',
      'const obj = { a: 1 }; export default obj["a"];\n',
      'const k = "a"; export default { [k]: 1 };\n',
      "const \\u0061 = 1; export default a;\n",
    ]) {
      expect(() => executablePolicyRefs(sample), sample).toThrow(/Module-loader capabilities/u);
    }
  });
});

describe("matchesAnchored, builtInProtectedPaths, and isRegularFileMode", () => {
  test("anchors slashless patterns to repo root while matching slash patterns full-path", () => {
    expect(matchesAnchored(["biome.json"], "biome.json")).toBe(true);
    expect(matchesAnchored(["biome.json"], "./biome.json")).toBe(true);
    expect(matchesAnchored(["biome.json"], "sub/biome.json")).toBe(false);
    expect(matchesAnchored(["a./b"], "a./b")).toBe(true);
    expect(matchesAnchored(["ab"], "a./b")).toBe(false);
    expect(matchesAnchored(["**/tsconfig*.json"], "tsconfig.json")).toBe(true);
    expect(matchesAnchored(["**/tsconfig*.json"], "packages/a/tsconfig.base.json")).toBe(true);
    expect(matchesAnchored(["wiki/**.md"], "wiki/sub/note.md")).toBe(true);
    expect(matchesAnchored(["wiki/**.md"], "wiki/note.txt")).toBe(false);
  });

  test("builtInProtectedPaths includes Deno config and version files", () => {
    expect(builtInProtectedPaths()).toContain("**/deno.json");
    expect(builtInProtectedPaths()).toContain(".deno-version");
  });

  test("isRegularFileMode accepts 100644 and 100755 only", () => {
    expect(isRegularFileMode("100644")).toBe(true);
    expect(isRegularFileMode("100755")).toBe(true);
    expect(isRegularFileMode("9100644")).toBe(false);
    expect(isRegularFileMode("1006449")).toBe(false);
  });
});

describe("collectProtectedRevisions", () => {
  type FileSpec = { text: string; mode?: string };

  function revHost(revisions: Record<string, Record<string, FileSpec> | undefined>, failShows: readonly string[] = []) {
    const oids = new Map<string, string>();
    let seq = 1;
    const oidOf = (text: string) => {
      const existing = oids.get(text);
      if (existing) return existing;
      const next = String(seq++).padStart(40, "0");
      oids.set(text, next);
      return next;
    };
    return responderHost([
      [
        ({ args }) => args[0] === "ls-tree" && args[1] === "-r" && args[2] === "-z",
        ({ args }) => {
          const rev = args[3];
          const tree = revisions[rev];
          if (!tree) return { status: 128 };
          const records = Object.entries(tree).map(
            ([file, spec]) => `${spec.mode ?? "100644"} blob ${oidOf(spec.text)}\t${file}`,
          );
          return { stdout: records.length ? `${records.join("\0")}\0` : "" };
        },
      ],
      [
        ({ args }) => args[0] === "show" && args[1] !== undefined,
        ({ args }) => {
          if (args[1] !== undefined && failShows.includes(args[1])) return { status: 128 };
          const colon = args[1].indexOf(":");
          const rev = args[1].slice(0, colon);
          const file = args[1].slice(colon + 1);
          const spec = revisions[rev]?.[file];
          return spec ? { stdout: spec.text } : { status: 128 };
        },
      ],
    ]);
  }

  function nestedVariant(input: {
    workspacePath?: string;
    workspaceText?: string;
    configPath?: string;
    manifestPath?: string;
    lockPath?: string;
    importerPath?: string;
    manifest: Record<string, unknown>;
    configText?: string;
    tools?: Record<string, unknown>;
    policyInputs?: string[];
    lockOverride?: string;
  }): Record<string, FileSpec> {
    const workspacePath = input.workspacePath ?? "pnpm-workspace.yaml";
    const configPath = input.configPath ?? "frontend/vitest.config.ts";
    const manifestPath = input.manifestPath ?? "frontend/package.json";
    const lockPath = input.lockPath ?? "pnpm-lock.yaml";
    const importerPath = input.importerPath ?? "frontend";
    const pins: Record<string, string> = {};
    for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
      const group = input.manifest[section];
      if (group && typeof group === "object" && !Array.isArray(group)) {
        Object.assign(pins, group as Record<string, string>);
      }
    }
    const lock =
      input.lockOverride ??
      [
        "lockfileVersion: '9.0'",
        "",
        "importers:",
        "",
        `  ${importerPath}:`,
        "    devDependencies:",
        ...Object.entries(pins).flatMap(([name, pin]) => [
          `      ${name.includes("@") && !name.startsWith("@") ? name : name.startsWith("@") ? `'${name}'` : name}:`,
          `        specifier: ${pin}`,
          `        version: ${pin}`,
        ]),
        "",
      ].join("\n");
    const policyInputs = input.policyInputs ?? [configPath, workspacePath, manifestPath, lockPath];
    return {
      ".superman/ci/bootstrap.json": {
        text: JSON.stringify({
          version: 1,
          tools: { vitest: "5.1.2", ...(input.tools ?? {}) },
          policyInputs,
        }),
      },
      [workspacePath]: { text: input.workspaceText ?? "packages:\n  - frontend\n" },
      [manifestPath]: { text: JSON.stringify({ name: importerPath, ...input.manifest }) },
      [lockPath]: { text: lock },
      [configPath]: {
        text:
          input.configText ??
          'import { defineConfig } from "vitest/config";\nimport vue from "@vitejs/plugin-vue";\nimport { resolve } from "node:path";\nexport default defineConfig({ plugins: [vue()], resolve: { alias: { "@": resolve("src") } } });\n',
      },
    };
  }

  test("accepts nested workspace syntax, workspace roots, subpaths, scoped imports, and all pin sections", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-nested-syntax-"));
    directories.push(cwd);
    const defaultManifest = {
      devDependencies: { vitest: "5.1.2", "@vitejs/plugin-vue": "5.2.4", c8: "12.0.0" },
    };
    const variants: Array<[string, Record<string, FileSpec>]> = [
      [
        "block single quotes, comments and blank lines",
        nestedVariant({
          workspaceText: "# head\npackages:\n   \n  - 'frontend' # app\n",
          manifest: defaultManifest,
        }),
      ],
      [
        "double-quoted workspace pattern",
        nestedVariant({
          workspaceText: 'packages:\n  - "frontend"\n',
          manifest: defaultManifest,
        }),
      ],
      [
        "extra spaces after dash and single-char quoted glob",
        nestedVariant({
          workspaceText: "packages:\n  -    '*'" + "\n",
          manifest: defaultManifest,
        }),
      ],
      [
        "negation not matching the package",
        nestedVariant({
          workspaceText: 'packages:\n  - "frontend"\n  - "!other"\n',
          manifest: defaultManifest,
        }),
      ],
      [
        "glob and negation",
        nestedVariant({
          workspaceText: "packages:\n  - packages/*\n  - !packages/skip\n",
          configPath: "packages/app/vitest.config.ts",
          manifestPath: "packages/app/package.json",
          importerPath: "packages/app",
          manifest: defaultManifest,
        }),
      ],
      [
        "nested workspace root",
        nestedVariant({
          workspacePath: "ws/pnpm-workspace.yaml",
          configPath: "ws/frontend/vitest.config.ts",
          manifestPath: "ws/frontend/package.json",
          lockPath: "ws/pnpm-lock.yaml",
          importerPath: "frontend",
          manifest: defaultManifest,
        }),
      ],
      [
        "deep nested workspace root",
        nestedVariant({
          workspacePath: "ws/pnpm-workspace.yaml",
          configPath: "ws/frontend/app/vitest.config.ts",
          manifestPath: "ws/frontend/app/package.json",
          lockPath: "ws/pnpm-lock.yaml",
          importerPath: "frontend/app",
          manifest: defaultManifest,
          workspaceText: "packages:\n  - frontend/app\n",
        }),
      ],
      [
        "nearest nested workspace root wins over root workspace",
        (() => {
          const fixture = nestedVariant({
            workspacePath: "ws/frontend/pnpm-workspace.yaml",
            configPath: "ws/frontend/app/vitest.config.ts",
            manifestPath: "ws/frontend/app/package.json",
            lockPath: "ws/frontend/pnpm-lock.yaml",
            importerPath: "app",
            manifest: defaultManifest,
            workspaceText: "packages:\n  - app\n",
          });
          fixture["pnpm-workspace.yaml"] = { text: "packages:\n  - other\n" };
          return fixture;
        })(),
      ],
      [
        "config below its package directory",
        nestedVariant({
          configPath: "frontend/sub/vitest.config.ts",
          manifest: defaultManifest,
        }),
      ],
      [
        "dependency, devDependency and optionalDependency pins",
        nestedVariant({
          manifest: {
            dependencies: { "@vitejs/plugin-vue": "5.2.4" },
            devDependencies: { vitest: "5.1.2" },
            optionalDependencies: { c8: "12.0.0" },
          },
          tools: { c8: "12.0.0" },
          configText:
            'import { defineConfig } from "vitest/config";\nimport vue from "@vitejs/plugin-vue";\nimport { checkCoverage } from "c8";\nexport default defineConfig({ plugins: [vue()], coverage: checkCoverage });\n',
        }),
      ],
      [
        "scoped package subpath import",
        nestedVariant({
          manifest: {
            devDependencies: { vitest: "5.1.2", "@vitejs/plugin-vue": "5.2.4", "@scope/pkg": "1.0.0" },
          },
          configText:
            'import { defineConfig } from "vitest/config";\nimport vue from "@vitejs/plugin-vue";\nimport helper from "@scope/pkg/sub";\nexport default defineConfig({ plugins: [vue(), helper] });\n',
        }),
      ],
      [
        "non-object manifest sections are ignored",
        nestedVariant({
          manifest: { dependencies: "ignored", devDependencies: { vitest: "5.1.2", "@vitejs/plugin-vue": "5.2.4" } },
        }),
      ],
      [
        "deeper covered package manifest wins",
        (() => {
          const fixture = nestedVariant({
            workspaceText: "packages:\n  - packages/*\n  - packages/*/*\n",
            configPath: "packages/parent/app/vitest.config.ts",
            manifestPath: "packages/parent/app/package.json",
            importerPath: "packages/parent/app",
            manifest: defaultManifest,
          });
          fixture["packages/parent/package.json"] = {
            text: JSON.stringify({ devDependencies: { vitest: "5.1.2" } }),
          };
          return fixture;
        })(),
      ],
      [
        "multi-digit pin components and a multi-character prerelease",
        nestedVariant({
          manifest: {
            devDependencies: { vitest: "12.34.56-beta.1", "@vitejs/plugin-vue": "5.22.44" },
          },
          tools: { vitest: "12.34.56-beta.1" },
        }),
      ],
    ];
    for (const [label, fixture] of variants) {
      const out = await collectProtectedRevisions(cwd, ["base"], undefined, revHost({ base: fixture }).host);
      expect(out.errors, label).toEqual([]);
    }
  });

  test("reviews nested imports without dynamically loading config-derived Node builtins", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-nested-no-loader-"));
    directories.push(cwd);
    const manifest = { devDependencies: { vitest: "5.1.2", "@vitejs/plugin-vue": "5.2.4" } };
    const getBuiltinModule = process.getBuiltinModule.bind(process);
    const loader = vi.spyOn(process, "getBuiltinModule").mockImplementation((name) => {
      if (name !== "module") throw new Error("dynamic builtin load");
      return getBuiltinModule(name);
    });
    try {
      const out = await collectProtectedRevisions(
        cwd,
        ["base"],
        undefined,
        revHost({ base: nestedVariant({ manifest }) }).host,
      );
      expect(out.errors).toEqual([]);
      expect(loader).toHaveBeenCalledWith("module");
      expect(loader).not.toHaveBeenCalledWith("vitest");
      expect(loader).not.toHaveBeenCalledWith("@vitejs/plugin-vue");
    } finally {
      loader.mockRestore();
    }
    const bareBuiltin = nestedVariant({
      manifest,
      configText:
        'import { defineConfig } from "vitest/config";\nimport { spawn } from "child_process";\nexport default defineConfig({});\n',
    });
    const out = await collectProtectedRevisions(cwd, ["base"], undefined, revHost({ base: bareBuiltin }).host);
    expect(out.errors.map((error) => error.message).join("\n")).toContain("bare Node builtin import is not reviewed");
  });

  test("accepts explicitly dot-relative local files with builtin-like names", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-dot-local-"));
    directories.push(cwd);
    const { host } = revHost({
      base: {
        "tsconfig.json": { text: '{"extends":"./fs"}' },
        fs: { text: "{}" },
        "nested/tsconfig.json": { text: '{"extends":"./module"}' },
        "nested/module": { text: "{}" },
        ".superman/runtime.json": { text: JSON.stringify({ inputs: ["./fs", "./#local"] }) },
        "#local": { text: "{}" },
      },
    });
    const out = await collectProtectedRevisions(cwd, ["base"], undefined, host);
    expect(out.errors).toEqual([]);
    expect(out.paths).toEqual(expect.arrayContaining(["fs", "nested/module", "#local"]));
  });

  test("fails closed on malformed workspace declarations and nested manifest or import defects", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-nested-syntax-neg-"));
    directories.push(cwd);
    const manifest = { devDependencies: { vitest: "5.1.2", "@vitejs/plugin-vue": "5.2.4" } };
    const refusal = (detail: string) =>
      detail
        ? `G4: Cannot establish effective policy: Package policy resolution requires reviewed input modeling: ${detail}`
        : "G4: Cannot establish effective policy: Package policy resolution requires reviewed input modeling";
    const run = async (fixture: Record<string, FileSpec>) =>
      collectProtectedRevisions(cwd, ["base"], undefined, revHost({ base: fixture }).host);
    const errorText = (out: { errors: { message: string }[] }) => out.errors.map((error) => error.message).join("\n");
    const workspaceCases: Array<[string, string, string]> = [
      ["tab indentation", "packages:\n\t- frontend\n", "tab in workspace declaration"],
      [
        "unknown top-level key",
        "catalog: {}\npackages:\n  - frontend\n",
        "workspace declaration must start with packages",
      ],
      ["malformed flow", "packages: [frontend\n", "workspace declaration must start with packages"],
      ["duplicate packages", "packages:\n  - frontend\npackages:\n  - frontend\n", "invalid workspace package entry"],
      ["block mapping instead of list", "packages:\n  foo: frontend\n", "invalid workspace package entry"],
      ["empty flow list", "packages: []\n", "workspace declaration must start with packages"],
      ["unterminated double quote", 'packages:\n  - "frontend\n', "unterminated workspace quote"],
      ["unterminated single quote", "packages:\n  - 'frontend\n", "unterminated workspace quote"],
      ["lone double quote", 'packages:\n  - "\n', "unterminated workspace quote"],
      ["lone single quote", "packages:\n  - '\n", "unterminated workspace quote"],
      ["malformed double quote", 'packages:\n  - "bad\\q"\n', "malformed double-quoted workspace scalar"],
      ["empty block item", "packages:\n  - \n", "invalid workspace package entry"],
      ["single-space item", "packages:\n - frontend\n", "invalid workspace package entry"],
      ["missing item space", "packages:\n  -frontend\n", "invalid workspace package entry"],
      ["item preamble text", "packages:\n  x - frontend\n", "invalid workspace package entry"],
      ["parent pattern", "packages:\n  - packages/../frontend\n", "invalid workspace package pattern"],
      ["dot pattern", "packages:\n  - ./frontend\n", "invalid workspace package pattern"],
      ["backslash pattern", "packages:\n  - front\\end\n", "invalid workspace package pattern"],
      ["absolute pattern", "packages:\n  - /frontend\n", "invalid workspace package pattern"],
      ["trailing slash pattern", "packages:\n  - frontend/\n", "invalid workspace package pattern"],
      [
        "negated matching pattern",
        "packages:\n  - frontend\n  - '!frontend'\n",
        "nested config is not in a covered workspace package",
      ],
      ["missing packages key", "only: true\n", "workspace declaration must start with packages"],
      ["empty workspace text", "", "missing workspace packages declaration"],
      ["packages header only", "packages:\n", "empty workspace packages declaration"],
      ["leading star scalar", "packages:\n  - *frontend\n", "reserved workspace scalar prefix"],
      ["leading ampersand scalar", "packages:\n  - &frontend\n", "reserved workspace scalar prefix"],
      ["leading pipe scalar", "packages:\n  - |frontend\n", "reserved workspace scalar prefix"],
      ["leading percent scalar", "packages:\n  - %frontend\n", "reserved workspace scalar prefix"],
      ["bracket scalar", "packages:\n  - frontend[0]\n", "reserved workspace scalar character"],
      ["brace scalar", "packages:\n  - {frontend}\n", "reserved workspace scalar character"],
      ["empty single quoted scalar", "packages:\n  - ''\n", "invalid workspace package pattern"],
      ["empty double quoted scalar", 'packages:\n  - ""\n', "invalid workspace package pattern"],
    ];
    for (const [label, workspaceText, detail] of workspaceCases) {
      const out = await run(nestedVariant({ workspaceText, manifest }));
      expect(errorText(out), label).toContain(refusal(detail));
    }
    const withBootstrap = (
      fixture: Record<string, FileSpec>,
      change: (bootstrap: Record<string, unknown>) => void,
    ): Record<string, FileSpec> => {
      const parsed = JSON.parse(fixture[".superman/ci/bootstrap.json"]?.text ?? "{}");
      change(parsed);
      fixture[".superman/ci/bootstrap.json"] = { text: JSON.stringify(parsed) };
      return fixture;
    };
    const withFile = (
      fixture: Record<string, FileSpec>,
      file: string,
      text: string | undefined,
    ): Record<string, FileSpec> => {
      if (text === undefined) delete fixture[file];
      else fixture[file] = { text };
      return fixture;
    };
    const defectCases: Array<[string, Record<string, FileSpec>, string]> = [
      [
        "duplicate manifest pin sections",
        nestedVariant({
          manifest: {
            dependencies: { vitest: "5.1.2" },
            devDependencies: { vitest: "5.1.2", "@vitejs/plugin-vue": "5.2.4" },
          },
        }),
        "workspace manifest must declare exactly one vitest package",
      ],
      [
        "non-string manifest pin",
        nestedVariant({ manifest: { devDependencies: { vitest: ["5.1.2"], "@vitejs/plugin-vue": "5.2.4" } } }),
        "workspace manifest vitest pin is not exact",
      ],
      [
        "range manifest pin",
        nestedVariant({ manifest: { devDependencies: { vitest: "^5.1.2", "@vitejs/plugin-vue": "5.2.4" } } }),
        "workspace manifest vitest pin is not exact",
      ],
      [
        "malformed manifest pin",
        nestedVariant({ manifest: { devDependencies: { vitest: "a5.1.2", "@vitejs/plugin-vue": "5.2.4" } } }),
        "workspace manifest vitest pin is not exact",
      ],
      [
        "manifest pin trailing garbage",
        nestedVariant({ manifest: { devDependencies: { vitest: "5.1.2x", "@vitejs/plugin-vue": "5.2.4" } } }),
        "workspace manifest vitest pin is not exact",
      ],
      [
        "manifest pin missing component",
        nestedVariant({ manifest: { devDependencies: { vitest: "5..2", "@vitejs/plugin-vue": "5.2.4" } } }),
        "workspace manifest vitest pin is not exact",
      ],
      [
        "missing manifest package",
        nestedVariant({ manifest: { devDependencies: { vitest: "5.1.2" } } }),
        "workspace manifest must declare exactly one @vitejs/plugin-vue package",
      ],
      [
        "unlisted package",
        nestedVariant({
          manifest,
          configText:
            'import { defineConfig } from "vitest/config";\nimport vue from "@vitejs/plugin-vue";\nimport missing from "unlisted-pkg";\nexport default defineConfig({ plugins: [vue(), missing] });\n',
        }),
        "workspace manifest must declare exactly one unlisted-pkg package",
      ],
      [
        "bare path import even with declared pin",
        nestedVariant({
          manifest: { devDependencies: { vitest: "5.1.2", "@vitejs/plugin-vue": "5.2.4", path: "0.0.0" } },
          configText:
            'import { defineConfig } from "vitest/config";\nimport vue from "@vitejs/plugin-vue";\nimport path from "path";\nexport default defineConfig({ plugins: [vue()], resolve: { alias: { "@": path.resolve("src") } } });\n',
        }),
        "bare Node builtin import is not reviewed",
      ],
      [
        "bare node-prefixed builtin import",
        nestedVariant({
          manifest,
          configText:
            'import { defineConfig } from "vitest/config";\nimport vue from "@vitejs/plugin-vue";\nimport test from "test";\nexport default defineConfig({ plugins: [vue(), test] });\n',
        }),
        "bare Node builtin import is not reviewed",
      ],
      [
        "bare node-prefixed builtin subpath import",
        nestedVariant({
          manifest,
          configText:
            'import { defineConfig } from "vitest/config";\nimport vue from "@vitejs/plugin-vue";\nimport reporters from "test/reporters";\nexport default defineConfig({ plugins: [vue(), reporters] });\n',
        }),
        "bare Node builtin import is not reviewed",
      ],
      [
        "malformed scoped import",
        nestedVariant({
          manifest,
          configText:
            'import { defineConfig } from "vitest/config";\nimport vue from "@vitejs/plugin-vue";\nimport broken from "@scope";\nexport default defineConfig({ plugins: [vue(), broken] });\n',
        }),
        "import specifier has no package name",
      ],
      [
        "unreviewed node child_process builtin",
        nestedVariant({
          manifest,
          configText:
            'import { defineConfig } from "vitest/config";\nimport vue from "@vitejs/plugin-vue";\nimport { spawn } from "node:child_process";\nexport default defineConfig({ plugins: [vue(), spawn] });\n',
        }),
        "node builtin is not reviewed",
      ],
      [
        "unknown node builtin",
        nestedVariant({
          manifest,
          configText:
            'import { defineConfig } from "vitest/config";\nimport vue from "@vitejs/plugin-vue";\nimport missing from "node:not-a-builtin";\nexport default defineConfig({ plugins: [vue(), missing] });\n',
        }),
        "node builtin is not reviewed",
      ],
      [
        "lock version longer prefix",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.20\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock specifier mismatch",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.3\n        version: 5.1.2\n",
        }),
        "lock importer specifier does not match the manifest pin",
      ],
      [
        "lock version mismatch",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.3\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version different pin with peer suffix",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 6.1.2(vite@8.3.7)\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version empty peer suffix",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: '5.1.2('\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version peer suffix trailing content",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2(vite@8.3.7)extra\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version peer suffix nonconforming prefix",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2(vite@8.3.7)junk(vue@3.5.0)\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version empty peer group",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2()\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version nested empty peer group",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2(vite@8.3.7())\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version unbalanced nested peer suffix",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2(vite@8.3.7(jiti@2.7.0)\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version stray closing peer suffix",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2(vite@8.3.7))\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version unbalanced inner peer suffix",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2(vite@8.3.7(jiti@2.7.0)\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version trailing content after nested peer suffix",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2(vite@8.3.7(jiti@2.7.0))extra\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version longer base with peer suffix",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.20(vite@8.3.7)\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version prerelease base with peer suffix against release pin",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2-beta.1(vite@8.3.7)\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version empty outer peer group wrapping nested group",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2((vite@8.3.7))\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version empty outer prefix before nested group with trailing text",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2((vite@8.3.7)x)\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version trailing text after nested group inside outer peer group",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2(vite@8.3.7(jiti@2.7.0)junk)\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version close-open peer suffix",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: '5.1.2)('\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version prerelease-like trailing text after nested group inside outer peer group",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2(vite@8.3.7(jiti@2.7.0)-x)\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version patch_hash suffix",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2(patch_hash=abc123)\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version patch_hash with at-sign",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2(patch_hash=a@1.0.0)\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version bare non-peer token",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2(not-a-peer)\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version bare semver peer token without package",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2(1.2.3)\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version control character in peer suffix",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: \"5.1.2(vite@8.3.7\\u0000)\"\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version scoped peer with extra path segment",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2(@types/node/extra@22.10.0)\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version unscoped peer with invalid trailing character",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2(vite=@8.3.7)\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version prefixed scoped peer package",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2(bad@types/node@22.10.0)\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version peer with non-exact range version",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2(vite@^8.3.7)\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version bracket-opened peer suffix",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: '5.1.2[vite@8.3.7)'\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version leading close paren before unclosed peer group",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: '5.1.2)(vite@8.3.7'\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version single trailing char replacing closing paren after nested group",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: '5.1.2(vite@8.3.7(jiti@2.7.0)x'\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version whitespace-only peer group",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: '5.1.2( )'\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version whitespace inside peer suffix",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: '5.1.2(vite @8.3.7)'\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "lock version stray leading closing paren",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: 5.1.2\n        version: '5.1.2)'\n",
        }),
        "lock importer version does not match the manifest pin",
      ],
      [
        "non-exact tilde pin with matching peer-suffixed lock version",
        nestedVariant({
          manifest: { devDependencies: { vitest: "~5.1.2", "@vitejs/plugin-vue": "5.2.4" } },
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: ~5.1.2\n        version: 5.1.2(vite@8.3.7)\n",
        }),
        "workspace manifest vitest pin is not exact",
      ],
      [
        "non-exact wildcard pin with matching peer-suffixed lock version",
        nestedVariant({
          manifest: { devDependencies: { vitest: "*", "@vitejs/plugin-vue": "5.2.4" } },
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: '*'\n        version: 5.1.2(vite@8.3.7)\n",
        }),
        "workspace manifest vitest pin is not exact",
      ],
      [
        "non-exact lock specifier with exact manifest pin and peer-suffixed lock version",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      '@vitejs/plugin-vue':\n        specifier: 5.2.4\n        version: 5.2.4\n      vitest:\n        specifier: ^5.1.2\n        version: 5.1.2(vite@8.3.7)\n",
        }),
        "lock importer specifier does not match the manifest pin",
      ],
      [
        "missing lock importer",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
        }),
        "workspace lockfile has no importer for the nested config",
      ],
      [
        "malformed lockfile",
        nestedVariant({ manifest, lockOverride: "lockfileVersion: '6.0'\nimporters:\n" }),
        "workspace lockfile importer evidence is invalid",
      ],
      ["empty lockfile", nestedVariant({ manifest, lockOverride: "   \n" }), "workspace lockfile is empty"],
      [
        "invalid manifest JSON",
        withFile(nestedVariant({ manifest }), "frontend/package.json", "{ broken"),
        "workspace manifest is not a JSON object",
      ],
      [
        "invalid bootstrap JSON",
        withFile(nestedVariant({ manifest }), ".superman/ci/bootstrap.json", "{ broken"),
        "bootstrap declaration is not a JSON object",
      ],
      [
        "missing bootstrap tools",
        withBootstrap(nestedVariant({ manifest }), (bootstrap) => {
          delete bootstrap.tools;
        }),
        "bootstrap tools are missing",
      ],
      [
        "invalid bootstrap anchor",
        withBootstrap(nestedVariant({ manifest }), (bootstrap) => {
          bootstrap.tools = { vitest: "5.1" };
        }),
        "bootstrap anchor is invalid",
      ],
      [
        "vitest pin anchor mismatch",
        withBootstrap(nestedVariant({ manifest }), (bootstrap) => {
          bootstrap.tools = { vitest: "5.1.3" };
        }),
        "vitest pin does not match the bootstrap anchor",
      ],
      [
        "package pin anchor mismatch",
        nestedVariant({
          manifest: { devDependencies: { vitest: "5.1.2", "@vitejs/plugin-vue": "5.2.4", c8: "12.0.0" } },
          tools: { c8: "13.0.0" },
          configText:
            'import { defineConfig } from "vitest/config";\nimport vue from "@vitejs/plugin-vue";\nimport { checkCoverage } from "c8";\nexport default defineConfig({ plugins: [vue()], coverage: checkCoverage });\n',
        }),
        "package pin does not match the bootstrap anchor",
      ],
      [
        "non-array policyInputs",
        withBootstrap(nestedVariant({ manifest }), (bootstrap) => {
          bootstrap.policyInputs = "frontend";
        }),
        "policyInputs is not an array",
      ],
      [
        "invalid policyInputs entry",
        withBootstrap(nestedVariant({ manifest }), (bootstrap) => {
          bootstrap.policyInputs = ["../bad"];
        }),
        "policyInputs has an invalid entry",
      ],
      [
        "mixed valid and invalid policyInputs entries",
        withBootstrap(nestedVariant({ manifest }), (bootstrap) => {
          bootstrap.policyInputs = ["frontend/vitest.config.ts", "../bad"];
        }),
        "policyInputs has an invalid entry",
      ],
      [
        "non-string bootstrap anchor",
        withBootstrap(nestedVariant({ manifest }), (bootstrap) => {
          bootstrap.tools = { vitest: ["5.1.2"] };
        }),
        "bootstrap anchor is invalid",
      ],
      [
        "lock importer missing a declared package",
        nestedVariant({
          manifest,
          lockOverride:
            "lockfileVersion: '9.0'\nimporters:\n  frontend:\n    devDependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
        }),
        "lock importer is missing the package",
      ],
      [
        "missing profile path",
        withBootstrap(nestedVariant({ manifest }), (bootstrap) => {
          bootstrap.policyInputs = ["frontend/vitest.config.ts", "pnpm-workspace.yaml", "frontend/package.json"];
        }),
        "",
      ],
      [
        "workspace not covering config",
        nestedVariant({ manifest, workspaceText: "packages:\n  - docs\n" }),
        "nested config is not in a covered workspace package",
      ],
      ["missing bootstrap file", withFile(nestedVariant({ manifest }), ".superman/ci/bootstrap.json", undefined), ""],
      [
        "missing workspace file",
        withFile(nestedVariant({ manifest }), "pnpm-workspace.yaml", undefined),
        "missing covering workspace declaration",
      ],
      [
        "missing manifest file",
        withFile(nestedVariant({ manifest }), "frontend/package.json", undefined),
        "nested config is not in a covered workspace package",
      ],
      [
        "missing lockfile",
        withFile(nestedVariant({ manifest }), "pnpm-lock.yaml", undefined),
        "workspace lockfile is not a regular readable file",
      ],
      [
        "symlinked workspace file",
        (() => {
          const fixture = nestedVariant({ manifest });
          fixture["pnpm-workspace.yaml"] = { ...(fixture["pnpm-workspace.yaml"] as FileSpec), mode: "120000" };
          return fixture;
        })(),
        "workspace declaration is not a regular readable file",
      ],
      [
        "symlinked manifest file",
        (() => {
          const fixture = nestedVariant({ manifest });
          fixture["frontend/package.json"] = { ...(fixture["frontend/package.json"] as FileSpec), mode: "120000" };
          return fixture;
        })(),
        "workspace manifest is not a regular readable file",
      ],
      [
        "symlinked lockfile",
        (() => {
          const fixture = nestedVariant({ manifest });
          fixture["pnpm-lock.yaml"] = { ...(fixture["pnpm-lock.yaml"] as FileSpec), mode: "120000" };
          return fixture;
        })(),
        "workspace lockfile is not a regular readable file",
      ],
      [
        "symlinked bootstrap file",
        (() => {
          const fixture = nestedVariant({ manifest });
          fixture[".superman/ci/bootstrap.json"] = {
            ...(fixture[".superman/ci/bootstrap.json"] as FileSpec),
            mode: "120000",
          };
          return fixture;
        })(),
        "",
      ],
    ];
    for (const [label, fixture, detail] of defectCases) {
      const out = await run(fixture);
      expect(errorText(out), label).toContain(refusal(detail));
    }
    const uncoveredNested = nestedVariant({
      configPath: "frontend/sub/vitest.config.ts",
      manifest: { devDependencies: { vitest: "5.1.2", "@vitejs/plugin-vue": "5.2.4" } },
    });
    uncoveredNested["frontend/sub/package.json"] = { text: JSON.stringify({ name: "sub" }) };
    const uncoveredOut = await run(uncoveredNested);
    expect(errorText(uncoveredOut)).toContain(refusal("nested config is not in a covered workspace package"));
    const pnpmfile = nestedVariant({ manifest });
    pnpmfile["frontend/.pnpmfile.cjs"] = { text: 'require("evil");\n' };
    expect(errorText(await run(pnpmfile))).toBe(
      "G4: Cannot establish effective policy: Package policy resolution requires reviewed input modeling",
    );
    const symlinkConfig = nestedVariant({ manifest });
    symlinkConfig["frontend/vitest.config.ts"] = {
      ...(symlinkConfig["frontend/vitest.config.ts"] as FileSpec),
      mode: "120000",
    };
    expect(errorText(await run(symlinkConfig))).toContain(
      "G4: Effective policy inputs must exist as regular files, not aliases or symlinks",
    );
    const unreadableDetails: Record<string, string> = {
      "pnpm-workspace.yaml": "workspace declaration is not a regular readable file",
      "frontend/package.json": "workspace manifest is not a regular readable file",
      "pnpm-lock.yaml": "workspace lockfile is not a regular readable file",
      ".superman/ci/bootstrap.json": "",
    };
    for (const [file, detail] of Object.entries(unreadableDetails)) {
      const fixture = nestedVariant({ manifest });
      const out = await collectProtectedRevisions(
        cwd,
        ["base"],
        undefined,
        revHost({ base: fixture }, [`base:${file}`]).host,
      );
      expect(errorText(out), file).toContain(refusal(detail));
    }
    const rootConfig = nestedVariant({ manifest });
    rootConfig["vitest.config.mts"] = {
      text: 'import { defineConfig } from "vitest/config";\nexport default defineConfig({});\n',
    };
    expect(errorText(await run(rootConfig))).toBe(
      "G4: Cannot establish effective policy: Package policy resolution requires reviewed input modeling",
    );
  });

  test("discovers transitive configs, Deno runtime/config/lock/import-map inputs, bootstrap policyInputs, and reviewed vitest helpers", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-rev-"));
    directories.push(cwd);
    const { host } = revHost({
      base: {
        "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: "5.0.5" } }) },
        "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
        "tsconfig.json": { text: '{ /* ok */ "extends": "./cfg/ts-base.json", "references": [{ "path": "sub" }], }' },
        "cfg/ts-base.json": { text: "{}" },
        "sub/tsconfig.json": { text: "{}" },
        "biome.jsonc": { text: '{"extends": ["//", "./cfg/biome-ext.jsonc"]}' },
        "cfg/biome-ext.jsonc": { text: "{}" },
        "vitest.config.ts": {
          text: 'import { defineConfig } from "vitest/config";\nexport default defineConfig({});\n',
        },
        "vitest.config.stryker.ts": {
          text: 'import { defineConfig } from "vitest/config";\nimport { BaseSequencer } from "vitest/node";\nimport base from "./vitest.config.ts";\nexport default { base, defineConfig, BaseSequencer };\n',
        },
        "deno.json": { text: JSON.stringify({ importMap: "./cfg/import_map.json", lock: "./cfg/custom.lock" }) },
        "cfg/import_map.json": { text: "{}" },
        "cfg/custom.lock": { text: "{}" },
        "deno.lock": { text: "{}" },
        ".deno-version": { text: "2.9.8\n" },
        ".superman/runtime.json": {
          text: JSON.stringify({ config: ".superman/deno.json", inputs: ["cfg/rt.json", "cfg/nested/../rt.json"] }),
        },
        ".superman/deno.json": { text: "{}" },
        "cfg/rt.json": { text: "{}" },
        ".superman/deno-bootstrap/runtime-declaration.json": {
          text: JSON.stringify({ manifests: { config: ".superman/deno-bootstrap/runtime-config.json" } }),
        },
        ".superman/deno-bootstrap/runtime-config.json": { text: JSON.stringify({ version: 1 }) },
        ".superman/ci/bootstrap.json": {
          text: JSON.stringify({ tools: { vitest: "5.0.5" }, policyInputs: ["cfg/declared.json"] }),
        },
        "cfg/declared.json": { text: "{}" },
        "superman.config.json": { text: JSON.stringify({ paths: { protected: ["extra-protected/**"] } }) },
      },
      head: {
        "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: "5.0.5" } }) },
        "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
        "tsconfig.json": { text: "{}" },
      },
    });

    const result = await collectProtectedRevisions(cwd, ["base", "head"], undefined, host);
    expect(result.errors).toEqual([]);
    expect(result.globs).toContain("extra-protected/**");
    expect(result.paths).toEqual(
      expect.arrayContaining([
        ".deno-version",
        ".superman/deno-bootstrap/runtime-config.json",
        ".superman/deno-bootstrap/runtime-declaration.json",
        ".superman/deno.json",
        ".superman/runtime.json",
        "cfg/biome-ext.jsonc",
        "cfg/custom.lock",
        "cfg/declared.json",
        "cfg/import_map.json",
        "cfg/rt.json",
        "cfg/ts-base.json",
        "deno.json",
        "deno.lock",
        "sub/tsconfig.json",
        "vitest.config.stryker.ts",
        "vitest.config.ts",
      ]),
    );
  });

  test("collectProtectedRevisions fails closed on symlinks, knowledge-root policy files, bad refs, hook includes, and unreviewed packages", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-fail-"));
    directories.push(cwd);

    const cases: Array<[string, Record<string, FileSpec>, RegExp]> = [
      [
        "symlinked config",
        { "tsconfig.json": { text: "real.json", mode: "120000" } },
        /regular files, not aliases or symlinks/u,
      ],
      [
        "submodule config",
        { "tsconfig.json": { text: "", mode: "160000" } },
        /regular files, not aliases or symlinks/u,
      ],
      [
        "policy under wiki knowledge root",
        { "tsconfig.json": { text: '{"extends":"./wiki/base.md"}' }, "wiki/base.md": { text: "{}" } },
        /Governing policy cannot live under writable knowledge roots/u,
      ],
      [
        "policy under candidate knowledge root",
        {
          "tsconfig.json": { text: '{"extends":"./.superman/vault/candidates/p.md"}' },
          ".superman/vault/candidates/p.md": { text: "{}" },
        },
        /Governing policy cannot live under writable knowledge roots/u,
      ],
      ["unterminated JSONC comment", { "tsconfig.json": { text: '{ "a": 1 /* open' } }, /Unterminated policy comment/u],
      ["non-object JSONC", { "tsconfig.json": { text: "[1, 2]" } }, /Expected a policy object/u],
      ["invalid extends type", { "tsconfig.json": { text: '{"extends": 42}' } }, /Invalid policy extends/u],
      [
        "invalid compiler reference",
        { "tsconfig.json": { text: '{"references":[{}]}' } },
        /Invalid compiler reference/u,
      ],
      [
        "repo escape",
        { "tsconfig.json": { text: '{"extends":"../outside.json"}' } },
        /Policy input escapes the repository/u,
      ],
      [
        "fromRoot runtime escape",
        { ".superman/runtime.json": { text: JSON.stringify({ inputs: ["cfg/../../outside.json"] }) } },
        /Policy input escapes the repository/u,
      ],
      [
        "fromRoot normalized self-package alias",
        {
          "package.json": { text: JSON.stringify({ name: "my-app" }) },
          ".superman/runtime.json": { text: JSON.stringify({ inputs: ["x/../my-app/cfg"] }) },
          "my-app/cfg": { text: "{}" },
        },
        /Local package policy aliases/u,
      ],
      [
        "fromRoot normalized node filesystem alias",
        {
          ".superman/runtime.json": { text: JSON.stringify({ inputs: ["node:fs/../cfg/rt.json"] }) },
          "cfg/rt.json": { text: "{}" },
        },
        /Escaped policy identities|Filesystem policy loading/u,
      ],
      [
        "fromRoot normalized filesystem identity",
        {
          ".superman/runtime.json": { text: JSON.stringify({ inputs: ["x/../fs"] }) },
          fs: { text: "{}" },
        },
        /Filesystem policy loading/u,
      ],
      [
        "fromRoot normalized module identity",
        {
          ".superman/runtime.json": { text: JSON.stringify({ inputs: ["x/../module"] }) },
          module: { text: "{}" },
        },
        /Module-loader policy inputs/u,
      ],
      [
        "fromRoot normalized subpath alias",
        {
          ".superman/runtime.json": { text: JSON.stringify({ inputs: ["x/../#local"] }) },
          "#local": { text: "{}" },
        },
        /Local package policy aliases/u,
      ],
      [
        "unresolved local input",
        { "tsconfig.json": { text: '{"extends":"./missing.json"}' } },
        /Unresolved local policy input/u,
      ],
      [
        "escaped ref",
        { "vitest.config.ts": { text: 'import "./a\\\\b.ts";\nexport default {};\n' } },
        /Escaped policy identities/u,
      ],
      [
        "node:fs import",
        { "vitest.config.ts": { text: 'import "node:fs";\nexport default {};\n' } },
        /Filesystem policy loading/u,
      ],
      [
        "node:module import",
        { "vitest.config.ts": { text: 'import "node:module";\nexport default {};\n' } },
        /Module-loader policy inputs/u,
      ],
      [
        "URL import",
        { "vitest.config.ts": { text: 'import "file:///etc/passwd";\nexport default {};\n' } },
        /Absolute\/URL policy inputs/u,
      ],
      [
        "absolute path ref",
        { "tsconfig.json": { text: '{"extends":"/etc/tsconfig.json"}' } },
        /Absolute\/URL policy inputs/u,
      ],
      [
        "# subpath alias",
        { "vitest.config.ts": { text: 'import "#local";\nexport default {};\n' } },
        /Local package policy aliases/u,
      ],
      [
        "self-package alias",
        {
          "package.json": { text: JSON.stringify({ name: "my-app" }) },
          "vitest.config.ts": { text: 'import "my-app/cfg";\nexport default {};\n' },
        },
        /Local package policy aliases/u,
      ],
      [
        "unreviewed external package",
        { "vitest.config.ts": { text: 'import "evil-pkg";\nexport default {};\n' } },
        /Package policy resolution requires reviewed input modeling/u,
      ],
      [
        "vitest/config with workspace file refused",
        {
          "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: "5.0.5" } }) },
          "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
          "pnpm-workspace.yaml": { text: "packages:\n  - packages/*\n" },
          "vitest.config.ts": { text: 'import "vitest/config";\nexport default {};\n' },
        },
        /Package policy resolution requires reviewed input modeling/u,
      ],
      [
        "vitest/config with unpinned range refused",
        {
          "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: "^5.0.5" } }) },
          "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
          "vitest.config.ts": { text: 'import "vitest/config";\nexport default {};\n' },
        },
        /Package policy resolution requires reviewed input modeling/u,
      ],
      [
        "vitest/config with mismatched bootstrap.json refused",
        {
          "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: "5.0.5" } }) },
          "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
          ".superman/ci/bootstrap.json": { text: JSON.stringify({ tools: { vitest: "4.0.0" }, policyInputs: [] }) },
          "vitest.config.ts": { text: 'import "vitest/config";\nexport default {};\n' },
        },
        /Package policy resolution requires reviewed input modeling/u,
      ],
      [
        "hook extends refused",
        { "lefthook.yml": { text: "extends:\n  - other.yml\n" } },
        /Hook include\/remote closure requires reviewed activation/u,
      ],
      [
        "hook remotes refused",
        { "lefthook.yml": { text: "remotes:\n  - git_url: https://example.test/r.git\n" } },
        /Hook include\/remote closure requires reviewed activation/u,
      ],
      [
        "JSON hook remotes refused",
        { "lefthook.json": { text: '{"remotes":[{"git_url":"https://example.test/r.git"}]}' } },
        /Hook include\/remote closure requires reviewed activation/u,
      ],
      [
        "invalid bootstrap policyInputs",
        { ".superman/ci/bootstrap.json": { text: JSON.stringify({ policyInputs: ["../bad"] }) } },
        /Cannot establish reviewed policy input inventory/u,
      ],
      [
        "invalid superman.config.json protected paths",
        { "superman.config.json": { text: JSON.stringify({ paths: { protected: [123] } }) } },
        /Cannot establish configured protected paths/u,
      ],
      [
        "unknown-extension file imported from executable config scanned strictly",
        {
          "vitest.config.cjs": { text: 'require("./cfg/helper.data");\n' },
          "cfg/helper.data": { text: "export default process.env;\n" },
        },
        /Module-loader capabilities/u,
      ],
    ];

    for (const [label, files, pattern] of cases) {
      const { host } = revHost({ base: files });
      const result = await collectProtectedRevisions(cwd, ["base"], undefined, host);
      expect(result.errors.length, label).toBeGreaterThan(0);
      expect(result.errors.map((e: { message: string }) => e.message).join("\n"), label).toMatch(pattern);
    }
  });

  test("collectProtectedRevisions fails closed when the target revision cannot be read", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-fail-"));
    directories.push(cwd);
    const { host: missingHost } = revHost({});
    const missing = await collectProtectedRevisions(cwd, ["missing"], undefined, missingHost);
    expect(missing.errors).toEqual([{ file: "missing", message: "G4: Cannot read revision tree" }]);
  });

  test("unpackTarget normalizes undefined, bare ExecHost, and GitOptions", () => {
    expect(unpackTarget(undefined)).toEqual({});
    const dummyHost = responderHost([]).host;
    expect(unpackTarget(dummyHost)).toEqual({ host: dummyHost });
    expect(unpackTarget({ host: dummyHost })).toEqual({ host: dummyHost });
  });

  test("lsTreeEntries rejects malformed records and preserves paths with spaces", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-lstree-"));
    directories.push(cwd);
    for (const badStdout of [
      "100644 blob abc\0",
      "100644 blob abc extra\tfile.ts\0",
      " blob abc\tfile.ts\0",
      "100644  abc\tfile.ts\0",
      "100644 blob \tfile.ts\0",
      "100644 blob abc\t\0",
      "100644\tfile.ts\0",
    ]) {
      const badHost = responderHost([[({ args }) => args[0] === "ls-tree", { stdout: badStdout }]]).host;
      expect(await lsTreeEntries(cwd, "HEAD", badHost), badStdout).toBeUndefined();
    }
    const spacedHost = responderHost([
      [({ args }) => args[0] === "ls-tree", { stdout: "100644 blob abc\tdir/a b.ts\0" }],
    ]).host;
    expect(await lsTreeEntries(cwd, "HEAD", spacedHost)).toEqual([{ mode: "100644", oid: "abc", path: "dir/a b.ts" }]);
  });

  test("collectProtectedRevisions resolves stryker, deno, archgate, runtime, lock, .deno-version, cycle, and executable-to-JSON chains and leaves out look-alike files that are nested or suffixed", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-edge-"));
    directories.push(cwd);

    const { host: richHost } = revHost({
      base: {
        "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: "10.11.12-beta.1" } }) },
        "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
        "vitest.config.ts": { text: 'import "vitest/config";\nimport "./cfg/data.json";\nexport default {};\n' },
        "cfg/data.json": { text: JSON.stringify({ extends: "./next.yml" }) },
        "cfg/next.yml": { text: "# comment / slash allowed outside executable closure\n" },
        "tsconfig.json": {
          text: JSON.stringify({
            extends: "./cfg/cycle.json",
            references: [{ path: "cfg/ref-target.json" }],
            lock: "./ignored.lock",
          }),
        },
        "cfg/cycle.json": { text: JSON.stringify({ extends: "../tsconfig.json" }) },
        "cfg/ref-target.json": { text: "{}" },
        "stryker.config.json": {
          text: JSON.stringify({ tsconfigFile: "cfg/stryker-ts.json", vitest: {} }),
        },
        "sub/stryker.config.json": {
          text: JSON.stringify({ tsconfigFile: "./local-ts.json", vitest: { configFile: "./local-v.ts" } }),
        },
        "sub/local-ts.json": { text: "{}" },
        "sub/local-v.ts": { text: "export default {};\n" },
        "sub2/stryker.config.json": {
          text: JSON.stringify({ tsconfigFile: ".", vitest: { configFile: "cfg/root-v.ts" } }),
        },
        "sub2/tsconfig.json": { text: "{}" },
        "cfg/root-v.ts": { text: "export default {};\n" },
        "sub3/stryker.config.json": { text: JSON.stringify({ tsconfigFile: "dir/." }) },
        "dir/tsconfig.json": { text: "{}" },
        "cfg/stryker-ts.json": { text: "{}" },
        "deno.jsonc": { text: JSON.stringify({ lock: { path: "cfg/obj.lock" } }) },
        "sub/deno.json": {
          text: JSON.stringify({ importMap: "local-map.json", lock: "local.lock" }),
        },
        "sub/local-map.json": { text: "{}" },
        "sub/local.lock": { text: "{}" },
        "sub2/deno.json": { text: JSON.stringify({ lock: false }) },
        "sub3/deno.json": { text: JSON.stringify({ lock: { path: 123 } }) },
        "cfg/obj.lock": { text: "{}" },
        "deno.lock": { text: JSON.stringify({ version: "4", remote: {} }) },
        ".deno-version": { text: "2.9.8 # config: pinned\n" },
        "deno.lock.bak": { text: "{ bad" },
        ".deno-version.bak": { text: "config: bad\n" },
        "nested/.superman/runtime.json": { text: "{ bad" },
        ".superman/runtime.json.bak": { text: "{ bad" },
        ".superman/runtime-extra.json": { text: "{}" },
        "nested/.archgate/config.json": { text: "{ bad" },
        ".archgate/config.json.bak": { text: "{ bad" },
        ".archgate/config.json": { text: JSON.stringify({ include: ["part.json"] }) },
        ".archgate/part.json": { text: JSON.stringify({ include: ["leaf.json"] }) },
        ".archgate/leaf.json": { text: "{}" },
        ".superman/runtime.json": {
          text: JSON.stringify({
            declarations: "cfg/decl.json",
            importMap: "cfg/rt-map.json",
            lock: "cfg/rt.lock",
            inputs: ["deno.lock"],
          }),
        },
        "cfg/decl.json": { text: "{}" },
        "cfg/rt-map.json": { text: "{}" },
        "cfg/rt.lock": { text: "{}" },
        "lefthook.json": { text: JSON.stringify({ min_version: "2.2.2" }) },
        "lefthook.json.yml": { text: "min_version: 2.2.2\n" },
        "lefthook.ts.yml": { text: 'run: echo a/b\nimport "./cfg/non-exec.yml";\n' },
        "cfg/non-exec.yml": { text: "# / slash ok\n" },
        ".superman/ci/bootstrap.json": {
          text: JSON.stringify({
            tools: { vitest: "10.11.12-beta.1" },
            policyInputs: [".deno-version", "cfg/declared.yml"],
          }),
        },
        "cfg/declared.yml": { text: "# / slash ok for declared non-executable\n" },
        "lefthook.yml": { text: 'import "./cfg/hook-ref.ts";\n' },
        "cfg/hook-ref.ts": { text: "export const ok = 1;\n" },
        "superman.config.json": { text: "{}" },
      },
    });
    const fakeConfig = { paths: { protected: ["from-config/**"] } } as Parameters<typeof collectProtectedRevisions>[2];
    const rich = await collectProtectedRevisions(cwd, ["base"], fakeConfig, { host: richHost });
    expect(rich.errors).toEqual([]);
    expect(rich.globs).toContain("from-config/**");
    expect(rich.paths).toEqual(
      expect.arrayContaining([
        "cfg/stryker-ts.json",
        "cfg/root-v.ts",
        "cfg/ref-target.json",
        "cfg/cycle.json",
        "cfg/obj.lock",
        "cfg/rt-map.json",
        "cfg/rt.lock",
        "cfg/decl.json",
        "cfg/hook-ref.ts",
        "cfg/data.json",
        "cfg/next.yml",
        "cfg/non-exec.yml",
        "sub/local-ts.json",
        "sub/local-v.ts",
        "sub/local-map.json",
        "sub/local.lock",
        ".archgate/part.json",
        ".archgate/leaf.json",
        ".superman/runtime-extra.json",
      ]),
    );
    for (const nonRoot of [
      "deno.lock.bak",
      ".deno-version.bak",
      "nested/.superman/runtime.json",
      ".superman/runtime.json.bak",
      "nested/.archgate/config.json",
      ".archgate/config.json.bak",
    ]) {
      expect(rich.paths).not.toContain(nonRoot);
    }
  });

  test("collectProtectedRevisions keeps the root absent-bootstrap skip (nested-only parity follow-up) and tolerates non-object package.json", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-edge-"));
    directories.push(cwd);

    const { host: noBootstrapHost } = revHost({
      base: {
        "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: "5.0.5" } }) },
        "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
        "vitest.config.ts": { text: 'import "vitest/config";\nexport default {};\n' },
      },
    });
    expect((await collectProtectedRevisions(cwd, ["base"], undefined, noBootstrapHost)).errors).toEqual([]);

    const { host: arrPkgHost } = revHost({
      base: {
        "package.json": { text: "[]" },
        "tsconfig.json": { text: JSON.stringify({ extends: "./cfg/a.json" }) },
        "cfg/a.json": { text: "{}" },
      },
    });
    expect((await collectProtectedRevisions(cwd, ["base"], undefined, arrPkgHost)).errors).toEqual([]);
  });

  test("collectProtectedRevisions caches shared blob OIDs across revisions and sorts paths and errors deterministically", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-edge-"));
    directories.push(cwd);

    const cachedRev = revHost({
      base: { "z/tsconfig.json": { text: "{}" }, "a/tsconfig.json": { text: "{}" } },
      head: { "z/tsconfig.json": { text: "{}" }, "a/tsconfig.json": { text: "{}" } },
    });
    const cachedOut = await collectProtectedRevisions(cwd, ["base", "head"], undefined, cachedRev.host);
    expect(cachedOut.errors).toEqual([]);
    expect(cachedOut.paths).toEqual(["a/tsconfig.json", "z/tsconfig.json"]);
    expect(cachedRev.calls.filter((c) => c.args[0] === "show")).toHaveLength(1);

    const { host: sortErrHost } = revHost({
      base: {
        "z/tsconfig.json": { text: "{ bad" },
        "tsconfig.json": { text: JSON.stringify({ extends: "./wiki/bad.md" }) },
        "wiki/bad.md": { text: "target", mode: "120000" },
        "a/tsconfig.json": { text: "{ bad" },
      },
    });
    const sortErrOut = await collectProtectedRevisions(cwd, ["base"], undefined, sortErrHost);
    expect(sortErrOut.errors).toEqual([
      { file: "a/tsconfig.json", message: sortErrOut.errors[0].message },
      {
        file: "wiki/bad.md",
        message: "G4: Effective policy inputs must exist as regular files, not aliases or symlinks",
      },
      { file: "wiki/bad.md", message: "G4: Governing policy cannot live under writable knowledge roots" },
      { file: "z/tsconfig.json", message: sortErrOut.errors[3].message },
    ]);
  });

  test("collectProtectedRevisions fails closed on an unreadable pnpm-lock.yaml and on invalid ref, Deno, Stryker, runtime, hook, bootstrap, package, superman.config.json, knowledge-root policy, and executable chain inputs", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-edge-"));
    directories.push(cwd);

    const unreadableLockHost = responderHost([
      [
        ({ args }) => args[0] === "ls-tree",
        {
          stdout: [
            "100644 blob oid1\tpackage.json",
            "100644 blob oid2\tpnpm-lock.yaml",
            "100644 blob oid3\tvitest.config.ts",
          ].join("\0"),
        },
      ],
      [
        ({ args }) => args[0] === "show" && args[1] === "base:package.json",
        { stdout: JSON.stringify({ name: "demo", devDependencies: { vitest: "5.0.5" } }) },
      ],
      [({ args }) => args[0] === "show" && args[1] === "base:pnpm-lock.yaml", { status: 128 }],
      [
        ({ args }) => args[0] === "show" && args[1] === "base:vitest.config.ts",
        { stdout: 'import "vitest/config";\nexport default {};\n' },
      ],
    ]).host;
    const unreadableLockOut = await collectProtectedRevisions(cwd, ["base"], undefined, unreadableLockHost);
    expect(unreadableLockOut.errors.map((e: { message: string }) => e.message).join("\n")).toMatch(
      /Package policy resolution/u,
    );

    const errorCases: Array<[string, Record<string, FileSpec>, RegExp]> = [
      [
        "mixed extends array",
        { "tsconfig.json": { text: '{"extends":["./a.json",42]}' }, "a.json": { text: "{}" } },
        /Invalid policy extends/u,
      ],
      ["tsconfig extends //", { "tsconfig.json": { text: '{"extends":"//"}' } }, /Absolute\/URL policy inputs/u],
      ["tsconfig extends .", { "tsconfig.json": { text: '{"extends":"."}' } }, /Policy input escapes the repository/u],
      [
        "tsconfig extends ..",
        { "tsconfig.json": { text: '{"extends":".."}' } },
        /Policy input escapes the repository/u,
      ],
      ["empty string references", { "tsconfig.json": { text: '{"references":""}' } }, /Invalid compiler reference/u],
      ["non-array references", { "tsconfig.json": { text: '{"references":"bad"}' } }, /Invalid compiler reference/u],
      ["invalid importMap", { "deno.json": { text: '{"importMap":123}' } }, /Invalid policy importMap/u],
      [
        "absolute importMap",
        { "deno.json": { text: '{"importMap":"/etc/map.json"}' } },
        /Absolute\/URL policy inputs/u,
      ],
      [
        "unresolved relative importMap preserves single ./",
        { "deno.json": { text: '{"importMap":"./missing.json"}' } },
        /Unresolved local policy input \.\/missing\.json$/u,
      ],
      ["invalid deno.lock JSON", { "deno.lock": { text: "{ broken" } }, /Cannot establish effective policy/u],
      ["invalid tsconfigFile", { "stryker.config.json": { text: '{"tsconfigFile":123}' } }, /Invalid tsconfigFile/u],
      [
        "invalid vitest.configFile",
        { "stryker.config.json": { text: '{"vitest":{"configFile":123}}' } },
        /Invalid vitest configFile/u,
      ],
      [
        "invalid runtime manifests non-object",
        { ".superman/runtime.json": { text: '{"manifests":[]}' } },
        /Invalid runtime manifests/u,
      ],
      [
        "invalid runtime manifests non-string value",
        { ".superman/runtime.json": { text: '{"manifests":{"a":1}}' } },
        /Invalid runtime manifests/u,
      ],
      [
        "vitest.config.ts executable policy violation",
        { "vitest.config.ts": { text: "export default process.env;\n" } },
        /Module-loader capabilities/u,
      ],
      [
        "vitest.config.ts transitive non-JS executable chain",
        {
          "vitest.config.ts": { text: 'import "./cfg/step1.data";\nexport default {};\n' },
          "cfg/step1.data": { text: 'import "./step2.data";\n' },
          "cfg/step2.data": { text: "export default process.env;\n" },
        },
        /Module-loader capabilities/u,
      ],
      [
        "vitest.config.ts transitive .json.data executable chain",
        {
          "vitest.config.ts": { text: 'import "./cfg/step1.json.data";\nexport default {};\n' },
          "cfg/step1.json.data": { text: 'import "./step2.data";\n' },
          "cfg/step2.data": { text: "export default process.env;\n" },
        },
        /Module-loader capabilities/u,
      ],
      [
        "hook singular remote refused",
        { "lefthook.yml": { text: "remote:\n  - a\n" } },
        /Hook include\/remote closure/u,
      ],
      [
        "hook singular config refused",
        { "lefthook.yml": { text: "config: other.yml\n" } },
        /Hook include\/remote closure/u,
      ],
      [
        "hook spaced extends refused",
        { "lefthook.yml": { text: "extends : other.yml\n" } },
        /Hook include\/remote closure/u,
      ],
      [
        "bare fs import refused as filesystem",
        { "vitest.config.ts": { text: 'import "fs";\nexport default {};\n' } },
        /Filesystem policy loading/u,
      ],
      [
        "bare module import refused as module-loader",
        { "vitest.config.ts": { text: 'import "module";\nexport default {};\n' } },
        /Module-loader policy inputs/u,
      ],
      [
        "my-fs, fs-extra, my-module, module-extra, node:path refused as unreviewed package",
        { "vitest.config.ts": { text: 'import "my-fs";\nexport default {};\n' } },
        /Package policy resolution/u,
      ],
      [
        "fs-extra refused as unreviewed package",
        { "vitest.config.ts": { text: 'import "fs-extra";\nexport default {};\n' } },
        /Package policy resolution/u,
      ],
      [
        "my-module refused as unreviewed package",
        { "vitest.config.ts": { text: 'import "my-module";\nexport default {};\n' } },
        /Package policy resolution/u,
      ],
      [
        "module-extra refused as unreviewed package",
        { "vitest.config.ts": { text: 'import "module-extra";\nexport default {};\n' } },
        /Package policy resolution/u,
      ],
      [
        "node:path refused as unreviewed package (not URL)",
        { "vitest.config.ts": { text: 'import "node:path";\nexport default {};\n' } },
        /Package policy resolution/u,
      ],
      [
        "empty package name does not trigger local package alias",
        {
          "package.json": { text: JSON.stringify({ name: "" }) },
          "tsconfig.json": { text: '{"extends":""}' },
        },
        /Package policy resolution/u,
      ],
      [
        "missing package name does not treat undefined/cfg as local package alias",
        {
          "package.json": { text: "{}" },
          "vitest.config.ts": { text: 'import "undefined/cfg";\nexport default {};\n' },
        },
        /Package policy resolution/u,
      ],
      [
        "exact self-package name refused as local alias",
        {
          "package.json": { text: JSON.stringify({ name: "my-app" }) },
          "vitest.config.ts": { text: 'import "my-app";\nexport default {};\n' },
        },
        /Local package policy aliases/u,
      ],
      [
        "uppercase WIKI knowledge root refused",
        { "tsconfig.json": { text: '{"extends":"./WIKI/base.md"}' }, "WIKI/base.md": { text: "{}" } },
        /Governing policy cannot live under writable knowledge roots/u,
      ],
      [
        "evil-pkg refused even with valid package.json and lockfile",
        {
          "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: "5.0.5" } }) },
          "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
          "vitest.config.ts": { text: 'import "evil-pkg";\nexport default {};\n' },
        },
        /Package policy resolution/u,
      ],
      [
        "vitest/config with non-string vitest pin array refused",
        {
          "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: ["5.0.5"] } }) },
          "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
          "vitest.config.ts": { text: 'import "vitest/config";\nexport default {};\n' },
        },
        /Package policy resolution/u,
      ],
      [
        "vitest/config with semver build metadata refused",
        {
          "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: "5.0.5+meta" } }) },
          "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
          "vitest.config.ts": { text: 'import "vitest/config";\nexport default {};\n' },
        },
        /Package policy resolution/u,
      ],
      [
        "vitest/config with invalid prerelease chars refused",
        {
          "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: "5.0.5-!" } }) },
          "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
          "vitest.config.ts": { text: 'import "vitest/config";\nexport default {};\n' },
        },
        /Package policy resolution/u,
      ],
      [
        "vitest/config with symlinked pnpm-lock.yaml refused",
        {
          "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: "5.0.5" } }) },
          "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n", mode: "120000" },
          "vitest.config.ts": { text: 'import "vitest/config";\nexport default {};\n' },
        },
        /Package policy resolution/u,
      ],
      [
        "vitest/config with array package.json refused cleanly",
        {
          "package.json": { text: "[]" },
          "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
          "vitest.config.ts": { text: 'import "vitest/config";\nexport default {};\n' },
        },
        /Package policy resolution/u,
      ],
      [
        "vitest/config with package.json lacking devDependencies refused cleanly",
        {
          "package.json": { text: "{}" },
          "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
          "vitest.config.ts": { text: 'import "vitest/config";\nexport default {};\n' },
        },
        /Package policy resolution/u,
      ],
      [
        "vitest/config with array bootstrap.json refused cleanly",
        {
          "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: "5.0.5" } }) },
          "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
          ".superman/ci/bootstrap.json": { text: "[]" },
          "vitest.config.ts": { text: 'import "vitest/config";\nexport default {};\n' },
        },
        /Package policy resolution/u,
      ],
      [
        "vitest/config with bootstrap.json lacking tools refused cleanly",
        {
          "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: "5.0.5" } }) },
          "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
          ".superman/ci/bootstrap.json": { text: JSON.stringify({ policyInputs: [] }) },
          "vitest.config.ts": { text: 'import "vitest/config";\nexport default {};\n' },
        },
        /Package policy resolution/u,
      ],
      [
        "vitest/config in unreviewed config filename",
        {
          "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: "5.0.5" } }) },
          "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
          "vitest.config.custom.ts": { text: 'import "vitest/config";\nexport default {};\n' },
        },
        /Package policy resolution/u,
      ],
      [
        "vitest/config without package.json",
        {
          "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
          "vitest.config.ts": { text: 'import "vitest/config";\nexport default {};\n' },
        },
        /Package policy resolution/u,
      ],
      [
        "vitest/config without pnpm-lock.yaml",
        {
          "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: "5.0.5" } }) },
          "vitest.config.ts": { text: 'import "vitest/config";\nexport default {};\n' },
        },
        /Package policy resolution/u,
      ],
      [
        "vitest/config with blank pnpm-lock.yaml",
        {
          "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: "5.0.5" } }) },
          "pnpm-lock.yaml": { text: "   \n" },
          "vitest.config.ts": { text: 'import "vitest/config";\nexport default {};\n' },
        },
        /Package policy resolution/u,
      ],
      [
        "vitest/config with symlink bootstrap.json",
        {
          "package.json": { text: JSON.stringify({ name: "demo", devDependencies: { vitest: "5.0.5" } }) },
          "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
          ".superman/ci/bootstrap.json": {
            text: JSON.stringify({ tools: { vitest: "5.0.5" }, policyInputs: [] }),
            mode: "120000",
          },
          "vitest.config.ts": { text: 'import "vitest/config";\nexport default {};\n' },
        },
        /Package policy resolution/u,
      ],
      [
        "symlinked bootstrap.json with valid JSON body",
        { ".superman/ci/bootstrap.json": { text: JSON.stringify({ policyInputs: [] }), mode: "120000" } },
        /Cannot establish reviewed policy input inventory/u,
      ],
      [
        "bootstrap policyInputs with non-string array entry",
        { ".superman/ci/bootstrap.json": { text: JSON.stringify({ policyInputs: [["cfg/a.json"]] }) } },
        /Cannot establish reviewed policy input inventory/u,
      ],
      [
        "syntactically invalid superman.config.json",
        { "superman.config.json": { text: "{ broken" } },
        /Cannot establish configured protected paths/u,
      ],
      [
        "bootstrap policyInputs with empty string entry",
        { ".superman/ci/bootstrap.json": { text: JSON.stringify({ policyInputs: [""] }) } },
        /Cannot establish reviewed policy input inventory/u,
      ],
      [
        "bootstrap policyInputs with leading slash entry",
        { ".superman/ci/bootstrap.json": { text: JSON.stringify({ policyInputs: ["/abs.json"] }) } },
        /Cannot establish reviewed policy input inventory/u,
      ],
      [
        "bootstrap policyInputs with mixed valid and invalid entries",
        {
          ".superman/ci/bootstrap.json": { text: JSON.stringify({ policyInputs: ["cfg/a.json", "../bad"] }) },
          "cfg/a.json": { text: "{}" },
        },
        /Cannot establish reviewed policy input inventory/u,
      ],
      [
        "non-object superman.config.json",
        { "superman.config.json": { text: "[]" } },
        /Cannot establish configured protected paths/u,
      ],
      [
        "symlinked superman.config.json with valid JSON body",
        { "superman.config.json": { text: JSON.stringify({ paths: { protected: [] } }), mode: "120000" } },
        /Cannot establish configured protected paths/u,
      ],
      [
        "mixed protected array in superman.config.json",
        { "superman.config.json": { text: JSON.stringify({ paths: { protected: ["ok/**", 123] } }) } },
        /Cannot establish configured protected paths/u,
      ],
    ];
    for (const [label, files, pattern] of errorCases) {
      const { host } = revHost({ base: files });
      const res = await collectProtectedRevisions(cwd, ["base"], undefined, host);
      expect(res.errors.length, label).toBeGreaterThan(0);
      expect(res.errors.map((e: { message: string }) => e.message).join("\n"), label).toMatch(pattern);
    }
  });
  test("live repository HEAD configs and Deno runtime manifests pass cleanly", async () => {
    const liveRoot = process.env.SUPERMAN_REPO_ROOT?.trim() || process.cwd();
    const manifest = JSON.parse(
      execFileSync("git", ["-C", liveRoot, "show", "HEAD:.superman/release/manifest.json"], { encoding: "utf8" }),
    ) as { toolchain: { runtimeManifests: { declaration: string } } };
    const live = await collectProtectedRevisions(liveRoot, ["HEAD"], undefined, nodeHost());
    expect(live.errors).toEqual([]);
    expect(live.paths).toContain("vitest.config.ts");
    expect(live.paths).toContain("vitest.config.stryker.ts");
    expect(live.paths).toContain(manifest.toolchain.runtimeManifests.declaration);
  });

  test("fixture HEAD configs and Deno runtime manifests pass cleanly without reading live repository files", async () => {
    const runtimeDeclaration = "config/runtime-declaration.json";
    const { host } = revHost({
      HEAD: {
        "superman.config.json": { text: JSON.stringify({ paths: { protected: [] } }) },
        ".superman/ci/bootstrap.json": {
          text: JSON.stringify({
            version: 1,
            tools: { vitest: "5.1.2" },
            policyInputs: [
              "vitest.config.ts",
              "vitest.config.stryker.ts",
              "knip.json",
              ".superman/ci/mutation-dispositions.json",
            ],
          }),
        },
        ".superman/runtime.json": {
          text: JSON.stringify({
            manifests: { declaration: runtimeDeclaration },
          }),
        },
        [runtimeDeclaration]: { text: JSON.stringify({ version: 1, deno: "2.9.8" }) },
        "vitest.config.ts": { text: "export default {};\n" },
        "vitest.config.stryker.ts": { text: "export default {};\n" },
        "knip.json": { text: JSON.stringify({ entry: ["src/main.ts"] }) },
        ".superman/ci/mutation-dispositions.json": { text: JSON.stringify({ version: 1, dispositions: [] }) },
        "pnpm-lock.yaml": { text: "lockfileVersion: '9.0'\n" },
      },
    });
    const res = await collectProtectedRevisions("/virtual-fixture", ["HEAD"], undefined, host);
    expect(res.errors).toEqual([]);
    expect(res.paths).toContain("vitest.config.ts");
    expect(res.paths).toContain("vitest.config.stryker.ts");
    expect(res.paths).toContain(runtimeDeclaration);
  });

  test("reviews a complete declared nested Vitest workspace profile and keeps unrelated policy inputs inert when incomplete", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-nested-"));
    directories.push(cwd);
    const required = ["frontend/vitest.config.ts", "pnpm-workspace.yaml", "frontend/package.json", "pnpm-lock.yaml"];
    const lock = [
      "lockfileVersion: '9.0'",
      "",
      "importers:",
      "",
      "  .:",
      "    devDependencies:",
      "      vitest:",
      "        specifier: 5.1.2",
      "        version: 5.1.2",
      "",
      "  frontend:",
      "    devDependencies:",
      "      '@vitejs/plugin-vue':",
      "        specifier: 5.2.4",
      "        version: 5.2.4",
      "      c8:",
      "        specifier: 12.0.0",
      "        version: 12.0.0",
      "      vitest:",
      "        specifier: 5.1.2",
      "        version: 5.1.2",
      "",
    ].join("\n");
    const files = (): Record<string, FileSpec> => ({
      ".superman/ci/bootstrap.json": {
        text: JSON.stringify({
          version: 1,
          tools: { vitest: "5.1.2", c8: "12.0.0" },
          policyInputs: [...required, "unrelated.json"],
        }),
      },
      "unrelated.json": { text: "{}" },
      "pnpm-workspace.yaml": { text: "packages:\n  - frontend\n" },
      "frontend/package.json": {
        text: JSON.stringify({
          name: "frontend",
          devDependencies: { vitest: "5.1.2", "@vitejs/plugin-vue": "5.2.4", c8: "12.0.0" },
        }),
      },
      "pnpm-lock.yaml": { text: lock },
      "frontend/vitest.config.ts": {
        text: [
          'import { defineConfig } from "vitest/config";',
          'import vue from "@vitejs/plugin-vue";',
          'import { resolve } from "node:path";',
          'export default defineConfig({ plugins: [vue()], resolve: { alias: { "@": resolve("src") } } });',
        ].join("\n"),
      },
    });

    const complete = await collectProtectedRevisions(cwd, ["base"], undefined, revHost({ base: files() }).host);
    expect(complete.errors).toEqual([]);
    expect(complete.paths).toEqual(expect.arrayContaining([...required, "unrelated.json"]));

    const peerCases: Array<[string, Record<string, FileSpec>]> = [
      [
        "single and multiple peer suffixes",
        {
          ...files(),
          "pnpm-lock.yaml": {
            text: [
              "lockfileVersion: '9.0'",
              "",
              "importers:",
              "",
              "  frontend:",
              "    devDependencies:",
              "      '@vitejs/plugin-vue':",
              "        specifier: 5.2.4",
              "        version: 5.2.4(vite@8.3.7)(vue@3.5.0)",
              "      vitest:",
              "        specifier: 5.1.2",
              "        version: 5.1.2(vite@8.3.7)",
              "",
            ].join("\n"),
          },
        },
      ],
      [
        "nested peer suffix",
        {
          ...files(),
          "pnpm-lock.yaml": {
            text: [
              "lockfileVersion: '9.0'",
              "",
              "importers:",
              "",
              "  frontend:",
              "    devDependencies:",
              "      '@vitejs/plugin-vue':",
              "        specifier: 5.2.4",
              "        version: 5.2.4(vite@8.3.7(@types/node@22.10.0))",
              "      vitest:",
              "        specifier: 5.1.2",
              "        version: 5.1.2(vite@8.3.7(@types/node@22.10.0)(jiti@2.7.0))",
              "",
            ].join("\n"),
          },
        },
      ],
      [
        "exact prerelease pin with matching peer suffix",
        {
          ...files(),
          ".superman/ci/bootstrap.json": {
            text: JSON.stringify({
              version: 1,
              tools: { vitest: "5.1.2-rc.1", c8: "12.0.0" },
              policyInputs: [...required, "unrelated.json"],
            }),
          },
          "frontend/package.json": {
            text: JSON.stringify({
              name: "frontend",
              devDependencies: { vitest: "5.1.2-rc.1", "@vitejs/plugin-vue": "5.2.4", c8: "12.0.0" },
            }),
          },
          "pnpm-lock.yaml": {
            text: [
              "lockfileVersion: '9.0'",
              "",
              "importers:",
              "",
              "  frontend:",
              "    devDependencies:",
              "      '@vitejs/plugin-vue':",
              "        specifier: 5.2.4",
              "        version: 5.2.4",
              "      vitest:",
              "        specifier: 5.1.2-rc.1",
              "        version: 5.1.2-rc.1(vite@8.3.7)",
              "",
            ].join("\n"),
          },
        },
      ],
    ];
    for (const [label, fixture] of peerCases) {
      const peerOut = await collectProtectedRevisions(cwd, ["base"], undefined, revHost({ base: fixture }).host);
      expect(peerOut.errors, label).toEqual([]);
      expect(peerOut.paths, label).toEqual(expect.arrayContaining(required));
    }

    const withFilteredImporter = files();
    withFilteredImporter["frontend/vitest.config.ts"] = {
      text: [
        'import { defineConfig } from "vitest/config";',
        'import { checkCoverage } from "c8";',
        "export default defineConfig({ plugins: [checkCoverage] });",
      ].join("\n"),
    };
    const filtered = await collectProtectedRevisions(
      cwd,
      ["base"],
      undefined,
      revHost({ base: withFilteredImporter }).host,
    );
    expect(filtered.errors).toEqual([]);

    const refusals: Array<[string, Record<string, FileSpec>]> = [];
    for (const omitted of required) {
      const incomplete = files();
      const bootstrap = JSON.parse(incomplete[".superman/ci/bootstrap.json"]?.text ?? "{}");
      bootstrap.policyInputs = bootstrap.policyInputs.filter((path: string) => path !== omitted);
      incomplete[".superman/ci/bootstrap.json"] = { text: JSON.stringify(bootstrap) };
      refusals.push([`missing declaration ${omitted}`, incomplete]);
    }
    refusals.push([
      "no declaration",
      (() => {
        const f = files();
        const bootstrap = JSON.parse(f[".superman/ci/bootstrap.json"]?.text ?? "{}");
        bootstrap.policyInputs = ["unrelated.json"];
        f[".superman/ci/bootstrap.json"] = { text: JSON.stringify(bootstrap) };
        return f;
      })(),
    ]);
    refusals.push([
      "workspace file only declaration",
      (() => {
        const f = files();
        const bootstrap = JSON.parse(f[".superman/ci/bootstrap.json"]?.text ?? "{}");
        bootstrap.policyInputs = ["pnpm-workspace.yaml"];
        f[".superman/ci/bootstrap.json"] = { text: JSON.stringify(bootstrap) };
        return f;
      })(),
    ]);
    refusals.push([
      "missing bootstrap",
      (() => {
        const f = files();
        delete f[".superman/ci/bootstrap.json"];
        return f;
      })(),
    ]);
    refusals.push([
      "non-normalized declaration",
      (() => {
        const f = files();
        const bootstrap = JSON.parse(f[".superman/ci/bootstrap.json"]?.text ?? "{}");
        bootstrap.policyInputs = [
          "./frontend/vitest.config.ts",
          "pnpm-workspace.yaml",
          "frontend/package.json",
          "pnpm-lock.yaml",
        ];
        f[".superman/ci/bootstrap.json"] = { text: JSON.stringify(bootstrap) };
        return f;
      })(),
    ]);
    for (const [label, fixture] of refusals) {
      const out = await collectProtectedRevisions(cwd, ["base"], undefined, revHost({ base: fixture }).host);
      expect(out.errors.length, label).toBeGreaterThan(0);
      expect(out.errors.map((e: { message: string }) => e.message).join("\n"), label).toMatch(
        /Package policy resolution requires reviewed input modeling/u,
      );
    }
  });

  test("fails closed on malformed or incomplete nested Vitest workspace evidence and the HR-shaped root-only layout", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-nested-neg-"));
    directories.push(cwd);
    const required = ["frontend/vitest.config.ts", "pnpm-workspace.yaml", "frontend/package.json", "pnpm-lock.yaml"];
    const baseFiles = (): Record<string, FileSpec> => ({
      ".superman/ci/bootstrap.json": {
        text: JSON.stringify({ version: 1, tools: { vitest: "5.1.2" }, policyInputs: required }),
      },
      "pnpm-workspace.yaml": { text: "packages:\n  - frontend\n" },
      "frontend/package.json": {
        text: JSON.stringify({
          name: "frontend",
          devDependencies: { vitest: "5.1.2", "@vitejs/plugin-vue": "5.2.4" },
        }),
      },
      "pnpm-lock.yaml": {
        text: [
          "lockfileVersion: '9.0'",
          "",
          "importers:",
          "",
          "  frontend:",
          "    devDependencies:",
          "      '@vitejs/plugin-vue':",
          "        specifier: 5.2.4",
          "        version: 5.2.4",
          "      vitest:",
          "        specifier: 5.1.2",
          "        version: 5.1.2",
          "",
        ].join("\n"),
      },
      "frontend/vitest.config.ts": {
        text: 'import { defineConfig } from "vitest/config";\nimport vue from "@vitejs/plugin-vue";\nexport default defineConfig({ plugins: [vue()] });\n',
      },
    });
    const mutate = (change: (f: Record<string, FileSpec>) => void): Record<string, FileSpec> => {
      const f = baseFiles();
      change(f);
      return f;
    };
    const cases: Array<[string, Record<string, FileSpec>, RegExp]> = [
      [
        "malformed policyInputs retains inventory error",
        mutate((f) => {
          f[".superman/ci/bootstrap.json"] = {
            text: JSON.stringify({ tools: { vitest: "5.1.2" }, policyInputs: "../bad" }),
          };
        }),
        /Cannot establish reviewed policy input inventory/u,
      ],
      [
        "non-array policyInputs retains inventory error",
        mutate((f) => {
          f[".superman/ci/bootstrap.json"] = {
            text: JSON.stringify({ tools: { vitest: "5.1.2" }, policyInputs: "frontend" }),
          };
        }),
        /Cannot establish reviewed policy input inventory/u,
      ],
      [
        "missing bootstrap tool anchor",
        mutate((f) => {
          f[".superman/ci/bootstrap.json"] = { text: JSON.stringify({ tools: {}, policyInputs: required }) };
        }),
        /Package policy resolution/u,
      ],
      [
        "mismatched bootstrap tool anchor",
        mutate((f) => {
          f[".superman/ci/bootstrap.json"] = {
            text: JSON.stringify({ tools: { vitest: "5.1.3" }, policyInputs: required }),
          };
        }),
        /Package policy resolution/u,
      ],
      [
        "missing workspace cover",
        mutate((f) => {
          f["pnpm-workspace.yaml"] = { text: "packages:\n  - docs\n" };
        }),
        /Package policy resolution/u,
      ],
      [
        "malformed workspace declaration",
        mutate((f) => {
          f["pnpm-workspace.yaml"] = { text: "packages:\n  - ../escape\n" };
        }),
        /Package policy resolution/u,
      ],
      [
        "range manifest pin",
        mutate((f) => {
          f["frontend/package.json"] = {
            text: JSON.stringify({ devDependencies: { vitest: "^5.1.2", "@vitejs/plugin-vue": "5.2.4" } }),
          };
        }),
        /Package policy resolution/u,
      ],
      [
        "missing manifest package",
        mutate((f) => {
          f["frontend/package.json"] = {
            text: JSON.stringify({ devDependencies: { vitest: "5.1.2" } }),
          };
        }),
        /Package policy resolution/u,
      ],
      [
        "lock specifier mismatch",
        mutate((f) => {
          f["pnpm-lock.yaml"] = {
            text: (f["pnpm-lock.yaml"]?.text ?? "").replace(
              "specifier: 5.1.2\n        version: 5.1.2",
              "specifier: 5.1.3\n        version: 5.1.2",
            ),
          };
        }),
        /Package policy resolution/u,
      ],
      [
        "lock resolved version mismatch",
        mutate((f) => {
          f["pnpm-lock.yaml"] = {
            text: (f["pnpm-lock.yaml"]?.text ?? "").replace("version: 5.1.2", "version: 5.1.3"),
          };
        }),
        /Package policy resolution/u,
      ],
      [
        "missing lock importer",
        mutate((f) => {
          f["pnpm-lock.yaml"] = {
            text: "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    devDependencies:\n      vitest:\n        specifier: 5.1.2\n        version: 5.1.2\n",
          };
        }),
        /Package policy resolution/u,
      ],
      [
        "malformed lockfile",
        mutate((f) => {
          f["pnpm-lock.yaml"] = { text: "lockfileVersion: '6.0'\nimporters:\n" };
        }),
        /Package policy resolution/u,
      ],
      [
        "unlisted package",
        mutate((f) => {
          f["frontend/vitest.config.ts"] = {
            text: 'import { defineConfig } from "vitest/config";\nimport vue from "@vitejs/plugin-vue";\nimport missing from "unlisted-pkg";\nexport default defineConfig({ plugins: [vue(), missing] });\n',
          };
        }),
        /Package policy resolution/u,
      ],
      [
        "escaped nested import",
        mutate((f) => {
          f["frontend/vitest.config.ts"] = {
            text: 'import { defineConfig } from "vitest/config";\nexport default defineConfig({ define: { escaped: "vitest/../unlisted/package.json" } });\nimport "vitest/../unlisted/package.json";\n',
          };
        }),
        /Escaped policy identities require reviewed input modeling/u,
      ],
      [
        "unreviewed node builtin subpath",
        mutate((f) => {
          f["frontend/vitest.config.ts"] = {
            text: 'import { defineConfig } from "vitest/config";\nimport strict from "node:assert/strict";\nexport default defineConfig({ plugins: [strict] });\n',
          };
        }),
        /node builtin is not reviewed/u,
      ],
      [
        "bare path import even with declared pin",
        mutate((f) => {
          f["frontend/package.json"] = {
            text: JSON.stringify({
              devDependencies: { vitest: "5.1.2", "@vitejs/plugin-vue": "5.2.4", path: "0.0.0" },
            }),
          };
          f["pnpm-lock.yaml"] = {
            text: `${f["pnpm-lock.yaml"]?.text ?? ""}      path:\n        specifier: 0.0.0\n        version: 0.0.0\n`,
          };
          f["frontend/vitest.config.ts"] = {
            text: 'import { defineConfig } from "vitest/config";\nimport vue from "@vitejs/plugin-vue";\nimport path from "path";\nexport default defineConfig({ plugins: [vue()], resolve: { alias: { "@": path.resolve("src") } } });\n',
          };
        }),
        /Package policy resolution/u,
      ],
      [
        "symlinked manifest evidence",
        mutate((f) => {
          f["frontend/package.json"] = { ...(f["frontend/package.json"] as FileSpec), mode: "120000" };
        }),
        /regular files, not aliases or symlinks/u,
      ],
      [
        "missing manifest file",
        mutate((f) => {
          delete f["frontend/package.json"];
        }),
        /regular files, not aliases or symlinks/u,
      ],
      [
        "missing workspace file",
        mutate((f) => {
          delete f["pnpm-workspace.yaml"];
        }),
        /regular files, not aliases or symlinks/u,
      ],
      [
        "missing lockfile",
        mutate((f) => {
          delete f["pnpm-lock.yaml"];
        }),
        /regular files, not aliases or symlinks/u,
      ],
    ];
    for (const [label, fixture, pattern] of cases) {
      const out = await collectProtectedRevisions(cwd, ["base"], undefined, revHost({ base: fixture }).host);
      expect(out.errors.length, label).toBeGreaterThan(0);
      expect(out.errors.map((e: { message: string }) => e.message).join("\n"), label).toMatch(pattern);
    }

    const hr = {
      "frontend/package.json": {
        text: JSON.stringify({
          name: "skillforge-frontend",
          devDependencies: { vitest: "^1.3.1", "@vitejs/plugin-vue": "^5.0.4" },
        }),
      },
      "frontend/package-lock.json": {
        text: JSON.stringify({ name: "skillforge-frontend", lockfileVersion: 3 }),
      },
      "docs/package-lock.json": { text: "{}" },
      "frontend/vitest.config.ts": {
        text: 'import { defineConfig } from "vitest/config";\nimport vue from "@vitejs/plugin-vue";\nimport { resolve } from "path";\nexport default defineConfig({ plugins: [vue()], resolve: { alias: { "@": resolve(__dirname, "src") } } });\n',
      },
    };
    const hrOut = await collectProtectedRevisions(cwd, ["base"], undefined, revHost({ base: hr }).host);
    expect(hrOut.errors.length).toBeGreaterThan(0);
    expect(hrOut.errors.map((e: { message: string }) => e.message).join("\n")).toMatch(
      /Package policy resolution requires reviewed input modeling/u,
    );
  });
});
