import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { scanJsonComments } from "../src/core/syntax/jsonc.ts";
import { scanYamlComments } from "../src/core/syntax/yamlScanner.ts";
import {
  type CommentDirective,
  filterProseComments,
  isAllowedCommentDirective,
  isInlineSuppression,
} from "../src/gates/commentDirectives.ts";
import { evaluateCommentSnapshot } from "../src/gates/commentGate.ts";
import { scanTsJsComments } from "../src/gates/commentTsScanner.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type CommentRecord = { line: number; column: number; text: string; beforeCode: boolean };

function scanTs(source: string): CommentRecord[] {
  return scanTsJsComments(source, { jsx: false, typescript: true }) as CommentRecord[];
}

function scanTsx(source: string): CommentRecord[] {
  return scanTsJsComments(source, { jsx: true, typescript: true }) as CommentRecord[];
}

function scanJs(source: string): CommentRecord[] {
  return scanTsJsComments(source, { jsx: false, typescript: false }) as CommentRecord[];
}

function scanJsx(source: string): CommentRecord[] {
  return scanTsJsComments(source, { jsx: true, typescript: false }) as CommentRecord[];
}

function trackedModesOf(...paths: string[]): Map<string, string> {
  return new Map(paths.map((path) => [path, "100644"]));
}

describe("commentTsScanner line terminators, hashbangs, BOM, strings, templates, and Annex B comments", () => {
  test("tracks exact 1-based line, column, text, and beforeCode across BOM, hashbang, LF, CRLF, CR, LS, and PS", () => {
    const source = [
      '\uFEFF#!/usr/bin/env deno // "quote" `tpl` /* not comment */',
      "/// <reference path='a.d.ts' />",
      "/* block\r\n   line */\rconst a = 1; // trailing",
      "const b = 2;\u2028// after LS\u2029/* after PS */",
    ].join("\r\n");
    const comments = scanTs(source);
    expect(comments).toEqual([
      { line: 2, column: 1, text: "/// <reference path='a.d.ts' />", beforeCode: true },
      { line: 3, column: 1, text: "/* block\r\n   line */", beforeCode: true },
      { line: 5, column: 14, text: "// trailing", beforeCode: false },
      { line: 7, column: 1, text: "// after LS", beforeCode: false },
      { line: 8, column: 1, text: "/* after PS */", beforeCode: false },
    ]);

    expect(scanTs("#!/usr/bin/env node")).toEqual([]);
    expect(scanTs("/* /* non-nesting */ const x = 1;")).toEqual([
      { line: 1, column: 1, text: "/* /* non-nesting */", beforeCode: true },
    ]);
    expect(scanJs("--> top html close\n")).toEqual([
      { line: 1, column: 1, text: "--> top html close", beforeCode: true },
    ]);
    expect(scanTs("`${/* inner */ 1}`")).toEqual([{ line: 1, column: 4, text: "/* inner */", beforeCode: false }]);
    expect(scanTs("`${x-->0}`")).toEqual([]);
    expect(scanTs("`${-->0}`")).toEqual([]);
    expect(scanTsx("<div>{/* inner */}</div>")).toEqual([
      { line: 1, column: 7, text: "/* inner */", beforeCode: false },
    ]);
    expect(scanTsx("<div a={-->0} />")).toEqual([]);
  });

  test("handles Annex B HTML open/close comments while keeping postfix decrement comparisons non-comments", () => {
    const comments = scanJs(
      [
        "<!-- open at top",
        "  --> close after ws",
        "/* block */ --> close after same-line block at line start",
        "/* multi\nline */ --> close after multiline block",
        "const a = 1; <!-- open after code",
        "let x = 3; while (x-->0) { x -= 1; }",
        "const b = 1; /* mid */ --> not at line start",
        "const c = 1;\r--> close after cr",
      ].join("\n"),
    );
    expect(
      comments.map((entry: CommentRecord) => ({ line: entry.line, column: entry.column, text: entry.text })),
    ).toEqual([
      { line: 1, column: 1, text: "<!-- open at top" },
      { line: 2, column: 3, text: "--> close after ws" },
      { line: 3, column: 1, text: "/* block */" },
      { line: 3, column: 13, text: "--> close after same-line block at line start" },
      { line: 4, column: 1, text: "/* multi\nline */" },
      { line: 5, column: 9, text: "--> close after multiline block" },
      { line: 6, column: 14, text: "<!-- open after code" },
      { line: 8, column: 14, text: "/* mid */" },
      { line: 10, column: 1, text: "--> close after cr" },
    ]);
  });

  test("scans strings with escapes, CRLF/LF/CR line continuations, and raw LS/PS without misreading comments", () => {
    const clean = [
      'const a = "escaped \\" // still string \\\r\n still string \\\n still string";',
      "const b = 'single \\' /* still string */ \u2028 \u2029 // ok';",
      "const c = 'line\\\rcont';",
      'const c2 = "x\\\n";',
      'const c3 = "x\\\r";',
      "const d = `plain \\` \\$ \\\\ \\\n // /* not comment`;",
      "const d2 = `$x // not comment`;",
      "const d3 = `a{ // not comment }`;",
      "const e = `nested ${`deep ${1}`} // still tpl`;",
    ].join("\n");
    expect(scanTs(clean)).toEqual([]);

    const withNested = ["const s = `a ${/* c1 */ { k: `b ${// c2\n 1}` } } c`;", "// c3"].join("\n");
    expect(scanTs(withNested).map((entry: CommentRecord) => ({ line: entry.line, text: entry.text }))).toEqual([
      { line: 1, text: "/* c1 */" },
      { line: 1, text: "// c2" },
      { line: 3, text: "// c3" },
    ]);

    const brokenLiterals: [string, RegExp][] = [
      ['const a = "unterminated', /Unterminated string literal/u],
      ['const a = "unterminated\\', /Unterminated string literal/u],
      ['const a = "newline\n";', /Unterminated string literal/u],
      ['const a = "x\\a\n";', /Unterminated string literal/u],
      ['const a = "cr\r";', /Unterminated string literal/u],
      ["const a = 'unterminated", /Unterminated string literal/u],
      ["const a = `unterminated", /Unterminated template literal/u],
      ["const a = `unterminated\\", /Unterminated template literal/u],
      ["const a = `expr ${1 + 2", /Unterminated template literal/u],
      ["/* unterminated block", /Unterminated block comment/u],
      ["/*/", /Unterminated block comment/u],
    ];
    for (const [broken, pattern] of brokenLiterals) {
      expect(() => scanTs(broken), broken).toThrow(pattern);
    }
  });
});

