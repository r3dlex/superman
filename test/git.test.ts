import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import type { ExecHost } from "../src/exec.ts";
import {
  configValue,
  currentBranch,
  DEFAULT_GIT_TIMEOUT_MS,
  gitFact,
  gitPath,
  headSha,
  isLinkedWorktree,
  lsFiles,
  lsStagedObjects,
  lsTreeObjects,
  mergeParents,
  parseLsTreeZ,
  receiptDirectory,
  repoRoot,
  setLocalConfig,
  showBlob,
  stagedEntries,
  stagedMode,
  treeMode,
} from "../src/git.ts";
import { type Call, nodeHost, type Reply, responderHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tmp(): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-git-"));
  directories.push(directory);
  return directory;
}

function requireGitFact(): typeof gitFact {
  expect(typeof gitFact, "gitFact export").toBe("function");
  return gitFact;
}

function fakeHost(reply: Reply | ((args: string[]) => Reply)): { host: ExecHost; calls: Call[] } {
  return responderHost([[() => true, typeof reply === "function" ? (call: Call) => reply(call.args) : reply]]);
}

function fakeGitHost(spec: {
  stdout?: string;
  stderr?: string;
  status?: number;
  afterMs?: number;
  throwNotFound?: boolean;
}): {
  host: ExecHost;
  calls: { program: string; args: string[]; env?: Record<string, string> }[];
  childKills: string[];
} {
  const calls: { program: string; args: string[]; env?: Record<string, string> }[] = [];
  const childKills: string[] = [];
  const textStream = (text: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (text) controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
  class Command {
    constructor(
      private readonly program: string,
      private readonly options: { args: string[]; env?: Record<string, string> },
    ) {}
    spawn() {
      calls.push({ program: this.program, args: this.options.args, env: this.options.env });
      if (spec.throwNotFound) throw Object.assign(new Error("spawn git ENOENT"), { name: "NotFound" });
      let settle: (value: { code: number; signal: string | null }) => void = () => {};
      const status = new Promise<{ code: number; signal: string | null }>((resolve) => {
        settle = resolve;
      });
      if (spec.afterMs === undefined) {
        settle({ code: spec.status ?? 0, signal: null });
      } else {
        setTimeout(() => settle({ code: spec.status ?? 0, signal: null }), spec.afterMs);
      }
      return {
        pid: 456,
        stdout: textStream(spec.stdout ?? ""),
        stderr: textStream(spec.stderr ?? ""),
        status,
        kill(signal: string) {
          childKills.push(signal);
          settle({ code: spec.status ?? 0, signal });
        },
      };
    }
  }
  return {
    host: { Command: Command as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake" },
    calls,
    childKills,
  };
}

describe("git facts", () => {
  test("repoRoot returns the trimmed toplevel or undefined on failure with an explicit host", async () => {
    const ok = fakeHost({ stdout: "/repo\n" });
    expect(await repoRoot("x", ok.host)).toBe("/repo");
    expect(ok.calls[0]?.args).toEqual(["rev-parse", "--show-toplevel"]);

    const fail = fakeHost({ status: 1 });
    expect(await repoRoot("x", fail.host)).toBeUndefined();
  });

  test("repoRoot delegates to the default runtime host when target is omitted", async () => {
    const ok = fakeHost({ stdout: "/repo\n" });
    const previous = Reflect.get(globalThis, "Deno");
    Reflect.set(globalThis, "Deno", ok.host);
    try {
      expect(await repoRoot("x")).toBe("/repo");
    } finally {
      if (previous === undefined) Reflect.deleteProperty(globalThis, "Deno");
      else Reflect.set(globalThis, "Deno", previous);
    }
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
    const existing = tmp();
    writeFileSync(join(existing, "MERGE_HEAD"), "aaa\n");
    expect(await mergeParents(existing, fakeHost({ status: 1, stdout: "MERGE_HEAD" }).host)).toEqual([]);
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

  test("stagedEntries reports a staged rename as a delete of the old path and an add of the new one", async () => {
    const cwd = initRepo("superman-git-rename-");
    directories.push(cwd);
    writeFileSync(join(cwd, "old.ts"), "export const kept = 1;\n");
    git(cwd, "add", "old.ts");
    git(cwd, "commit", "-q", "-m", "base");
    git(cwd, "mv", "old.ts", "new.ts");
    expect(await stagedEntries(cwd, nodeHost())).toEqual([
      { status: "A", path: "new.ts" },
      { status: "D", path: "old.ts" },
    ]);
  });

  test("stagedEntries skips a record with an empty status", async () => {
    const { host } = fakeHost({ stdout: "\0a.ts\0" });
    expect(await stagedEntries("x", host)).toEqual([]);
  });

  test("stagedEntries drops a truncated trailing status without a path", async () => {
    const { host } = fakeHost({ stdout: "M" });
    expect(await stagedEntries("x", host)).toEqual([]);
  });

  test("stagedEntries keeps already-sorted pairs and preserves order for equal paths", async () => {
    const sorted = fakeHost({ stdout: "A\0a.ts\0M\0b.ts\0" });
    expect(await stagedEntries("x", sorted.host)).toEqual([
      { status: "A", path: "a.ts" },
      { status: "M", path: "b.ts" },
    ]);
    const equal = fakeHost({ stdout: "A\0same.ts\0M\0same.ts\0D\0a.ts\0M\0same.ts\0" });
    expect(await stagedEntries("x", equal.host)).toEqual([
      { status: "D", path: "a.ts" },
      { status: "A", path: "same.ts" },
      { status: "M", path: "same.ts" },
      { status: "M", path: "same.ts" },
    ]);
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
    expect(await isLinkedWorktree("x", fakeHost({ stdout: "/a/.git\r\n/a/.git\r\n" }).host)).toBe(false);
    expect(await isLinkedWorktree("x", fakeHost({ stdout: "/a/.git/worktrees/w\n/a/.git\n" }).host)).toBe(true);
    expect(await isLinkedWorktree("x", fakeHost({ status: 1 }).host)).toBe(false);
  });

  test("the child environment carries the caller's environment or injected env", async () => {
    const { host, calls } = fakeHost({ stdout: "/repo\n" });
    await repoRoot("x", host);
    expect(calls[0]?.env).toBeDefined();
    expect(Object.keys(calls[0]?.env ?? {})).not.toHaveLength(0);

    const injected = fakeHost({ stdout: "/repo\n" });
    await repoRoot("x", { host: injected.host, env: { CUSTOM_KEY: "custom-val" } });
    expect(injected.calls[0]?.env).toEqual({ CUSTOM_KEY: "custom-val" });
  });

  test("lsFiles, gitPath and setLocalConfig return parsed results or failure values", async () => {
    expect(await lsFiles("x", fakeHost({ stdout: "a.ts\0b.ts\0" }).host)).toEqual(["a.ts", "b.ts"]);
    expect(await lsFiles("x", fakeHost({ status: 1 }).host)).toBeUndefined();
    expect(await gitPath("x", "hooks", fakeHost({ stdout: ".git/hooks\n" }).host)).toBe(".git/hooks");
    expect(await gitPath("x", "hooks", fakeHost({ status: 1 }).host)).toBeUndefined();
    const ok = fakeHost({ status: 0 });
    expect(await setLocalConfig("x", "core.hooksPath", ".superman/hooks", ok.host)).toBe(true);
    expect(ok.calls[0]?.args).toEqual(["config", "--local", "core.hooksPath", ".superman/hooks"]);
    expect(await setLocalConfig("x", "core.hooksPath", ".superman/hooks", fakeHost({ status: 1 }).host)).toBe(false);
  });

  test("lsStagedObjects, lsTreeObjects, stagedMode and treeMode parse git tree and mode facts", async () => {
    const staged = fakeHost({
      stdout: [
        "",
        "100644 deadbeef 0 no-tab.ts",
        "\tfoo.ts",
        "100644  aaa111 0\ta.ts",
        "100644 deadbeef 0\t",
        "100644\tdir name/skip.ts",
        "100644 bbb222 0\tsub/b.ts",
        "",
      ].join("\0"),
    });
    expect(await lsStagedObjects("x", staged.host)).toEqual(
      new Map([
        ["a.ts", "aaa111"],
        ["sub/b.ts", "bbb222"],
      ]),
    );
    expect(staged.calls[0]?.args).toEqual(["ls-files", "-s", "-z"]);
    expect(await lsStagedObjects("x", fakeHost({ status: 1 }).host)).toBeUndefined();

    const tree = fakeHost({ stdout: "100644 blob aaa111\ta.ts\x00100644 blob bbb222\tsub/b.ts\0" });
    expect(await lsTreeObjects("x", "HEAD", tree.host)).toEqual(
      new Map([
        ["a.ts", "aaa111"],
        ["sub/b.ts", "bbb222"],
      ]),
    );
    expect(tree.calls[0]?.args).toEqual(["ls-tree", "-r", "-z", "HEAD"]);
    expect(await lsTreeObjects("x", "HEAD", fakeHost({ status: 128 }).host)).toBeUndefined();

    expect(
      await stagedMode(
        "x",
        "package.json",
        fakeHost({ stdout: "100644 deadbeef 0\tpackage.json/nested\x00120000 deadbeef 0\tpackage.json\0" }).host,
      ),
    ).toBe("120000");
    expect(
      await stagedMode(
        "x",
        "package.json",
        fakeHost({ stdout: "100644 deadbeef 1\tpackage.json\x00120000 deadbeef 2\tpackage.json\0" }).host,
      ),
    ).toBe("120000");
    expect(await stagedMode("x", "package.json", fakeHost({ stdout: "100644 deadbeef 0\tpackage.json\0" }).host)).toBe(
      "100644",
    );
    expect(await stagedMode("x", "package.json", fakeHost({ stdout: "" }).host)).toBeUndefined();
    expect(await stagedMode("x", "package.json", fakeHost({ status: 1 }).host)).toBeUndefined();
    expect(
      await stagedMode(
        "x",
        "package.json",
        fakeHost({ stdout: "120000 deadbeef 0\tpackage.json/nested\x00100644 deadbeef 0\tpackage.json\0" }).host,
      ),
    ).toBe("100644");
    expect(
      await stagedMode("x", "120000 deadbeef 0", fakeHost({ stdout: "120000 deadbeef 0\0" }).host),
    ).toBeUndefined();
    expect(
      await stagedMode("x", "package.json", fakeHost({ stdout: "x 120000 0\tpackage.json\0" }).host),
    ).toBeUndefined();
    expect(await stagedMode("x", "package.json", fakeHost({ stdout: "120000\tpackage.json\0" }).host)).toBeUndefined();
    expect(await stagedMode("x", "package.json", fakeHost({ stdout: "bad\tpackage.json\0" }).host)).toBeUndefined();

    const mode = fakeHost({ stdout: "100755 blob deadbeef\tpackage.json\0" });
    expect(await treeMode("x", "HEAD", "package.json", mode.host)).toBe("100755");
    expect(mode.calls[0]?.args).toEqual(["ls-tree", "-z", "HEAD", "--", "package.json"]);
    expect(await treeMode("x", "HEAD", "package.json", fakeHost({ status: 128 }).host)).toBeUndefined();
  });

  test("the default Git timeout constant is exactly 300000 ms", () => {
    expect(DEFAULT_GIT_TIMEOUT_MS).toBe(300_000);
  });

  test("an existing helper ignores an unknown timeoutMs override on base and honors it on candidate", async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeGitHost({ afterMs: 1000, stdout: "ok output\n" });
      const pending = repoRoot("x", { host: fake.host, env: { ...process.env }, timeoutMs: 300 });
      await vi.advanceTimersByTimeAsync(299);
      const killsBeforeTimeout = [...fake.childKills];
      await vi.advanceTimersByTimeAsync(1);
      const killsAtTimeout = [...fake.childKills];
      await vi.advanceTimersByTimeAsync(700);
      expect(killsBeforeTimeout).toEqual([]);
      expect(killsAtTimeout).toEqual(["SIGTERM"]);
      expect(await pending).toBeUndefined();
      expect(fake.childKills).toEqual(["SIGTERM"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a short timeoutMs override expires a hanging Git child with operation context and cleanup", async () => {
    const gitFact = requireGitFact();
    vi.useFakeTimers();
    try {
      const fake = fakeGitHost({ afterMs: 1000, stderr: "fatal: hanging git\n", stdout: "partial stdout\n" });
      const env = { ...process.env, GIT_SHIM_SECRET: "do-not-print-this-secret" };
      let settled = false;
      const pending = gitFact("x", ["status", "--short"], { host: fake.host, env, timeoutMs: 300 }).then((value) => {
        settled = true;
        return value;
      });
      await vi.advanceTimersByTimeAsync(299);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      await vi.advanceTimersByTimeAsync(700);
      const result = await pending;
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.stderr).toBe("git status --short timed out after 300ms\nfatal: hanging git");
        expect(result.stderr).not.toContain("do-not-print-this-secret");
        expect(result.stderr).not.toContain("GIT_SHIM_SECRET");
      }
      expect(fake.calls[0]).toMatchObject({ program: "git", args: ["status", "--short"] });
      expect(fake.childKills).toEqual(["SIGTERM"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("omitting timeoutMs arms the default 300000ms timeout on a hanging Git child", async () => {
    const gitFact = requireGitFact();
    vi.useFakeTimers();
    try {
      const fake = fakeGitHost({ afterMs: 350_000, stderr: "fatal: still waiting\n" });
      let settled = false;
      const pending = gitFact("x", ["fetch", "origin"], { host: fake.host, env: { ...process.env } }).then((value) => {
        settled = true;
        return value;
      });
      await vi.advanceTimersByTimeAsync(299_999);
      const settledBeforeTimeout = settled;
      const killsBeforeTimeout = [...fake.childKills];
      await vi.advanceTimersByTimeAsync(1);
      const settledAtTimeout = settled;
      const killsAtTimeout = [...fake.childKills];
      await vi.advanceTimersByTimeAsync(50_000);
      expect(settledBeforeTimeout).toBe(false);
      expect(killsBeforeTimeout).toEqual([]);
      expect(settledAtTimeout).toBe(true);
      expect(killsAtTimeout).toEqual(["SIGTERM"]);
      expect(await pending).toEqual({
        ok: false,
        code: null,
        stderr: "git fetch origin timed out after 300000ms\nfatal: still waiting",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "timeoutMs %s falls back to the 300000 ms default",
    async (override) => {
      const gitFact = requireGitFact();
      vi.useFakeTimers();
      try {
        const fake = fakeGitHost({ afterMs: 350_000, stderr: "fatal: invalid override\n" });
        const pending = gitFact("x", ["status"], {
          host: fake.host,
          env: { ...process.env },
          timeoutMs: override,
        });
        await vi.advanceTimersByTimeAsync(299_999);
        expect(fake.childKills).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        await vi.advanceTimersByTimeAsync(50_000);
        expect(await pending).toEqual({
          ok: false,
          code: null,
          stderr: "git status timed out after 300000ms\nfatal: invalid override",
        });
        expect(fake.childKills).toEqual(["SIGTERM"]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test("an explicit timeout override keeps successful output, preserves failing Git stderr, and avoids secret leaks", async () => {
    const env = { ...process.env, GIT_SHIM_SECRET: "do-not-print-this-secret" };
    const okHost = fakeGitHost({ stdout: "ok output\n" });
    const gitFact = requireGitFact();
    const ok = await gitFact("x", ["rev-parse", "--show-toplevel"], { host: okHost.host, env, timeoutMs: 500 });
    expect(ok).toEqual({ ok: true, stdout: "ok output\n" });
    expect(await repoRoot("x", { host: okHost.host, env, timeoutMs: 500 })).toBe("ok output");
    expect(okHost.childKills).toEqual([]);

    const failedHost = fakeGitHost({ status: 7, stderr: "fatal: bad revision\n" });
    const failed = await gitFact("x", ["rev-parse", "missing"], { host: failedHost.host, env, timeoutMs: 500 });
    expect(failed).toEqual({ ok: false, code: 7, stderr: "fatal: bad revision\n" });
    expect(JSON.stringify(failed)).not.toContain("do-not-print-this-secret");
  });

  test("a spawn failure names the Git operation without stderr or environment secrets", async () => {
    const fake = fakeGitHost({ throwNotFound: true });
    const gitFact = requireGitFact();
    const result = await gitFact("x", ["cat-file", "-t", "HEAD"], {
      host: fake.host,
      env: { ...process.env, GIT_SHIM_SECRET: "do-not-print-this-secret" },
      timeoutMs: 500,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stderr).toBe("git cat-file -t HEAD: spawn git ENOENT");
      expect(result.stderr).not.toContain("do-not-print-this-secret");
    }
    expect(fake.childKills).toEqual([]);
  });

  test("expiry on a Git path that would fail preserves the operation and captured stderr", async () => {
    const gitFact = requireGitFact();
    vi.useFakeTimers();
    try {
      const fake = fakeGitHost({ status: 7, afterMs: 1000, stderr: "error: still running\n" });
      const pending = gitFact("x", ["fetch", "origin"], {
        host: fake.host,
        env: { ...process.env },
        timeoutMs: 300,
      });
      await vi.advanceTimersByTimeAsync(300);
      await vi.advanceTimersByTimeAsync(700);
      expect(await pending).toEqual({
        ok: false,
        code: null,
        stderr: "git fetch origin timed out after 300ms\nerror: still running",
      });
      expect(fake.childKills).toEqual(["SIGTERM"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("parseLsTreeZ parses NUL-delimited ls-tree entries and rejects malformed records", () => {
    expect(parseLsTreeZ("")).toEqual([]);
    expect(
      parseLsTreeZ("100644 blob aaa111\ta b/file.md\x00100755 blob bbb222\tbin/tool\x00120000 blob ccc333\tlink\x00"),
    ).toEqual([
      { mode: "100644", path: "a b/file.md" },
      { mode: "100755", path: "bin/tool" },
      { mode: "120000", path: "link" },
    ]);
    for (const malformed of [
      "no-tab-entry\0",
      "100644 blob aaa\0",
      "\tmissing-meta\0",
      " blob aaa\tempty-mode\0",
      "100644 blob\ttoo-few-meta\0",
      "100644 blob aaa extra\ttoo-many-meta\0",
      "100644 blob aaa\t\0",
    ]) {
      expect(parseLsTreeZ(malformed), malformed).toBeUndefined();
    }
  });
});
