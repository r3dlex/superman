import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
});

// The entry reads its host when it loads, so each test installs a recording
// Deno first and then imports the entry afresh. A missing entry fails the
// existence assertion, which G9 counts as red; any other load failure, such as
// a syntax error, throws as it is, and G9 never counts it as red.
async function runEntry(
  args: string[],
  cwd = process.cwd(),
  stopSignal?: string,
): Promise<{ stdout: string; stderr: string; code: number }> {
  expect(existsSync(fileURLToPath(new URL("../src/main.ts", import.meta.url)))).toBe(true);
  const captured = { stdout: "", stderr: "", code: -1 };
  const decoder = new TextDecoder();
  const record = (stream: "stdout" | "stderr") => (bytes: Uint8Array) => {
    captured[stream] += decoder.decode(bytes);
    return bytes.length;
  };
  const globals = globalThis as { Deno?: unknown };
  globals.Deno = {
    args,
    cwd: () => cwd,
    stdout: { writeSync: record("stdout") },
    stderr: { writeSync: record("stderr") },
    exit: (code: number) => {
      captured.code = code;
    },
    addSignalListener: (signal: string, listener: () => void) => {
      if (signal === stopSignal) listener();
    },
    Command: class {
      constructor() {
        throw Object.assign(new Error("not found"), { name: "NotFound" });
      }
    },
  };
  try {
    vi.resetModules();
    await import("../src/main.ts");
    return captured;
  } finally {
    delete globals.Deno;
  }
}

test("the Deno entry writes the reviewed version through its host and exits 0", async () => {
  expect(await runEntry(["--version"])).toEqual({ stdout: "superman 0.0.0\n", stderr: "", code: 0 });
});

test("the Deno entry writes a refused argument's usage to stderr and exits 2", async () => {
  expect(await runEntry(["no-such-command"])).toEqual({
    stdout: "",
    stderr:
      "usage: superman --version | doctor | pr open <ticket> [--draft] [--body-file <path>] | init [--force] | gate pre-commit | gate pre-pr|ci|nightly [--base <ref>] [--gate <gate>] [--receipt <path>] [--mutation-lane <fast|slow>] [--incremental] [--affected] [--broad-audit] [--release-revision <sha>] | affected [--base <ref>] [--staged] [--json] | comments record | next | claim <ticket> [--release|--reclaim] | skills sync [--harness claude|codex|opencode] [--copy] | skills lock --pocock <sha> | skills verify [--ci] | merge-ready <pr> | audit [--since <date>] | wiki check [--base <ref>] [--staged] [--full] [--pr <number>] [--receipt <path>] | cache publish --policy <path> --artifacts <dir> --receipt <path>\n",
    code: 2,
  });
});

test("the Deno entry passes its cwd into doctor", async () => {
  const directory = mkdtempSync(join(tmpdir(), "superman-main-doctor-"));
  try {
    cpSync(new URL("./fixtures/config.valid.json", import.meta.url), join(directory, "superman.config.json"));
    const result = await runEntry(["doctor"], directory);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("superman.config.json: not found");
    expect(result.stderr).toContain("doctor: gh is not installed");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
])(
  "after %s the Deno entry exits with the signal's code although the command itself returns 0",
  async (signal, code) => {
    vi.useFakeTimers();
    expect(await runEntry(["--version"], undefined, signal)).toEqual({
      stdout: "superman 0.0.0\n",
      stderr: `superman: stopped by ${signal}\n`,
      code,
    });
  },
);

test("after a signal the line that names it comes after the command's own error output", async () => {
  vi.useFakeTimers();
  const result = await runEntry(["no-such-command"], undefined, "SIGINT");
  expect(result.stderr).toMatch(/^usage: superman .*\nsuperman: stopped by SIGINT\n$/u);
  expect(result.code).toBe(130);
});
