import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { type CommentDirective, filterProseComments } from "../src/gates/commentDirectives.ts";
import {
  PYTHON_COMMENT_SOURCE_VERSION,
  PYTHON_TOKENIZE_ADAPTER,
  pythonCommentSource,
} from "../src/gates/commentSourcePython.ts";
import { runExternalCommentSource } from "../src/gates/commentSources.ts";
import { nodeHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

type SourceComment = { path: string; line: number; column: number; text: string };
type RecordedRun = {
  path: string;
  content: string;
  output: { version: number; files: string[]; comments: SourceComment[] };
};
type Recording = {
  tool: string;
  version: string;
  script: string;
  runs: { fixture: RecordedRun; exclusions: RecordedRun; canary: RecordedRun };
};

const recording = JSON.parse(
  readFileSync(new URL("./fixtures/comment-sources.python-3.15.3.json", import.meta.url), "utf8"),
) as Recording;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function recordedPython(mode: "ok" | "drop-canary-comment"): string {
  const binDir = mkdtempSync(join(tmpdir(), "superman-g13-python-"));
  tempDirs.push(binDir);
  const script = [
    "#!/usr/bin/env node",
    "const args = process.argv.slice(2);",
    'const paths = args.slice(args.indexOf("--") + 1);',
    `const recording = ${JSON.stringify(recording)};`,
    `const mode = ${JSON.stringify(mode)};`,
    "const files = [];",
    "const comments = [];",
    "for (const path of paths) {",
    "  const run = Object.values(recording.runs).find((entry) => entry.path === path);",
    "  if (!run) continue;",
    "  files.push(path);",
    "  for (const comment of run.output.comments) comments.push({ ...comment, path });",
    "}",
    'if (mode === "drop-canary-comment" && paths.includes(recording.runs.canary.path)) comments.shift();',
    "process.stdout.write(JSON.stringify({ version: 1, files, comments }));",
    "",
  ].join("\n");
  writeFileSync(join(binDir, "python3"), script, "utf8");
  chmodSync(join(binDir, "python3"), 0o755);
  return binDir;
}

function runRecorded(
  mode: "ok" | "drop-canary-comment" = "ok",
  files: { path: string; content: string }[] = [
    { path: recording.runs.fixture.path, content: recording.runs.fixture.content },
  ],
) {
  const source = pythonCommentSource();
  return runExternalCommentSource(
    { language: "python", command: source.command, canary: source.canary, files },
    { host: nodeHost(), env: { PATH: `${recordedPython(mode)}:${process.env.PATH ?? ""}` } },
  );
}

function commentsOf(run: RecordedRun): SourceComment[] {
  return run.output.comments;
}

describe("Python comment source", () => {
  test("reports an own-line comment and a trailing comment with line, column and text", async () => {
    const outcome = await runRecorded();
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const reported = outcome.files[0]?.comments ?? [];
    const ownLine = reported.find((comment) => comment.text === "# own line");
    const trailing = reported.find((comment) => comment.text === "# trailing after code");
    expect(ownLine).toEqual({ line: 4, column: 1, text: "# own line" });
    expect(trailing).toEqual({ line: 19, column: 25, text: "# trailing after code" });
  });

  test("reports no comment for a hash inside a string or a docstring", async () => {
    const exclusions = recording.runs.exclusions;
    const outcome = await runRecorded("ok", [{ path: exclusions.path, content: exclusions.content }]);
    expect(outcome).toEqual({
      ok: true,
      files: [{ path: exclusions.path, content: exclusions.content, comments: [] }],
    });
  });

  test("reports no hashbang and reports an encoding declaration as a comment", async () => {
    const comments = commentsOf(recording.runs.fixture);
    expect(comments.some((comment) => comment.text.startsWith("#!"))).toBe(false);
    expect(comments.find((comment) => comment.text.includes("coding"))).toEqual({
      path: recording.runs.fixture.path,
      line: 2,
      column: 1,
      text: "# -*- coding: utf-8 -*-",
    });
  });

  test("names the tool and version the recording came from", () => {
    expect(recording.tool).toBe("python3");
    expect(recording.version).toBe(PYTHON_COMMENT_SOURCE_VERSION);
    expect(recording.script).toBe(PYTHON_TOKENIZE_ADAPTER);
  });

  test("passes the canary on the recorded output and fails when a comment is dropped from it", async () => {
    const canary = recording.runs.canary;
    expect(pythonCommentSource().canary).toEqual({
      path: canary.path,
      content: canary.content,
      comments: canary.output.comments.map(({ line, column, text }) => ({ line, column, text })),
    });
    expect((await runRecorded()).ok).toBe(true);
    expect(await runRecorded("drop-canary-comment")).toMatchObject({
      ok: false,
      kind: "incomplete-report",
      reason: expect.stringContaining("python canary reported"),
    });
  });

  test("fails as a missing tool when the Python executable is absent", async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), "superman-g13-no-tool-"));
    tempDirs.push(emptyDir);
    const source = pythonCommentSource();
    expect(
      await runExternalCommentSource(
        { language: "python", command: source.command, canary: source.canary, files: [] },
        { host: nodeHost(), env: { PATH: emptyDir } },
      ),
    ).toEqual({ ok: false, kind: "missing-tool", reason: "G13: comment source python3 is missing from PATH" });
  });

  test("holds an encoding declaration to a directive only at the position the directive names", () => {
    const encoding = commentsOf(recording.runs.fixture).find((comment) => comment.text.includes("coding"));
    if (!encoding) throw new Error("recording holds no encoding declaration");
    const marked = [{ line: encoding.line, column: encoding.column, text: encoding.text, beforeCode: true }];
    const atTop: CommentDirective = {
      language: "python",
      pattern: "^#\\s*-\\*-(?:\\s*coding[:=]\\s*([-\\w.]+))?\\s*-\\*-",
      regex: /^#\s*-\*-(?:\s*coding[:=]\s*([-\w.]+))?\s*-\*-/u,
      position: "top",
      allowTrailingText: true,
      reason: "Python encoding declaration",
    };
    expect(filterProseComments(marked, "python", [])).toHaveLength(1);
    expect(filterProseComments(marked, "python", [atTop])).toEqual([]);
    expect(filterProseComments([{ ...marked[0], beforeCode: false }], "python", [atTop])).toHaveLength(1);
  });
});
