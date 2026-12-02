import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import type { ExecHost } from "../src/exec.ts";
import { protectedFieldChanges } from "../src/gates/protectedFields.ts";
import type { StagedEntry } from "../src/git.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tmp(): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-protected-"));
  directories.push(directory);
  return directory;
}

type Reply = { stdout?: string; status?: number };

function textStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (text) controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

/**
 * A git host that answers `show <rev>:<path>` from a blob map and
 * `rev-parse --git-path MERGE_HEAD` with a real file path (or nothing).
 */
function fakeHost(blobs: Record<string, Reply>, mergeHead?: string): ExecHost {
  class Command {
    private readonly args: string[];
    constructor(_program: string, options: { args: string[] }) {
      this.args = options.args;
    }
    spawn() {
      const [verb, spec] = this.args;
      let reply: Reply = { status: 1 };
      if (verb === "show" && spec) reply = blobs[spec] ?? { status: 1 };
      if (verb === "rev-parse" && this.args[1] === "--git-path" && this.args[2] === "MERGE_HEAD" && mergeHead) {
        reply = { stdout: mergeHead, status: 0 };
      }
      if (reply.status !== 0 && reply.stdout === undefined) {
        return {
          pid: 1,
          stdout: textStream(""),
          stderr: textStream(""),
          status: Promise.resolve({ code: 1, signal: null }),
          kill() {},
        };
      }
      return {
        pid: 1,
        stdout: textStream(reply.stdout ?? ""),
        stderr: textStream(""),
        status: Promise.resolve({ code: 0, signal: null }),
        kill() {},
      };
    }
  }
  return { Command: Command as unknown as ExecHost["Command"], kill() {}, cwd: () => process.cwd() };
}

function entry(status: StagedEntry["status"], path: string): StagedEntry {
  return { status, path };
}

const FIELD = { file: "package.json", pointers: ["/packageManager"] };

