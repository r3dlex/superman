import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  ELIXIR_COMMENT_SOURCE_CANARY,
  ELIXIR_COMMENT_SOURCE_SCRIPT,
  elixirCommentSource,
  elixirCommentSourceCommand,
} from "../src/gates/commentSourceElixir.ts";
import { parseCommentSourceOutput, runExternalCommentSource } from "../src/gates/commentSources.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

type Recording = { path: string; content: string; stdout: string };

type RecordingFixture = {
  tool: string;
  version: string;
  versionOutput: string;
  recordings: Recording[];
  oldVersionRefusal: { version: string; simulated: boolean; status: number; stderr: string };
};

const RECORDING: RecordingFixture = JSON.parse(
  readFileSync(join(import.meta.dirname, "fixtures/elixir-comment-source-1.20.5.json"), "utf8"),
) as RecordingFixture;
const CANARY_RECORDING = RECORDING.recordings[0] as Recording;
const FILE_RECORDING = RECORDING.recordings[1] as Recording;
const HASHBANG_LIKE_RECORDING = RECORDING.recordings[2] as Recording;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type FakeMode = "ok" | "drop-canary" | "too-old";

function fakeElixirExecutable(mode: FakeMode): string[] {
  const dir = mkdtempSync(join(tmpdir(), "elixir-source-fake-"));
  tempDirs.push(dir);
  const script = join(dir, "fake-elixir.cjs");
  const body = [
    "#!/usr/bin/env node",
    "const args = process.argv.slice(2);",
    'const paths = args.slice(args.indexOf("--") + 1);',
    `const recordings = ${JSON.stringify(RECORDING.recordings)};`,
    `const oldVersion = ${JSON.stringify(RECORDING.oldVersionRefusal)};`,
    `const mode = ${JSON.stringify(mode)};`,
    'if (mode === "too-old") {',
    '  process.stderr.write(oldVersion.stderr + "\\n");',
    "  process.exit(oldVersion.status);",
    "}",
    "if (paths.length === 0) {",
    "  process.stdout.write(JSON.stringify({ version: 1, files: [], comments: [] }));",
    "  process.exit(0);",
    "}",
    "const entry = recordings.find((recording) => paths.length === 1 && recording.path === paths[0]);",
    "if (!entry) {",
    '  process.stderr.write("unexpected paths: " + paths.join(",") + "\\n");',
    "  process.exit(3);",
    "}",
    "const result = JSON.parse(entry.stdout);",
    'if (mode === "drop-canary" && entry.path === recordings[0].path) result.comments = result.comments.slice(1);',
    "process.stdout.write(JSON.stringify(result));",
    "",
  ].join("\n");
  writeFileSync(script, body);
  return [process.execPath, script];
}

function runElixirSource(mode: FakeMode = "ok", files: { path: string; content: string }[] = []) {
  return runExternalCommentSource(
    { language: "elixir", command: fakeElixirExecutable(mode), canary: ELIXIR_COMMENT_SOURCE_CANARY, files },
    { host: nodeHost() },
  );
}

describe("elixirCommentSource", () => {
  test("declares Elixir's tokenizer as an external source with the canary and script", () => {
    expect(elixirCommentSource()).toEqual({
      kind: "external",
      command: ["elixir", "-e", ELIXIR_COMMENT_SOURCE_SCRIPT],
      canary: ELIXIR_COMMENT_SOURCE_CANARY,
    });
    expect(elixirCommentSourceCommand("/opt/elixir/bin/elixir")).toEqual([
      "/opt/elixir/bin/elixir",
      "-e",
      ELIXIR_COMMENT_SOURCE_SCRIPT,
    ]);
  });

  test("the recording names Elixir 1.20.5 as the tool version it came from", () => {
    expect(RECORDING.tool).toBe("elixir");
    expect(RECORDING.version).toBe("1.20.5");
    expect(RECORDING.versionOutput).toContain("Elixir 1.20.5");
  });

  test("the canary is the recorded canary, comment for comment", () => {
    const recorded = parseCommentSourceOutput(CANARY_RECORDING.stdout);
    expect(recorded.ok).toBe(true);
    if (!recorded.ok) return;
    expect(ELIXIR_COMMENT_SOURCE_CANARY.path).toBe(CANARY_RECORDING.path);
    expect(ELIXIR_COMMENT_SOURCE_CANARY.content).toBe(CANARY_RECORDING.content);
    expect(recorded.result.files).toEqual([CANARY_RECORDING.path]);
    expect(recorded.result.comments.map(({ line, column, text }) => ({ line, column, text }))).toEqual(
      ELIXIR_COMMENT_SOURCE_CANARY.comments,
    );
  });
});

describe("the Elixir comment source adapter", () => {
  test("reports a recorded Elixir file's own-line and trailing comments with line, column and text", async () => {
    const outcome = await runElixirSource("ok", [{ path: FILE_RECORDING.path, content: FILE_RECORDING.content }]);
    expect(outcome).toEqual({
      ok: true,
      files: [
        {
          path: "lib/recorded.ex",
          content: FILE_RECORDING.content,
          comments: [
            { line: 2, column: 1, text: "# own line" },
            { line: 17, column: 5, text: "# own line inside a function" },
            { line: 18, column: 45, text: "# trailing after code" },
          ],
        },
      ],
    });
  });

  test("reports a line-one #! text that is not a column-one hashbang", async () => {
    const outcome = await runElixirSource("ok", [
      { path: HASHBANG_LIKE_RECORDING.path, content: HASHBANG_LIKE_RECORDING.content },
    ]);
    expect(outcome).toEqual({
      ok: true,
      files: [
        {
          path: "lib/hashbang_like.ex",
          content: HASHBANG_LIKE_RECORDING.content,
          comments: [
            { line: 1, column: 11, text: "#! trailing hashbang-like" },
            { line: 2, column: 1, text: "# second line comment" },
          ],
        },
      ],
    });
  });

  test("proves the canary on the recorded output", async () => {
    expect(await runElixirSource()).toEqual({ ok: true, files: [] });
  });

  test("fails the canary when a comment is dropped from the recorded output", async () => {
    const outcome = await runElixirSource("drop-canary");
    expect(outcome).toMatchObject({ ok: false, kind: "incomplete-report" });
    const reason = outcome.ok ? "" : outcome.reason;
    expect(reason).toContain("elixir canary reported {11:10:# canary trailing}");
    expect(reason).toContain("known set is {11:10:# canary trailing, 2:1:# canary own line}");
  });

  test("fails as a missing tool when the Elixir toolchain is absent", async () => {
    const outcome = await runExternalCommentSource(
      {
        language: "elixir",
        command: elixirCommentSourceCommand(),
        canary: ELIXIR_COMMENT_SOURCE_CANARY,
        files: [],
      },
      { host: responderHost([[() => true, () => ({ throwNotFound: true })]]).host, env: {} },
    );
    expect(outcome).toEqual({
      ok: false,
      kind: "missing-tool",
      reason: "G13: comment source elixir is missing from PATH",
    });
  });

  test("fails and never passes when the Elixir toolchain is older than 1.13", async () => {
    const outcome = await runElixirSource("too-old");
    expect(outcome).toMatchObject({ ok: false, kind: "failed-command" });
    const reason = outcome.ok ? "" : outcome.reason;
    expect(reason).toContain(`exited ${RECORDING.oldVersionRefusal.status}`);
    expect(reason).toContain("needs Code.string_to_quoted_with_comments/2, added in Elixir 1.13");
  });
});
