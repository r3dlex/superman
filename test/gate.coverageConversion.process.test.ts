import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { CONVERSION_HOST } from "../src/gates/coverage/hosts.ts";
import { linkInstalledPackages, ownedDirectory, readJsonFile, writeTree } from "./support/coverageFixture.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const REPOSITORY = resolve(import.meta.dirname, "..");
const DENO = process.env.SUPERMAN_DENO_BIN || "deno";
const METADATA = "\n// denoCacheMetadata=";
const MAP_COMMENT = "//# sourceMappingURL=";
const DATA_URI = "data:application/json;base64,";

type SourceMap = Record<string, unknown>;

function encode(text: string): string {
  return Buffer.from(text).toString("base64");
}

function splitEmit(serialized: string): { code: string; map: SourceMap; metadata: string } {
  const end = serialized.lastIndexOf(METADATA);
  const start = serialized.lastIndexOf(MAP_COMMENT, end);
  const encoded = serialized.slice(start + MAP_COMMENT.length + DATA_URI.length, end).trim();
  return {
    code: serialized.slice(0, start),
    map: JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as SourceMap,
    metadata: serialized.slice(end),
  };
}

function withComment(serialized: string, comment: string): string {
  const { code, metadata } = splitEmit(serialized);
  return `${code}${comment}${metadata}`;
}

function withMap(serialized: string, change: SourceMap): string {
  const map = { ...splitEmit(serialized).map, ...change };
  return withComment(serialized, inlineMap(map));
}

function profile(url: string, endOffset: number, count = 1) {
  return {
    scriptId: "1",
    url,
    functions: [{ functionName: "", isBlockCoverage: true, ranges: [range(endOffset, count)] }],
  };
}

function range(endOffset: number, count: number) {
  return { startOffset: 0, endOffset, count };
}

function inlineMap(map: SourceMap): string {
  return `${MAP_COMMENT}${DATA_URI}${encode(JSON.stringify(map))}`;
}

