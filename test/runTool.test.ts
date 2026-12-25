import { expect, test, vi } from "vitest";

import type { ExecHost } from "../src/exec.ts";
import { explainFailure, runTool } from "../src/runTool.ts";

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

test("runTool counts omitted caller variables only when repositoryCommand is true", async () => {
  const host = fakeHost(() => ({ code: 0 }));
  const env = { PATH: "/usr/bin", CALLER_SETTING: "made-up" };

  const repoWithoutDeclared = await runTool("/repo", ["tool"], { host, env, repositoryCommand: true }, 5000);
  expect(repoWithoutDeclared.leftOut).toBe(1);

  const nonRepoWithDeclared = await runTool("/repo", ["tool"], { host, env, declared: ["CALLER_SETTING"] }, 5000);
  expect(nonRepoWithDeclared.leftOut).toBeUndefined();

  const nonRepoDefault = await runTool("/repo", ["tool"], { host, env }, 5000);
  expect(nonRepoDefault.leftOut).toBeUndefined();
});

test("explainFailure appends the omitted-variable line only for failed runs with a string reason", () => {
  expect(explainFailure).toBeTypeOf("function");
  const suffix =
    "\n1 variable(s) of the caller were not passed on; declare a needed name in gates.env of superman.config.json";
  const overflowError = { code: "ENOBUFS" as const, message: "too big" };

  expect(explainFailure({ ok: false, reason: "boom" }, { error: overflowError, status: 0, leftOut: 1 })).toEqual({
    ok: false,
    reason: `boom${suffix}`,
  });

  const okOutcome = { ok: false, reason: "x" };
  expect(explainFailure(okOutcome, { error: undefined, status: 0, leftOut: 2 })).toBe(okOutcome);

  const withoutReason = { ok: true };
  expect(explainFailure(withoutReason, { error: undefined, status: 1, leftOut: 2 })).toBe(withoutReason);

  const nonStringReason = { ok: false, reason: 42 };
  expect(explainFailure(nonStringReason, { error: undefined, status: 1, leftOut: 2 })).toBe(nonStringReason);
});
