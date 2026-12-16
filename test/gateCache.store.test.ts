import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { readLockouts } from "../src/cache/eligibility.ts";
import { executeCachedGateCheck } from "../src/cache/executor.ts";
import { computeGateCacheKey } from "../src/cache/key.ts";
import {
  actionsEntryPath,
  detectPlantedNonEligibleEntry,
  evictLocalCacheEntries,
  formatActionsRestorePrefix,
  localEntryPath,
  readActionsCacheEntry,
  readLocalCacheEntry,
  resolveActionsNamespace,
  resolveLocalCacheDirectory,
  validateCacheEntry,
  writeActionsCacheEntry,
  writeLocalCacheEntry,
} from "../src/cache/store.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";
import { healthyLedger, makeAttempt, makeCacheEntry, makeKeyInput, sha } from "./support/gateCacheFixtures.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Local cache location across worktrees", () => {
  test("resolveLocalCacheDirectory shares common Git metadata across linked worktrees and resolves relative paths", async () => {
    const root = makeTempDir("superman-store-wt-");
    const repo = join(root, "repo");
    mkdirSync(repo);
    gitIn(repo, "init", "-b", "main");
    writeFileSync(join(repo, "README.md"), "hello\n", "utf8");
    gitIn(repo, "add", "README.md");
    gitIn(repo, "commit", "-m", "base");
    const wt = join(root, "lane");
    gitIn(repo, "worktree", "add", wt, "-b", "ticket/cache-wt");

    expect(statSync(join(wt, ".git")).isFile()).toBe(true);
    const mainCache = await resolveLocalCacheDirectory(repo, { host: nodeHost(), env: cleanAffectedEnv() });
    const wtCache = await resolveLocalCacheDirectory(wt, { host: nodeHost(), env: cleanAffectedEnv() });
    expect(mainCache.ok).toBe(true);
    expect(wtCache.ok).toBe(true);
    if (mainCache.ok && wtCache.ok) {
      expect(wtCache.dir).toBe(mainCache.dir);
      expect(wtCache.dir.startsWith(wt)).toBe(false);
    }

    const relRepo = join(root, "rel-repo");
    mkdirSync(join(relRepo, ".git"), { recursive: true });
    const relHost = responderHost([[() => true, { status: 0, stdout: ".git\n" }]]);
    const relLoc = await resolveLocalCacheDirectory(relRepo, { host: relHost.host });
    expect(relLoc.ok).toBe(true);
    if (relLoc.ok) expect(relLoc.commonGitDir).toBe(realpathSync(join(relRepo, ".git")));
  });

  test("resolveLocalCacheDirectory fails closed when git fails or common directory is missing", async () => {
    const root = makeTempDir("superman-store-wt-err-");
    const badGit = responderHost([[() => true, { status: 128, stderr: "not a repo" }]], root);
    expect(await resolveLocalCacheDirectory(root, { host: badGit.host, env: cleanAffectedEnv() })).toEqual({
      ok: false,
      reason: "cannot resolve common Git metadata directory for local cache",
    });

    const ghostHost = responderHost([[() => true, { status: 0, stdout: `${join(root, "does-not-exist")}\n` }]], root);
    const missing = await resolveLocalCacheDirectory(root, { host: ghostHost.host, env: cleanAffectedEnv() });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toContain("does not exist");
  });
});

describe("Actions namespace resolution and restore prefix formatting", () => {
  test("resolveActionsNamespace isolates PR namespaces via prNumber, eventName, GITHUB_REF, and GITHUB_HEAD_REF", () => {
    expect(resolveActionsNamespace({ branch: "main", baseBranch: "main", eventName: "push" })).toEqual({
      refKind: "main",
      writeNamespace: "main",
      readNamespaces: ["main"],
    });
    expect(
      resolveActionsNamespace({ branch: "ticket/x", baseBranch: "main", eventName: "pull_request", prNumber: "42" }),
    ).toEqual({ refKind: "pr", writeNamespace: "pr-42", readNamespaces: ["pr-42", "main"] });
    expect(resolveActionsNamespace({ branch: "main", baseBranch: "main", eventName: "pull_request" })).toEqual({
      refKind: "pr",
      writeNamespace: "pr-main",
      readNamespaces: ["pr-main", "main"],
    });
    expect(resolveActionsNamespace({ branch: "main", baseBranch: "main", eventName: "pull_request_target" })).toEqual({
      refKind: "pr",
      writeNamespace: "pr-main",
      readNamespaces: ["pr-main", "main"],
    });
    expect(resolveActionsNamespace({ branch: "", baseBranch: "main", eventName: "pull_request" })).toEqual({
      refKind: "pr",
      writeNamespace: "pr-detached",
      readNamespaces: ["pr-detached", "main"],
    });
    expect(resolveActionsNamespace({ branch: "main", baseBranch: "main", githubRef: "refs/pull/42/merge" })).toEqual({
      refKind: "pr",
      writeNamespace: "pr-42",
      readNamespaces: ["pr-42", "main"],
    });
    expect(resolveActionsNamespace({ branch: "main", baseBranch: "main", githubRef: "refs/pull/42/head" })).toEqual({
      refKind: "pr",
      writeNamespace: "pr-42",
      readNamespaces: ["pr-42", "main"],
    });
    expect(resolveActionsNamespace({ branch: "main", baseBranch: "main", githubRef: " refs/pull/42/merge " })).toEqual({
      refKind: "pr",
      writeNamespace: "pr-42",
      readNamespaces: ["pr-42", "main"],
    });
    expect(
      resolveActionsNamespace({ branch: "main", baseBranch: "main", githubHeadRef: "ticket/superman-v0-21" }),
    ).toEqual({
      refKind: "pr",
      writeNamespace: "pr-ticket-superman-v0-21",
      readNamespaces: ["pr-ticket-superman-v0-21", "main"],
    });

    for (const nonPrRef of [
      undefined,
      "refs/heads/main",
      "foo/refs/pull/42/merge",
      "refs/pull/42/merge-extra",
      "refs/pull/abc/merge",
    ]) {
      expect(
        resolveActionsNamespace({ branch: "main", baseBranch: "main", eventName: "push", githubRef: nonPrRef }),
        `ref=${String(nonPrRef)}`,
      ).toEqual({ refKind: "main", writeNamespace: "main", readNamespaces: ["main"] });
    }
  });

  test("formatActionsRestorePrefix and entry path builders sanitize unsafe characters and hash raw keys", () => {
    const pfx = formatActionsRestorePrefix({
      os: "---linux  os---",
      arch: "x64",
      namespace: "main",
      gate: "G2-test",
      target: "pkg:a",
    });
    expect(pfx.startsWith("superman-v1-linux-os-x64-main-G2-test-")).toBe(true);
    expect(pfx.split("-").at(-1)?.length).toBe(12);
    expect(
      formatActionsRestorePrefix({ os: "!!!", arch: "x64", namespace: "main", gate: "G2-test", target: "pkg:a" }),
    ).toContain("superman-v1-unnamed-x64-main-G2-test-");
    expect(localEntryPath("/cache", "G2-test", "raw-key")).not.toContain("sha256-");
    expect(localEntryPath("/cache", "G2-test", "raw-key")).toContain(".json");
    expect(actionsEntryPath("/act", "main", "p", sha("a"))).toContain(`${"a".repeat(64)}.json`);
  });
});