describe("protectedFieldChanges", () => {
  test("a changed value is reported once", async () => {
    const cwd = tmp();
    const host = fakeHost({
      "HEAD:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
      ":0:package.json": { stdout: '{"packageManager":"pnpm@9.0.0"}' },
    });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], host)).toEqual([
      { file: "package.json", pointer: "/packageManager" },
    ]);
  });

  test("an appearing and a disappearing pointer are both changes", async () => {
    const cwd = tmp();
    const appear = fakeHost({
      "HEAD:package.json": { stdout: "{}" },
      ":0:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
    });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], appear)).toHaveLength(1);

    const disappear = fakeHost({
      "HEAD:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
      ":0:package.json": { stdout: "{}" },
    });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], disappear)).toHaveLength(1);
  });

  test("an unchanged pointer is not a change", async () => {
    const cwd = tmp();
    const host = fakeHost({
      "HEAD:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
      ":0:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
    });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], host)).toEqual([]);
  });

  test("a newly added file judges every pointer as appearing", async () => {
    const cwd = tmp();
    const host = fakeHost({ ":0:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' } });
    expect(await protectedFieldChanges(cwd, [entry("A", "package.json")], [FIELD], host)).toEqual([
      { file: "package.json", pointer: "/packageManager" },
    ]);
  });

  test("a deleted file judges every pointer as disappearing", async () => {
    const cwd = tmp();
    const host = fakeHost({ "HEAD:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' } });
    expect(await protectedFieldChanges(cwd, [entry("D", "package.json")], [FIELD], host)).toEqual([
      { file: "package.json", pointer: "/packageManager" },
    ]);
  });

  test("a field whose file is not staged and not in a merge is skipped", async () => {
    const cwd = tmp();
    const host = fakeHost({});
    expect(await protectedFieldChanges(cwd, [entry("M", "src/a.ts")], [FIELD], host)).toEqual([]);
  });

  test("a duplicate pointer is reported once", async () => {
    const cwd = tmp();
    const host = fakeHost({
      "HEAD:package.json": { stdout: "{}" },
      ":0:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
    });
    const fields = [{ file: "package.json", pointers: ["/packageManager", "/packageManager"] }];
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], fields, host)).toEqual([
      { file: "package.json", pointer: "/packageManager" },
    ]);
  });

  test("a merge parent is judged even when the index matches HEAD", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "MERGE_HEAD"), "deadbeef\n");
    const host = fakeHost(
      {
        "HEAD:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
        ":0:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
        "deadbeef:package.json": { stdout: '{"packageManager":"pnpm@9.0.0"}' },
      },
      "MERGE_HEAD",
    );
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], host)).toEqual([
      { file: "package.json", pointer: "/packageManager" },
    ]);
  });

  test("a nested pointer whose container stopped being an object is not a change", async () => {
    const cwd = tmp();
    const host = fakeHost({
      "HEAD:package.json": { stdout: '{"a":{"x":1}}' },
      ":0:package.json": { stdout: '{"a":5}' },
    });
    const fields = [{ file: "package.json", pointers: ["/a/b"] }];
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], fields, host)).toEqual([]);
  });

  test("a nested pointer that disappears is a change", async () => {
    const cwd = tmp();
    const host = fakeHost({
      "HEAD:package.json": { stdout: '{"a":{"b":1}}' },
      ":0:package.json": { stdout: '{"a":{}}' },
    });
    const fields = [{ file: "package.json", pointers: ["/a/b"] }];
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], fields, host)).toEqual([
      { file: "package.json", pointer: "/a/b" },
    ]);
  });

  test("a pointer without a leading slash is still segmented", async () => {
    const cwd = tmp();
    const host = fakeHost({
      "HEAD:package.json": { stdout: '{"a":{"b":1}}' },
      ":0:package.json": { stdout: '{"a":{"b":2}}' },
    });
    const fields = [{ file: "package.json", pointers: ["a/b"] }];
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], fields, host)).toEqual([
      { file: "package.json", pointer: "a/b" },
    ]);
  });

  test("an unparsable blob is judged as absent, not as a crash", async () => {
    const cwd = tmp();
    const host = fakeHost({
      "HEAD:package.json": { stdout: "not json" },
      ":0:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
    });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], host)).toEqual([
      { file: "package.json", pointer: "/packageManager" },
    ]);
  });

  test("two merge parents that both change a pointer's value report it once", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "MERGE_HEAD"), "aaaa\nbbbb\n");
    const host = fakeHost(
      {
        "HEAD:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
        ":0:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
        "aaaa:package.json": { stdout: '{"packageManager":"pnpm@9.0.0"}' },
        "bbbb:package.json": { stdout: '{"packageManager":"pnpm@8.0.0"}' },
      },
      "MERGE_HEAD",
    );
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], host)).toEqual([
      { file: "package.json", pointer: "/packageManager" },
    ]);
  });

  test("two merge parents that both introduce a pointer report it once", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "MERGE_HEAD"), "aaaa\nbbbb\n");
    const host = fakeHost(
      {
        "HEAD:package.json": { stdout: "{}" },
        ":0:package.json": { stdout: "{}" },
        "aaaa:package.json": { stdout: '{"packageManager":"pnpm@9.0.0"}' },
        "bbbb:package.json": { stdout: '{"packageManager":"pnpm@8.0.0"}' },
      },
      "MERGE_HEAD",
    );
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], host)).toEqual([
      { file: "package.json", pointer: "/packageManager" },
    ]);
  });

  test("an unstaged protected file is judged during a merge", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "MERGE_HEAD"), "deadbeef\n");
    const host = fakeHost(
      {
        "HEAD:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
        ":0:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
        "deadbeef:package.json": { stdout: '{"packageManager":"pnpm@9.0.0"}' },
      },
      "MERGE_HEAD",
    );
    expect(await protectedFieldChanges(cwd, [entry("M", "src/other.ts")], [FIELD], host)).toEqual([
      { file: "package.json", pointer: "/packageManager" },
    ]);
  });

  test("an added file whose HEAD blob equals the index blob still reports the pointer", async () => {
    const cwd = tmp();
    const host = fakeHost({
      "HEAD:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
      ":0:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
    });
    expect(await protectedFieldChanges(cwd, [entry("A", "package.json")], [FIELD], host)).toEqual([
      { file: "package.json", pointer: "/packageManager" },
    ]);
  });

  test("a deleted file whose index blob equals HEAD still reports the pointer", async () => {
    const cwd = tmp();
    const host = fakeHost({
      "HEAD:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
      ":0:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
    });
    expect(await protectedFieldChanges(cwd, [entry("D", "package.json")], [FIELD], host)).toEqual([
      { file: "package.json", pointer: "/packageManager" },
    ]);
  });

  test("a pointer descending through a null container is not-found, not a crash", async () => {
    const cwd = tmp();
    const host = fakeHost({
      "HEAD:package.json": { stdout: '{"a":null}' },
      ":0:package.json": { stdout: '{"a":{"b":1}}' },
    });
    const fields = [{ file: "package.json", pointers: ["/a/b"] }];
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], fields, host)).toEqual([
      { file: "package.json", pointer: "/a/b" },
    ]);
  });
});
