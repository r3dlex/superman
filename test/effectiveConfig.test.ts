import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { effectiveProtectedPaths, parseJsonc, resolveEffectiveProtected } from "../src/gates/effectiveConfig.ts";
import { responderHost } from "./support/execHost.ts";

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

  test("handles missing index or unborn HEAD and caches shared blob OIDs across trees", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-eff-cache-"));
    directories.push(cwd);

    // 1. Unreadable index (staged === undefined) still reads HEAD cleanly.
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

    // 2. Unborn HEAD (headTree === undefined) still reads staged index cleanly.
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

    // 3. Shared OIDs across :0 and HEAD spawn `git show` once per unique OID and skip missing targets without spawning.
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