describe("Cache entry validation", () => {
  const key = sha("1");
  const baseEntry = makeCacheEntry(key);
  const expected = {
    key,
    gate: "G2-test",
    target: "pkg:a",
    repo: "r3dlex/superman",
    tier: "local" as const,
    allowedNamespaces: ["local"],
    consumerRefKind: "local" as const,
    corpusScope: "target-scope" as const,
  };
  const expectedLoose = {
    key,
    gate: "G2-test",
    target: "pkg:a",
    repo: "r3dlex/superman",
    consumerRefKind: "main" as const,
    corpusScope: "target-scope" as const,
  };

  test("validateCacheEntry accepts matching entries with 40-char or 64-char producerSha and loose tier expectations", () => {
    expect(validateCacheEntry(baseEntry, expected)).toEqual({ ok: true, entry: baseEntry });
    expect(validateCacheEntry({ ...baseEntry, producerSha: "b".repeat(64) }, expected).ok).toBe(true);
    expect(validateCacheEntry(baseEntry, expectedLoose).ok).toBe(true);
    expect(
      validateCacheEntry(
        makeCacheEntry(key, { gate: "G3", tier: "local", namespace: "main", corpusScope: "full-corpus" }),
        {
          key,
          gate: "G3",
          target: "pkg:a",
          repo: "r3dlex/superman",
          tier: "local",
          allowedNamespaces: ["main"],
          consumerRefKind: "local",
          corpusScope: "full-corpus",
        },
      ).ok,
    ).toBe(true);
  });

  test.each([
    ["null payload", null, expected],
    ["invalid schema", { ...baseEntry, schema: "bad" }, expected],
    ["mismatched key", { ...baseEntry, key: sha("2") }, expected],
    ["mismatched innerKeyDigest", { ...baseEntry, innerKeyDigest: sha("2") }, expected],
    ["mismatched gate", { ...baseEntry, gate: "G3" }, expected],
    ["non-string gate", { ...baseEntry, gate: 123 }, expectedLoose],
    ["non-eligible gate G6", { ...baseEntry, gate: "G6" }, { ...expected, gate: "G6" }],
    ["mismatched target", { ...baseEntry, target: "pkg:b" }, expected],
    ["mismatched repo", { ...baseEntry, repo: "other/repo" }, expected],
    ["unknown tier", { ...baseEntry, tier: "bogus" }, expected],
    ["non-string tier", { ...baseEntry, tier: 123 }, expectedLoose],
    ["mismatched tier", { ...baseEntry, tier: "actions" }, expected],
    ["empty namespace", { ...baseEntry, namespace: "" }, expectedLoose],
    ["disallowed namespace", { ...baseEntry, namespace: "pr-9" }, expected],
    ["unknown producerRefKind", { ...baseEntry, producerRefKind: "bogus" }, expected],
    ["empty producerBranch", { ...baseEntry, producerBranch: "" }, expected],
    ["short producerSha", { ...baseEntry, producerSha: "short" }, expected],
    ["empty producerRunId", { ...baseEntry, producerRunId: "" }, expected],
    ["zero producerAttempt", { ...baseEntry, producerAttempt: 0 }, expected],
    ["non-integer producerAttempt", { ...baseEntry, producerAttempt: 1.5 }, expected],
    ["blank producerWorkerId", { ...baseEntry, producerWorkerId: " " }, expected],
    ["non-string numeric recordedAt", { ...baseEntry, recordedAt: 2026 }, expectedLoose],
    ["single-element array recordedAt", { ...baseEntry, recordedAt: ["2026-04-12T10:00:00.000Z"] }, expectedLoose],
    ["unparseable recordedAt", { ...baseEntry, recordedAt: "not-a-date" }, expected],
    ["mismatched corpusScope", { ...baseEntry, corpusScope: "full-corpus" }, expected],
    ["null result", { ...baseEntry, result: null }, expectedLoose],
    ["failing result status", { ...baseEntry, result: { status: "fail" } }, expected],
  ] as const)("validateCacheEntry rejects entry with %s", (_label, raw, exp) => {
    expect(validateCacheEntry(raw, exp).ok).toBe(false);
  });

  test("validateCacheEntry reports specific reasons for non-string gate, tier, namespace, and recordedAt", () => {
    expect(validateCacheEntry({ ...baseEntry, gate: 123 }, expectedLoose)).toEqual({
      ok: false,
      reason: "cache entry gate mismatch",
    });
    expect(validateCacheEntry({ ...baseEntry, tier: 123 }, expectedLoose)).toEqual({
      ok: false,
      reason: "invalid cache entry tier",
    });
    expect(validateCacheEntry({ ...baseEntry, namespace: "" }, expectedLoose)).toEqual({
      ok: false,
      reason: "cache entry missing namespace",
    });
    expect(validateCacheEntry({ ...baseEntry, recordedAt: 2026 }, expectedLoose)).toEqual({
      ok: false,
      reason: "cache entry invalid recordedAt",
    });
    expect(validateCacheEntry({ ...baseEntry, recordedAt: ["2026-04-12T10:00:00.000Z"] }, expectedLoose)).toEqual({
      ok: false,
      reason: "cache entry invalid recordedAt",
    });
  });

  test("validateCacheEntry enforces Actions and remote namespace isolation between main and PR consumers", () => {
    expect(
      validateCacheEntry(
        { ...baseEntry, tier: "actions", namespace: "main", producerRefKind: "pr" },
        { ...expected, tier: "actions", allowedNamespaces: ["main"], consumerRefKind: "main" },
      ),
    ).toEqual({ ok: false, reason: "main Actions cache namespace cannot contain a non-main entry" });
    expect(
      validateCacheEntry(
        { ...baseEntry, tier: "actions", namespace: "pr-9", producerRefKind: "pr" },
        { ...expected, tier: "actions", allowedNamespaces: ["pr-9", "main"], consumerRefKind: "main" },
      ),
    ).toEqual({ ok: false, reason: "main cannot consume a PR Actions cache entry" });
    expect(
      validateCacheEntry({ ...baseEntry, tier: "actions", namespace: "pr-1", producerRefKind: "main" }, expectedLoose),
    ).toEqual({ ok: false, reason: "main cannot consume a PR Actions cache entry" });
    expect(
      validateCacheEntry(
        { ...baseEntry, tier: "remote", namespace: "main", producerRefKind: "pr" },
        { ...expectedLoose, tier: "remote" },
      ).ok,
    ).toBe(false);
    expect(
      validateCacheEntry(
        { ...baseEntry, tier: "remote", namespace: "pr-42", producerRefKind: "main" },
        { ...expectedLoose, tier: "remote", consumerRefKind: "pr" },
      ).ok,
    ).toBe(false);
  });

  test("validateCacheEntry requires full-corpus scope for G5 entries", () => {
    const g5Entry = makeCacheEntry(key, { gate: "G5", corpusScope: "full-corpus" });
    expect(validateCacheEntry(g5Entry, { ...expectedLoose, gate: "G5", corpusScope: "full-corpus" }).ok).toBe(true);
    expect(
      validateCacheEntry(
        { ...baseEntry, gate: "G5", corpusScope: "target-scope" },
        { ...expected, gate: "G5", corpusScope: "target-scope" },
      ),
    ).toEqual({ ok: false, reason: "G5 cache entry must cover full-corpus, got target-scope" });
  });
});