describe("commentTsScanner regex-vs-division lexical context tracking", () => {
  test("recognizes regex literals containing comment markers, quotes, backticks, character classes, and escapes after regex-preceding tokens", () => {
    const validRegexSources = [
      "/[/*]/g;",
      "const a = /[/*[a]'\"`]/gimsuydv;",
      "const b = /a[\\]\\/]b/u;",
      "const b2 = /[a///]/;",
      "if (cond) /[/*]/.test(s);",
      "while (cond) /[/*]/.test(s);",
      "for (let i = 0; i < 1; i++) /[/*]/.test(s);",
      "with (obj) /[/*]/.test(s);",
      "for (const x of /[/*]/[Symbol.iterator]()) {}",
      "for (const [x] of /[/*]/) {}",
      "for (const { a = 1 } of /[/*]/) {}",
      "for await (const x of /[/*]/) {}",
      "function f() { /[/*]/.test(s); }\n/[/*]/.test(s);",
      "async function af() {}\n/[/*]/.test(s);",
      "const x = foo\nfunction f() {}\n/[/*]/.test(s);",
      "const x = foo function f() {} /[/*]/.test(s);",
      "const x = async\nfunction f() {}\n/[/*]/.test(s);",
      "const x = async\nclass C {}\n/[/*]/.test(s);",
      "const x = async class C {} /[/*]/.test(s);",
      "function f() { const of = 1; of\n{ const k = 1; } /[/*]/.test(s); }",
      "function f() { const a = obj.export\nfoo\n{ const k = 1; } /[/*]/.test(s); }",
      "class C {}\n/[/*]/.test(s);",
      "export default function() {}\n/[/*]/.test(s);",
      "export default class {}\n/[/*]/.test(s);",
      "default { const k = 1; } /[/*]/.test(s);",
      "export { a } /[/*]/;",
      "export; obj.default { } /[/*]/;",
      "label: { const n = 1; }\n/[/*]/.test(s);",
      "function f() { const x = a?.b\n label: { foo(); }\n /[/*]/.test(s); }",
      "function f() { const x = a?. b\n label: { foo(); }\n /[/*]/.test(s); }",
      "function f() { const x = a as Box<[string?]>\n label: { foo(); }\n /[/*]/.test(s); }",
      "function f() { const x = a ? b : c\n label: { foo(); }\n /[/*]/.test(s); }",
      "function f() { class C { x?; } label: { foo(); } /[/*]/.test(s); }",
      "switch (k) { case 1: { break; } /[/*]/.test(s); }",
      'import "mod"\n/[/*]/.test(s);',
      'import "mod"\r/[/*]/.test(s);',
      'import x from "mod"\n/[/*]/.test(s);',
      'export * from "mod"\n/[/*]/.test(s);',
      "const fn = () => {}\n/[/*]/.test(s);",
      "fn(/[/*]/);",
      "const div = a / /[/*]/;",
      "return /[/*]/;",
      "throw /[/*]/;",
      "typeof /[/*]/;",
      "void /[/*]/;",
      "delete /[/*]/;",
      "x in /[/*]/;",
      "x instanceof /[/*]/;",
      "new /[/*]/;",
      "await /[/*]/;",
      "yield /[/*]/;",
      "if (a) x(); else { const k = 1; } /[/*]/.test(s);",
      "if (a) x(); else /[/*]/.test(s);",
      "do /[/*]/.test(s); while (false);",
      "debugger\n/[/*]/.test(s);",
      "break\n/[/*]/.test(s);",
      "continue\n/[/*]/.test(s);",
      "const arr = [.../[/*]/];",
      "const p = a + /[/*]/;",
      "const q = a - /[/*]/;",
      "!/[/*]/.test(s);",
      "const r = !/[/*]/.test(s);",
      "const t = a ? /[/*]/ : /[/*]/;",
      "const u = a === /[/*]/;",
      "const v = a != /[/*]/;",
      "const w = a && /[/*]/ || /[/*]/ ?? /[/*]/;",
      "a > /[/*]/;",
      "a < b > /[/*]/;",
      "as < b > /[/*]/;",
      "const z2 = a as number + b < c > /[/*]/;",
      "const z3 = a as number && b < c > /[/*]/;",
      "const z4 = a as number <= b && c > /[/*]/;",
      "const z5 = a as number << 1 > /[/*]/;",
      "const z6 = a as number / b < c > /[/*]/;",
      "const z7 = { v: a as number }\n a < b > /[/*]/;",
      "const z8 = (a as number) < b > /[/*]/;",
      "const z9 = a as number! < b > /[/*]/;",
      "export default /[/*]/;",
      "const n = (a) / 2; const m = a /= /[/*]/;",
    ];
    for (const src of validRegexSources) {
      expect(
        scanTs(`${src}\n// real\n`).map((entry: CommentRecord) => entry.text),
        src,
      ).toEqual(["// real"]);
    }

    expect(
      scanTs("const r2 = foo /*\n*/ !/[/*]/.test(s);\n// real\n").map((entry: CommentRecord) => entry.text),
    ).toEqual(["/*\n*/", "// real"]);

    for (const brokenRegex of [
      "const a = /unterminated",
      "const a = /newline\n/",
      "const a = /cr\r/",
      "const a = /ls\u2028/",
      "const a = /ps\u2029/",
      "const a = /escape\\",
      "const a = /escape\\\n/",
      "const a = /[class\n]/",
    ]) {
      expect(() => scanTs(brokenRegex), brokenRegex).toThrow(/regular-expression/u);
    }
  });

  test("recognizes division after values, expressions, properties, postfix ops, TS assertions, and non-for-of identifiers so comments are never hidden", () => {
    const divisionSources = [
      "const x = a / 2; const s = ` /`;",
      "const x = 10 / 2 + .5 / 2 + 0xff / 2 + 0b10 / 2 + 0o7 / 2 + 1_000n / 2n + 1e2 / 2; const s = ` /`;",
      'const x = "10" / 2; const s = ` /`;',
      'const x = "10"\n/ 2; const s = ` /`;',
      '"top"\n/ 2; const s = ` /`;',
      'obj.from\n"a"\n/ 2; const s = ` /`;',
      'foo "a"\n/ 2; const s = ` /`;',
      "const x = `10` / 2; const s = ` /`;",
      "const x = /a/ / 2; const s = ` /`;",
      "const x = (a + b) / 2; const s = ` /`;",
      "const x = await (a) / 2; const s = ` /`;",
      "await (a) / 2; const s = ` /`;",
      "const x = obj.await(a) / 2; const s = ` /`;",
      "for\nfoo(a) / 2; const s = ` /`;",
      "const x = fn(a) / 2; const s = ` /`;",
      "const x = obj.if(a) / 2; const s = ` /`;",
      "if (of / 2) { const s = ` /`; }",
      "const x = arr[0] / 2; const s = ` /`;",
      "const x = a++ / 2 + b-- / 2; const s = ` /`;",
      "const x = obj.return / 2 + obj?.return / 2; const s = ` /`;",
      "class C { #return = 4; m() { const x = this.#return / 2; const s = ` /`; return [x, s]; } }",
      "class C { #x = 4; m() { const y = this.#x as Box<number> / 2; const s = ` /`; return [y, s]; } }",
      "const of = 10; const x = of / 2; const s = ` /`;",
      "for (let of = 6; of / 2; ) { const s = ` /`; break; }",
      "for (; of / 2; ) { const s = ` /`; break; }",
      "const of = 6; for (const x = of / 2; ; ) { const s = ` /`; break; }",
      "for (const { [of / 2]: x } of arr) { const s = ` /`; }",
      "for (const x of `${(a = 1)}`) { const y = 4 / 2; const s = ` /`; }",
      "function f() { if (true) return {} / 2; const s = ` /`; return s; }",
      "const fn = () => void {} / 2; const s = ` /`;",
      "function f(c: boolean) { if (c) return 1; else return {} / 2; const s = ` /`; return s; }",
      "export default {} / 2; const s = ` /`;",
      "const o = { a: { b: 1 } / 2 }; const s = ` /`;",
      "const t = cond ? a + 1 : { b: 1 } / 2; const s = ` /`;",
      "const t1 = cond ? a as Box<{ k: number }> : { b: 1 } / 2; const s = ` /`;",
      "const t2 = cond?.5 : { b: 1 } / 2; const s = ` /`;",
      "const t3 = cond?.0 : { b: 1 } / 2; const s = ` /`;",
      "const t4 = cond?.9 : { b: 1 } / 2; const s = ` /`;",
      "const f = function () {} / 2; const s = ` /`;",
      "const f = async function () {} / 2; const s = ` /`;",
      "const f = function (cb = () => { const k = 1; }) {} / 2; const s = ` /`;",
      "const C = class {} / 2; const s = ` /`;",
      "const x = foo! / 2; const s = ` /`;",
      "const x = a as Box<number> / 2; const s = ` /`;",
      "const x = a as Box<() => {}> / 2; const s = ` /`;",
      "const x = a as Map<string, () => number> / 2; const s = ` /`;",
      "const x = a as Map<string, Array<number>> / 2; const s = ` /`;",
      "const x = a as Box<number> | Baz<string> / 2; const s = ` /`;",
      "const x = a as { b: number } / 2; const s = ` /`;",
      "const x = a satisfies Box<number> / 2; const s = ` /`;",
      "const as = 10; const x = as / 2; const s = ` /`;",
      "const x = a\nas / 2; const s = ` /`;",
      "const satisfies = 10; const x = satisfies / 2; const s = ` /`;",
      "const x = import.meta\n/ 2; const s = ` /`;",
      'const x = import("./a")\n/ 2; const s = ` /`;',
      "const type = 10;\ntype\n/ 2; const s = ` /`;",
      "const x = a /= 2; const s = ` /`;",
    ];
    for (const src of divisionSources) {
      const full = `${src}\n// sentinel\n// \`\n`;
      expect(
        scanTs(full).map((entry: CommentRecord) => entry.text),
        src,
      ).toEqual(["// sentinel", "// `"]);
    }

    expect(
      scanTs("const x = foo /* inline */ ! / 2; const s = ` /`;\n// sentinel\n// `\n").map(
        (entry: CommentRecord) => entry.text,
      ),
    ).toEqual(["/* inline */", "// sentinel", "// `"]);
    expect(scanJs("const a = 1;\n!/\\/\\//.test(s);\n// end\n").map((entry: CommentRecord) => entry.text)).toEqual([
      "// end",
    ]);
    expect(
      scanJs("const as = 10; const x = as / 2; const s = ` /`;\n// end\n// `\n").map((e: CommentRecord) => e.text),
    ).toEqual(["// end", "// `"]);
    expect(
      scanTsx("const c3 = <Box extends /> / 2; const s = ` /`;\n// end\n// `\n").map((e: CommentRecord) => e.text),
    ).toEqual(["// end", "// `"]);
    expect(scanTsx("const x = <div /> / 2; const s = ` /`;\n// end\n// `\n").map((e: CommentRecord) => e.text)).toEqual(
      ["// end", "// `"],
    );
    expect(
      scanTsx("const x = <div>ok</div> / 2; const s = ` /`;\n// end\n// `\n").map((e: CommentRecord) => e.text),
    ).toEqual(["// end", "// `"]);
    expect(scanTs("const x = 1; }\n// trailing after unmatched brace\n").map((e: CommentRecord) => e.text)).toEqual([
      "// trailing after unmatched brace",
    ]);
    expect(scanTs("const x = 1);\n// after unmatched paren\n").map((e: CommentRecord) => e.text)).toEqual([
      "// after unmatched paren",
    ]);
    expect(scanTs("const x = { // unclosed block\n").map((e: CommentRecord) => e.text)).toEqual(["// unclosed block"]);
    expect(scanTs("const x = a?. // trailing optional dot\n").map((e: CommentRecord) => e.text)).toEqual([
      "// trailing optional dot",
    ]);
    expect(scanTs("const x = a?.")).toEqual([]);
    expect(scanTs("const x = ] + 1;")).toEqual([]);

    const ternaryProseCases = [
      "const x = cond ? { a: 1 } : { b: 2 } / 2; // prose comment",
      "const x = c1 ? (c2 ? { a: 1 } : { b: 2 }) : { c: 3 } / 2; // prose",
      "const x = cond ? ((a: number) => a) : { b: 2 } / 2; // prose",
      "const x = cond ? (() => { const a = 1; })() : { b: 2 } / 2; // prose",
      "const x = cond ? [a ? b] : { c: 1 } / 2; // prose",
      "const x = cond ? (a ? b) : { c: 1 } / 2; // prose",
      "const x = cond ? { k: a ? b } : { c: 1 } / 2; // prose",
      "const x = cond ? [foo: bar] : { c: 1 } / 2; // prose",
      "const x = cond ? a as Box<K?> : { b: 2 } / 2; // prose",
      "const x = cond ? a as Box<K: V> : { b: 2 } / 2; // prose",
      "const x = a as NS.Box<string> / 2; // prose",
    ];
    for (const sample of ternaryProseCases) {
      expect(scanTs(sample).length, sample).toBe(1);
    }

    const regexAfterHardenedCases = [
      "function f(x: [string, number?]) { label: { bar(); } /[/*]/.test(s); }",
      "const x = a ? b; label: { bar(); } /[/*]/.test(s);",
      "const x = a as Box<K?>\nlabel: { bar(); } /[/*]/.test(s);",
      "const ok = a as number < b; c < d && e > /[/*]/.test(s);",
      "const x = a as Foo\nif (a < b) {\n  if (c > /[/*]/.test(s)) {}\n}",
      "const ok = a as 1 < b ? 1 : c > /[/*]/.test(s);",
      "if (cond) { a as Foo } if (x < y) { if (z > /[/*]/.test(s)) {} }",
      "if (a as Foo) if (x < y) { if (z > /[/*]/.test(s)) {} }",
      "const o = { a: 1, class: 2 }\nif (cond) { a(); } /[/*]/.test(s);",
      "const o = { a: 1, function: 2 }\nif (cond) { a(); } /[/*]/.test(s);",
      "const x = function\n; if (cond) { a(); } /[/*]/.test(s);",
      "for (const [a = 1] of /[/*]/) {}",
      "for (const [x = of / 2] of arr) { const s = ` /`; }",
      "for (const { a = of / 2 } of arr) { const s = ` /`; }",
    ];
    for (const sample of regexAfterHardenedCases) {
      expect(scanTs(sample), sample).toEqual([]);
    }
    expect(
      scanTs("const x = a as Foo /* multi\nline */ if (a < b) { if (c > /[/*]/.test(s)) {} }").map(
        (entry: CommentRecord) => entry.text,
      ),
    ).toEqual(["/* multi\nline */"]);
    expect(() => scanTs("const x = 1; #\n// after bare hash\n")).toThrow(/Unexpected '#' token/u);
    expect(() => scanTs("const x = 1;\n#!/usr/bin/env node\n")).toThrow(/Unexpected '#' token/u);
  });
});

