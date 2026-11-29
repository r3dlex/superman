import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";

// The entry reads its host when it loads, so each test installs a recording
// Deno first and then imports the entry afresh. A missing entry fails the
// existence assertion, which G9 counts as red; any other load failure, such as
// a syntax error, throws as it is, and G9 never counts it as red.
async function runEntry(args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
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
    cwd: () => process.cwd(),
    stdout: { writeSync: record("stdout") },
    stderr: { writeSync: record("stderr") },
    exit: (code: number) => {
      captured.code = code;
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
    stderr: "usage: superman --version | doctor\n",
    code: 2,
  });
});
