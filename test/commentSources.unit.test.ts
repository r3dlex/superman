import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { commentLanguageForPath, isBuiltinCommentLanguage } from "../src/gates/commentLanguages.ts";
import {
  canaryMismatch,
  markBeforeCode,
  parseCommentSourceOutput,
  runExternalCommentSource,
} from "../src/gates/commentSources.ts";
import { responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const CANARY = {
  path: "canary.py",
  content: "# canary\nx = 1  # trailing\n",
  comments: [
    { line: 1, column: 1, text: "# canary" },
    { line: 2, column: 8, text: "# trailing" },
  ],
};

function resultDocument(files: string[], comments: unknown[]): string {
  return JSON.stringify({ version: 1, files, comments });
}

function scan(content: string, path: string): { path: string; line: number; column: number; text: string }[] {
  const found: { path: string; line: number; column: number; text: string }[] = [];
  content.split("\n").forEach((line, index) => {
    const column = line.indexOf("#");
    if (column >= 0) found.push({ path, line: index + 1, column: column + 1, text: line.slice(column) });
  });
  return found;
}

function sourceHost(mode = "ok"): ReturnType<typeof responderHost>["host"] {
  return responderHost([
    [
      () => true,
      (call) => {
        if (mode === "missing-tool") return { throwNotFound: true };
        const paths = call.args.slice(call.args.indexOf("--") + 1);
        const canaryCall = paths.includes(CANARY.path);
        if (mode === "drop-canary" && canaryCall) return { stdout: resultDocument([], []) };
        if (mode === "exit" && canaryCall) return { status: 3, stderr: "source exploded\n" };
        if (mode === "exit-real" && !canaryCall) return { status: 3, stderr: "real failed\n" };
        if (mode === "toolchain-missing" && canaryCall) return { status: 127, stderr: "rustc\n" };
        if (mode === "toolchain-missing-unnamed" && canaryCall) return { status: 127, stderr: "" };
        if (mode === "bad-json" && canaryCall) return { stdout: "{ not json" };
        if (mode === "bad-json-real" && !canaryCall) return { stdout: "{ not json" };
        const files = mode === "missing-file" && !canaryCall ? paths.slice(0, -1) : paths.slice();
        const comments = files.flatMap((path) => {
          const content = readFileSync(join(call.cwd ?? "", path), "utf8");
          return scan(content, path).map((comment) =>
            mode === "wrong-canary" && canaryCall ? { ...comment, text: "# wrong" } : comment,
          );
        });
        return { stdout: resultDocument(files, comments) };
      },
    ],
  ]).host;
}

function runSource(mode = "ok", files = [{ path: "lib/a.py", content: "# a\n# b\n" }], maxBytes?: number) {
  return runExternalCommentSource(
    { language: "python", command: ["comment-source"], canary: CANARY, files },
    { host: sourceHost(mode), env: {}, maxBytes },
  );
}

describe("commentLanguages", () => {
  test("maps every supported extension to its language and leaves other files unheld", () => {
    const cases: [string, string][] = [
      ["a.ts", "typescript"],
      ["a.tsx", "typescript"],
      ["a.mts", "typescript"],
      ["a.cts", "typescript"],
      ["a.js", "javascript"],
      ["a.jsx", "javascript"],
      ["a.mjs", "javascript"],
      ["a.cjs", "javascript"],
      ["a.yaml", "yaml"],
      ["a.yml", "yaml"],
      ["a.json", "json"],
      ["a.jsonc", "json"],
      ["a.ex", "elixir"],
      ["a.exs", "elixir"],
      ["a.py", "python"],
      ["a.pyi", "python"],
      ["a.pyw", "python"],
      ["a.cs", "csharp"],
      ["a.rs", "rust"],
      ["a.hs", "haskell"],
      ["a.lhs", "haskell"],
      ["a.hs-boot", "haskell"],
      ["DIR/A.PY", "python"],
    ];
    for (const [path, language] of cases) expect(commentLanguageForPath(path), path).toBe(language);
    for (const path of ["a.md", "a.sh", "a.ts.bak", "notes", "a.toml"]) {
      expect(commentLanguageForPath(path), path).toBeUndefined();
    }
  });

  test("only TypeScript, JavaScript, YAML and JSON have a built-in scanner", () => {
    expect(isBuiltinCommentLanguage("typescript")).toBe(true);
    expect(isBuiltinCommentLanguage("javascript")).toBe(true);
    expect(isBuiltinCommentLanguage("yaml")).toBe(true);
    expect(isBuiltinCommentLanguage("json")).toBe(true);
    for (const language of ["elixir", "python", "csharp", "rust", "haskell"] as const) {
      expect(isBuiltinCommentLanguage(language), language).toBe(false);
    }
  });
});

describe("parseCommentSourceOutput", () => {
  test("accepts a result document that covers files and their comments", () => {
    expect(
      parseCommentSourceOutput(
        resultDocument(["a.py", "empty.py"], [{ path: "a.py", line: 2, column: 4, text: "# x" }]),
      ),
    ).toEqual({
      ok: true,
      result: { files: ["a.py", "empty.py"], comments: [{ path: "a.py", line: 2, column: 4, text: "# x" }] },
    });
  });

  test("rejects malformed JSON as an incomplete report", () => {
    expect(parseCommentSourceOutput("{")).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: "G13: comment source output is not valid JSON",
    });
  });

  test("rejects a non-object root, an unknown field and a wrong version", () => {
    expect(parseCommentSourceOutput('"text"')).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: "G13: comment source output must be a JSON object",
    });
    expect(parseCommentSourceOutput("1")).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: "G13: comment source output must be a JSON object",
    });
    expect(parseCommentSourceOutput("null")).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: "G13: comment source output must be a JSON object",
    });
    expect(
      parseCommentSourceOutput(resultDocument(["a.py"], []).replace('"version":1', '"version":1,"extra":0')),
    ).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: 'G13: comment source output has an unknown field "extra"',
    });
    expect(parseCommentSourceOutput(resultDocument(["a.py"], []).replace('"version":1', '"version":2'))).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: "G13: comment source output version must be 1",
    });
  });

  test("rejects missing or non-array files and comments", () => {
    expect(parseCommentSourceOutput('{"version":1}')).toMatchObject({ ok: false });
    expect(parseCommentSourceOutput('{"version":1,"files":{},"comments":[]}')).toMatchObject({ ok: false });
    expect(parseCommentSourceOutput('{"version":1,"files":[],"comments":{}}')).toMatchObject({ ok: false });
  });

  test("rejects invalid, duplicate and empty file entries", () => {
    expect(parseCommentSourceOutput(resultDocument(["a.py", "a.py"], []))).toMatchObject({
      ok: false,
      reason: expect.stringContaining("reported file a.py twice"),
    });
    expect(parseCommentSourceOutput(resultDocument([""], []))).toMatchObject({ ok: false });
    expect(parseCommentSourceOutput(resultDocument([1 as unknown as string], []))).toMatchObject({ ok: false });
  });

  test("rejects a comment that is not an object or lacks exactly path, line, column and text", () => {
    expect(parseCommentSourceOutput(resultDocument(["a.py"], ["abcd"]))).toMatchObject({
      ok: false,
      reason: expect.stringContaining("not an object"),
    });
    expect(
      parseCommentSourceOutput(resultDocument(["a.py"], [{ path: "a.py", line: 1, column: 1, extra: true }])),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining("does not carry exactly path, line, column and text"),
    });
    for (const comment of [
      1,
      [],
      { path: "a.py", line: 1, column: 1 },
      { path: "a.py", line: 1, column: 1, text: "# x", extra: true },
    ]) {
      expect(parseCommentSourceOutput(resultDocument(["a.py"], [comment]))).toMatchObject({ ok: false });
    }
  });

  test("rejects a comment with a non-string path, an unreported path or a non-numeric position", () => {
    const base = { path: "a.py", line: 1, column: 1, text: "# x" };
    expect(parseCommentSourceOutput(resultDocument(["a.py"], [{ ...base, path: 1 }]))).toMatchObject({
      reason: expect.stringContaining("non-string path"),
    });
    expect(parseCommentSourceOutput(resultDocument([], [base]))).toMatchObject({
      reason: expect.stringContaining("path is not a reported file"),
    });
    expect(parseCommentSourceOutput(resultDocument(["a.py"], [{ ...base, line: "1" }]))).toMatchObject({
      reason: expect.stringContaining("non-numeric line"),
    });
    expect(parseCommentSourceOutput(resultDocument(["a.py"], [{ ...base, column: "1" }]))).toMatchObject({
      reason: expect.stringContaining("non-numeric column"),
    });
  });

  test("rejects a non-positive or fractional position and a text that is not a string or empty", () => {
    const base = { path: "a.py", line: 1, column: 1, text: "# x" };
    for (const line of [0, -1, 1.5]) {
      expect(parseCommentSourceOutput(resultDocument(["a.py"], [{ ...base, line }]))).toMatchObject({
        reason: expect.stringContaining("invalid line"),
      });
    }
    for (const column of [0, -1, 1.5]) {
      expect(parseCommentSourceOutput(resultDocument(["a.py"], [{ ...base, column }]))).toMatchObject({
        reason: expect.stringContaining("invalid column"),
      });
    }
    expect(parseCommentSourceOutput(resultDocument(["a.py"], [{ ...base, text: 1 }]))).toMatchObject({
      reason: expect.stringContaining("non-string text"),
    });
    expect(parseCommentSourceOutput(resultDocument(["a.py"], [{ ...base, text: "" }]))).toMatchObject({
      reason: expect.stringContaining("no text"),
    });
  });
});