describe("commentTsScanner JSX and TSX parsing, generics disambiguation, and fail-closed errors", () => {
  test("scans JSX elements, fragments, attributes, nested expressions, tag comments, and TSX generics accurately", () => {
    const cleanTsxCases = [
      "export type F = <T>(value: T) => T;",
      "export type F2 = <const T>(val1: \")\", val2: ')') => T;",
      "export type F3 = <T>(val: (arg: number), rest: string) => T;",
      "export interface Id { <T>(value: T): T; }",
      "export type P = { fn: <T>(value: T) => void };",
      "export type Ctor = new <T>(value: T) => Box<T>;",
      "export const e1 = <div>(note): hi // inert</div>;",
      "export const e2 = <div>(unclosed // inert</div>;",
      'export const e3 = <div>("unclosed // inert</div>;',
      "const f = (x = <Box>hi // inert</Box>) => x;",
      "export const t0 = <Table<`a>`> data={1} />;",
      "export const t1 = <Table<`a>${string}`> data={1} />;",
      "export const t2 = <Table<{ k: string }> data={1} />;",
      "export const j1 = <div>\n  {-->0}\n</div>;",
      "export const j2 = <div\n  a={-->0}\n/>;",
      "export const fragWs = <  >// inert</ >;",
      "const f1 = <T,>(x: T) => x;",
      "const f2 = <T = number,>(x: T) => x;",
      "const f3 = <T extends string>(x: T) => x;",
      "const f4 = <const T,>(x: T) => x;",
      "const f5 = <const T extends readonly string[]>(x: T) => x;",
      "function f6<T>(x: T) { return a < b && c > d; }",
      "const c1 = <Box extends>don't // inert</Box>;",
      "const c1b = <Box extends >// inert</Box>;",
      "const c1c = <Box extendsFoo>hi // inert</Box>;",
      "const c2 = <Box extends={true}>// inert</Box>;",
      "const c2b = <Box extends = {true}>// inert</Box>;",
      "const c3 = <Box extends />;",
      "const c4 = <ns:Tag a=\"trailing\\\" b='single // inert' disabled {...props} icon=<Icon /> />;",
      "const x = <",
    ];
    for (const sample of cleanTsxCases) {
      expect(scanTsx(sample), sample).toEqual([]);
    }

    expect(
      scanTsx(
        "const c = <A.B-c /* tag1 */ x /* tag2 */ = /* tag3 */ {/* attr1 */ 1} // tag4\n></ /* c0 */ A.B-c /* c1 */ >;",
      ).map((entry: CommentRecord) => entry.text),
    ).toEqual(["/* tag1 */", "/* tag2 */", "/* tag3 */", "/* attr1 */", "// tag4", "/* c0 */", "/* c1 */"]);
    expect(
      scanTsx("const f = <>frag // inert /* inert */{/* child1 */}</>;").map((entry: CommentRecord) => entry.text),
    ).toEqual(["/* child1 */"]);
    expect(
      scanTsx("<Table<Map<string, () => number>, \"a>b\", 'c>d', /* t1 */ // t2\nnumber> data={1} />;").map(
        (entry: CommentRecord) => entry.text,
      ),
    ).toEqual(["/* t1 */", "// t2"]);
    expect(
      scanTsx("<Table<`a>${{ k: string } /* c */}`> data={1} />;").map((entry: CommentRecord) => entry.text),
    ).toEqual(["/* c */"]);

    expect(
      scanJsx("export const v = <const a={1}>// inert</const>;\n// real\n").map((entry: CommentRecord) => entry.text),
    ).toEqual(["// real"]);
    expect(scanJsx("export const x = < 1;\n// real\n").map((entry: CommentRecord) => entry.text)).toEqual(["// real"]);
  });

  test("fails closed on unterminated, malformed, or mismatched JSX and TSX constructs", () => {
    const badTsxCases: [string, RegExp][] = [
      ["const a = <div", /Unterminated JSX/u],
      ["const a = <div ", /Unterminated JSX tag/u],
      ['const a = <div a="unclosed', /Unterminated JSX attribute string/u],
      ["const a = <div a=123 />", /Invalid JSX attribute value/u],
      ["const a = <div 123 />", /Invalid JSX tag syntax/u],
      ["const a = <div>unclosed", /Unterminated JSX element/u],
      ["const a = <div>(unclosed);", /Unterminated JSX element/u],
      ["const a = <div></span>", /Mismatched JSX closing tag/u],
      ["const a = <div></>", /Mismatched JSX closing tag/u],
      ["const a = <></div>", /Mismatched JSX closing tag/u],
      ["const a = <div></123>", /Mismatched JSX closing tag/u],
      ["const a = <div></", /Mismatched JSX closing tag/u],
      ["const a = <div></div", /Mismatched JSX closing tag/u],
      ["const a = <div></div ", /Mismatched JSX closing tag/u],
      ["const a = <div></div x>;", /Mismatched JSX closing tag/u],
      ["const a = <> </ x>;", /Mismatched JSX closing tag/u],
      ["const a = <Table<`a>${1> />;", /Unterminated JSX type arguments/u],
      ["const a = <div>{1 + 2", /Unterminated JSX expression/u],
      ["const a = <div a={1", /Unterminated JSX expression/u],
      ["const a = <div><123></div>", /Invalid JSX opening tag/u],
      ["const a = <Comp<string", /Unterminated JSX type arguments/u],
      ["const a = <Table<`unterminated> />;", /Unterminated template literal/u],
      ["const a = <const ", /Unterminated JSX tag/u],
      ["const a = <T extends", /Unterminated JSX/u],
      ["const a = <T extends ", /Unterminated JSX/u],
      ["const a = <div>bad ></div>;", /Unexpected JSX text delimiter/u],
      ["const a = <div>bad }</div>;", /Unexpected JSX text delimiter/u],
    ];
    for (const [src, pattern] of badTsxCases) {
      expect(() => scanTsx(src), src).toThrow(pattern);
    }
  });
});