describe("Local and Actions cache persistence, confinement, and planted-entry detection", () => {
  test("local cache rejects non-eligible gates, failing results, partial G5 writes, and missing entries", () => {
    const root = makeTempDir("superman-store-elig-");
    const cacheDir = join(root, "local");
    const key = sha("1");
    const baseEntry = makeCacheEntry(key);
    const expected = {
      key,
      gate: "G2-test",
      target: "pkg:a",
      repo: "r3dlex/superman",
      consumerRefKind: "local" as const,
      corpusScope: "target-scope" as const,
    };

    expect(writeLocalCacheEntry(cacheDir, { ...baseEntry, gate: "G6" as "G2-test" })).toBe(false);
    expect(writeLocalCacheEntry(cacheDir, { ...baseEntry, result: { status: "fail" as "pass" } })).toBe(false);
    expect(writeLocalCacheEntry(cacheDir, { ...baseEntry, gate: "G5", corpusScope: "selected-files" })).toBe(false);
    expect(readLocalCacheEntry(cacheDir, { ...expected, gate: "G6" })).toMatchObject({ hit: false, rejected: true });
    expect(readLocalCacheEntry(cacheDir, expected)).toEqual({ hit: false });
  });

  test("local cache rejects symlinked entries, dangling symlinks, and escaped gate directories on read and write", () => {
    const root = makeTempDir("superman-store-sym-");
    const cacheDir = join(root, "local");
    const outsideDir = join(root, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const key = sha("1");
    const baseEntry = makeCacheEntry(key);
    const expected = {
      key,
      gate: "G2-test",
      target: "pkg:a",
      repo: "r3dlex/superman",
      consumerRefKind: "local" as const,
      corpusScope: "target-scope" as const,
    };

    const entryDest = localEntryPath(cacheDir, "G2-test", key);
    mkdirSync(join(cacheDir, "entries", "G2-test"), { recursive: true });
    const outsideFile = join(outsideDir, "real.json");
    writeFileSync(outsideFile, JSON.stringify(baseEntry));
    symlinkSync(outsideFile, entryDest);
    expect(readLocalCacheEntry(cacheDir, expected)).toEqual({
      hit: false,
      rejected: true,
      rejectionReason: "cache entry must be a regular file (not symlink)",
    });
    expect(writeLocalCacheEntry(cacheDir, baseEntry)).toBe(false);

    rmSync(entryDest);
    symlinkSync(join(outsideDir, "dangling.json"), entryDest);
    expect(readLocalCacheEntry(cacheDir, expected)).toEqual({
      hit: false,
      rejected: true,
      rejectionReason: "cache entry must be a regular file (not symlink)",
    });

    rmSync(join(cacheDir, "entries", "G2-test"), { recursive: true, force: true });
    const escapedGateDir = join(outsideDir, "escaped-gate");
    mkdirSync(escapedGateDir, { recursive: true });
    writeFileSync(join(escapedGateDir, `${"1".repeat(64)}.json`), JSON.stringify(baseEntry));
    symlinkSync(escapedGateDir, join(cacheDir, "entries", "G2-test"));
    expect(readLocalCacheEntry(cacheDir, expected)).toEqual({
      hit: false,
      rejected: true,
      rejectionReason: "cache entry escapes cache root",
    });
    expect(writeLocalCacheEntry(cacheDir, baseEntry)).toBe(false);
  });

  test("local cache rejects corrupt JSON, mismatched targets, and oversized entries while preserving lockouts across eviction", () => {
    const root = makeTempDir("superman-store-size-");
    const cacheDir = join(root, "local");
    const key = sha("1");
    const baseEntry = makeCacheEntry(key);
    const expected = {
      key,
      gate: "G2-test",
      target: "pkg:a",
      repo: "r3dlex/superman",
      consumerRefKind: "local" as const,
      corpusScope: "target-scope" as const,
    };
    const entryDest = localEntryPath(cacheDir, "G2-test", key);
    mkdirSync(join(cacheDir, "entries", "G2-test"), { recursive: true });

    writeFileSync(entryDest, "{broken");
    expect(readLocalCacheEntry(cacheDir, expected)).toEqual({
      hit: false,
      rejected: true,
      rejectionReason: "malformed or unreadable cache entry JSON",
    });

    writeFileSync(entryDest, JSON.stringify({ ...baseEntry, target: "other:target" }));
    expect(readLocalCacheEntry(cacheDir, expected)).toEqual({
      hit: false,
      rejected: true,
      rejectionReason: "cache entry target mismatch",
    });

    expect(writeLocalCacheEntry(cacheDir, baseEntry)).toBe(true);
    expect(writeLocalCacheEntry(cacheDir, makeCacheEntry(sha("5"), { gate: "G5", corpusScope: "full-corpus" }))).toBe(
      true,
    );
    const writtenSize = Buffer.byteLength(readFileSync(entryDest, "utf8"));
    expect(readLocalCacheEntry(cacheDir, expected, writtenSize).hit).toBe(true);
    expect(readLocalCacheEntry(cacheDir, expected, writtenSize - 1)).toEqual({
      hit: false,
      rejected: true,
      rejectionReason: "cache entry exceeds maximum size limit",
    });

    writeFileSync(join(cacheDir, "lockouts.json"), JSON.stringify({ version: 1, lockouts: [] }));
    evictLocalCacheEntries(cacheDir);
    expect(() => evictLocalCacheEntries(join(root, "empty-cache-dir"))).not.toThrow();
    expect(readLocalCacheEntry(cacheDir, expected)).toEqual({ hit: false });
    expect(readLockouts(join(cacheDir, "lockouts.json"))).toEqual({ ok: true, records: [] });
  });

  test("rejects non-strict UTC recordedAt timestamps in validateCacheEntry", () => {
    const key = sha("a");
    const entry = makeCacheEntry(key, { recordedAt: "Dec 8, 2026 00:00:00 GMT" });
    expect(
      validateCacheEntry(entry, {
        key,
        gate: "G2-test",
        target: "pkg:a",
        repo: "r3dlex/superman",
        tier: "local",
        allowedNamespaces: ["local"],
        consumerRefKind: "local",
        corpusScope: "target-scope",
      }),
    ).toEqual({ ok: false, reason: "cache entry invalid recordedAt" });
  });

  test("readLocalCacheEntry degrades to unreadable rejection on ENOTDIR parent", () => {
    const root = makeTempDir("superman-store-enotdir-");
    const key = sha("d");
    const expected = {
      key,
      gate: "G2-test",
      target: "pkg:a",
      repo: "r3dlex/superman",
      consumerRefKind: "local" as const,
      corpusScope: "target-scope" as const,
    };
    const enotdirCache = join(root, "enotdir-cache");
    mkdirSync(join(enotdirCache, "entries"), { recursive: true });
    writeFileSync(join(enotdirCache, "entries", "G2-test"), "not-a-directory");
    expect(readLocalCacheEntry(enotdirCache, expected)).toEqual({
      hit: false,
      rejected: true,
      rejectionReason: "cache entry is unreadable",
    });
  });

  test("writeActionsCacheEntry refuses symlinked and dangling namespace directories without creating outside directories", () => {
    const root = makeTempDir("superman-store-ns-escape-");
    const key = sha("d");
    const actionsEscape = join(root, "actions-escape");
    const outsideTarget = join(root, "outside-target");
    mkdirSync(actionsEscape, { recursive: true });
    mkdirSync(outsideTarget, { recursive: true });
    symlinkSync(outsideTarget, join(actionsEscape, "pr-7"));
    const prefixParams = { os: "linux", arch: "x64", gate: "G2-test", target: "pkg:a" };
    const escapedPrEntry = makeCacheEntry(key, { tier: "actions", namespace: "pr-7", producerRefKind: "pr" });
    expect(writeActionsCacheEntry(actionsEscape, escapedPrEntry, prefixParams)).toBe(false);
    expect(readdirSync(outsideTarget)).toEqual([]);

    symlinkSync(join(root, "dangling-ns-target"), join(actionsEscape, "pr-8"));
    const danglingPrEntry = makeCacheEntry(key, { tier: "actions", namespace: "pr-8", producerRefKind: "pr" });
    expect(writeActionsCacheEntry(actionsEscape, danglingPrEntry, prefixParams)).toBe(false);
  });

  test("readActionsCacheEntry treats unreadable prefix directories as lookup misses", () => {
    const root = makeTempDir("superman-store-unreadable-");
    const key = sha("d");
    const baseEntry = makeCacheEntry(key);
    const prefixParams = { os: "linux", arch: "x64", gate: "G2-test", target: "pkg:a" };
    const unreadableActions = join(root, "actions-unreadable");
    const mainPrefix = formatActionsRestorePrefix({ ...prefixParams, namespace: "main" });
    const lockedPrefixDir = join(unreadableActions, "main", mainPrefix);
    mkdirSync(lockedPrefixDir, { recursive: true });
    writeFileSync(join(lockedPrefixDir, "entry.json"), JSON.stringify(baseEntry));
    chmodSync(lockedPrefixDir, 0o000);
    try {
      expect(
        readActionsCacheEntry(
          unreadableActions,
          {
            key,
            gate: "G2-test",
            target: "pkg:a",
            repo: "r3dlex/superman",
            consumerRefKind: "main",
            corpusScope: "target-scope",
            allowedNamespaces: ["main"],
          },
          prefixParams,
        ),
      ).toEqual({ hit: false });
    } finally {
      chmodSync(lockedPrefixDir, 0o755);
    }
  });

  test("writeLocalCacheEntry fails cleanly on read-only directories, file roots, and rename failures without leaking temp files", () => {
    const root = makeTempDir("superman-store-atomic-");
    const key = sha("d");
    const baseEntry = makeCacheEntry(key);

    const roCache = join(root, "ro-cache");
    const roGateDir = join(roCache, "entries", "G2-test");
    mkdirSync(roGateDir, { recursive: true });
    chmodSync(roGateDir, 0o555);
    try {
      expect(writeLocalCacheEntry(roCache, baseEntry)).toBe(false);
      expect(readdirSync(roGateDir).filter((n) => n.startsWith(".cache-"))).toEqual([]);
    } finally {
      chmodSync(roGateDir, 0o755);
    }

    const fileAsRoot = join(root, "cache-root-is-file");
    writeFileSync(fileAsRoot, "not-a-dir");
    expect(writeLocalCacheEntry(fileAsRoot, baseEntry)).toBe(false);

    const renameFailCache = join(root, "rename-fail-cache");
    const renameDest = localEntryPath(renameFailCache, "G2-test", key);
    const racingEntry = { ...baseEntry, result: { status: "pass" as const } };
    Object.defineProperty(racingEntry.result, "advisories", {
      enumerable: true,
      get() {
        mkdirSync(renameDest, { recursive: true });
        return [];
      },
    });
    expect(writeLocalCacheEntry(renameFailCache, racingEntry)).toBe(false);
    expect(readdirSync(join(renameFailCache, "entries", "G2-test")).filter((n) => n.startsWith(".cache-"))).toEqual([]);
  });

  test("Actions cache enforces eligibility, G5 full-corpus scope, and path traversal sanitization on write", () => {
    const root = makeTempDir("superman-store-actions-write-");
    const actionsDir = join(root, "actions");
    const key = sha("c");
    const prefixParams = { os: "linux", arch: "x64", gate: "G2-test", target: "pkg:a" };
    const baseEntry = makeCacheEntry(key, { tier: "actions", namespace: "main", producerRefKind: "main" });
    const expectedBase = {
      key,
      gate: "G2-test",
      target: "pkg:a",
      repo: "r3dlex/superman",
      consumerRefKind: "main" as const,
      corpusScope: "target-scope" as const,
    };

    expect(writeActionsCacheEntry(actionsDir, { ...baseEntry, gate: "G6" as "G2-test" }, prefixParams)).toBe(false);
    expect(
      writeActionsCacheEntry(actionsDir, { ...baseEntry, result: { status: "fail" as "pass" } }, prefixParams),
    ).toBe(false);
    expect(
      writeActionsCacheEntry(
        actionsDir,
        { ...baseEntry, gate: "G5", corpusScope: "selected-files" },
        { ...prefixParams, gate: "G5" },
      ),
    ).toBe(false);
    expect(
      writeActionsCacheEntry(
        actionsDir,
        { ...baseEntry, gate: "G5", corpusScope: "full-corpus" },
        { ...prefixParams, gate: "G5" },
      ),
    ).toBe(true);
    expect(
      readActionsCacheEntry(actionsDir, { ...expectedBase, gate: "G6", allowedNamespaces: ["main"] }, prefixParams),
    ).toMatchObject({ hit: false, rejected: true });
    expect(readActionsCacheEntry(actionsDir, { ...expectedBase, allowedNamespaces: ["main"] }, prefixParams)).toEqual({
      hit: false,
    });

    const traversalEntry = { ...baseEntry, namespace: "..", producerRefKind: "pr" as const };
    expect(writeActionsCacheEntry(actionsDir, traversalEntry, prefixParams)).toBe(true);
    expect(existsSync(join(actionsDir, "unnamed"))).toBe(true);
  });

  test("Actions cache isolates main from PR entries and rejects smuggled or cross-namespace entries", () => {
    const root = makeTempDir("superman-store-actions-iso-");
    const actionsDir = join(root, "actions");
    const key = sha("c");
    const prefixParams = { os: "linux", arch: "x64", gate: "G2-test", target: "pkg:a" };
    const baseEntry = makeCacheEntry(key, { tier: "actions", namespace: "main", producerRefKind: "main" });
    const expectedBase = {
      key,
      gate: "G2-test",
      target: "pkg:a",
      repo: "r3dlex/superman",
      consumerRefKind: "main" as const,
      corpusScope: "target-scope" as const,
    };

    const prEntry = { ...baseEntry, namespace: "pr-42", producerRefKind: "pr" as const };
    expect(writeActionsCacheEntry(actionsDir, prEntry, prefixParams)).toBe(true);
    expect(
      readActionsCacheEntry(actionsDir, { ...expectedBase, allowedNamespaces: ["pr-42", "main"] }, prefixParams),
    ).toEqual({ hit: false });
    expect(
      readActionsCacheEntry(
        actionsDir,
        { ...expectedBase, allowedNamespaces: ["pr-99", "pr-42"], consumerRefKind: "pr" },
        prefixParams,
      ),
    ).toEqual({ hit: true, entry: prEntry });

    const mainPrefix = formatActionsRestorePrefix({ ...prefixParams, namespace: "main" });
    const mainDir = join(actionsDir, "main", mainPrefix);
    mkdirSync(mainDir, { recursive: true });
    writeFileSync(join(mainDir, "README.txt"), "ignored");
    expect(readActionsCacheEntry(actionsDir, { ...expectedBase, allowedNamespaces: ["main"] }, prefixParams)).toEqual({
      hit: false,
    });

    writeFileSync(join(mainDir, "00-corrupt.json"), "{broken");
    writeFileSync(join(mainDir, "01-smuggled.json"), JSON.stringify({ ...baseEntry, producerRefKind: "pr" }));
    expect(
      readActionsCacheEntry(
        actionsDir,
        { ...expectedBase, allowedNamespaces: ["pr-42", "main"], consumerRefKind: "pr" },
        prefixParams,
      ).hit,
    ).toBe(true);

    expect(
      readActionsCacheEntry(
        actionsDir,
        { ...expectedBase, allowedNamespaces: ["main"], consumerRefKind: "pr" },
        prefixParams,
      ),
    ).toMatchObject({
      hit: false,
      rejected: true,
      rejectionReason: "main Actions cache namespace cannot contain a non-main entry",
    });

    writeFileSync(
      join(mainDir, "01-smuggled.json"),
      JSON.stringify({ ...baseEntry, namespace: "pr-42", producerRefKind: "pr" }),
    );
    const wrongNs = readActionsCacheEntry(
      actionsDir,
      { ...expectedBase, allowedNamespaces: ["main"], consumerRefKind: "pr" },
      prefixParams,
    );
    expect(wrongNs.hit).toBe(false);
    if (!wrongNs.hit) expect(wrongNs.rejectionReason).toContain("outside allowed namespaces");

    writeFileSync(join(mainDir, "02-valid.json"), JSON.stringify(baseEntry));
    expect(
      readActionsCacheEntry(actionsDir, { ...expectedBase, allowedNamespaces: ["pr-1", "main"] }, prefixParams),
    ).toEqual({ hit: true, entry: baseEntry });
  });

  test("Actions cache sorts candidate filenames deterministically using code-point order", () => {
    const root = makeTempDir("superman-store-actions-sort-");
    const key = sha("c");
    const prefixParams = { os: "linux", arch: "x64", gate: "G2-test", target: "pkg:a" };
    const baseEntry = makeCacheEntry(key, { tier: "actions", namespace: "main", producerRefKind: "main" });
    const sortPref = formatActionsRestorePrefix({ ...prefixParams, namespace: "main" });
    const sortPrefDir = join(root, "main", sortPref);
    mkdirSync(sortPrefDir, { recursive: true });
    writeFileSync(join(sortPrefDir, "\uFF01.json"), JSON.stringify({ ...baseEntry, producerRunId: "run-ff01" }));
    writeFileSync(join(sortPrefDir, "\u{1F600}.json"), JSON.stringify({ ...baseEntry, producerRunId: "run-1f600" }));
    const sortedRead = readActionsCacheEntry(
      root,
      {
        key,
        gate: "G2-test",
        target: "pkg:a",
        repo: "r3dlex/superman",
        consumerRefKind: "main",
        corpusScope: "target-scope",
        allowedNamespaces: ["main"],
      },
      prefixParams,
    );
    expect(sortedRead.hit).toBe(true);
    if (sortedRead.hit) expect(sortedRead.entry.producerRunId).toBe("run-1f600");
  });

  test("detectPlantedNonEligibleEntry finds JSON entries for non-eligible gates and ignores non-JSON or unreadable directories", () => {
    const root = makeTempDir("superman-store-planted-");
    const localDir = join(root, "local");
    const actionsDir = join(root, "actions");

    expect(detectPlantedNonEligibleEntry({ gate: "G6", localDir, actionsDir })).toBe(false);

    mkdirSync(join(localDir, "entries"), { recursive: true });
    writeFileSync(join(localDir, "entries", "G6"), "regular-file");
    expect(detectPlantedNonEligibleEntry({ gate: "G6", localDir })).toBe(false);
    rmSync(join(localDir, "entries", "G6"));

    mkdirSync(join(localDir, "entries", "G6"), { recursive: true });
    writeFileSync(join(localDir, "entries", "G6", "notes.txt"), "not json");
    expect(detectPlantedNonEligibleEntry({ gate: "G6", localDir })).toBe(false);
    const plantedLocal = localEntryPath(localDir, "G6", sha("a"));
    writeFileSync(plantedLocal, "{}");
    expect(detectPlantedNonEligibleEntry({ gate: "G6", localDir })).toBe(true);
    rmSync(plantedLocal);

    chmodSync(join(localDir, "entries", "G6"), 0o000);
    try {
      expect(detectPlantedNonEligibleEntry({ gate: "G6", localDir })).toBe(false);
    } finally {
      chmodSync(join(localDir, "entries", "G6"), 0o755);
    }

    mkdirSync(join(actionsDir, "main"), { recursive: true });
    writeFileSync(join(actionsDir, "not-a-dir"), "x");
    mkdirSync(join(actionsDir, "main", "other-gate-prefix"), { recursive: true });
    writeFileSync(join(actionsDir, "main", "other-gate-prefix", "x.json"), "{}");
    writeFileSync(join(actionsDir, "main", "superman-v1-linux-x64-main-G6-file"), "not-dir");
    symlinkSync(join(root, "missing-dir"), join(actionsDir, "main", "superman-v1-linux-x64-main-G6-dangling"));
    const prefixDir = join(actionsDir, "main", "superman-v1-linux-x64-main-G6-abc");
    mkdirSync(prefixDir, { recursive: true });
    writeFileSync(join(prefixDir, "ignore.txt"), "x");
    expect(
      detectPlantedNonEligibleEntry({ gate: "G6", actionsDir, namespaces: ["missing-ns", "not-a-dir", "main"] }),
    ).toBe(false);

    chmodSync(prefixDir, 0o000);
    try {
      expect(detectPlantedNonEligibleEntry({ gate: "G6", actionsDir })).toBe(false);
    } finally {
      chmodSync(prefixDir, 0o755);
    }

    writeFileSync(join(prefixDir, "planted.json"), "{}");
    expect(detectPlantedNonEligibleEntry({ gate: "G6", actionsDir })).toBe(true);
  });
});

describe("executeCachedGateCheck tier orchestration and provenance", () => {
  test("short-circuits with policy-refusal before invoking executeFresh when runtime profile is unapproved", async () => {
    const dir = makeTempDir("superman-exec-refusal-");
    const keyInput = makeKeyInput();
    let freshCalls = 0;
    const res = await executeCachedGateCheck({
      gate: "G2-test",
      target: "pkg:a",
      stage: "ci",
      keyInput: makeKeyInput({ runtimeIdentity: { ...keyInput.runtimeIdentity, profileApproved: false } }),
      attempt: makeAttempt(),
      safetyLedger: healthyLedger(),
      config: { local: true, actions: true, localDir: dir, actionsDir: dir, baseBranch: "main" },
      executeFresh: async () => {
        freshCalls += 1;
        return { gate: "G2-test", status: "pass" };
      },
    });
    expect(freshCalls).toBe(0);
    expect(res.hit).toBe(false);
    expect(res.uncachedFullRequired).toBe(true);
    expect(res.result.kind).toBe("policy-refusal");
  });

  test("never writes cache entries on failing gate runs and re-executes on subsequent attempts", async () => {
    const cacheDir = makeTempDir("superman-exec-fail-");
    const keyInput = makeKeyInput();
    let calls = 0;
    const runFail = () =>
      executeCachedGateCheck({
        gate: "G2-test",
        target: "pkg:a",
        stage: "pre-pr",
        keyInput,
        attempt: makeAttempt(),
        safetyLedger: healthyLedger(),
        config: { local: true, actions: false, localDir: cacheDir, baseBranch: "main" },
        executeFresh: async () => {
          calls += 1;
          return { gate: "G2-test", target: "pkg:a", status: "fail", reason: "assertion failed" };
        },
      });
    expect((await runFail()).hit).toBe(false);
    expect((await runFail()).hit).toBe(false);
    expect(calls).toBe(2);
    expect(existsSync(join(cacheDir, "entries"))).toBe(false);
  });

  test("falls through corrupt local, Actions, and remote tiers and serves local hit with dual-attempt provenance", async () => {
    const localDir = makeTempDir("superman-exec-local-");
    const actionsDir = makeTempDir("superman-exec-actions-");
    const keyInput = makeKeyInput();
    const keyRes = computeGateCacheKey(keyInput);
    if (!keyRes.ok) throw new Error("expected valid key");
    const key = keyRes.key;

    mkdirSync(join(localDir, "entries", "G2-test"), { recursive: true });
    writeFileSync(localEntryPath(localDir, "G2-test", key), "{corrupt-local");
    const prPrefix = formatActionsRestorePrefix({
      os: "linux",
      arch: "x64",
      namespace: "pr-ticket-cache-work",
      gate: "G2-test",
      target: "pkg:a",
    });
    mkdirSync(join(actionsDir, "pr-ticket-cache-work", prPrefix), { recursive: true });
    writeFileSync(actionsEntryPath(actionsDir, "pr-ticket-cache-work", prPrefix, key), "{corrupt-actions");

    let freshCalls = 0;
    const missAndWrite = await executeCachedGateCheck({
      gate: "G2-test",
      target: "pkg:a",
      stage: "pre-pr",
      keyInput,
      attempt: makeAttempt(),
      safetyLedger: healthyLedger(),
      config: {
        local: true,
        actions: true,
        localDir,
        actionsDir,
        baseBranch: "main",
        remoteReader: async () => ({ hit: false, rejectionReason: "signature invalid" }),
      },
      executeFresh: async () => {
        freshCalls += 1;
        return {
          gate: "G2-test",
          status: "pass",
          toolVersion: "5.0.5",
          metrics: { tests: 1 },
          advisories: { note: "ok" },
        };
      },
    });
    expect(missAndWrite.hit).toBe(false);
    expect(missAndWrite.key).toBe(key);
    expect(missAndWrite.rejectedReasons).toEqual([
      "local: malformed or unreadable cache entry JSON",
      "actions: malformed or unreadable cache entry JSON",
      "remote: signature invalid",
    ]);
    expect(freshCalls).toBe(1);

    const localHit = await executeCachedGateCheck({
      gate: "G2-test",
      target: "pkg:a",
      stage: "pre-pr",
      keyInput,
      attempt: makeAttempt({ runId: "run-200", attempt: 2, workerId: "worker-beta" }),
      safetyLedger: healthyLedger(),
      config: { local: true, actions: false, localDir, baseBranch: "main" },
      executeFresh: async () => {
        freshCalls += 1;
        return { gate: "G2-test", status: "pass" };
      },
    });
    expect(localHit.hit).toBe(true);
    expect(localHit.uncachedFullRequired).toBe(false);
    expect(localHit.result.cached).toEqual({ key, tier: "local", producerSha: "a".repeat(40) });
    expect(localHit.result.metrics).toEqual({ tests: 1 });
    expect(localHit.result.advisories).toEqual({ note: "ok" });
    expect(localHit.result.toolVersion).toBe("5.0.5");
    expect((localHit.result.evidence as Record<string, unknown>).cacheAttempt).toMatchObject({
      hit: true,
      tier: "local",
      currentRunId: "run-200",
      currentAttempt: 2,
      currentWorkerId: "worker-beta",
      producerRunId: "run-100",
      producerWorkerId: "worker-alpha",
    });
    expect(freshCalls).toBe(1);
  });

  test("serves Actions tier hits in CI while disabling local tier reads and writes in CI", async () => {
    const localDir = makeTempDir("superman-exec-ci-local-");
    const actionsDir = makeTempDir("superman-exec-ci-actions-");
    const keyInput = makeKeyInput();
    const keyRes = computeGateCacheKey(keyInput);
    if (!keyRes.ok) throw new Error("expected valid key");
    const key = keyRes.key;

    let freshCalls = 0;
    await executeCachedGateCheck({
      gate: "G2-test",
      target: "pkg:a",
      stage: "pre-pr",
      keyInput,
      attempt: makeAttempt(),
      safetyLedger: healthyLedger(),
      config: { local: true, actions: true, localDir, actionsDir, baseBranch: "main" },
      executeFresh: async () => {
        freshCalls += 1;
        return { gate: "G2-test", status: "pass" };
      },
    });
    expect(freshCalls).toBe(1);

    const actionsHit = await executeCachedGateCheck({
      gate: "G2-test",
      target: "pkg:a",
      stage: "ci",
      keyInput,
      attempt: makeAttempt({ runId: "run-201", workerId: undefined }),
      safetyLedger: healthyLedger(),
      config: { local: true, actions: true, localDir, actionsDir, baseBranch: "main" },
      executeFresh: async () => {
        freshCalls += 1;
        return { gate: "G2-test", status: "pass" };
      },
    });
    expect(actionsHit.hit).toBe(true);
    expect(actionsHit.result.cached?.tier).toBe("actions");
    expect(freshCalls).toBe(1);

    const ciNoLocalHit = await executeCachedGateCheck({
      gate: "G2-test",
      target: "pkg:a",
      stage: "ci",
      keyInput,
      attempt: makeAttempt({ runId: "run-202" }),
      safetyLedger: healthyLedger(),
      config: { local: true, actions: false, localDir, baseBranch: "main" },
      executeFresh: async () => {
        freshCalls += 1;
        return { gate: "G2-test", status: "pass" };
      },
    });
    expect(ciNoLocalHit.hit).toBe(false);
    expect(freshCalls).toBe(2);

    const ciWriteLocal = makeTempDir("superman-exec-ci-nowrite-");
    const ciWriteActions = makeTempDir("superman-exec-ci-main-actions-");
    await executeCachedGateCheck({
      gate: "G2-test",
      target: "pkg:a",
      stage: "ci",
      keyInput,
      attempt: makeAttempt({ branch: "main", refKind: "main" }),
      safetyLedger: healthyLedger(),
      config: { local: true, actions: true, localDir: ciWriteLocal, actionsDir: ciWriteActions, baseBranch: "main" },
      executeFresh: async () => ({ gate: "G2-test", status: "pass" }),
      now: () => new Date("2026-12-08T12:00:00.000Z"),
    });
    expect(existsSync(localEntryPath(ciWriteLocal, "G2-test", key))).toBe(false);
    expect(existsSync(join(ciWriteActions, "main"))).toBe(true);
  });

  test("rejects tampered remote entries with mismatched keys and accepts verified remote hits", async () => {
    const keyInput = makeKeyInput();
    const keyRes = computeGateCacheKey(keyInput);
    if (!keyRes.ok) throw new Error("expected valid key");
    const key = keyRes.key;

    let freshCalls = 0;
    const invalidRemote = await executeCachedGateCheck({
      gate: "G2-test",
      target: "pkg:a",
      stage: "ci",
      keyInput,
      attempt: makeAttempt(),
      safetyLedger: healthyLedger(),
      config: {
        local: false,
        actions: false,
        baseBranch: "main",
        remoteReader: async () => ({
          hit: true,
          entry: makeCacheEntry(sha("9"), { tier: "remote", namespace: "main", producerRefKind: "main" }),
        }),
      },
      executeFresh: async () => {
        freshCalls += 1;
        return { gate: "G2-test", status: "fail", reason: "boom" };
      },
    });
    expect(invalidRemote.hit).toBe(false);
    expect(invalidRemote.rejectedReasons).toEqual(["remote: cache entry key mismatch"]);
    expect(freshCalls).toBe(1);

    const validRemote = await executeCachedGateCheck({
      gate: "G2-test",
      target: "pkg:a",
      stage: "ci",
      keyInput,
      attempt: makeAttempt(),
      safetyLedger: healthyLedger(),
      config: {
        local: false,
        actions: false,
        baseBranch: "main",
        remoteReader: async () => ({
          hit: true,
          entry: makeCacheEntry(key, { tier: "remote", namespace: "main", producerRefKind: "main" }),
        }),
      },
      executeFresh: async () => {
        freshCalls += 1;
        return { gate: "G2-test", status: "pass" };
      },
    });
    expect(validRemote.hit).toBe(true);
    expect(validRemote.result.cached?.tier).toBe("remote");
    expect(freshCalls).toBe(1);
  });

  test("buffers cache writes in pendingWrites until explicitly committed", async () => {
    const localDir = makeTempDir("superman-exec-pending-");
    const keyInput = makeKeyInput();
    const keyRes = computeGateCacheKey(keyInput);
    if (!keyRes.ok) throw new Error("expected valid key");
    const pendingWrites: Array<() => void> = [];
    const res = await executeCachedGateCheck({
      gate: "G2-test",
      target: "pkg:a",
      stage: "pre-pr",
      keyInput,
      attempt: makeAttempt(),
      safetyLedger: healthyLedger(),
      config: { local: true, actions: false, localDir, baseBranch: "main" },
      executeFresh: async () => ({ gate: "G2-test", status: "pass" }),
      pendingWrites,
    });
    expect(res.hit).toBe(false);
    expect(pendingWrites).toHaveLength(1);
    expect(existsSync(localEntryPath(localDir, "G2-test", keyRes.key))).toBe(false);
    for (const write of pendingWrites.splice(0)) write();
    expect(existsSync(localEntryPath(localDir, "G2-test", keyRes.key))).toBe(true);
  });

  test("executes fresh when cache is disabled or configured tier directories are absent", async () => {
    const dir = makeTempDir("superman-exec-disabled-");
    const keyInput = makeKeyInput();

    const disabled = await executeCachedGateCheck({
      gate: "G2-test",
      target: "pkg:a",
      stage: "ci",
      keyInput,
      attempt: makeAttempt(),
      safetyLedger: healthyLedger(),
      config: { local: false, actions: false, localDir: dir, actionsDir: dir, baseBranch: "main" },
      executeFresh: async () => ({ gate: "G2-test", status: "pass" }),
    });
    expect(disabled.permissionReasons).toEqual(["gate cache is disabled in configuration"]);
    expect(disabled.uncachedFullRequired).toBe(false);
    expect(disabled.result.target).toBe("pkg:a");

    const noDirMiss = await executeCachedGateCheck({
      gate: "G2-test",
      target: "pkg:a",
      stage: "ci",
      keyInput,
      attempt: makeAttempt(),
      safetyLedger: healthyLedger(),
      config: { local: true, actions: true, baseBranch: "main", remoteReader: async () => ({ hit: false }) },
      executeFresh: async () => ({ gate: "G2-test", target: "custom-target", status: "pass" }),
    });
    expect(noDirMiss.rejectedReasons).toEqual([]);
    expect(noDirMiss.uncachedFullRequired).toBe(false);
    expect(noDirMiss.result.target).toBe("custom-target");

    const cleanMissLocal = makeTempDir("superman-exec-clean-local-");
    const cleanMissActions = makeTempDir("superman-exec-clean-actions-");
    const cleanMiss = await executeCachedGateCheck({
      gate: "G2-test",
      target: "pkg:a",
      stage: "pre-pr",
      keyInput,
      attempt: makeAttempt(),
      safetyLedger: healthyLedger(),
      config: {
        local: true,
        actions: true,
        localDir: cleanMissLocal,
        actionsDir: cleanMissActions,
        baseBranch: "main",
      },
      executeFresh: async () => ({ gate: "G2-test", status: "pass" }),
    });
    expect(cleanMiss.hit).toBe(false);
    expect(cleanMiss.rejectedReasons).toEqual([]);
  });

  test("executes non-eligible gates fresh without recording cache hits", async () => {
    const dir = makeTempDir("superman-exec-nonelig-");
    const nonEligible = await executeCachedGateCheck({
      gate: "G6",
      target: "repo:mutation",
      stage: "pre-pr",
      keyInput: makeKeyInput(),
      attempt: makeAttempt(),
      safetyLedger: healthyLedger(),
      config: { local: true, actions: false, localDir: dir, baseBranch: "main" },
      executeFresh: async () => ({ gate: "G6", status: "pass" }),
    });
    expect(nonEligible.hit).toBe(false);
    expect((nonEligible.result.evidence as { cacheAttempt?: { hit?: boolean } })?.cacheAttempt?.hit).toBe(false);
  });

  test("executes fresh and sets uncachedFullRequired when key inputs are incomplete", async () => {
    const dir = makeTempDir("superman-exec-incomp-");
    const keyInput = makeKeyInput();
    const incomplete = await executeCachedGateCheck({
      gate: "G2-test",
      target: "pkg:a",
      stage: "pre-pr",
      keyInput: makeKeyInput({ inputs: { ...keyInput.inputs, complete: false, incompleteReason: "unknown dep" } }),
      attempt: makeAttempt(),
      safetyLedger: healthyLedger(),
      config: { local: true, actions: false, localDir: dir, baseBranch: "main" },
      executeFresh: async () => ({ gate: "G2-test", status: "pass" }),
    });
    expect(incomplete.hit).toBe(false);
    expect(incomplete.key).toBeUndefined();
    expect(incomplete.uncachedFullRequired).toBe(true);
    expect(incomplete.incompleteReasons).toEqual(["unknown dep"]);
  });

  test("does not write to actionsDir when actions tier is disabled", async () => {
    const localDir = makeTempDir("superman-exec-noact-local-");
    const actionsDir = makeTempDir("superman-exec-noact-actions-");
    const keyInput = makeKeyInput();
    const res = await executeCachedGateCheck({
      gate: "G2-test",
      target: "pkg:a",
      stage: "pre-pr",
      keyInput,
      attempt: makeAttempt(),
      safetyLedger: healthyLedger(),
      config: { local: true, actions: false, localDir, actionsDir, baseBranch: "main" },
      executeFresh: async () => ({ gate: "G2-test", status: "pass" }),
    });
    expect(res.result.status).toBe("pass");
    expect(readdirSync(actionsDir)).toEqual([]);
  });

  test("skips Actions cache write without throwing when actions tier is enabled and actionsDir is omitted", async () => {
    const res = await executeCachedGateCheck({
      gate: "G2-test",
      target: "pkg:a",
      stage: "ci",
      keyInput: makeKeyInput(),
      attempt: makeAttempt(),
      safetyLedger: healthyLedger(),
      config: { local: false, actions: true, baseBranch: "main" },
      executeFresh: async () => ({ gate: "G2-test", status: "pass" }),
    });
    expect(res.hit).toBe(false);
    expect(res.result.status).toBe("pass");
  });
});
