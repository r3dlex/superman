import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  RUST_COMMENT_SOURCE_CANARY,
  RUST_COMMENT_SOURCE_SCRIPT,
  RUST_COMMENT_SOURCE_VERSION,
  rustCommentSource,
  rustCommentSourceCommand,
} from "../src/gates/commentSourceRust.ts";
import { parseCommentSourceOutput, runExternalCommentSource } from "../src/gates/commentSources.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

type SourceComment = { path: string; line: number; column: number; text: string };

type Recording = { path: string; content: string; stdout: string };

type RecordingFixture = {
  tool: string;
  version: string;
  rulesTool: string;
  rulesVersion: string;
  rulesVersionOutput: string;
  script: string;
  rulesProbe: { env: Record<string, string>; runs: { path: string; command: string[]; commentTexts: string[] }[] };
  compilerLexer: { usable: boolean; verifiedWith: string; probes: string[]; chosen: string };
  recordings: Recording[];
};

const RECORDING: RecordingFixture = JSON.parse(
  readFileSync(join(import.meta.dirname, "fixtures/comment-sources.rust-1.100.1.json"), "utf8"),
) as RecordingFixture;
const CANARY_RECORDING = RECORDING.recordings[0] as Recording;
const FILE_RECORDING = RECORDING.recordings[1] as Recording;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type FakeMode = "ok" | "drop-canary-comment";

function fakeRustExecutable(mode: FakeMode): string[] {
  const dir = mkdtempSync(join(tmpdir(), "rust-source-fake-"));
  tempDirs.push(dir);
  const script = join(dir, "fake-rust-source.cjs");
  const body = [
    "#!/usr/bin/env node",
    "const args = process.argv.slice(2);",
    'const paths = args.slice(args.indexOf("--") + 1);',
    `const recordings = ${JSON.stringify(RECORDING.recordings)};`,
    `const mode = ${JSON.stringify(mode)};`,
    "const files = [];",
    "const comments = [];",
    "for (const path of paths) {",
    "  const entry = recordings.find((recording) => recording.path === path);",
    "  if (!entry) {",
    '    process.stderr.write("unexpected paths: " + paths.join(",") + "\\n");',
    "    process.exit(3);",
    "  }",
    "  files.push(path);",
    "  for (const comment of JSON.parse(entry.stdout).comments) comments.push({ ...comment, path });",
    "}",
    'if (mode === "drop-canary-comment" && paths.includes(recordings[0].path)) comments.shift();',
    "process.stdout.write(JSON.stringify({ version: 1, files, comments }));",
    "",
  ].join("\n");
  writeFileSync(script, body);
  return [process.execPath, script];
}

function runRustSource(
  mode: FakeMode = "ok",
  files: { path: string; content: string }[] = [{ path: FILE_RECORDING.path, content: FILE_RECORDING.content }],
) {
  return runExternalCommentSource(
    { language: "rust", command: fakeRustExecutable(mode), canary: RUST_COMMENT_SOURCE_CANARY, files },
    { host: nodeHost() },
  );
}

function fakeRustcOnPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "rust-source-path-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "rustc"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return join(dir, "bin");
}

function runRustScript(files: { path: string; content: string }[]) {
  return runExternalCommentSource(
    {
      language: "rust",
      command: rustCommentSourceCommand(process.execPath),
      canary: RUST_COMMENT_SOURCE_CANARY,
      files,
    },
    { host: nodeHost(), env: { PATH: fakeRustcOnPath() } },
  );
}

function recordedComments(recording: Recording): SourceComment[] {
  const parsed = parseCommentSourceOutput(recording.stdout);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.result.comments;
}

describe("rustCommentSource", () => {
  test("declares the Rust token-rule script as an external source with the canary", () => {
    expect(rustCommentSource()).toEqual({
      kind: "external",
      command: ["node", "-e", RUST_COMMENT_SOURCE_SCRIPT],
      canary: RUST_COMMENT_SOURCE_CANARY,
    });
    expect(rustCommentSourceCommand("/opt/bin/node")).toEqual(["/opt/bin/node", "-e", RUST_COMMENT_SOURCE_SCRIPT]);
  });

  test("the recording names rustc 1.100.1 as the token rules it implements", () => {
    expect(RECORDING.rulesTool).toBe("rustc");
    expect(RECORDING.rulesVersion).toBe(RUST_COMMENT_SOURCE_VERSION);
    expect(RECORDING.rulesVersionOutput).toContain("rustc 1.100.1");
    expect(RECORDING.compilerLexer.usable).toBe(false);
    expect(RECORDING.compilerLexer.verifiedWith).toContain("rustc 1.100.1");
  });

  test("the canary is the recorded canary, comment for comment", () => {
    const recorded = recordedComments(CANARY_RECORDING);
    expect(RUST_COMMENT_SOURCE_CANARY.path).toBe(CANARY_RECORDING.path);
    expect(RUST_COMMENT_SOURCE_CANARY.content).toBe(CANARY_RECORDING.content);
    expect(recorded.map(({ line, column, text }) => ({ line, column, text }))).toEqual(
      RUST_COMMENT_SOURCE_CANARY.comments,
    );
  });
});