describe("commentDirectives runtime directive matching, inline-suppression detection, and YAML/JSON beforeCode", () => {
  test("detects inline suppressions across every comment delimiter style and preserves ordinary comments", () => {
    const suppressions = [
      "// biome-ignore lint/suspicious/noDebugger: reason",
      "// biome_ignore lint/suspicious/noDebugger: reason",
      "/* biome-ignore-all lint: reason */",
      "/**\n * biome-ignore lint: reason\n */",
      "/// @ts-ignore reason",
      "// @ts-expect-error reason",
      "// @ts-nocheck",
      "// eslint-disable-next-line no-console",
      ["//", "deno-coverage-ignore"].join(" "),
      "// deno-lint-ignore no-explicit-any",
      "// deno-fmt-ignore",
      "// prettier-ignore",
      "// Stryker disable all: reason",
      ["/*", "c8", "ignore", "next", "*/"].join(" "),
      ["/*", "v8", "ignore", "next", "*/"].join(" "),
      ["/*", "istanbul", "ignore", "next", "*/"].join(" "),
      ["/*", "node:coverage", "disable", "*/"].join(" "),
      "// archgate-ignore SUP-001/no-runtime-deps reason",
      "# trivy:ignore:AVD-KSV-0014",
      "#trivy:ignore:AVD-KSV-0014",
      "# NOTE: trivy:ignore:AVD-KSV-0014",
      "//trivy:ignore:AVD-AWS-0086",
      "///trivy:ignore:AVD-AWS-0086",
      "/**trivy:ignore:AVD-AWS-0086*/",
      "/**\n *trivy:ignore:AVD-AWS-0086\n */",
      "//\u0085@ts-ignore",
      ["/*", "c8\u0085ignore", "next", "*/"].join(" "),
      ["/*", "SAFETY:", "c8", "ignore", "start", "*/"].join(" "),
      ["/*", "SAFETY:", "v8", "ignore", "start", "*/"].join(" "),
      "// SAFETY: NOSONAR",
      "# NOTE: foo # noqa: F401",
      "# NOTE: pragma: no cover",
      "# NOTE: type: ignore",
      "#noqa",
      "//  biome-ignore lint: reason",
      "/**  @ts-ignore */",
      "/*** @ts-ignore */",
      "/**@ts-ignore*/",
      "//// @ts-ignore",
      "///@ts-ignore",
      "/* a\r * @ts-ignore\r */",
      "/* a\u2028 * @ts-ignore\u2029 */",
      "<!-- biome-ignore lint: reason",
      "--> @ts-ignore",
      '{- HLINT ignore "Use camelCase" -}',
      '{-# HLINT ignore "Use camelCase" #-}',
      "/* unclosed block\n * @ts-ignore",
      "{- unclosed haskell\n ORMOLU_DISABLE",
      "{-# unclosed pragma\n FOURMOLU_DISABLE",
      "biome-ignore lint: bare text",
    ];
    for (const sample of suppressions) {
      expect(isInlineSuppression(sample), sample).toBe(true);
    }

    const nonSuppressions = [
      '/// <reference path="../rules.d.ts" />',
      "// SAFETY: pointer is aligned",
      "/* ordinary block comment */",
      "/* trivy:ignore:*/",
      "{- trivy:ignore:-}",
      "{-# trivy:ignore:#-}",
      "// xtrivy:ignore:AVD-1",
      "// my_nosonar",
      "// foo-ts-ignore",
      "// user@ts-ignore",
      "// content-type: ignore",
      "// biome-*ignore lint: reason",
      "// biome-/ignore lint: reason",
      "# NOTE: schema comment",
      "plain text",
    ];
    for (const sample of nonSuppressions) {
      expect(isInlineSuppression(sample), sample).toBe(false);
    }
  });

  test("filters prose comments by language, position, allowTrailingText, and top-of-file interruption", () => {
    const directives: CommentDirective[] = [
      {
        language: "typescript",
        pattern: '^///\\s*<reference\\s+path="[^"]+"\\s*/>',
        regex: /^\/\/\/\s*<reference\s+path="[^"]+"\s*\/>/u,
        position: "top",
        allowTrailingText: false,
        reason: "Type reference",
      },
      {
        language: "typescript",
        pattern: "^//\\s*SAFETY:",
        regex: /^\/\/\s*SAFETY:/u,
        position: "any",
        allowTrailingText: true,
        reason: "Safety comment",
      },
      {
        language: "yaml",
        pattern: "^#\\s*HEADER$",
        regex: /^#\s*HEADER$/u,
        position: "top",
        allowTrailingText: false,
        reason: "YAML top header",
      },
      {
        language: "jsonc",
        pattern: "^//\\s*SCHEMA$",
        regex: /^\/\/\s*SCHEMA$/u,
        position: "top",
        allowTrailingText: false,
        reason: "JSONC top schema",
      },
    ];

    expect(isAllowedCommentDirective('/// <reference path="a.d.ts" />   ', "typescript", true, directives)).toBe(true);
    expect(isAllowedCommentDirective('/// <reference path="a.d.ts" /> trailing', "typescript", true, directives)).toBe(
      false,
    );
    expect(isAllowedCommentDirective('/// <reference path="a.d.ts" />', "typescript", false, directives)).toBe(false);
    expect(isAllowedCommentDirective('/// <reference path="a.d.ts" />', "javascript", true, directives)).toBe(false);
    expect(isAllowedCommentDirective("// SAFETY: ok", "typescript", false, directives)).toBe(true);
    expect(isAllowedCommentDirective("// SAFETY: trivy:ignore:AVD-1", "typescript", false, directives)).toBe(false);
    expect(isAllowedCommentDirective("// SAFETY: NOSONAR", "typescript", false, directives)).toBe(false);
    expect(
      isAllowedCommentDirective(["//", "SAFETY:", "c8", "ignore", "start"].join(" "), "typescript", false, directives),
    ).toBe(false);

    const interruptedTop = scanTs(
      [
        '/// <reference path="a.d.ts" />',
        "// prose interrupts top",
        '/// <reference path="b.d.ts" />',
        "export const x = 1;",
      ].join("\n"),
    );
    expect(interruptedTop.map((entry: CommentRecord) => entry.beforeCode)).toEqual([true, true, true]);
    expect(
      filterProseComments(interruptedTop, "typescript", directives).map((entry: CommentRecord) => entry.line),
    ).toEqual([2, 3]);

    const yamlComments = scanYamlComments("# HEADER\nkey: 1\n# HEADER\n") as CommentRecord[];
    expect(yamlComments.map((entry: CommentRecord) => entry.beforeCode)).toEqual([true, false]);
    expect(filterProseComments(yamlComments, "yaml", directives).map((entry: CommentRecord) => entry.line)).toEqual([
      3,
    ]);

    const yamlAfterDoc = scanYamlComments("--- # HEADER\nkey: 1\n") as CommentRecord[];
    expect(yamlAfterDoc.map((entry: CommentRecord) => entry.beforeCode)).toEqual([false]);

    const yamlBlockHeader = scanYamlComments("run: | # HEADER\n  text\n") as CommentRecord[];
    expect(yamlBlockHeader.map((entry: CommentRecord) => entry.beforeCode)).toEqual([false]);

    const jsoncComments = scanJsonComments('  \t\n // SCHEMA\n{\n  // SCHEMA\n  "a": 1\n}\n') as CommentRecord[];
    expect(jsoncComments.map((entry: CommentRecord) => entry.beforeCode)).toEqual([true, false]);
    expect(filterProseComments(jsoncComments, "jsonc", directives).map((entry: CommentRecord) => entry.line)).toEqual([
      4,
    ]);

    const jsonStringFirst = scanJsonComments('"a" // after string') as CommentRecord[];
    expect(jsonStringFirst.map((entry: CommentRecord) => entry.beforeCode)).toEqual([false]);
  });

  test("evaluateCommentSnapshot routes json, jsonc, javascript, and typescript to their exact language scanners", async () => {
    const root = mkdtempSync(join(tmpdir(), "superman-g13-route-"));
    tempDirs.push(root);
    writeFileSync(
      join(root, ".superman-baseline.json"),
      JSON.stringify({ version: 1, exclude: [], directives: [], counts: {} }),
    );
    writeFileSync(join(root, "single.json"), "{'a': 1}\n");
    writeFileSync(join(root, "single.jsonc"), "{'a': 1}\n");
    writeFileSync(join(root, "note.yml"), "ok: true\n");
    writeFileSync(join(root, "js-bang.js"), "export const x = foo! /[/*]/;\n");
    writeFileSync(join(root, "js-non-jsx.js"), "export const v = <a // comment\n;\n");
    writeFileSync(join(root, "ts-assert.ts"), "export const x = <string>value;\n");
    writeFileSync(join(root, "ts-bang.ts"), "export const x = foo! / 2; // prose\n");
    writeFileSync(join(root, "upper.TSX"), "export const v = <div>// inert</div>;\n");
    writeFileSync(join(root, "upper.JSX"), "export const v = <div>// inert</div>;\n");

    const jsonErr = await evaluateCommentSnapshot({
      commentsConfig: {
        enabled: true,
        baseline: ".superman-baseline.json",
        sources: {
          typescript: { kind: "builtin" },
          javascript: { kind: "builtin" },
          yaml: { kind: "builtin" },
          json: { kind: "builtin" },
        },
      },
      scanRoot: root,
      trackedModes: trackedModesOf(".superman-baseline.json", "single.json", "single.jsonc"),
    });
    expect(jsonErr.status).toBe("fail");
    expect(jsonErr.reason).toContain("single.json: cannot reconcile JSON source");
    expect(jsonErr.reason).toContain("single.jsonc: cannot reconcile JSONC source");

    const jsPass = await evaluateCommentSnapshot({
      commentsConfig: {
        enabled: true,
        baseline: ".superman-baseline.json",
        sources: {
          typescript: { kind: "builtin" },
          javascript: { kind: "builtin" },
          yaml: { kind: "builtin" },
          json: { kind: "builtin" },
        },
      },
      scanRoot: root,
      trackedModes: trackedModesOf(
        ".superman-baseline.json",
        "note.yml",
        "js-bang.js",
        "ts-assert.ts",
        "upper.TSX",
        "upper.JSX",
      ),
    });
    expect(jsPass.status).toBe("pass");
    expect(jsPass.metrics).toMatchObject({ scannedFiles: 6, proseComments: 0 });

    const tsFail = await evaluateCommentSnapshot({
      commentsConfig: {
        enabled: true,
        baseline: ".superman-baseline.json",
        sources: {
          typescript: { kind: "builtin" },
          javascript: { kind: "builtin" },
          yaml: { kind: "builtin" },
          json: { kind: "builtin" },
        },
      },
      scanRoot: root,
      trackedModes: trackedModesOf(".superman-baseline.json", "ts-bang.ts", "js-non-jsx.js"),
    });
    expect(tsFail.status).toBe("fail");
    expect(tsFail.reason).toContain("ts-bang.ts:1:");
    expect(tsFail.reason).toContain("js-non-jsx.js:1:");
  });
});
