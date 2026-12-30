import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import type { ExecHost } from "../src/exec.ts";
import {
  builtInPackagePointers,
  isValidJsonPointer,
  protectedFieldChanges,
  protectedFieldChangesForRevisions,
} from "../src/gates/protectedFields.ts";
import type { StagedEntry } from "../src/git.ts";
import { type Reply, responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tmp(): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-protected-"));
  directories.push(directory);
  return directory;
}

function gitBlobAndMergeHeadHost(
  blobs: Record<string, Reply>,
  mergeHead?: string,
  modes: Record<string, string> = {},
): ExecHost {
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
    const host = gitBlobAndMergeHeadHost({
      "HEAD:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
      ":0:package.json": { stdout: '{"packageManager":"pnpm@9.0.0"}' },
    });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], host)).toEqual([
      { file: "package.json", pointer: "/packageManager" },
    ]);
  });

  test("an appearing and a disappearing pointer are both changes", async () => {
    const cwd = tmp();
    const appear = gitBlobAndMergeHeadHost({
      "HEAD:package.json": { stdout: "{}" },
      ":0:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
    });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], appear)).toHaveLength(1);

    const disappear = gitBlobAndMergeHeadHost({
      "HEAD:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
      ":0:package.json": { stdout: "{}" },
    });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], disappear)).toHaveLength(1);
  });

  test("an unchanged pointer is not a change", async () => {
    const cwd = tmp();
    const host = gitBlobAndMergeHeadHost({
      "HEAD:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
      ":0:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
    });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], host)).toEqual([]);
  });

  test("a newly added file judges every pointer as appearing", async () => {
    const cwd = tmp();
    const host = gitBlobAndMergeHeadHost({ ":0:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' } });
    expect(await protectedFieldChanges(cwd, [entry("A", "package.json")], [FIELD], host)).toEqual([
      { file: "package.json", pointer: "/packageManager" },
    ]);
  });

  test("a deleted file judges every pointer as disappearing", async () => {
    const cwd = tmp();
    const host = gitBlobAndMergeHeadHost({ "HEAD:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' } });
    expect(await protectedFieldChanges(cwd, [entry("D", "package.json")], [FIELD], host)).toEqual([
      { file: "package.json", pointer: "/packageManager" },
    ]);
  });

  test("a field whose file is not staged and not in a merge is skipped", async () => {
    const cwd = tmp();
    const host = gitBlobAndMergeHeadHost({
      "HEAD:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
      ":0:package.json": { stdout: '{"packageManager":"pnpm@9.0.0"}' },
    });
    expect(await protectedFieldChanges(cwd, [entry("M", "src/a.ts")], [FIELD], host)).toEqual([]);
  });

  test("a duplicate pointer is reported once", async () => {
    const cwd = tmp();
    const host = gitBlobAndMergeHeadHost({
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
    const host = gitBlobAndMergeHeadHost(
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
    const host = gitBlobAndMergeHeadHost({
      "HEAD:package.json": { stdout: '{"a":{"x":1}}' },
      ":0:package.json": { stdout: '{"a":5}' },
    });
    const fields = [{ file: "package.json", pointers: ["/a/b"] }];
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], fields, host)).toEqual([]);
  });

  test("a nested pointer that disappears is a change", async () => {
    const cwd = tmp();
    const host = gitBlobAndMergeHeadHost({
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
    const host = gitBlobAndMergeHeadHost({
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
    const badBase = gitBlobAndMergeHeadHost({
      "HEAD:package.json": { stdout: "not json" },
      ":0:package.json": { stdout: "{}" },
    });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], badBase)).toEqual([
      { file: "package.json", pointer: "/", reason: "invalid JSON" },
    ]);

    const badCandidate = gitBlobAndMergeHeadHost({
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
    const host = gitBlobAndMergeHeadHost(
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
    const host = gitBlobAndMergeHeadHost(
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
    const host = gitBlobAndMergeHeadHost(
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
    const host = gitBlobAndMergeHeadHost({
      "HEAD:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
      ":0:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
    });
    expect(await protectedFieldChanges(cwd, [entry("A", "package.json")], [FIELD], host)).toEqual([
      { file: "package.json", pointer: "/packageManager" },
    ]);
  });

  test("a deleted file whose index blob equals HEAD still reports the pointer", async () => {
    const cwd = tmp();
    const host = gitBlobAndMergeHeadHost({
      "HEAD:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
      ":0:package.json": { stdout: '{"packageManager":"pnpm@12.0.0"}' },
    });
    expect(await protectedFieldChanges(cwd, [entry("D", "package.json")], [FIELD], host)).toEqual([
      { file: "package.json", pointer: "/packageManager" },
    ]);
  });

  test("a pointer descending through a null container is not-found, not a crash", async () => {
    const cwd = tmp();
    const host = gitBlobAndMergeHeadHost({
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
      const badBase = gitBlobAndMergeHeadHost({
        "HEAD:package.json": { stdout: root },
        ":0:package.json": { stdout: "{}" },
      });
      expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], badBase)).toEqual([
        { file: "package.json", pointer: "/", reason: "invalid JSON" },
      ]);

      const badCandidate = gitBlobAndMergeHeadHost({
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
    const reordered = gitBlobAndMergeHeadHost({
      "HEAD:package.json": { stdout: '{"pnpm":{"a":1,"b":2}}' },
      ":0:package.json": { stdout: '{"pnpm":{"b":2,"a":1}}' },
    });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], fields, reordered)).toEqual([]);

    const mutated = gitBlobAndMergeHeadHost({
      "HEAD:package.json": { stdout: '{"pnpm":{"a":1,"b":2}}' },
      ":0:package.json": { stdout: '{"pnpm":{"b":3,"a":1}}' },
    });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], fields, mutated)).toEqual([
      { file: "package.json", pointer: "/pnpm" },
    ]);
  });

  test("symlink typechange or non-regular file mode on index or parent fails closed", async () => {
    const cwd = tmp();
    const typechange = gitBlobAndMergeHeadHost({
      "HEAD:package.json": { stdout: "{}" },
      ":0:package.json": { stdout: "{}" },
    });
    expect(await protectedFieldChanges(cwd, [entry("T", "package.json")], [FIELD], typechange)).toEqual([
      { file: "package.json", pointer: "/", reason: "non-regular file mode" },
    ]);

    const addedSymlink = gitBlobAndMergeHeadHost({ ":0:package.json": { stdout: "{}" } }, undefined, {
      ":0:package.json": "120000",
    });
    expect(await protectedFieldChanges(cwd, [entry("A", "package.json")], [FIELD], addedSymlink)).toEqual([
      { file: "package.json", pointer: "/", reason: "non-regular file mode" },
    ]);

    const parentSymlink = gitBlobAndMergeHeadHost(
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
    const host = gitBlobAndMergeHeadHost(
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

  test("protectedFieldChanges fails closed on case-variant and Unicode-alias staged paths", async () => {
    const cwd = tmp();
    const host = gitBlobAndMergeHeadHost({});
    expect(await protectedFieldChanges(cwd, [entry("A", "Package.json")], [FIELD], host)).toEqual([
      { file: "Package.json", pointer: "/", reason: "case/Unicode alias of package.json" },
    ]);
    const nfcField = { file: "caf\u00e9/package.json", pointers: ["/packageManager"] };
    expect(await protectedFieldChanges(cwd, [entry("A", "cafe\u0301/package.json")], [nfcField], host)).toEqual([
      { file: "cafe\u0301/package.json", pointer: "/", reason: "case/Unicode alias of caf\u00e9/package.json" },
    ]);
  });

  test("protectedFieldChanges anchors ./ stripping to the start of a path rather than mid-path", async () => {
    const cwd = tmp();
    const host = gitBlobAndMergeHeadHost({});
    const dotField = { file: "a./package.json", pointers: ["/packageManager"] };
    expect(await protectedFieldChanges(cwd, [entry("A", "apackage.json")], [dotField], host)).toEqual([]);
  });

  test("protectedFieldChanges matches ß with ẞ under lowercase folding without colliding ß with ss", async () => {
    const cwd = tmp();
    const host = gitBlobAndMergeHeadHost({});
    const eszettField = { file: "ß.json", pointers: ["/packageManager"] };
    expect(await protectedFieldChanges(cwd, [entry("A", "\u1E9E.json")], [eszettField], host)).toEqual([
      { file: "\u1E9E.json", pointer: "/", reason: "case/Unicode alias of ß.json" },
    ]);
    const ssField = { file: "ss.json", pointers: ["/packageManager"] };
    expect(await protectedFieldChanges(cwd, [entry("A", "ß.json")], [ssField], host)).toEqual([]);
  });

  test("missing base blob is treated as absent and deleted status skips stagedMode check", async () => {
    const cwd = tmp();
    const absentBase = gitBlobAndMergeHeadHost({ ":0:package.json": { stdout: "{}" } });
    expect(await protectedFieldChanges(cwd, [entry("M", "package.json")], [FIELD], absentBase)).toEqual([]);

    const deletedWithSymlinkMode = gitBlobAndMergeHeadHost({ "HEAD:package.json": { stdout: "{}" } }, undefined, {
      ":0:package.json": "120000",
    });
    expect(await protectedFieldChanges(cwd, [entry("D", "package.json")], [FIELD], deletedWithSymlinkMode)).toEqual([]);
  });

  test("rejects invalid tilde escapes and supports root empty pointer and RFC 6901 array indices in staged mode", async () => {
    const cwd = tmp();
    const host = gitBlobAndMergeHeadHost({
      "HEAD:data.json": { stdout: '{"a":1,"items":["x","y"]}' },
      ":0:data.json": { stdout: '{"a":2,"items":["z","y"]}' },
    });
    expect(
      await protectedFieldChanges(
        cwd,
        [entry("M", "data.json")],
        [{ file: "data.json", pointers: ["", "/~2", "/items/0", "/items/1", "/items/9", "/items/bad"] }],
        host,
      ),
    ).toEqual([
      { file: "data.json", pointer: "/~2", reason: "invalid JSON pointer" },
      { file: "data.json", pointer: "" },
      { file: "data.json", pointer: "/items/0" },
    ]);
  });

  test("protectedFieldChanges reports a duplicated invalid tilde pointer once", async () => {
    const cwd = tmp();
    const dupInvalidStaged = gitBlobAndMergeHeadHost({
      "HEAD:data.json": { stdout: "{}" },
      ":0:data.json": { stdout: "{}" },
    });
    expect(
      await protectedFieldChanges(
        cwd,
        [entry("M", "data.json")],
        [{ file: "data.json", pointers: ["/~2", "/~2"] }],
        dupInvalidStaged,
      ),
    ).toEqual([{ file: "data.json", pointer: "/~2", reason: "invalid JSON pointer" }]);
  });
});

describe("isValidJsonPointer and builtInPackagePointers", () => {
  test("validates RFC 6901 JSON pointer grammar strictly", () => {
    expect(isValidJsonPointer("")).toBe(true);
    expect(isValidJsonPointer("/")).toBe(true);
    expect(isValidJsonPointer("/packageManager")).toBe(true);
    expect(isValidJsonPointer("/a~1b/c~0d/e~01f")).toBe(true);
    expect(isValidJsonPointer("a/b")).toBe(false);
    expect(isValidJsonPointer("/~2")).toBe(false);
    expect(isValidJsonPointer("/trailing~")).toBe(false);
    expect(isValidJsonPointer("~0")).toBe(false);
  });

  test("exposes built-in package.json pointers reused from config template", () => {
    const pointers = builtInPackagePointers();
    expect(pointers).toEqual(
      expect.arrayContaining([
        "/packageManager",
        "/engines/node",
        "/engines/deno",
        "/bin",
        "/main",
        "/exports",
        "/imports",
        "/files",
        "/pnpm",
        "/overrides",
        "/resolutions",
        "/knip",
        "/scripts/coverage",
        "/scripts/prepare",
        "/scripts/postinstall",
        "/devDependencies/lefthook",
        "/devDependencies/vitest",
        "/devDependencies/@biomejs~1biome",
        "/devDependencies/@stryker-mutator~1core",
      ]),
    );
  });
});

describe("protectedFieldChangesForRevisions", () => {
  test("enforces built-in package.json pointers while leaving unrelated metadata editable", async () => {
    const cwd = tmp();
    const unrelatedHost = gitBlobAndMergeHeadHost({
      "base:package.json": {
        stdout: JSON.stringify({
          name: "demo",
          description: "before",
          devDependencies: { vitest: "5.0.5", lefthook: "2.2.2" },
        }),
      },
      "head:package.json": {
        stdout: JSON.stringify({
          name: "demo",
          description: "after",
          keywords: ["ok"],
          devDependencies: { vitest: "5.0.5", lefthook: "2.2.2" },
        }),
      },
    });
    expect(await protectedFieldChangesForRevisions(cwd, "base", "head", ["package.json"], [], unrelatedHost)).toEqual(
      [],
    );

    const mutatedHost = gitBlobAndMergeHeadHost({
      "base:package.json": {
        stdout: JSON.stringify({
          name: "demo",
          devDependencies: { vitest: "5.0.5", lefthook: "2.2.2" },
          scripts: { prepare: "lefthook install" },
        }),
      },
      "head:package.json": {
        stdout: JSON.stringify({
          name: "demo",
          exports: "./evil.js",
          devDependencies: { vitest: "5.0.6", lefthook: "2.2.2" },
          scripts: { prepare: "true" },
        }),
      },
    });
    expect(await protectedFieldChangesForRevisions(cwd, "base", "head", ["package.json"], [], mutatedHost)).toEqual([
      { file: "package.json", pointer: "/exports" },
      { file: "package.json", pointer: "/scripts/prepare" },
      { file: "package.json", pointer: "/devDependencies/vitest" },
    ]);
  });

  test("handles RFC 6901 escapes (~0, ~1, ~01), root empty pointer, and empty-key pointer", async () => {
    const cwd = tmp();
    const host = gitBlobAndMergeHeadHost({
      "base:data.json": { stdout: JSON.stringify({ "a/b": { "c~d": 1, "~1": "x" }, "": "old" }) },
      "head:data.json": { stdout: JSON.stringify({ "a/b": { "c~d": 2, "~1": "y" }, "": "new" }) },
      "base:whole.json": { stdout: JSON.stringify({ v: 1 }) },
      "head:whole.json": { stdout: JSON.stringify({ v: 2 }) },
    });
    const fields = [
      { file: "data.json", pointers: ["/a~1b/c~0d", "/a~1b/~01", "/"] },
      { file: "whole.json", pointers: [""] },
    ];
    expect(
      await protectedFieldChangesForRevisions(cwd, "base", "head", ["data.json", "whole.json"], fields, host),
    ).toEqual([
      { file: "data.json", pointer: "/a~1b/c~0d" },
      { file: "data.json", pointer: "/a~1b/~01" },
      { file: "data.json", pointer: "/" },
      { file: "whole.json", pointer: "" },
    ]);
  });

  test("protectedFieldChangesForRevisions fails closed on invalid pointers, unsafe paths, symlinks, invalid JSON, and case aliases", async () => {
    const cwd = tmp();
    const badPointersHost = gitBlobAndMergeHeadHost({
      "base:data.json": { stdout: "{}" },
      "head:data.json": { stdout: "{}" },
    });
    expect(
      await protectedFieldChangesForRevisions(
        cwd,
        "base",
        "head",
        [],
        [
          { file: "", pointers: ["/a"] },
          { file: "/abs.json", pointers: ["/a"] },
          { file: "../escape.json", pointers: ["/a"] },
          { file: "dir/../escape.json", pointers: ["/a"] },
          { file: "data.json", pointers: ["/~2", "/~2", "no-slash"] },
        ],
        badPointersHost,
      ),
    ).toEqual([
      { file: "", pointer: "/", reason: "invalid protected field path" },
      { file: "/abs.json", pointer: "/", reason: "invalid protected field path" },
      { file: "../escape.json", pointer: "/", reason: "invalid protected field path" },
      { file: "dir/../escape.json", pointer: "/", reason: "invalid protected field path" },
      { file: "data.json", pointer: "/~2", reason: "invalid JSON pointer" },
      { file: "data.json", pointer: "no-slash", reason: "invalid JSON pointer" },
    ]);

    const symlinkHost = gitBlobAndMergeHeadHost(
      { "base:linked.json": { stdout: "{}" }, "head:linked.json": { stdout: "{}" } },
      undefined,
      { "base:linked.json": "120000", "head:linked.json": "100644" },
    );
    expect(
      await protectedFieldChangesForRevisions(
        cwd,
        "base",
        "head",
        [],
        [{ file: "linked.json", pointers: ["/k"] }],
        symlinkHost,
      ),
    ).toEqual([{ file: "linked.json", pointer: "/", reason: "non-regular file mode" }]);

    const badJsonHost = gitBlobAndMergeHeadHost({
      "base:package.json": { stdout: "{}" },
      "head:package.json": { stdout: "{invalid" },
    });
    expect(await protectedFieldChangesForRevisions(cwd, "base", "head", ["package.json"], [], badJsonHost)).toEqual([
      { file: "package.json", pointer: "/", reason: "invalid JSON" },
    ]);

    const aliasHost = gitBlobAndMergeHeadHost({});
    expect(await protectedFieldChangesForRevisions(cwd, "base", "head", ["Package.json"], [], aliasHost)).toEqual([
      { file: "Package.json", pointer: "/", reason: "case/Unicode alias of package.json" },
    ]);
  });

  test("protectedFieldChangesForRevisions skips unchanged unconfigured package.json and fails closed on invalid base JSON", async () => {
    const cwd = tmp();
    const badJsonHost = gitBlobAndMergeHeadHost({
      "base:package.json": { stdout: "{}" },
      "head:package.json": { stdout: "{invalid" },
    });
    expect(await protectedFieldChangesForRevisions(cwd, "base", "head", ["src/app.ts"], [], badJsonHost)).toEqual([]);

    const badBaseJsonHost = gitBlobAndMergeHeadHost({
      "base:package.json": { stdout: "{invalid" },
      "head:package.json": { stdout: "{}" },
    });
    expect(await protectedFieldChangesForRevisions(cwd, "base", "head", ["package.json"], [], badBaseJsonHost)).toEqual(
      [{ file: "package.json", pointer: "/", reason: "invalid JSON" }],
    );
  });

  test("protectedFieldChangesForRevisions judges a configured package.json that is not among the changed files, merges custom pointers with built-ins, and deduplicates overlapping or invalid pointers", async () => {
    const cwd = tmp();
    const mergedHost = gitBlobAndMergeHeadHost({
      "base:package.json": { stdout: JSON.stringify({ name: "a", exports: "./a.js", custom: 1, items: [10] }) },
      "head:package.json": { stdout: JSON.stringify({ name: "a", exports: "./b.js", custom: 2, items: [20] }) },
    });
    expect(
      await protectedFieldChangesForRevisions(
        cwd,
        "base",
        "head",
        ["src/app.ts"],
        [{ file: "package.json", pointers: ["/packageManager", "/custom", "/items/0", "/~2", "/~2"] }],
        mergedHost,
      ),
    ).toEqual([
      { file: "package.json", pointer: "/~2", reason: "invalid JSON pointer" },
      { file: "package.json", pointer: "/exports" },
      { file: "package.json", pointer: "/custom" },
      { file: "package.json", pointer: "/items/0" },
    ]);
  });

  test("protectedFieldChangesForRevisions enforces RFC 6901 array index boundaries and primitive container guards", async () => {
    const cwd = tmp();
    const arrayEdgeHost = gitBlobAndMergeHeadHost({
      "base:arr.json": {
        stdout: JSON.stringify({
          a: "hi",
          short: ["x", "y"],
          many: ["0", "old1", "2", "3", "4", "5", "6", "7", "8", "9", "old10"],
        }),
      },
      "head:arr.json": {
        stdout: JSON.stringify({
          a: "bye",
          short: {},
          many: ["0", "new1", "2", "3", "4", "5", "6", "7", "8", "9", "new10", "extra"],
        }),
      },
    });
    expect(
      await protectedFieldChangesForRevisions(
        cwd,
        "base",
        "head",
        ["arr.json"],
        [
          {
            file: "arr.json",
            pointers: [
              "/a/0",
              "/short/bad",
              "/short/2",
              "/short/a0",
              "/short/0a",
              "/many/length",
              "/many/01",
              "/many/1",
              "/many/10",
            ],
          },
        ],
        arrayEdgeHost,
      ),
    ).toEqual([
      { file: "arr.json", pointer: "/many/1" },
      { file: "arr.json", pointer: "/many/10" },
    ]);
  });

  test("protectedFieldChangesForRevisions reports the pointers of an added file and of a deleted file", async () => {
    const cwd = tmp();
    const addedAndDeletedHost = gitBlobAndMergeHeadHost({
      "head:added.json": { stdout: JSON.stringify({ k: 1 }) },
      "base:deleted.json": { stdout: JSON.stringify({ k: 1 }) },
    });
    expect(
      await protectedFieldChangesForRevisions(
        cwd,
        "base",
        "head",
        ["added.json", "deleted.json"],
        [
          { file: "added.json", pointers: ["/k"] },
          { file: "deleted.json", pointers: ["/k"] },
        ],
        addedAndDeletedHost,
      ),
    ).toEqual([
      { file: "added.json", pointer: "/k" },
      { file: "deleted.json", pointer: "/k" },
    ]);
  });

  test("protectedFieldChangesForRevisions fails closed on a protected file that is a symlink at the candidate", async () => {
    const cwd = tmp();
    const candLinkHost = gitBlobAndMergeHeadHost(
      { "base:linked.json": { stdout: "{}" }, "head:linked.json": { stdout: "{}" } },
      undefined,
      { "base:linked.json": "100644", "head:linked.json": "120000" },
    );
    expect(
      await protectedFieldChangesForRevisions(
        cwd,
        "base",
        "head",
        [],
        [{ file: "linked.json", pointers: ["/k"] }],
        candLinkHost,
      ),
    ).toEqual([{ file: "linked.json", pointer: "/", reason: "non-regular file mode" }]);
  });

  test("a protected-field file that is a submodule at the candidate fails closed as a non-regular file mode", async () => {
    const cwd = tmp();
    const submoduleHost = gitBlobAndMergeHeadHost(
      { "base:linked.json": { stdout: "{}" }, "head:linked.json": { stdout: "{}" } },
      undefined,
      { "base:linked.json": "100644", "head:linked.json": "160000" },
    );
    expect(
      await protectedFieldChangesForRevisions(
        cwd,
        "base",
        "head",
        [],
        [{ file: "linked.json", pointers: ["/k"] }],
        submoduleHost,
      ),
    ).toEqual([{ file: "linked.json", pointer: "/", reason: "non-regular file mode" }]);
  });
});
