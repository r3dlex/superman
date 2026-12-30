import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  CSHARP_COMMENT_SOURCE_CANARY,
  csharpCommentSource,
  csharpCommentSourceCommand,
  csharpCommentSourceProject,
} from "../src/gates/commentSourceCsharp.ts";
import { parseCommentSourceOutput, runExternalCommentSource } from "../src/gates/commentSources.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

type Recording = { path: string; content: string; stdout: string };

type RecordingFixture = {
  tool: string;
  version: string;
  versionOutput: string;
  roslynVersion: string;
  roslynVersionOutput: string;
  invocation: string;
  script: string;
  recordings: Recording[];
};

const RECORDING: RecordingFixture = JSON.parse(
  readFileSync(join(import.meta.dirname, "fixtures/csharp-comment-source-11.0.101.json"), "utf8"),
) as RecordingFixture;
const CANARY_RECORDING = RECORDING.recordings[0] as Recording;
const FILE_RECORDING = RECORDING.recordings[1] as Recording;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type FakeMode = "ok" | "drop-canary";

function fakeDotnetExecutable(mode: FakeMode): string[] {
  const dir = mkdtempSync(join(tmpdir(), "csharp-source-fake-"));
  tempDirs.push(dir);
  const script = join(dir, "fake-dotnet.cjs");
  const body = [
    "#!/usr/bin/env node",
    "const args = process.argv.slice(2);",
    'const paths = args.slice(args.indexOf("--") + 1);',
    `const recordings = ${JSON.stringify(RECORDING.recordings)};`,
    `const mode = ${JSON.stringify(mode)};`,
    "if (paths.length === 0) {",
    "  process.stdout.write(JSON.stringify({ version: 1, files: [], comments: [] }));",
    "  process.exit(0);",
    "}",
    "const entry = recordings.find((recording) => paths.length === 1 && recording.path === paths[0]);",
    "if (!entry) {",
    '  process.stderr.write("unexpected paths: " + paths.join(",") + "\\n");',
    "  process.exit(3);",
    "}",
    'if (mode === "ok") {',
    "  process.stdout.write(entry.stdout);",
    "  process.exit(0);",
    "}",
    "const result = JSON.parse(entry.stdout);",
    'if (mode === "drop-canary" && entry.path === recordings[0].path) result.comments = result.comments.slice(1);',
    "process.stdout.write(JSON.stringify(result));",
    "",
  ].join("\n");
  writeFileSync(script, body);
  return [process.execPath, script];
}

function runCsharpSource(mode: FakeMode = "ok", files: { path: string; content: string }[] = []) {
  return runExternalCommentSource(
    { language: "csharp", command: fakeDotnetExecutable(mode), canary: CSHARP_COMMENT_SOURCE_CANARY, files },
    { host: nodeHost() },
  );
}

describe("csharpCommentSource", () => {
  test("declares C#'s tokenizer as an external source with the canary and command", () => {
    expect(csharpCommentSource()).toEqual({
      kind: "external",
      command: csharpCommentSourceCommand(),
      canary: CSHARP_COMMENT_SOURCE_CANARY,
    });
    expect(csharpCommentSourceCommand("/opt/dotnet/dotnet")).toEqual([
      "/opt/dotnet/dotnet",
      "run",
      "--project",
      csharpCommentSourceProject(),
      "--artifacts-path",
      ".comment-source-build",
    ]);
    expect(
      csharpCommentSourceProject()
        .replaceAll("\\", "/")
        .endsWith("src/gates/csharp-comment-source/CommentSource.csproj"),
    ).toBe(true);
  });

  test("the recording names .NET 11.0.101 and Roslyn 5.12.0 as the tool versions it came from", () => {
    expect(RECORDING.tool).toBe("dotnet");
    expect(RECORDING.version).toBe("11.0.101");
    expect(RECORDING.versionOutput).toBe("11.0.101");
    expect(RECORDING.roslynVersion).toBe("5.12.0");
    expect(RECORDING.roslynVersionOutput).toContain("5.12.0");
    expect(RECORDING.script).toBe("src/gates/csharp-comment-source/Program.cs");
    expect(RECORDING.invocation).toContain("dotnet run --project");
  });

  test("the canary is the recorded canary, comment for comment", () => {
    const recorded = parseCommentSourceOutput(CANARY_RECORDING.stdout);
    expect(recorded.ok).toBe(true);
    if (!recorded.ok) return;
    expect(CSHARP_COMMENT_SOURCE_CANARY.path).toBe(CANARY_RECORDING.path);
    expect(CSHARP_COMMENT_SOURCE_CANARY.content).toBe(CANARY_RECORDING.content);
    expect(recorded.result.files).toEqual([CANARY_RECORDING.path]);
    expect(recorded.result.comments.map(({ line, column, text }) => ({ line, column, text }))).toEqual(
      CSHARP_COMMENT_SOURCE_CANARY.comments,
    );
  });
});

describe("the C# comment source adapter", () => {
  test("reports a recorded C# file's line, documentation and block comments with line, column and text", async () => {
    const outcome = await runCsharpSource("ok", [{ path: FILE_RECORDING.path, content: FILE_RECORDING.content }]);
    expect(outcome).toEqual({
      ok: true,
      files: [
        {
          path: "lib/recorded.cs",
          content: FILE_RECORDING.content,
          comments: [
            { line: 2, column: 1, text: "// own line" },
            { line: 3, column: 1, text: "/// <summary>\n/// documentation comment\n/// </summary>" },
            { line: 6, column: 1, text: "/** block documentation */" },
            { line: 7, column: 1, text: "/* block\n   comment */" },
            { line: 24, column: 5, text: "// own line in a type" },
            { line: 25, column: 20, text: "// trailing after code" },
            { line: 26, column: 5, text: "/* leading block */" },
          ],
        },
      ],
    });
  });

  test("proves the canary on the recorded output", async () => {
    expect(await runCsharpSource()).toEqual({ ok: true, files: [] });
  });

  test("fails the canary when a comment is dropped from the recorded output", async () => {
    const outcome = await runCsharpSource("drop-canary");
    expect(outcome).toMatchObject({ ok: false, kind: "incomplete-report" });
    const reason = outcome.ok ? "" : outcome.reason;
    expect(reason).toContain("csharp canary reported {");
    expect(reason).toContain(
      "where the known set is {14:21:// canary after code, 2:1:// canary own line, 3:1:/// canary documentation, 4:1:/* canary block */}",
    );
  });

  test("fails as a missing tool when the .NET toolchain is absent", async () => {
    const outcome = await runExternalCommentSource(
      {
        language: "csharp",
        command: csharpCommentSourceCommand(),
        canary: CSHARP_COMMENT_SOURCE_CANARY,
        files: [],
      },
      { host: responderHost([[() => true, () => ({ throwNotFound: true })]]).host, env: {} },
    );
    expect(outcome).toEqual({
      ok: false,
      kind: "missing-tool",
      reason: "G13: comment source dotnet is missing from PATH",
    });
  });
});
