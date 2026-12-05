import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import type { ExecHost } from "../src/exec.ts";
import { protectedFieldChanges } from "../src/gates/protectedFields.ts";
import type { StagedEntry } from "../src/git.ts";
import { type Reply, responderHost } from "./support/execHost.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tmp(): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-protected-"));
  directories.push(directory);
  return directory;
}

/**
 * A git host that answers `show <rev>:<path>` from a blob map and
 * `rev-parse --git-path MERGE_HEAD` with a real file path (or nothing). A
 * blob with no stdout and a nonzero status is a missing object.
 */
function fakeHost(blobs: Record<string, Reply>, mergeHead?: string, modes: Record<string, string> = {}): ExecHost {
  const missing = (reply: Reply | undefined) =>
    reply === undefined || (reply.status !== 0 && reply.stdout === undefined);
  return responderHost([
    [
      ({ args }) => args[0] === "show" && args[1] !== undefined,
      ({ args }) => (missing(blobs[args[1]]) ? { status: 1 } : { stdout: blobs[args[1]].stdout }),
    ],
    [
      ({ args }) => args[0] === "ls-files" && args[1] === "-s" && args[4] !== undefined,
      ({ args }) => {
        const mode = modes[`:0:${args[4]}`];
        return mode ? { stdout: `${mode} deadbeef 0\t${args[4]}\0` } : { stdout: "" };
      },
    ],
    [
      ({ args }) => args[0] === "ls-tree" && args[1] === "-z" && args[2] !== undefined && args[4] !== undefined,
      ({ args }) => {
        const mode = modes[`${args[2]}:${args[4]}`];
        return mode ? { stdout: `${mode} blob deadbeef\t${args[4]}\0` } : { stdout: "" };
      },
    ],
    [
      ({ args }) => args[0] === "rev-parse" && args[1] === "--git-path" && args[2] === "MERGE_HEAD" && !!mergeHead,
      { stdout: mergeHead },
    ],
  ]).host;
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
    const host = fakeHost({
      "HEAD:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
      ":0:package.json": { stdout: '{"packageManager":"pnpm@9.0.0"}' },
    });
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

  test("an unparsable blob fails closed even when base has no protected pointers", async () => {
    const cwd = tmp();
    const badBase = fakeHost({
      "HEAD:package.json": { stdout: "not json" },
      ":0:package.json": { stdout: "{}" },
    });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], badBase)).toEqual([
      { file: "package.json", pointer: "/", reason: "invalid JSON" },
    ]);

    const badCandidate = fakeHost({
      "HEAD:package.json": { stdout: "{}" },
      ":0:package.json": { stdout: "not json" },
    });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], badCandidate)).toEqual([
      { file: "package.json", pointer: "/", reason: "invalid JSON" },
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

  test("non-object root JSON blobs (null, array, primitive) fail closed", async () => {
    const cwd = tmp();
    for (const root of ["null", "[]", "42", '"text"']) {
      const badBase = fakeHost({
        "HEAD:package.json": { stdout: root },
        ":0:package.json": { stdout: "{}" },
      });
      expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], badBase)).toEqual([
        { file: "package.json", pointer: "/", reason: "invalid JSON" },
      ]);

      const badCandidate = fakeHost({
        "HEAD:package.json": { stdout: "{}" },
        ":0:package.json": { stdout: root },
      });
      expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], badCandidate)).toEqual([
        { file: "package.json", pointer: "/", reason: "invalid JSON" },
      ]);
    }
  });

  test("object-valued protected fields ignore key order via canonical JSON", async () => {
    const cwd = tmp();
    const fields = [{ file: "package.json", pointers: ["/pnpm"] }];
    const reordered = fakeHost({
      "HEAD:package.json": { stdout: '{"pnpm":{"a":1,"b":2}}' },
      ":0:package.json": { stdout: '{"pnpm":{"b":2,"a":1}}' },
    });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], fields, reordered)).toEqual([]);

    const mutated = fakeHost({
      "HEAD:package.json": { stdout: '{"pnpm":{"a":1,"b":2}}' },
      ":0:package.json": { stdout: '{"pnpm":{"b":3,"a":1}}' },
    });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], fields, mutated)).toEqual([
      { file: "package.json", pointer: "/pnpm" },
    ]);
  });

  test("symlink typechange or non-regular file mode on index or parent fails closed", async () => {
    const cwd = tmp();
    const typechange = fakeHost({ "HEAD:package.json": { stdout: "{}" }, ":0:package.json": { stdout: "{}" } });
    expect(await protectedFieldChanges(cwd, [entry("T", "package.json")], [FIELD], typechange)).toEqual([
      { file: "package.json", pointer: "/", reason: "non-regular file mode" },
    ]);

    const addedSymlink = fakeHost({ ":0:package.json": { stdout: "{}" } }, undefined, { ":0:package.json": "120000" });
    expect(await protectedFieldChanges(cwd, [entry("A", "package.json")], [FIELD], addedSymlink)).toEqual([
      { file: "package.json", pointer: "/", reason: "non-regular file mode" },
    ]);

    const parentSymlink = fakeHost(
      { "HEAD:package.json": { stdout: "{}" }, ":0:package.json": { stdout: "{}" } },
      undefined,
      { "HEAD:package.json": "120000", ":0:package.json": "100644" },
    );
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], parentSymlink)).toEqual([
      { file: "package.json", pointer: "/", reason: "non-regular file mode" },
    ]);
  });

  test("merge parent is still compared when status is A relative to HEAD", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "MERGE_HEAD"), "deadbeef\n");
    const host = fakeHost(
      {
        ":0:package.json": { stdout: "{}" },
        "deadbeef:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
      },
      "MERGE_HEAD",
    );
    expect(await protectedFieldChanges(cwd, [entry("A", "package.json")], [FIELD], host)).toEqual([
      { file: "package.json", pointer: "/packageManager" },
    ]);
  });

  test("case-variant and Unicode-alias staged paths for a protected-field file fail closed", async () => {
    const cwd = tmp();
    const host = fakeHost({});
    expect(await protectedFieldChanges(cwd, [entry("A", "Package.json")], [FIELD], host)).toEqual([
      { file: "Package.json", pointer: "/", reason: "case/Unicode alias of package.json" },
    ]);
    const nfcField = { file: "caf\u00e9/package.json", pointers: ["/packageManager"] };
    expect(await protectedFieldChanges(cwd, [entry("A", "cafe\u0301/package.json")], [nfcField], host)).toEqual([
      { file: "cafe\u0301/package.json", pointer: "/", reason: "case/Unicode alias of caf\u00e9/package.json" },
    ]);
    // `./` stripping is anchored at the start, never mid-path.
    const dotField = { file: "a./package.json", pointers: ["/packageManager"] };
    expect(await protectedFieldChanges(cwd, [entry("A", "apackage.json")], [dotField], host)).toEqual([]);
    // Lowercase folding matches ß with ẞ (\u1E9E) without colliding ß with ss.
    const eszettField = { file: "ß.json", pointers: ["/packageManager"] };
    expect(await protectedFieldChanges(cwd, [entry("A", "\u1E9E.json")], [eszettField], host)).toEqual([
      { file: "\u1E9E.json", pointer: "/", reason: "case/Unicode alias of ß.json" },
    ]);
    const ssField = { file: "ss.json", pointers: ["/packageManager"] };
    expect(await protectedFieldChanges(cwd, [entry("A", "ß.json")], [ssField], host)).toEqual([]);
  });

  test("missing base blob is treated as absent and deleted status skips stagedMode check", async () => {
    const cwd = tmp();
    const absentBase = fakeHost({ ":0:package.json": { stdout: "{}" } });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], absentBase)).toEqual([]);

    const deletedWithSymlinkMode = fakeHost({ "HEAD:package.json": { stdout: "{}" } }, undefined, {
      ":0:package.json": "120000",
    });
    expect(await protectedFieldChanges(cwd, [entry("D", "package.json")], [FIELD], deletedWithSymlinkMode)).toEqual([]);
  });
});
