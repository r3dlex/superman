import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import type { ExecHost } from "../src/exec.ts";
import {
  configValue,
  currentBranch,
  headSha,
  isLinkedWorktree,
  mergeParents,
  receiptDirectory,
  repoRoot,
  showBlob,
  stagedEntries,
} from "../src/git.ts";
import { nodeHost } from "./support/execHost.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tmp(): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-git-"));
  directories.push(directory);
  return directory;
}

type Call = { args: string[]; env: Record<string, string> | undefined; cwd: string | undefined };
type Reply = { stdout?: string; stderr?: string; status?: number | null; throwNotFound?: boolean };

function textStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function fakeHost(reply: Reply | ((args: string[]) => Reply)): { host: ExecHost; calls: Call[] } {
  const calls: Call[] = [];
  class Command {
    private readonly args: string[];
    constructor(_program: string, options: { args: string[]; cwd?: string; env?: Record<string, string> }) {
      this.args = options.args;
      calls.push({ args: options.args, env: options.env, cwd: options.cwd });
    }
    spawn() {
      const result = typeof reply === "function" ? reply(this.args) : reply;
      if (result.throwNotFound) throw Object.assign(new Error(`spawn git ENOENT`), { name: "NotFound" });
      return {
        pid: 42,
        stdout: textStream(result.stdout ?? ""),
        stderr: textStream(result.stderr ?? ""),
        status: Promise.resolve({ code: result.status ?? 0, signal: null }),
        kill() {},
      };
    }
  }
  return {
    host: { Command: Command as unknown as ExecHost["Command"], kill() {}, cwd: () => process.cwd() },
    calls,
  };
}

describe("git facts", () => {
  test("repoRoot returns the trimmed toplevel or undefined on failure", async () => {
    const ok = fakeHost({ stdout: "/repo\n" });
    expect(await repoRoot("x", ok.host)).toBe("/repo");
    expect(ok.calls[0]?.args).toEqual(["rev-parse", "--show-toplevel"]);

    const fail = fakeHost({ status: 1 });
    expect(await repoRoot("x", fail.host)).toBeUndefined();
  });

  test("repoRoot is undefined outside a repository", async () => {
    const cwd = tmp();
    expect(await repoRoot(cwd, nodeHost())).toBeUndefined();
  });

  test("repoRoot is undefined when git is not found, not a crash", async () => {
    expect(await repoRoot("x", fakeHost({ throwNotFound: true }).host)).toBeUndefined();
  });

  test("repoRoot returns undefined when git output overflows, not the overflowed bytes", async () => {
    const huge = "x".repeat(16 * 1024 * 1024 + 1);
    const { host } = fakeHost({ stdout: huge, status: 0 });
    expect(await repoRoot("x", host)).toBeUndefined();
  });

  test("currentBranch returns the trimmed branch or empty", async () => {
    expect(await currentBranch("x", fakeHost({ stdout: "main\n" }).host)).toBe("main");
    expect(await currentBranch("x", fakeHost({ status: 128 }).host)).toBe("");
  });

  test("headSha returns the trimmed sha or undefined", async () => {
    expect(await headSha("x", fakeHost({ stdout: "abc123\n" }).host)).toBe("abc123");
    expect(await headSha("x", fakeHost({ status: 128 }).host)).toBeUndefined();
  });

  test("mergeParents reads the MERGE_HEAD lines and drops the trailing empty", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "MERGE_HEAD"), "aaa\nbbb\n");
    const { host } = fakeHost({ stdout: "MERGE_HEAD" });
    expect(await mergeParents(cwd, host)).toEqual(["aaa", "bbb"]);
  });

  test("mergeParents returns [] when git fails or the file is absent", async () => {
    expect(await mergeParents("x", fakeHost({ status: 1 }).host)).toEqual([]);
    const cwd = tmp();
    const { host } = fakeHost({ stdout: "MERGE_HEAD" });
    expect(await mergeParents(cwd, host)).toEqual([]);
  });

  test("mergeParents splits on lone LF, not just CRLF", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "MERGE_HEAD"), "one\ntwo\n");
    const { host } = fakeHost({ stdout: "MERGE_HEAD" });
    expect(await mergeParents(cwd, host)).toEqual(["one", "two"]);
  });

  test("stagedEntries parses status/path pairs and sorts them by path", async () => {
    const { host } = fakeHost({ stdout: "M\0b.ts\0A\0a.ts\0" });
    expect(await stagedEntries("x", host)).toEqual([
      { status: "A", path: "a.ts" },
      { status: "M", path: "b.ts" },
    ]);
  });

  test("stagedEntries pairs each status with its own path and sorts by path", async () => {
    const { host } = fakeHost({ stdout: "M\0z.ts\0A\0a.ts\0D\0m.ts\0" });
    expect(await stagedEntries("x", host)).toEqual([
      { status: "A", path: "a.ts" },
      { status: "D", path: "m.ts" },
      { status: "M", path: "z.ts" },
    ]);
  });

  test("stagedEntries keeps spaces and newlines inside a filename", async () => {
    const { host } = fakeHost({ stdout: "A\0with space.ts\0M\0line\nbreak.ts\0" });
    expect(await stagedEntries("x", host)).toEqual([
      { status: "M", path: "line\nbreak.ts" },
      { status: "A", path: "with space.ts" },
    ]);
  });

  test("stagedEntries skips a record with an empty status", async () => {
    const { host } = fakeHost({ stdout: "\0a.ts\0" });
    expect(await stagedEntries("x", host)).toEqual([]);
  });

  test("stagedEntries returns undefined when the index cannot be read", async () => {
    expect(await stagedEntries("x", fakeHost({ status: 1 }).host)).toBeUndefined();
  });

  test("showBlob returns the blob or undefined", async () => {
    expect(await showBlob("x", "HEAD", "a.ts", fakeHost({ stdout: "content" }).host)).toBe("content");
    expect(await showBlob("x", "HEAD", "a.ts", fakeHost({ status: 1 }).host)).toBeUndefined();
  });

  test("receiptDirectory returns the git-path or undefined", async () => {
    expect(await receiptDirectory("x", fakeHost({ stdout: "superman/receipts\n" }).host)).toBe("superman/receipts");
    expect(await receiptDirectory("x", fakeHost({ status: 1 }).host)).toBeUndefined();
  });

  test("configValue returns the value or undefined", async () => {
    const { host, calls } = fakeHost({ stdout: "true\n" });
    expect(await configValue("x", "core.autocrlf", "--local", host)).toBe("true");
    expect(calls[0]?.args).toEqual(["config", "--local", "--get", "core.autocrlf"]);
    expect(await configValue("x", "k", "--local", fakeHost({ status: 1 }).host)).toBeUndefined();
  });

  test("isLinkedWorktree compares the two absolute git paths", async () => {
    expect(await isLinkedWorktree("x", fakeHost({ stdout: "/a/.git\n/a/.git\n" }).host)).toBe(false);
    expect(await isLinkedWorktree("x", fakeHost({ stdout: "/a/.git/worktrees/w\n/a/.git\n" }).host)).toBe(true);
    expect(await isLinkedWorktree("x", fakeHost({ status: 1 }).host)).toBe(false);
  });

  test("the child environment carries the caller's environment", async () => {
    const { host, calls } = fakeHost({ stdout: "/repo\n" });
    await repoRoot("x", host);
    expect(calls[0]?.env).toBeDefined();
    expect(Object.keys(calls[0]?.env ?? {})).not.toHaveLength(0);
  });
});