describe("the Rust comment source adapter", () => {
  test("reports every comment form with line, column and text", async () => {
    const outcome = await runRustSource();
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const comments = outcome.files[0]?.comments ?? [];
    expect(comments.find((comment) => comment.text === "// own line")).toEqual({
      line: 4,
      column: 1,
      text: "// own line",
    });
    expect(comments.find((comment) => comment.text === "/// Doc line before an item.")).toEqual({
      line: 5,
      column: 1,
      text: "/// Doc line before an item.",
    });
    expect(comments.find((comment) => comment.text === "//! Inner doc at the crate top.")).toEqual({
      line: 2,
      column: 1,
      text: "//! Inner doc at the crate top.",
    });
    expect(comments.find((comment) => comment.text === "/** Doc block before an item. */")).toEqual({
      line: 6,
      column: 1,
      text: "/** Doc block before an item. */",
    });
    expect(comments.find((comment) => comment.text === "/*! Inner doc block at the crate top. */")).toEqual({
      line: 3,
      column: 1,
      text: "/*! Inner doc block at the crate top. */",
    });
    expect(comments.find((comment) => comment.text.startsWith("/* block /* nested */"))).toEqual({
      line: 8,
      column: 5,
      text: "/* block /* nested */ still the outer block\n       with a // line inside it */",
    });
    expect(comments.find((comment) => comment.text === "// tail expression comment")).toEqual({
      line: 24,
      column: 11,
      text: "// tail expression comment",
    });
  });

  test("reports no comment for // in strings, raw strings, char literals or lifetimes, and no hashbang", async () => {
    const outcome = await runRustSource();
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const comments = outcome.files[0]?.comments ?? [];
    expect(comments.every((comment) => comment.line !== 1)).toBe(true);
    const texts = comments.map((comment) => comment.text);
    for (const decoy of [
      "// inside a string",
      "// inside a raw string",
      "// inside a raw byte string",
      "// inside a c string",
      "// inside a raw c string",
    ]) {
      expect(texts.some((text) => text.includes(decoy))).toBe(false);
    }
    expect(texts).toContain("// trailing after code");
  });

  test("agrees comment for comment with the recorded rustc lexer probe", () => {
    for (const recording of RECORDING.recordings) {
      const probe = RECORDING.rulesProbe.runs.find((run) => run.path === recording.path);
      if (!probe) throw new Error(`no probe for ${recording.path}`);
      expect(
        recordedComments(recording)
          .map((comment) => comment.text)
          .sort(),
      ).toEqual([...probe.commentTexts].sort());
    }
  });

  test("the embedded script strips a UTF-8 BOM before counting lines and columns", async () => {
    const outcome = await runRustScript([{ path: "bom.rs", content: "\uFEFF// bom comment\nfn main() {}\n" }]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.files[0]?.comments).toEqual([{ line: 1, column: 1, text: "// bom comment" }]);
  });

  test("the embedded script excludes a shebang but keeps comments inside inner attributes", async () => {
    const shebang = await runRustScript([
      { path: "shebang.rs", content: "#!/usr/bin/env rustc\n// after shebang\nfn main() {}\n" },
    ]);
    expect(shebang.ok).toBe(true);
    if (!shebang.ok) return;
    expect(shebang.files[0]?.comments).toEqual([{ line: 2, column: 1, text: "// after shebang" }]);
    const block = await runRustScript([
      { path: "block_attr.rs", content: "#! /* c */ [allow(dead_code)]\nfn main() {}\n" },
    ]);
    expect(block.ok).toBe(true);
    if (!block.ok) return;
    expect(block.files[0]?.comments).toEqual([{ line: 1, column: 4, text: "/* c */" }]);
    const line = await runRustScript([
      { path: "line_attr.rs", content: "#! // c\n[allow(dead_code)]\nfn main() {}\n" },
    ]);
    expect(line.ok).toBe(true);
    if (!line.ok) return;
    expect(line.files[0]?.comments).toEqual([{ line: 1, column: 4, text: "// c" }]);
  });

  test("the embedded script treats a doc comment after #! as a shebang and reports no comment", async () => {
    for (const content of [
      "#!/*! doc */ [allow(dead_code)]\nfn main() {}\n",
      "#! /// doc\n[allow(dead_code)]\nfn main() {}\n",
      "#! //! doc\n[allow(dead_code)]\nfn main() {}\n",
    ]) {
      const outcome = await runRustScript([{ path: "shebang_doc.rs", content }]);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.files[0]?.comments).toEqual([]);
    }
  });

  test("the embedded script counts a non-BMP identifier as one column before a later comment", async () => {
    const outcome = await runRustScript([{ path: "astral.rs", content: "fn main() { let 𐐀 = 1; // astral\n}\n" }]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.files[0]?.comments).toEqual([{ line: 1, column: 24, text: "// astral" }]);
  });

  test("passes the canary on the recorded output and fails when a comment is dropped from it", async () => {
    expect((await runRustSource()).ok).toBe(true);
    const dropped = await runRustSource("drop-canary-comment");
    expect(dropped).toMatchObject({ ok: false, kind: "incomplete-report" });
    expect(dropped.ok ? "" : dropped.reason).toContain("rust canary reported");
  });

  test("fails as a missing tool when the source executable is absent", async () => {
    const outcome = await runExternalCommentSource(
      {
        language: "rust",
        command: rustCommentSourceCommand(),
        canary: RUST_COMMENT_SOURCE_CANARY,
        files: [],
      },
      { host: responderHost([[() => true, () => ({ throwNotFound: true })]]).host, env: {} },
    );
    expect(outcome).toEqual({
      ok: false,
      kind: "missing-tool",
      reason: "G13: comment source node is missing from PATH",
    });
  });

  test("fails as a missing tool when rustc is absent from the source's PATH", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rust-source-toolchain-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "bin"));
    symlinkSync(process.execPath, join(dir, "bin", "node"));
    const outcome = await runExternalCommentSource(
      {
        language: "rust",
        command: rustCommentSourceCommand(),
        canary: RUST_COMMENT_SOURCE_CANARY,
        files: [],
      },
      { host: nodeHost(), env: { PATH: join(dir, "bin") } },
    );
    expect(outcome).toEqual({
      ok: false,
      kind: "missing-tool",
      reason: "G13: comment source rustc is missing from PATH",
    });
  });
});
