import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  HASKELL_COMMENT_SOURCE_CANARY,
  HASKELL_COMMENT_SOURCE_SCRIPT,
  haskellCommentSource,
  haskellCommentSourceCommand,
} from "../src/gates/commentSourceHaskell.ts";
import { parseCommentSourceOutput, runExternalCommentSource } from "../src/gates/commentSources.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

type Recording = { path: string; content: string; stdout: string };

type RecordingFixture = {
  tool: string;
  version: string | null;
  versionOutput: string | null;
  recordingKind: string;
  captured: boolean;
  pendingCapture: string;
  classifications: Record<string, string>;
  ruleSources: string[];
  recordings: Recording[];
};

const RECORDING: RecordingFixture = JSON.parse(
  readFileSync(join(import.meta.dirname, "fixtures/haskell-comment-source-documented-rules.json"), "utf8"),
) as RecordingFixture;
const CANARY_RECORDING = RECORDING.recordings[0] as Recording;
const FILE_RECORDING = RECORDING.recordings[1] as Recording;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type FakeMode = "ok" | "drop-canary";

function fakeGhcExecutable(mode: FakeMode): string[] {
  const dir = mkdtempSync(join(tmpdir(), "haskell-source-fake-"));
  tempDirs.push(dir);
  const script = join(dir, "fake-ghc.cjs");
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
    "const result = JSON.parse(entry.stdout);",
    'if (mode === "drop-canary" && entry.path === recordings[0].path) result.comments = result.comments.slice(1);',
    "process.stdout.write(JSON.stringify(result));",
    "",
  ].join("\n");
  writeFileSync(script, body);
  return [process.execPath, script];
}

function runHaskellSource(mode: FakeMode = "ok", files: { path: string; content: string }[] = []) {
  return runExternalCommentSource(
    { language: "haskell", command: fakeGhcExecutable(mode), canary: HASKELL_COMMENT_SOURCE_CANARY, files },
    { host: nodeHost() },
  );
}

describe("haskellCommentSource", () => {
  test("declares the GHC parser as an external source with the canary and the recorded script", () => {
    expect(haskellCommentSource()).toEqual({
      kind: "external",
      command: ["ghc", "-package", "ghc", "-e", HASKELL_COMMENT_SOURCE_SCRIPT],
      canary: HASKELL_COMMENT_SOURCE_CANARY,
    });
    expect(haskellCommentSourceCommand("/opt/ghc/bin/ghc")).toEqual([
      "/opt/ghc/bin/ghc",
      "-package",
      "ghc",
      "-e",
      HASKELL_COMMENT_SOURCE_SCRIPT,
    ]);
  });

  test("is a documented-rule recording pending a real GHC capture, and claims no tool version", () => {
    expect(RECORDING.tool).toBe("ghc");
    expect(RECORDING.recordingKind).toBe("documented-rule");
    expect(RECORDING.captured).toBe(false);
    expect(RECORDING.version).toBeNull();
    expect(RECORDING.versionOutput).toBeNull();
    expect(RECORDING.pendingCapture).toContain("protected-path follow-up");
    expect(RECORDING.classifications.pragma).toContain("pragma");
    expect(RECORDING.classifications.literate).toContain("unlit");
  });

  test("the canary is the recorded canary, comment for comment", () => {
    const recorded = parseCommentSourceOutput(CANARY_RECORDING.stdout);
    expect(recorded.ok).toBe(true);
    if (!recorded.ok) return;
    expect(HASKELL_COMMENT_SOURCE_CANARY.path).toBe(CANARY_RECORDING.path);
    expect(HASKELL_COMMENT_SOURCE_CANARY.content).toBe(CANARY_RECORDING.content);
    expect(recorded.result.files).toEqual([CANARY_RECORDING.path]);
    expect(recorded.result.comments.map(({ line, column, text }) => ({ line, column, text }))).toEqual(
      HASKELL_COMMENT_SOURCE_CANARY.comments,
    );
  });
});

describe("the Haskell comment source adapter", () => {
  test("reports line, block, nested and Haddock comments with line, column and text, and no string, char, quasi-quote, pragma, hashbang or operator", async () => {
    const outcome = await runHaskellSource("ok", [{ path: FILE_RECORDING.path, content: FILE_RECORDING.content }]);
    expect(outcome).toEqual({
      ok: true,
      files: [
        {
          path: "src/Recorded.hs",
          content: FILE_RECORDING.content,
          comments: [
            { line: 2, column: 1, text: "-- own line" },
            { line: 5, column: 25, text: "-- trailing after import" },
            { line: 7, column: 1, text: "{- block\n   comment -}" },
            { line: 11, column: 12, text: "{- outer {- inner -} still outer -}" },
            { line: 21, column: 1, text: "-- | Haddock before a definition" },
            { line: 26, column: 1, text: "-- ^ Haddock after a definition" },
            { line: 29, column: 1, text: "{-| Haddock block before a definition -}" },
          ],
        },
      ],
    });
  });

  test("proves the canary on the recorded output", async () => {
    expect(await runHaskellSource()).toEqual({ ok: true, files: [] });
  });

  test("fails the canary when a comment is dropped from the recorded output", async () => {
    const outcome = await runHaskellSource("drop-canary");
    expect(outcome).toMatchObject({ ok: false, kind: "incomplete-report" });
    const reason = outcome.ok ? "" : outcome.reason;
    expect(reason).toContain(
      "haskell canary reported {11:1:{- canary block -}, 13:11:-- canary trailing, 15:1:-- | canary haddock}",
    );
    expect(reason).toContain(
      "known set is {11:1:{- canary block -}, 13:11:-- canary trailing, 15:1:-- | canary haddock, 2:1:-- canary own line}",
    );
  });

  test("fails as a missing tool when the GHC toolchain is absent", async () => {
    const outcome = await runExternalCommentSource(
      {
        language: "haskell",
        command: haskellCommentSourceCommand(),
        canary: HASKELL_COMMENT_SOURCE_CANARY,
        files: [],
      },
      { host: responderHost([[() => true, () => ({ throwNotFound: true })]]).host, env: {} },
    );
    expect(outcome).toEqual({
      ok: false,
      kind: "missing-tool",
      reason: "G13: comment source ghc is missing from PATH",
    });
  });
});