describe("the coverage conversion program", { timeout: 120_000 }, () => {
  let root = "";
  let member = "";
  let tool = "";
  let source = "";
  let emitPath = "";
  let genuine = "";

  beforeAll(() => {
    root = ownedDirectory("superman-coverage-conversion-");
    member = join(root, "lib/member.ts");
    tool = join(root, "tools/tool.ts");
    source = join(root, "src/a.ts");
    writeTree(root, {
      "lib/member.ts": "export function pick(flag: boolean): number {\n  return flag ? 1 : 2;\n}\n",
      "tools/tool.ts": "export function tool(flag: boolean): number {\n  return flag ? 1 : 2;\n}\n",
      "src/a.ts": "export const a = 1;\n",
    });
    linkInstalledPackages(REPOSITORY, root);
    const cache = ownedDirectory("superman-coverage-emit-");
    const flags = ["cache", "--no-config", "--no-lock", "--no-npm", "--no-remote"];
    const emitted = spawnSync(DENO, [...flags, member], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, DENO_DIR: cache, DENO_NO_UPDATE_CHECK: "1", DENO_NO_PACKAGE_JSON: "1" },
    });
    emitPath = join("gen", "file", `${member.slice(1)}.js`);
    if (emitted.status !== 0) throw new Error(`the emit failed: ${emitted.stderr}`);
    genuine = readFileSync(join(cache, emitPath), "utf8");
  });

  function convert(payload: Record<string, unknown>) {
    const output = join(mkdtempSync(join(root, "run-")), "reports");
    const input = {
      root,
      output,
      tracked: ["lib/member.ts", "tools/tool.ts", "src/a.ts"],
      allowed: ["lib/member.ts", "tools/tool.ts", "src/a.ts"],
      deno: null,
      node: null,
      product: null,
      ...payload,
    };
    const result = spawnSync("node", ["--input-type=module", "--eval", CONVERSION_HOST], {
      cwd: root,
      encoding: "utf8",
      input: JSON.stringify(input),
      timeout: 50_000,
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, output };
  }

  function rawDirectory(files: Record<string, unknown>): string {
    const directory = mkdtempSync(join(root, "raw-"));
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(directory, name), typeof content === "string" ? content : JSON.stringify(content));
    }
    return directory;
  }

  function convertEmit(prepare: (emit: string) => void, raw: Record<string, unknown> = {}) {
    const emitted = mkdtempSync(join(root, "emit-"));
    const emit = join(emitted, emitPath);
    mkdirSync(dirname(emit), { recursive: true });
    prepare(emit);
    return convert({ deno: { raw: rawDirectory(raw), emitted, files: [member] } });
  }

  function convertNode(raw: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    return convert({ node: { raw: rawDirectory(raw), files: [tool] }, ...extra });
  }

  function convertProduct(report: unknown, extra: Record<string, unknown> = {}) {
    const path = join(rawDirectory({ "report.json": report }), "report.json");
    return convert({ product: { report: path, files: [source] }, ...extra });
  }

  function emptyEntry(path: string) {
    return { path, statementMap: {}, fnMap: {}, branchMap: {}, s: {}, f: {}, b: {} };
  }

  test("counts a module that no suite loaded from its genuine emit", () => {
    const { status, stderr, output } = convertEmit((emit) => writeFileSync(emit, genuine));
    expect(status, stderr).toBe(0);
    expect(readJsonFile(join(output, "deno/coverage-summary.json"))[member]).toMatchObject({
      functions: { total: 1, covered: 0, skipped: 0, pct: 0 },
      branches: { total: 2, covered: 0, skipped: 0, pct: 0 },
    });
  });

  test.each<[string, (serialized: string) => string, string]>([
    [
      "holds other source text",
      (text) => withMap(text, { sourcesContent: ["export const tampered = true;\n"] }),
      "Coverage executed transformation does not match original bytes",
    ],
    [
      "has no cache metadata",
      (text) => text.slice(0, text.lastIndexOf(METADATA)),
      "Coverage executed transformation has no cache metadata",
    ],
    [
      "is empty before its metadata",
      (text) => ` \n${splitEmit(text).metadata}`,
      "Coverage executed transformation is empty",
    ],
    [
      "has only a decoy instead of an inline source map",
      (text) => withComment(text, `const decoy = "# sourceMappingURL=${DATA_URI}e30=";`),
      "Coverage executed transformation has no inline source map",
    ],
    [
      "has a corrupt base64 source map",
      (text) => withComment(text, `${MAP_COMMENT}${DATA_URI}${encode(JSON.stringify(splitEmit(text).map))}!!!`),
      "Coverage executed source map is not base64 encoded",
    ],
    [
      "has a base64 source map without its padding",
      (text) => withComment(text, `${MAP_COMMENT}${DATA_URI}e30`),
      "Coverage executed source map is not base64 encoded",
    ],
    [
      "has a base64 source map with stray bits",
      (text) => withComment(text, `${MAP_COMMENT}${DATA_URI}e31=`),
      "Coverage executed source map is not base64 encoded",
    ],
    [
      "names a remote source map",
      (text) => withComment(text, `${MAP_COMMENT}https://maps.invalid/map;base64,e30=`),
      "Coverage executed source map is not base64 encoded",
    ],
    [
      "has a source map that is not JSON",
      (text) => withComment(text, `${MAP_COMMENT}${DATA_URI}${encode("{broken")}`),
      "Coverage executed source map is malformed",
    ],
    [
      "has a source map of another version",
      (text) => withMap(text, { version: 2 }),
      "Coverage executed source map is not a version 3 map",
    ],
    [
      "embeds no source text",
      (text) => withMap(text, { sourcesContent: undefined }),
      "Coverage executed transformation does not bind exactly one original source",
    ],
    [
      "declares a source root",
      (text) => withMap(text, { sourceRoot: "/other/" }),
      "Coverage executed source map has unsupported sourceRoot",
    ],
    [
      "has no mappings for its statements",
      (text) => withMap(text, { mappings: "" }),
      "Coverage executed source map dropped",
    ],
    [
      "has corrupt mappings",
      (text) => withMap(text, { mappings: "AAAA;!@#$" }),
      "Coverage executed source map has invalid mappings",
    ],
    [
      "has an empty segment in its mappings",
      (text) => withMap(text, { mappings: "AAAA,,AAAA" }),
      "Coverage executed source map has invalid mappings",
    ],
    [
      "has a foreign character inside a mapping",
      (text) => withMap(text, { mappings: "AAA!A" }),
      "Coverage executed source map has invalid mappings",
    ],
    [
      "has a truncated number in its mappings",
      (text) => withMap(text, { mappings: "AAAg" }),
      "Coverage executed source map has invalid mappings",
    ],
    [
      "has an overlong number in its mappings",
      (text) => withMap(text, { mappings: "AAAgggggggA" }),
      "Coverage executed source map has invalid mappings",
    ],
    [
      "has a mapping with two numbers",
      (text) => withMap(text, { mappings: "AA" }),
      "Coverage executed source map has invalid mappings",
    ],
    [
      "maps a name that it does not list",
      (text) => withMap(text, { names: [], mappings: "AAAAA" }),
      "Coverage executed source map has invalid mappings",
    ],
    [
      "maps a column before its own line starts",
      (text) => withMap(text, { mappings: "DAAA" }),
      "Coverage executed source map maps outside executed transformation",
    ],
    [
      "maps a source that it does not list",
      (text) => withMap(text, { mappings: "ACAA" }),
      "Coverage executed source map does not point at the original file",
    ],
    [
      "maps a line outside the original source",
      (text) => withMap(text, { mappings: "AAgHAA" }),
      "Coverage executed source map maps outside original source",
    ],
    [
      "maps more lines than it has",
      (text) => withMap(text, { mappings: `${";".repeat(1_000)}AAAA` }),
      "Coverage executed source map maps outside executed transformation",
    ],
  ])("refuses an emit that %s", (_label, tamper, message) => {
    const tampered = tamper(genuine);
    expect(tampered).not.toBe(genuine);
    const { status, stderr, output } = convertEmit((emit) => writeFileSync(emit, tampered));
    expect(status).toBe(1);
    expect(stderr).toContain(`${message}`);
    expect(existsSync(output)).toBe(false);
  });

  test("refuses an emit whose source map names another file", () => {
    const { status, stderr } = convertEmit((emit) => {
      writeFileSync(emit, withMap(genuine, { sources: [pathToFileURL(tool).href] }));
    });
    expect(status).toBe(1);
    expect(stderr).toContain(`Coverage executed source map does not point at the original file: ${member}`);
  });

  test("refuses a member whose path is not in its normal form", () => {
    const emitted = mkdtempSync(join(root, "emit-"));
    mkdirSync(dirname(join(emitted, emitPath)), { recursive: true });
    writeFileSync(join(emitted, emitPath), genuine);
    const files = [`${root}/lib/./member.ts`];
    const { status, stderr } = convert({ deno: { raw: rawDirectory({}), emitted, files } });
    expect(status).toBe(1);
    expect(stderr).toContain(`Coverage conversion did not bind exact original source: ${member}`);
  });

  test.each<[string, (emit: string) => void]>([
    ["absent", () => {}],
    [
      "a symbolic link to a genuine emit",
      (emit) => {
        writeFileSync(`${emit}.real`, genuine);
        symlinkSync(`${emit}.real`, emit);
      },
    ],
  ])("refuses an emit that is %s", (_label, prepare) => {
    const { status, stderr } = convertEmit(prepare);
    expect(status).toBe(1);
    expect(stderr).toContain(`Coverage executed transformation is missing: ${member}`);
  });

  test("refuses a deno profile whose range ends beyond the executed code", () => {
    const url = pathToFileURL(member).href;
    const { status, stderr } = convertEmit((emit) => writeFileSync(emit, genuine), {
      "oversized.json": profile(url, 99_999_999),
    });
    expect(status).toBe(1);
    expect(stderr).toContain(`Coverage range exceeds executed transformation: ${member}`);
  });

  test.each<[string, unknown, string]>([
    ["is truncated", '{"scriptId":', "SyntaxError"],
    ["has no function list", { url: "file:///elsewhere.ts" }, "Coverage has invalid native V8 evidence"],
    ["has no script address", { functions: [] }, "Coverage has invalid native V8 script identity"],
  ])("refuses a deno profile that %s", (_label, content, message) => {
    const { status, stderr } = convertEmit((emit) => writeFileSync(emit, genuine), { "profile.json": content });
    expect(status).toBe(1);
    expect(stderr).toContain(message);
  });

  test("counts what a node profile executed", () => {
    const url = pathToFileURL(tool).href;
    const { status, stderr, output } = convertNode({ "one.json": { result: [profile(url, 80)] } });
    expect(status, stderr).toBe(0);
    expect(readJsonFile(join(output, "node/coverage-summary.json")).total).toMatchObject({
      functions: { total: 1, covered: 1, skipped: 0, pct: 100 },
    });
  });

  test.each<[string, Record<string, unknown>, string]>([
    ["no profile exists", {}, "Coverage has missing native V8 evidence"],
    ["a profile is truncated", { "one.json": '{"result": [' }, "SyntaxError"],
    ["a profile has no result list", { "one.json": {} }, "Coverage has invalid native V8 evidence"],
    [
      "a profile lists something else than a script",
      { "one.json": { result: [7] } },
      "Coverage has invalid native V8 evidence",
    ],
  ])("refuses the node evidence when %s", (_label, raw, message) => {
    const { status, stderr } = convertNode(raw);
    expect(status).toBe(1);
    expect(stderr).toContain(message);
  });

  test.each<[string, (value: number) => Record<string, unknown>]>([
    ["starts before the code", () => ({ startOffset: -1, endOffset: 1, count: 1 })],
    ["ends before it starts", () => ({ startOffset: 2, endOffset: 1, count: 1 })],
    ["has a negative count", () => ({ startOffset: 0, endOffset: 1, count: -1 })],
    ["has a fractional end", () => ({ startOffset: 0, endOffset: 1.5, count: 1 })],
  ])("refuses a node profile with a range that %s", (_label, invalid) => {
    const script = profile(pathToFileURL(tool).href, 1);
    const functions = [{ functionName: "", isBlockCoverage: true, ranges: [invalid(0)] }];
    const { status, stderr } = convertNode({ "one.json": { result: [{ ...script, functions }] } });
    expect(status).toBe(1);
    expect(stderr).toContain(`Coverage range exceeds executed transformation: ${tool}`);
  });

  test.each<[string, unknown]>([
    ["an empty entry", null],
    ["a function without ranges", { functionName: "", isBlockCoverage: true }],
  ])("refuses a deno profile whose function list holds %s", (_label, entry) => {
    const script = { ...profile(pathToFileURL(member).href, 1), functions: [entry] };
    const { status, stderr } = convertEmit((emit) => writeFileSync(emit, genuine), { "profile.json": script });
    expect(status).toBe(1);
    expect(stderr).toMatch(/^TypeError: .*\n\s+at normalizeFunctionCov /mu);
  });

  test("refuses a node source whose inline source map names another file", () => {
    const mapped = join(root, "tools/mapped.ts");
    const map = { version: 3, sources: ["other.ts"], sourcesContent: [""], names: [], mappings: "AAAA" };
    writeFileSync(mapped, `export const mapped = 1;\n${inlineMap(map)}\n`);
    const { status, stderr } = convert({
      node: { raw: rawDirectory({ "one.json": { result: [] } }), files: [mapped] },
    });
    expect(status).toBe(1);
    expect(stderr).toContain(`Coverage conversion did not bind exact original source: ${join(root, "tools/other.ts")}`);
  });

  test("refuses an inventory that lists one file twice", () => {
    const { status, stderr } = convert({
      node: { raw: rawDirectory({ "one.json": { result: [] } }), files: [tool, tool] },
    });
    expect(status).toBe(1);
    expect(stderr).toContain("Coverage report does not match expected inventory files");
  });

  test("refuses a profile of repository code that the scope does not model", () => {
    const stray = pathToFileURL(join(root, "tools/stray.ts")).href;
    const { status, stderr } = convertNode({ "one.json": { result: [profile(stray, 1)] } });
    expect(status).toBe(1);
    expect(stderr).toContain("Coverage scope does not model repository runtime code: tools/stray.ts");
  });

  test("refuses a profile of a tracked file below a node_modules directory", () => {
    const vendored = "vendor/node_modules/x/index.js";
    const raw = { "one.json": { result: [profile(pathToFileURL(join(root, vendored)).href, 1)] } };
    expect(convertNode(raw).status).toBe(0);
    const { status, stderr } = convertNode(raw, { tracked: ["tools/tool.ts", vendored] });
    expect(status).toBe(1);
    expect(stderr).toContain(`Coverage scope does not model repository runtime code: ${vendored}`);
  });

  test("ignores the profiles of runtime modules and of files outside the repository", () => {
    const outside = pathToFileURL(join(dirname(root), "outside.ts")).href;
    const { status, stderr } = convertNode({
      "one.json": { result: [profile("node:fs", 1), profile(outside, 1)] },
    });
    expect(status, stderr).toBe(0);
  });

  test("accepts a product report that holds exactly the product inventory", () => {
    const { status, stderr, output } = convertProduct({ [source]: emptyEntry(source) });
    expect(status, stderr).toBe(0);
    expect(Object.keys(readJsonFile(join(output, "product/coverage-final.json")))).toEqual([source]);
    expect(Object.keys(readJsonFile(join(output, "coverage-final.json")))).toEqual([source]);
  });

  test.each<[string, () => unknown, () => string]>([
    ["is a list", () => [], () => "Coverage Vitest report is malformed"],
    ["omits a source file", () => ({}), () => "Coverage report omitted inventoried source"],
    [
      "holds a file outside the inventory",
      () => ({ [source]: emptyEntry(source), [tool]: emptyEntry(tool) }),
      () => `Coverage report has an unexpected source: ${tool}`,
    ],
  ])("refuses a product report that %s", (_label, report, message) => {
    const { status, stderr } = convertProduct(report());
    expect(status).toBe(1);
    expect(stderr).toContain(message());
  });

  test("refuses a source file that two inventories report", () => {
    const { status, stderr } = convertProduct(
      { [source]: emptyEntry(source) },
      { node: { raw: rawDirectory({ "one.json": { result: [] } }), files: [source] } },
    );
    expect(status).toBe(1);
    expect(stderr).toContain(`Coverage report has duplicate source across inventories: ${source}`);
  });
});