describe("canaryMismatch", () => {
  test("accepts the known set in any order", () => {
    expect(
      canaryMismatch([...CANARY.comments].reverse(), [
        { line: 2, column: 8, text: "# trailing" },
        { line: 1, column: 1, text: "# canary" },
      ]),
    ).toBeUndefined();
  });

  test("names the reported and known sets when a comment is missing, extra or changed", () => {
    const mismatch = canaryMismatch(CANARY.comments, [{ line: 1, column: 1, text: "# canary" }]);
    expect(mismatch).toContain("reported {1:1:# canary}");
    expect(mismatch).toContain("known set is {1:1:# canary, 2:8:# trailing}");
    expect(
      canaryMismatch(CANARY.comments, [...CANARY.comments, { line: 3, column: 1, text: "# extra" }]),
    ).toBeDefined();
    expect(
      canaryMismatch(CANARY.comments, [
        { line: 1, column: 1, text: "# canary" },
        { line: 2, column: 9, text: "# trailing" },
      ]),
    ).toBeDefined();
  });
});

type MarkedComment = { beforeCode: boolean };

describe("markBeforeCode", () => {
  test("marks comments before any code and unmarks those after it", () => {
    const marked = markBeforeCode("// top\nexport const x = 1;\n// after\n", [
      { line: 3, column: 1, text: "// after" },
      { line: 1, column: 1, text: "// top" },
    ]);
    expect(marked).toEqual([
      { line: 1, column: 1, text: "// top", beforeCode: true },
      { line: 3, column: 1, text: "// after", beforeCode: false },
    ]);
  });

  test("a second comment right after the first stays before code", () => {
    const marked = markBeforeCode("# one\n# two\nx = 1\n", [
      { line: 2, column: 1, text: "# two" },
      { line: 1, column: 1, text: "# one" },
    ]);
    expect(marked.map((comment: MarkedComment) => comment.beforeCode)).toEqual([true, true]);
  });

  test("a comment after code on a later line is not before code", () => {
    const marked = markBeforeCode("// one\nx// two\n", [
      { line: 1, column: 1, text: "// one" },
      { line: 2, column: 2, text: "// two" },
    ]);
    expect(marked.map((comment: MarkedComment) => comment.beforeCode)).toEqual([true, false]);
  });

  test("clamps an out-of-range line or column to the end of the file", () => {
    expect(markBeforeCode("x = 1\n", [{ line: 9, column: 1, text: "# beyond" }])[0]?.beforeCode).toBe(false);
    expect(markBeforeCode("x = 1\n", [{ line: 1, column: 99, text: "# far column" }])[0]?.beforeCode).toBe(false);
    expect(markBeforeCode("", [{ line: 1, column: 1, text: "# empty file" }])[0]?.beforeCode).toBe(true);
  });

  test("a multiline comment advances the cursor past its text", () => {
    const marked = markBeforeCode("/* one\n   two */\n# after block\n", [
      { line: 1, column: 1, text: "/* one\n   two */" },
      { line: 3, column: 1, text: "# after block" },
    ]);
    expect(marked.map((comment: MarkedComment) => comment.beforeCode)).toEqual([true, true]);
  });
});

