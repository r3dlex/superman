import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { canonicalJson } from "../src/canonicalJson.ts";
import {
  isValidMutationShardSpec,
  loadTreeBlobSizes,
  MUTATION_SHARD_ALGORITHM,
  MUTATION_SHARD_LEG_ORDER,
  NIGHTLY_SHARD_STRYKER_MS,
  parseMutationShardSpec,
  parseTreeBlobSizes,
  partitionMutationCorpus,
  selectMutationShard,
} from "../src/gates/mutationShard.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";

type ShardEntry = { id: number; leg: string; wave: number; files: string[]; totalBytes: number };

const SHA_40 = "a".repeat(40);
const SHA_64 = "b".repeat(64);
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeTempGitRepo(files: Record<string, string>): { cwd: string; sha: string } {
  const cwd = mkdtempSync(join(tmpdir(), "superman-shard-git-"));
  tempDirs.push(cwd);
  const gitEnv = {
    PATH: process.env.PATH,
    GIT_AUTHOR_NAME: "tester",
    GIT_AUTHOR_EMAIL: "tester@example.com",
    GIT_COMMITTER_NAME: "tester",
    GIT_COMMITTER_EMAIL: "tester@example.com",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv, stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  for (const [rel, content] of Object.entries(files)) {
    const full = join(cwd, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  git("add", ".");
  git("commit", "-m", "init");
  return { cwd, sha: git("rev-parse", "HEAD") };
}

describe("mutationShard constants and CLI spec validation", () => {
  test("exports fixed lpt-blob-bytes/1 algorithm, ci.yml leg order, and strictly sub-60-minute shard deadline", () => {
    expect(MUTATION_SHARD_ALGORITHM).toBe("lpt-blob-bytes/1");
    expect(MUTATION_SHARD_LEG_ORDER).toEqual(["darwin-arm64", "linux-x64", "linux-arm64"]);
    expect(NIGHTLY_SHARD_STRYKER_MS).toBe(50 * 60_000);
    expect(NIGHTLY_SHARD_STRYKER_MS).toBeLessThan(60 * 60_000);
  });

  test("parseMutationShardSpec accepts canonical i/K specs and rejects malformed, leading-zero, negative, and out-of-range values", () => {
    expect(parseMutationShardSpec("0/1")).toEqual({ shardIndex: 0, shardCount: 1 });
    expect(parseMutationShardSpec("0/6")).toEqual({ shardIndex: 0, shardCount: 6 });
    expect(parseMutationShardSpec("5/6")).toEqual({ shardIndex: 5, shardCount: 6 });
    expect(parseMutationShardSpec("11/12")).toEqual({ shardIndex: 11, shardCount: 12 });

    for (const invalid of [
      "",
      "0",
      "0/",
      "/6",
      "0/0",
      "6/6",
      "7/6",
      "-1/6",
      "0/-6",
      "+0/6",
      "0/+6",
      "01/6",
      "0/06",
      "0/6a",
      "a/6",
      "0/b",
      "0/6/1",
      " 0/6",
      "0/6 ",
      "1.5/6",
      "0/6.0",
      "999999999999999999/9999999999999999999",
    ]) {
      expect(parseMutationShardSpec(invalid), invalid).toBeUndefined();
    }
  });

  test("isValidMutationShardSpec checks safe integer bounds 0 <= shardIndex < shardCount and shardCount >= 1", () => {
    expect(isValidMutationShardSpec({ shardIndex: 0, shardCount: 1 })).toBe(true);
    expect(isValidMutationShardSpec({ shardIndex: 5, shardCount: 6 })).toBe(true);
    expect(isValidMutationShardSpec({ shardIndex: 0, shardCount: 0 })).toBe(false);
    expect(isValidMutationShardSpec({ shardIndex: 0, shardCount: -2 })).toBe(false);
    expect(isValidMutationShardSpec({ shardIndex: -1, shardCount: 6 })).toBe(false);
    expect(isValidMutationShardSpec({ shardIndex: 6, shardCount: 6 })).toBe(false);
    expect(isValidMutationShardSpec({ shardIndex: 0.5, shardCount: 6 })).toBe(false);
    expect(isValidMutationShardSpec({ shardIndex: 0, shardCount: 6.5 })).toBe(false);
    expect(isValidMutationShardSpec({ shardIndex: 0, shardCount: Number.MAX_SAFE_INTEGER + 1 })).toBe(false);
  });
});

describe("lpt-blob-bytes/1 deterministic corpus partitioning", () => {
  test("produces exact LPT byte balance, smallest-index tie-break, lexicographic ownedFiles, disjoint union === S, and exact partitionDigest", () => {
    const scope = [
      "src/i.ts",
      "src/b.ts",
      "src/g.ts",
      "src/a.ts",
      "src/h.ts",
      "src/d.ts",
      "src/f.ts",
      "src/c.ts",
      "src/e.ts",
    ];
    const blobSizes: Record<string, number> = {
      "src/a.ts": 1000,
      "src/b.ts": 900,
      "src/c.ts": 800,
      "src/d.ts": 700,
      "src/e.ts": 600,
      "src/f.ts": 500,
      "src/g.ts": 400,
      "src/h.ts": 300,
      "src/i.ts": 200,
    };

    const first = partitionMutationCorpus({ evaluatedSha: SHA_40, scope, blobSizes, shardCount: 3 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const repeated = partitionMutationCorpus({ evaluatedSha: SHA_40, scope, blobSizes, shardCount: 3 });
    expect(repeated).toEqual(first);

    const permuted = partitionMutationCorpus({
      evaluatedSha: SHA_40,
      scope: [...scope].reverse(),
      blobSizes: new Map(Object.entries(blobSizes)),
      shardCount: 3,
    });
    expect(permuted).toEqual(first);

    const sortedScope = [...scope].sort();
    expect(first.partition.algorithm).toBe("lpt-blob-bytes/1");
    expect(first.partition.evaluatedSha).toBe(SHA_40);
    expect(first.partition.scope).toEqual(sortedScope);
    expect(first.partition.shards).toEqual([
      { id: 0, leg: "darwin-arm64", wave: 0, files: ["src/a.ts", "src/f.ts", "src/g.ts"], totalBytes: 1900 },
      { id: 1, leg: "linux-x64", wave: 0, files: ["src/b.ts", "src/e.ts", "src/h.ts"], totalBytes: 1800 },
      { id: 2, leg: "linux-arm64", wave: 0, files: ["src/c.ts", "src/d.ts", "src/i.ts"], totalBytes: 1700 },
    ]);

    const union = first.partition.shards.flatMap((shard: ShardEntry) => shard.files);
    expect(new Set(union).size).toBe(union.length);
    expect([...union].sort()).toEqual(sortedScope);

    const expectedDigest = sha256(
      canonicalJson({
        algorithm: "lpt-blob-bytes/1",
        evaluatedSha: SHA_40,
        scope: sortedScope,
        shards: first.partition.shards.map(({ id, leg, files }: ShardEntry) => ({ id, leg, files })),
      }),
    );
    expect(first.partition.partitionDigest).toBe(expectedDigest);
  });

  test("breaks equal-byte ties by codepoint-ascending path and re-sorts each shard's ownedFiles lexicographically", () => {
    const scope = ["src/z.ts", "src/a.ts", "src/B.ts", "src/m.ts"];
    const blobSizes: Record<string, number> = {
      "src/z.ts": 500,
      "src/a.ts": 500,
      "src/B.ts": 500,
      "src/m.ts": 100,
    };

    const res = partitionMutationCorpus({ evaluatedSha: SHA_64, scope, blobSizes, shardCount: 2 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.partition.scope).toEqual(["src/B.ts", "src/a.ts", "src/m.ts", "src/z.ts"]);
    expect(res.partition.shards).toEqual([
      { id: 0, leg: "darwin-arm64", wave: 0, files: ["src/B.ts", "src/z.ts"], totalBytes: 1000 },
      { id: 1, leg: "linux-x64", wave: 0, files: ["src/a.ts", "src/m.ts"], totalBytes: 600 },
    ]);
  });

  test("pre-assigns temporal-disposition files first via LPT so timeout-replay files spread across distinct shards before general LPT", () => {
    const scope = ["src/big1.ts", "src/big2.ts", "src/big3.ts", "src/temp1.ts", "src/temp2.ts", "src/temp3.ts"];
    const blobSizes: Record<string, number> = {
      "src/big1.ts": 5000,
      "src/big2.ts": 4000,
      "src/big3.ts": 3000,
      "src/temp1.ts": 300,
      "src/temp2.ts": 200,
      "src/temp3.ts": 100,
    };

    const withTemporal = partitionMutationCorpus({
      evaluatedSha: SHA_40,
      scope,
      blobSizes,
      shardCount: 3,
      temporalFiles: ["src/temp3.ts", "src/temp1.ts", "src/temp2.ts", "src/temp1.ts", "src/outside-scope.ts"],
    });
    expect(withTemporal.ok).toBe(true);
    if (!withTemporal.ok) return;

    expect(withTemporal.partition.shards).toEqual([
      { id: 0, leg: "darwin-arm64", wave: 0, files: ["src/big3.ts", "src/temp1.ts"], totalBytes: 3300 },
      { id: 1, leg: "linux-x64", wave: 0, files: ["src/big2.ts", "src/temp2.ts"], totalBytes: 4200 },
      { id: 2, leg: "linux-arm64", wave: 0, files: ["src/big1.ts", "src/temp3.ts"], totalBytes: 5100 },
    ]);

    const permutedTemporal = partitionMutationCorpus({
      evaluatedSha: SHA_40,
      scope: [...scope].reverse(),
      blobSizes,
      shardCount: 3,
      temporalFiles: new Set(["src/temp2.ts", "src/temp3.ts", "src/temp1.ts"]),
    });
    expect(permutedTemporal).toEqual(withTemporal);

    const withoutTemporal = partitionMutationCorpus({
      evaluatedSha: SHA_40,
      scope,
      blobSizes,
      shardCount: 3,
    });
    expect(withoutTemporal.ok).toBe(true);
    if (!withoutTemporal.ok) return;
    expect(withoutTemporal.partition.partitionDigest).not.toBe(withTemporal.partition.partitionDigest);
  });

  test("sorts temporal-disposition files by blob bytes descending before LPT assignment", () => {
    const scope = ["src/t1.ts", "src/t2.ts", "src/t3.ts"];
    const blobSizes = { "src/t1.ts": 100, "src/t2.ts": 500, "src/t3.ts": 300 };
    const res = partitionMutationCorpus({
      evaluatedSha: SHA_40,
      scope,
      blobSizes,
      shardCount: 2,
      temporalFiles: ["src/t1.ts", "src/t2.ts", "src/t3.ts"],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.partition.shards).toEqual([
      { id: 0, leg: "darwin-arm64", wave: 0, files: ["src/t2.ts"], totalBytes: 500 },
      { id: 1, leg: "linux-x64", wave: 0, files: ["src/t1.ts", "src/t3.ts"], totalBytes: 400 },
    ]);
  });

  test("maps K=6 into two sequential waves of three across darwin-arm64, linux-x64, linux-arm64 and handles K > scope length", () => {
    const scope = Array.from({ length: 12 }, (_, idx) => `src/f${String(idx).padStart(2, "0")}.ts`);
    const blobSizes = Object.fromEntries(scope.map((file, idx) => [file, (idx + 1) * 100]));

    const k6 = partitionMutationCorpus({ evaluatedSha: SHA_40, scope, blobSizes, shardCount: 6 });
    expect(k6.ok).toBe(true);
    if (!k6.ok) return;

    expect(k6.partition.shards.map(({ id, leg, wave }: ShardEntry) => ({ id, leg, wave }))).toEqual([
      { id: 0, leg: "darwin-arm64", wave: 0 },
      { id: 1, leg: "linux-x64", wave: 0 },
      { id: 2, leg: "linux-arm64", wave: 0 },
      { id: 3, leg: "darwin-arm64", wave: 1 },
      { id: 4, leg: "linux-x64", wave: 1 },
      { id: 5, leg: "linux-arm64", wave: 1 },
    ]);
    for (const shard of k6.partition.shards as ShardEntry[]) {
      expect(shard.totalBytes).toBe(1300);
      expect(shard.files).toEqual([...shard.files].sort());
    }

    const sparse = partitionMutationCorpus({
      evaluatedSha: SHA_40,
      scope: ["src/a.ts", "src/b.ts"],
      blobSizes: { "src/a.ts": 400, "src/b.ts": 200 },
      shardCount: 7,
    });
    expect(sparse.ok).toBe(true);
    if (!sparse.ok) return;
    expect(sparse.partition.shards[6]).toEqual({ id: 6, leg: "darwin-arm64", wave: 2, files: [], totalBytes: 0 });
    expect(sparse.partition.shards.flatMap((s: ShardEntry) => s.files).sort()).toEqual(["src/a.ts", "src/b.ts"]);
  });

  test("selectMutationShard returns disjoint sorted ownedFiles and notMeasured whose union equals S, and refuses invalid index", () => {
    const scope = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"];
    const blobSizes = { "src/a.ts": 400, "src/b.ts": 300, "src/c.ts": 200, "src/d.ts": 100 };
    const part = partitionMutationCorpus({ evaluatedSha: SHA_40, scope, blobSizes, shardCount: 2 });
    expect(part.ok).toBe(true);
    if (!part.ok) return;

    const s0 = selectMutationShard(part.partition, 0);
    const s1 = selectMutationShard(part.partition, 1);
    expect(s0.ok).toBe(true);
    expect(s1.ok).toBe(true);
    if (!s0.ok || !s1.ok) return;

    expect(s0.ownedFiles).toEqual(["src/a.ts", "src/d.ts"]);
    expect(s0.notMeasured).toEqual(["src/b.ts", "src/c.ts"]);
    expect(s1.ownedFiles).toEqual(["src/b.ts", "src/c.ts"]);
    expect(s1.notMeasured).toEqual(["src/a.ts", "src/d.ts"]);
    expect([...s0.ownedFiles, ...s0.notMeasured].sort()).toEqual(scope);

    expect(selectMutationShard(part.partition, -1).ok).toBe(false);
    expect(selectMutationShard(part.partition, 2).ok).toBe(false);
    expect(selectMutationShard(part.partition, 0.5).ok).toBe(false);
  });

  test("partitionDigest changes when evaluatedSha, scope, K, or shard assignment changes", () => {
    const scope = ["src/a.ts", "src/b.ts", "src/c.ts"];
    const sizes = { "src/a.ts": 300, "src/b.ts": 200, "src/c.ts": 100 };
    const base = partitionMutationCorpus({ evaluatedSha: SHA_40, scope, blobSizes: sizes, shardCount: 2 });
    const diffSha = partitionMutationCorpus({ evaluatedSha: SHA_64, scope, blobSizes: sizes, shardCount: 2 });
    const diffK = partitionMutationCorpus({ evaluatedSha: SHA_40, scope, blobSizes: sizes, shardCount: 3 });
    const diffSize = partitionMutationCorpus({
      evaluatedSha: SHA_40,
      scope,
      blobSizes: { "src/a.ts": 100, "src/b.ts": 200, "src/c.ts": 300 },
      shardCount: 2,
    });
    expect(base.ok && diffSha.ok && diffK.ok && diffSize.ok).toBe(true);
    if (!base.ok || !diffSha.ok || !diffK.ok || !diffSize.ok) return;
    expect(base.partition.partitionDigest).not.toBe(diffSha.partition.partitionDigest);
    expect(base.partition.partitionDigest).not.toBe(diffK.partition.partitionDigest);
    expect(base.partition.partitionDigest).not.toBe(diffSize.partition.partitionDigest);
  });

  test("fails closed on invalid evaluatedSha, invalid K, empty/duplicate/blank scope, missing or invalid blob sizes, and prototype keys", () => {
    const validSizes = { "src/a.ts": 10 };
    const zeroMap = new Map([["src/a.ts", 0]]);
    const zeroSingle = partitionMutationCorpus({
      evaluatedSha: SHA_40,
      scope: ["src/a.ts"],
      blobSizes: zeroMap,
      shardCount: 1,
    });
    expect(zeroSingle.ok).toBe(true);
    if (zeroSingle.ok) {
      expect(zeroSingle.partition.shards).toEqual([
        { id: 0, leg: "darwin-arm64", wave: 0, files: ["src/a.ts"], totalBytes: 0 },
      ]);
    }
    const zeroRecord = partitionMutationCorpus({
      evaluatedSha: SHA_40,
      scope: ["src/a.ts"],
      blobSizes: { "src/a.ts": 0 },
      shardCount: 1,
    });
    expect(zeroRecord.ok).toBe(true);
    for (const badSha of [
      "not-a-sha",
      "a",
      "a".repeat(39),
      "a".repeat(41),
      "a".repeat(63),
      "a".repeat(65),
      `x${SHA_40}`,
      `${SHA_40}x`,
      `x${SHA_64}`,
      `${SHA_64}x`,
    ]) {
      expect(
        partitionMutationCorpus({ evaluatedSha: badSha, scope: ["src/a.ts"], blobSizes: validSizes, shardCount: 2 }).ok,
        badSha,
      ).toBe(false);
    }
    expect(
      partitionMutationCorpus({ evaluatedSha: SHA_40, scope: ["src/a.ts"], blobSizes: validSizes, shardCount: 0 }).ok,
    ).toBe(false);
    expect(
      partitionMutationCorpus({ evaluatedSha: SHA_40, scope: ["src/a.ts"], blobSizes: validSizes, shardCount: 1.5 }).ok,
    ).toBe(false);
    expect(partitionMutationCorpus({ evaluatedSha: SHA_40, scope: [], blobSizes: validSizes, shardCount: 2 }).ok).toBe(
      false,
    );
    expect(
      partitionMutationCorpus({ evaluatedSha: SHA_40, scope: [""], blobSizes: { "": 10 }, shardCount: 2 }).ok,
    ).toBe(false);
    expect(
      partitionMutationCorpus({
        evaluatedSha: SHA_40,
        scope: ["src/a.ts", "src/a.ts"],
        blobSizes: validSizes,
        shardCount: 2,
      }).ok,
    ).toBe(false);
    expect(
      partitionMutationCorpus({
        evaluatedSha: SHA_40,
        scope: ["src/a.ts", "src/missing.ts"],
        blobSizes: validSizes,
        shardCount: 2,
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("src/missing.ts") });
    expect(
      partitionMutationCorpus({
        evaluatedSha: SHA_40,
        scope: ["src/a.ts", "src/missing.ts"],
        blobSizes: new Map([["src/a.ts", 10]]),
        shardCount: 2,
      }).ok,
    ).toBe(false);
    expect(
      partitionMutationCorpus({
        evaluatedSha: SHA_40,
        scope: ["src/a.ts"],
        blobSizes: { "src/a.ts": -1 },
        shardCount: 2,
      }).ok,
    ).toBe(false);
    expect(
      partitionMutationCorpus({
        evaluatedSha: SHA_40,
        scope: ["src/a.ts"],
        blobSizes: { "src/a.ts": 1.5 },
        shardCount: 2,
      }).ok,
    ).toBe(false);
    expect(
      partitionMutationCorpus({
        evaluatedSha: SHA_40,
        scope: ["toString"],
        blobSizes: {},
        shardCount: 2,
      }).ok,
    ).toBe(false);
  });
});

describe("Git tree blob-size parsing and loading", () => {
  test("parseTreeBlobSizes parses regular 100644/100755 blobs, skips symlinks/trees/submodules, and rejects malformed records", () => {
    const valid = [
      `100644 blob ${SHA_40}      0\tsrc/empty.ts`,
      `100755 blob ${SHA_64}   1234\tsrc/exec.ts`,
      `100644 tree ${SHA_40}      -\tsrc/dir`,
      `120000 blob ${SHA_40}     10\tsrc/link.ts`,
      `160000 commit ${SHA_40}      -\tsubmodule`,
      "",
    ].join("\0");
    const parsed = parseTreeBlobSizes(valid);
    expect(parsed).toEqual(
      new Map([
        ["src/empty.ts", 0],
        ["src/exec.ts", 1234],
      ]),
    );
    expect(parseTreeBlobSizes(`100644   blob   ${SHA_40}     7\tsrc/spaced.ts\0`)).toEqual(
      new Map([["src/spaced.ts", 7]]),
    );

    expect(parseTreeBlobSizes("no-tab-record\0")).toBeUndefined();
    expect(parseTreeBlobSizes("\tsrc/no-header.ts\0")).toBeUndefined();
    expect(parseTreeBlobSizes(`x100644 blob ${SHA_40}     12\tsrc/a.ts\0`)).toBeUndefined();
    expect(parseTreeBlobSizes(`100644 blob ${SHA_40}     12x\tsrc/a.ts\0`)).toBeUndefined();
    expect(parseTreeBlobSizes(`100644 blob ${SHA_40}      -\tsrc/bad.ts\0`)).toBeUndefined();
    expect(parseTreeBlobSizes(`100644 blob ${SHA_40} 99999999999999999999\tsrc/huge.ts\0`)).toBeUndefined();
    expect(parseTreeBlobSizes("bad header\tsrc/bad.ts\0")).toBeUndefined();
    expect(parseTreeBlobSizes(`100644 blob ${SHA_40}     12\t\0`)).toBeUndefined();
    expect(parseTreeBlobSizes(`100644 blob ${SHA_40}     12`)).toBeUndefined();
  });

  test("loadTreeBlobSizes reads exact byte sizes from a real Git tree, forwards env, and fails closed on spawn, git, or parse errors", async () => {
    const repo = makeTempGitRepo({
      "src/small.ts": "export const a = 1;\n",
      "src/large.ts": `${"export const x = 1;\n".repeat(20)}`,
    });
    const loaded = await loadTreeBlobSizes(repo.cwd, repo.sha, { host: nodeHost() });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.sizes.get("src/small.ts")).toBe(Buffer.byteLength("export const a = 1;\n"));
    expect(loaded.sizes.get("src/large.ts")).toBe(Buffer.byteLength("export const x = 1;\n".repeat(20)));

    const envCheck = responderHost(
      [[() => true, { status: 0, stdout: `100644 blob ${SHA_40}     42\tsrc/a.ts\0` }]],
      repo.cwd,
    );
    const withEnv = await loadTreeBlobSizes(repo.cwd, repo.sha, {
      host: envCheck.host,
      env: { SHARD_ENV_MARKER: "yes" },
    });
    expect(withEnv.ok).toBe(true);
    expect(envCheck.calls[0]?.env?.SHARD_ENV_MARKER).toBe("yes");

    const spawnErr = responderHost([[() => true, { throwNotFound: true }]], repo.cwd).host;
    expect(await loadTreeBlobSizes(repo.cwd, repo.sha, { host: spawnErr })).toEqual({
      ok: false,
      reason: `G6: failed to read Git blob sizes at ${repo.sha}: spawn git ENOENT`,
    });

    const gitFailWithStderr = responderHost([[() => true, { status: 128, stderr: "  bad object  \n" }]], repo.cwd).host;
    expect(await loadTreeBlobSizes(repo.cwd, repo.sha, { host: gitFailWithStderr })).toEqual({
      ok: false,
      reason: `G6: failed to read Git blob sizes at ${repo.sha}: bad object`,
    });

    const gitFailWhitespaceStderr = responderHost([[() => true, { status: 129, stderr: "   \n" }]], repo.cwd).host;
    expect(await loadTreeBlobSizes(repo.cwd, repo.sha, { host: gitFailWhitespaceStderr })).toEqual({
      ok: false,
      reason: `G6: failed to read Git blob sizes at ${repo.sha}: git exit 129`,
    });

    const gitFailEmptyStderr = responderHost([[() => true, { status: 2, stderr: "" }]], repo.cwd).host;
    expect(await loadTreeBlobSizes(repo.cwd, repo.sha, { host: gitFailEmptyStderr })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("git exit 2"),
    });

    const malformed = responderHost([[() => true, { status: 0, stdout: "corrupt\0" }]], repo.cwd).host;
    expect(await loadTreeBlobSizes(repo.cwd, repo.sha, { host: malformed })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("malformed"),
    });
  });
});
