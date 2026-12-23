import { expect, test, vi } from "vitest";

import type { ExecHost } from "../src/exec.ts";
import { runTool } from "../src/runTool.ts";

type FakeChildSpec = {
  stdout?: string;
  stderr?: string;
  code?: number;
  signal?: string | null;
  pid?: number;
  afterMs?: number;
};

function stream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (text) controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function fakeHost(factory: () => FakeChildSpec): ExecHost {
  const kills: { pid: number; signal: string }[] = [];
  class FakeCommand {
    spawn() {
      const spec = factory();
      let settle: (value: { code: number; signal: string | null }) => void = () => {};
      const status = new Promise<{ code: number; signal: string | null }>((resolve) => {
        settle = resolve;
      });
      if (spec.afterMs === undefined) {
        settle({ code: spec.code ?? 0, signal: spec.signal ?? null });
      } else {
        setTimeout(() => settle({ code: spec.code ?? 0, signal: spec.signal ?? null }), spec.afterMs);
      }
      return {
        pid: spec.pid ?? 123,
        stdout: stream(spec.stdout ?? ""),
        stderr: stream(spec.stderr ?? ""),
        status,
        kill(signal: string) {
          settle({ code: spec.code ?? 0, signal: spec.signal ?? signal });
        },
      };
    }
  }
  return {
    Command: FakeCommand as unknown as ExecHost["Command"],
    kill(pid: number, signal: string) {
      kills.push({ pid, signal });
    },
    cwd: () => "/fake/cwd",
  };
}

test("runTool falls back to the caller max bytes and bounds the output", async () => {
  const host = fakeHost(() => ({ stdout: "x".repeat(64) }));
  const result = await runTool("/repo", ["tool"], { host }, 5000, 8);
  expect(result.error).toMatchObject({ code: "ENOBUFS" });
});

test("runTool accepts output exactly at the fallback byte bound", async () => {
  const host = fakeHost(() => ({ stdout: "x".repeat(8) }));
  const result = await runTool("/repo", ["tool"], { host }, 5000, 8);
  expect(result.error).toBeUndefined();
  expect(result.stdout).toBe("x".repeat(8));
});

test("runTool honors an explicit max bytes over the fallback", async () => {
  const host = fakeHost(() => ({ stdout: "x".repeat(64) }));
  const result = await runTool("/repo", ["tool"], { host, maxBytes: 4 }, 5000, 8);
  expect(result.error).toMatchObject({ code: "ENOBUFS" });
});

test("runTool accepts output exactly at an explicit byte bound", async () => {
  const host = fakeHost(() => ({ stdout: "x".repeat(4) }));
  const result = await runTool("/repo", ["tool"], { host, maxBytes: 4 }, 5000, 8);
  expect(result.error).toBeUndefined();
  expect(result.stdout).toBe("x".repeat(4));
});

test("runTool falls back to the caller timeout and reports ETIMEDOUT", async () => {
  vi.useFakeTimers();
  try {
    const host = fakeHost(() => ({ afterMs: 40 }));
    const pending = runTool("/repo", ["slow"], { host }, 5);
    await vi.advanceTimersByTimeAsync(40);
    const result = await pending;
    expect(result.error).toMatchObject({ code: "ETIMEDOUT" });
  } finally {
    vi.useRealTimers();
  }
});

test("runTool honors an explicit timeout over the fallback", async () => {
  vi.useFakeTimers();
  try {
    const host = fakeHost(() => ({ afterMs: 40 }));
    const pending = runTool("/repo", ["slow"], { host, timeoutMs: 5 }, 1000);
    await vi.advanceTimersByTimeAsync(40);
    const result = await pending;
    expect(result.error).toMatchObject({ code: "ETIMEDOUT" });
  } finally {
    vi.useRealTimers();
  }
});