describe("runExternalCommentSource", () => {
  test("proves the canary and returns one result per handed file, including a file with no comments", async () => {
    const outcome = await runSource("ok", [
      { path: "lib/a.py", content: "# a\n# b\n" },
      { path: "lib/empty.py", content: "x = 1\n" },
    ]);
    expect(outcome).toEqual({
      ok: true,
      files: [
        {
          path: "lib/a.py",
          content: "# a\n# b\n",
          comments: [
            { line: 1, column: 1, text: "# a" },
            { line: 2, column: 1, text: "# b" },
          ],
        },
        { path: "lib/empty.py", content: "x = 1\n", comments: [] },
      ],
    });
  });

  test("fails when the canary reports anything but the known set", async () => {
    expect(await runSource("wrong-canary")).toMatchObject({
      ok: false,
      kind: "incomplete-report",
      reason: expect.stringContaining("python canary reported"),
    });
  });

  test("fails when the canary gives no result for its file", async () => {
    expect(await runSource("drop-canary")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("canary gave no result for canary.py"),
    });
  });

  test("fails when a handed file has no result", async () => {
    expect(
      await runSource("missing-file", [
        { path: "lib/a.py", content: "# a\n" },
        { path: "lib/b.py", content: "# b\n" },
      ]),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("gave no result for lib/b.py") });
  });

  test("fails when the source reports an unknown file", async () => {
    const outcome = await runExternalCommentSource(
      {
        language: "python",
        command: ["comment-source"],
        canary: CANARY,
        files: [{ path: "lib/a.py", content: "# a\n" }],
      },
      {
        host: responderHost([
          [
            () => true,
            (call) => {
              const paths = call.args.slice(call.args.indexOf("--") + 1);
              return { stdout: resultDocument([...paths, "intruder.py"], []) };
            },
          ],
        ]).host,
      },
    );
    expect(outcome).toMatchObject({
      ok: false,
      reason: expect.stringContaining("reported an unknown file intruder.py"),
    });
  });

  test("reports a missing tool as a missing tool", async () => {
    expect(await runSource("missing-tool")).toEqual({
      ok: false,
      kind: "missing-tool",
      reason: "G13: comment source comment-source is missing from PATH",
    });
  });

  test("reports a 127 exit as a missing tool, naming the tool the source names", async () => {
    expect(await runSource("toolchain-missing")).toEqual({
      ok: false,
      kind: "missing-tool",
      reason: "G13: comment source rustc is missing from PATH",
    });
  });

  test("names the source's own executable when a 127 exit names no tool", async () => {
    expect(await runSource("toolchain-missing-unnamed")).toEqual({
      ok: false,
      kind: "missing-tool",
      reason: "G13: comment source comment-source is missing from PATH",
    });
  });

  test("reports a failing canary exit with its trimmed stderr", async () => {
    expect(await runSource("exit")).toEqual({
      ok: false,
      kind: "failed-command",
      reason: "G13: comment source comment-source exited 3: source exploded",
    });
  });

  test("reports a failing real-file exit and malformed real-file output as failures", async () => {
    expect(await runSource("exit-real")).toMatchObject({
      ok: false,
      kind: "failed-command",
      reason: expect.stringContaining("real failed"),
    });
    expect(await runSource("bad-json-real")).toMatchObject({
      ok: false,
      kind: "incomplete-report",
      reason: expect.stringContaining("not valid JSON"),
    });
  });

  test("reports malformed canary output as an incomplete report", async () => {
    expect(await runSource("bad-json")).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: "G13: comment source output is not valid JSON",
    });
  });

  test("reports a bounded-output failure as a failed command, not a pass", async () => {
    expect(await runSource("ok", [{ path: "lib/a.py", content: "# a\n" }], 8)).toMatchObject({
      ok: false,
      kind: "failed-command",
      reason: expect.stringContaining("ENOBUFS"),
    });
  });

  test("removes its temporary mirror after the run", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "g13-source-scratch-"));
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = scratch;
    try {
      expect((await runSource("ok")).ok).toBe(true);
      expect(readdirSync(scratch)).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("refuses a canary path outside the repository", async () => {
    const outcome = await runExternalCommentSource(
      { language: "python", command: ["comment-source"], canary: { ...CANARY, path: "../canary.py" }, files: [] },
      { host: sourceHost() },
    );
    expect(outcome).toEqual({
      ok: false,
      kind: "policy-refusal",
      reason: "G13: python canary path is not repository-relative: ../canary.py",
    });
  });
});
