import { expect, test, vi } from "vitest";

// The entry reads its host when it loads, so each test installs a recording
// Deno first and then imports the entry afresh. A missing entry fails the
// `loaded` assertion, which G9 counts as red.
async function runEntry(args: string[]): Promise<{ loaded: boolean; stdout: string; stderr: string; code: number }> {
  const captured = { stdout: "", stderr: "", code: -1 };
  const decoder = new TextDecoder();
  const record = (stream: "stdout" | "stderr") => (bytes: Uint8Array) => {
    captured[stream] += decoder.decode(bytes);
    return bytes.length;
  };
  const host = globalThis as { Deno?: unknown };
  host.Deno = {
    args,
    stdout: { writeSync: record("stdout") },
    stderr: { writeSync: record("stderr") },
    exit: (code: number) => {
      captured.code = code;
    },
  };
  try {
    vi.resetModules();
    const loaded = await import("../src/main.ts").then(
      () => true,
      () => false,
    );
    return { loaded, ...captured };
  } finally {
    delete host.Deno;
  }
}

test("the Deno entry writes the reviewed version through its host and exits 0", async () => {
  expect(await runEntry(["--version"])).toEqual({ loaded: true, stdout: "superman 0.0.0\n", stderr: "", code: 0 });
});

test("the Deno entry writes a refused argument's usage to stderr and exits 2", async () => {
  expect(await runEntry(["--help"])).toEqual({
    loaded: true,
    stdout: "",
    stderr: "usage: superman --version\n",
    code: 2,
  });
});
