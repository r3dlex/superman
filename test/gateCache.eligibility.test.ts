import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  clearStalePassLockout,
  ELIGIBLE_CACHE_GATES,
  evaluateCachePermission,
  findActiveLockout,
  isCacheEligibleGate,
  isGateQuarantined,
  readLockouts,
  recordConfirmedStalePass,
} from "../src/cache/eligibility.ts";
import { computeGateCacheKey } from "../src/cache/key.ts";
import { evictLocalCacheEntries, localEntryPath, writeLocalCacheEntry } from "../src/cache/store.ts";
import type { StalePassLockoutRecord } from "../src/cache/types.ts";
import { healthyLedger, makeCacheEntry, makeKeyInput, sha } from "./support/gateCacheFixtures.ts";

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

describe("Gate eligibility and quarantine matching", () => {
  test("permits reuse only for modeled G2-typecheck, G2-test, G3, full-corpus G5, and G10 gates", () => {
    expect([...ELIGIBLE_CACHE_GATES]).toEqual(["G2-typecheck", "G2-test", "G3", "G5", "G10"]);
    for (const gate of ["G2-typecheck", "G2-test", "G3", "G5", "G10"]) {
      expect(isCacheEligibleGate(gate)).toBe(true);
      const localPerm = evaluateCachePermission({
        gate,
        stage: "pre-pr",
        safetyLedger: healthyLedger(),
        cacheEnabled: true,
        corpusScope: gate === "G5" ? "full-corpus" : "target-scope",
        tier: "local",
      });
      expect(localPerm).toEqual({
        readAllowed: true,
        writeAllowed: true,
        uncachedFullRequired: false,
        reasons: [],
      });

      const remotePerm = evaluateCachePermission({
        gate,
        stage: "ci",
        safetyLedger: healthyLedger(),
        cacheEnabled: true,
        corpusScope: gate === "G5" ? "full-corpus" : "target-scope",
        tier: "remote",
      });
      expect(remotePerm).toEqual({
        readAllowed: true,
        writeAllowed: false,
        uncachedFullRequired: false,
        reasons: [],
      });
    }
  });

  test("refuses cache reuse for G6 and all admission, policy, integrity, replay, and security gates on every tier", () => {
    for (const gate of [
      "G1",
      "G4",
      "G6",
      "G7",
      "G8",
      "G9",
      "G11",
      "G12",
      "G13",
      "G2-critical",
      "critical-acceptance",
      "G99",
    ]) {
      expect(isCacheEligibleGate(gate)).toBe(false);
      for (const tier of ["local", "actions", "remote"] as const) {
        const perm = evaluateCachePermission({
          gate,
          stage: "ci",
          safetyLedger: healthyLedger(),
          cacheEnabled: true,
          tier,
        });
        expect(perm.readAllowed, `${gate}/${tier}`).toBe(false);
        expect(perm.writeAllowed, `${gate}/${tier}`).toBe(false);
        expect(perm.uncachedFullRequired, `${gate}/${tier}`).toBe(false);
        if (gate === "G6") {
          expect(perm.reasons[0]).toContain("G6 mutation never");
        } else {
          expect(perm.reasons).toEqual([`${gate} is not cache-eligible and must execute fresh`]);
        }
      }
    }
  });

  test("rejects G5 cache reuse when corpusScope is not full-corpus", () => {
    for (const corpusScope of ["selected-files", "target-scope"] as const) {
      const perm = evaluateCachePermission({
        gate: "G5",
        stage: "pre-pr",
        safetyLedger: healthyLedger(),
        cacheEnabled: true,
        corpusScope,
      });
      expect(perm.readAllowed).toBe(false);
      expect(perm.writeAllowed).toBe(false);
      expect(perm.uncachedFullRequired).toBe(false);
    }
  });

  test("matches gate quarantines across exact names, wildcards, G2 prefix, and G2-coverage", () => {
    expect(isGateQuarantined("G3", ["*"])).toBe(true);
    expect(isGateQuarantined("G3", ["all"])).toBe(true);
    expect(isGateQuarantined("G3", ["G3"])).toBe(true);
    expect(isGateQuarantined("G2-test", ["G2"])).toBe(true);
    expect(isGateQuarantined("G2-typecheck", ["G2"])).toBe(true);
    expect(isGateQuarantined("G3", ["G2"])).toBe(false);
    expect(isGateQuarantined("G2-test", ["G10"])).toBe(false);
    expect(isGateQuarantined("G2-test", ["G2-coverage"])).toBe(true);
    expect(isGateQuarantined("G2-typecheck", ["G2-coverage"])).toBe(false);
  });
});

describe("evaluateCachePermission stage, tier, ledger, lockout, and approval gates", () => {
  test("blocks admission with policyRefusal when runtimeProfileApproved is false", () => {
    const unapproved = evaluateCachePermission({
      gate: "G2-test",
      stage: "ci",
      safetyLedger: healthyLedger(),
      cacheEnabled: true,
      runtimeProfileApproved: false,
    });
    expect(unapproved).toMatchObject({
      readAllowed: false,
      writeAllowed: false,
      uncachedFullRequired: true,
      policyRefusal: "missing required runtime/profile approval (§5.10)",
    });
  });

  test("disables cache reads and writes on nightly and disables local tier outside pre-pr", () => {
    const nightly = evaluateCachePermission({
      gate: "G2-test",
      stage: "nightly",
      safetyLedger: healthyLedger(),
      cacheEnabled: true,
    });
    expect(nightly).toMatchObject({ readAllowed: false, writeAllowed: false, uncachedFullRequired: true });

    const localCi = evaluateCachePermission({
      gate: "G3",
      stage: "ci",
      tier: "local",
      safetyLedger: healthyLedger(),
      cacheEnabled: true,
    });
    expect(localCi).toEqual({
      readAllowed: false,
      writeAllowed: false,
      uncachedFullRequired: false,
      reasons: ["local cache tier is disabled outside pre-pr"],
    });

    const actionsCi = evaluateCachePermission({
      gate: "G3",
      stage: "ci",
      tier: "actions",
      safetyLedger: healthyLedger(),
      cacheEnabled: true,
    });
    expect(actionsCi).toMatchObject({ readAllowed: true, writeAllowed: true, uncachedFullRequired: false });
  });

  test("forces uncached full execution when safety ledger is unhealthy, gate is quarantined, or lockout is active", () => {
    for (const state of ["missing", "untrustworthy", "quarantined", "off"] as const) {
      const res = evaluateCachePermission({
        gate: "G3",
        stage: "pre-pr",
        safetyLedger: {
          state,
          selectionMissRate: null,
          cacheQuarantines: [],
          reason: state === "off" ? "expired" : undefined,
        },
        cacheEnabled: true,
      });
      expect(res.readAllowed).toBe(false);
      expect(res.writeAllowed).toBe(false);
      expect(res.uncachedFullRequired).toBe(true);
      if (state === "off") expect(res.reasons).toEqual(["expired"]);
      else expect(res.reasons[0]).toContain(`safety ledger state ${state}`);
    }

    const quarantined = evaluateCachePermission({
      gate: "G2-test",
      stage: "ci",
      safetyLedger: healthyLedger({ cacheQuarantines: ["G2-coverage"] }),
      cacheEnabled: true,
    });
    expect(quarantined).toMatchObject({ readAllowed: false, writeAllowed: false, uncachedFullRequired: true });

    const locked = evaluateCachePermission({
      gate: "G2-test",
      stage: "ci",
      safetyLedger: healthyLedger(),
      cacheEnabled: true,
      lockouts: [
        {
          version: 1,
          gate: "G2",
          inputModelHash: sha("1"),
          key: sha("2"),
          detectedAt: "2026-12-08T00:00:00.000Z",
          reason: "confirmed stale",
          status: "locked",
        },
      ],
    });
    expect(locked).toMatchObject({ readAllowed: false, writeAllowed: false, uncachedFullRequired: true });

    const disabled = evaluateCachePermission({
      gate: "G10",
      stage: "pre-pr",
      safetyLedger: healthyLedger(),
      cacheEnabled: false,
    });
    expect(disabled).toEqual({
      readAllowed: false,
      writeAllowed: false,
      uncachedFullRequired: false,
      reasons: ["gate cache is disabled in configuration"],
    });
  });
});

describe("Stale-pass lockout store and clearance proof validation", () => {
  const validLockedRecord = {
    version: 1,
    gate: "G2-test",
    inputModelHash: sha("1"),
    key: sha("2"),
    detectedAt: "2026-12-08T01:00:00.000Z",
    reason: "stale",
    status: "locked",
  };

  const validClearedRecord = {
    ...validLockedRecord,
    status: "cleared",
    clearedAt: "2026-12-08T01:00:00.000Z",
    clearedBy: {
      commitSha: "a".repeat(40),
      reviewRef: "PR#1",
      newInputModelHash: sha("3"),
      invalidationFixtures: ["test/ok.test.ts"],
      receiptSha: "b".repeat(40),
      evaluatedSha: "c".repeat(40),
    },
  };

  test("readLockouts returns empty records when the lockout file is absent", () => {
    const dir = makeTempDir("superman-elig-absent-");
    expect(readLockouts(join(dir, "lockouts.json"))).toEqual({ ok: true, records: [] });
  });

  test("readLockouts fails closed when the lockout path is unreadable due to ENOTDIR", () => {
    const dir = makeTempDir("superman-elig-enotdir-");
    const blockingFile = join(dir, "not-a-dir");
    writeFileSync(blockingFile, "file");
    expect(readLockouts(join(blockingFile, "lockouts.json"))).toEqual({
      ok: false,
      reason: "stale-pass lockout store is unreadable",
    });
  });

  test("readLockouts fails closed on malformed JSON", () => {
    const dir = makeTempDir("superman-elig-json-");
    const lockoutFile = join(dir, "lockouts.json");
    writeFileSync(lockoutFile, "{broken");
    expect(readLockouts(lockoutFile)).toEqual({ ok: false, reason: "malformed stale-pass lockout store" });
  });

  test.each([
    ["null root", "null"],
    ["unsupported schema version", JSON.stringify({ version: 2, lockouts: [] })],
    ["non-array lockouts field", JSON.stringify({ version: 1, lockouts: "no" })],
  ] as const)("readLockouts rejects %s", (_label, raw) => {
    const dir = makeTempDir("superman-elig-schema-");
    const lockoutFile = join(dir, "lockouts.json");
    writeFileSync(lockoutFile, raw);
    expect(readLockouts(lockoutFile)).toEqual({ ok: false, reason: "invalid stale-pass lockout store schema" });
  });

  test("readLockouts refuses symlinked lockout stores", () => {
    const dir = makeTempDir("superman-elig-sym-");
    const realFile = join(dir, "real-lockouts.json");
    writeFileSync(realFile, JSON.stringify({ version: 1, lockouts: [] }));
    const symPath = join(dir, "sym-lockouts.json");
    symlinkSync(realFile, symPath);
    expect(readLockouts(symPath)).toEqual({
      ok: false,
      reason: "stale-pass lockout store must be a regular file (not symlink)",
    });
  });

  test("readLockouts enforces exact and default maximum file size limits", () => {
    const dir = makeTempDir("superman-elig-size-");
    const oversized = join(dir, "oversized.json");
    writeFileSync(oversized, "x".repeat(1024 * 1024 + 1));
    expect(readLockouts(oversized)).toEqual({
      ok: false,
      reason: "stale-pass lockout store exceeds maximum size limit",
    });

    const exactFile = join(dir, "exact.json");
    const exactJson = JSON.stringify({ version: 1, lockouts: [] });
    writeFileSync(exactFile, exactJson);
    expect(readLockouts(exactFile, Buffer.byteLength(exactJson))).toEqual({ ok: true, records: [] });
    expect(readLockouts(exactFile, Buffer.byteLength(exactJson) - 1)).toEqual({
      ok: false,
      reason: "stale-pass lockout store exceeds maximum size limit",
    });
  });

  test("readLockouts accepts a valid cleared lockout record with provenance", () => {
    const dir = makeTempDir("superman-elig-valid-cleared-");
    const lf = join(dir, "lockouts.json");
    writeFileSync(lf, JSON.stringify({ version: 1, lockouts: [validClearedRecord] }));
    expect(readLockouts(lf).ok).toBe(true);
  });

  test.each([
    ["null record", null],
    ["unsupported record version", { version: 2 }],
    ["empty gate", { ...validLockedRecord, gate: "" }],
    ["empty inputModelHash", { ...validLockedRecord, inputModelHash: "" }],
    ["empty key", { ...validLockedRecord, key: "" }],
    ["empty detectedAt", { ...validLockedRecord, detectedAt: "" }],
    ["invalid detectedAt", { ...validLockedRecord, detectedAt: "not-a-date" }],
    ["empty reason", { ...validLockedRecord, reason: "" }],
    ["unknown status", { ...validLockedRecord, status: "bogus" }],
    ["cleared status without clearedBy", { ...validLockedRecord, status: "cleared" }],
    ["empty clearedAt", { ...validClearedRecord, clearedAt: "" }],
    ["invalid clearedAt", { ...validClearedRecord, clearedAt: "not-a-date" }],
    ["clearedAt before detectedAt", { ...validClearedRecord, clearedAt: "2026-12-08T00:59:59.999Z" }],
    ["null clearedBy", { ...validClearedRecord, clearedBy: null }],
    ["invalid commitSha", { ...validClearedRecord, clearedBy: { ...validClearedRecord.clearedBy, commitSha: "bad" } }],
    ["blank reviewRef", { ...validClearedRecord, clearedBy: { ...validClearedRecord.clearedBy, reviewRef: " " } }],
    [
      "empty newInputModelHash",
      { ...validClearedRecord, clearedBy: { ...validClearedRecord.clearedBy, newInputModelHash: "" } },
    ],
    [
      "unchanged newInputModelHash",
      { ...validClearedRecord, clearedBy: { ...validClearedRecord.clearedBy, newInputModelHash: sha("1") } },
    ],
    [
      "non-array invalidationFixtures",
      { ...validClearedRecord, clearedBy: { ...validClearedRecord.clearedBy, invalidationFixtures: "not-arr" } },
    ],
    [
      "empty invalidationFixtures",
      { ...validClearedRecord, clearedBy: { ...validClearedRecord.clearedBy, invalidationFixtures: [] } },
    ],
    [
      "blank item in invalidationFixtures",
      {
        ...validClearedRecord,
        clearedBy: { ...validClearedRecord.clearedBy, invalidationFixtures: ["test/ok.test.ts", ""] },
      },
    ],
    [
      "invalid receiptSha",
      { ...validClearedRecord, clearedBy: { ...validClearedRecord.clearedBy, receiptSha: "bad" } },
    ],
    [
      "invalid evaluatedSha",
      { ...validClearedRecord, clearedBy: { ...validClearedRecord.clearedBy, evaluatedSha: "bad" } },
    ],
  ] as const)("readLockouts rejects lockout record with %s", (_label, badRecord) => {
    const dir = makeTempDir("superman-elig-badrec-");
    const lf = join(dir, "lockouts.json");
    writeFileSync(lf, JSON.stringify({ version: 1, lockouts: [badRecord] }));
    expect(readLockouts(lf)).toEqual({
      ok: false,
      reason: "invalid record in stale-pass lockout store",
    });
  });

  test("recordConfirmedStalePass rejects invalid detectedAt timestamp", () => {
    const dir = makeTempDir("superman-elig-badts-");
    expect(() =>
      recordConfirmedStalePass(join(dir, "lockouts.json"), {
        gate: "G2-test",
        inputModelHash: sha("1"),
        key: sha("2"),
        detectedAt: "not-a-date",
        reason: "bad ts",
      }),
    ).toThrow("invalid stale-pass detectedAt");
  });

  test("findActiveLockout matches exact, G2-prefix, G2-coverage, wildcard, and global reasons", () => {
    const dir = makeTempDir("superman-elig-find-");
    const locked = recordConfirmedStalePass(join(dir, "lockouts.json"), {
      gate: "G2",
      inputModelHash: sha("1"),
      key: sha("2"),
      detectedAt: "2026-12-08T10:05:00.000Z",
      reason: "masked failure",
    });
    expect(findActiveLockout("G2-test", [locked])?.record).toEqual(locked);
    expect(findActiveLockout("G2-typecheck", [locked])?.record).toEqual(locked);
    expect(findActiveLockout("G3", [locked])).toBeUndefined();
    expect(findActiveLockout("G3", [{ ...locked, gate: "*" }])?.record?.gate).toBe("*");
    expect(findActiveLockout("G2-test", [{ ...locked, gate: "G2-coverage" }])?.record?.gate).toBe("G2-coverage");
    expect(findActiveLockout("G2-typecheck", [{ ...locked, gate: "G2-coverage" }])).toBeUndefined();
    expect(findActiveLockout("G2-test", [{ ...locked, gate: "G3" }])).toBeUndefined();
    expect(findActiveLockout("G3", [], "corrupt store")).toEqual({ reason: "corrupt store" });
  });

  test("local cache entry eviction preserves the stale-pass lockout store", () => {
    const cacheDir = makeTempDir("superman-elig-evict-");
    const lockoutsPath = join(cacheDir, "lockouts.json");
    recordConfirmedStalePass(lockoutsPath, {
      gate: "G2",
      inputModelHash: sha("1"),
      key: sha("2"),
      detectedAt: "2026-12-08T10:05:00.000Z",
      reason: "masked failure",
    });
    const keyRes = computeGateCacheKey(makeKeyInput());
    expect(keyRes.ok).toBe(true);
    if (!keyRes.ok) return;
    writeLocalCacheEntry(cacheDir, makeCacheEntry(keyRes.key));
    evictLocalCacheEntries(cacheDir);
    expect(existsSync(lockoutsPath)).toBe(true);
    expect(existsSync(localEntryPath(cacheDir, "G2-test", keyRes.key))).toBe(false);
  });

  test("recordConfirmedStalePass refuses to overwrite a corrupt lockout store", () => {
    const dir = makeTempDir("superman-elig-corrupt-");
    const badPath = join(dir, "corrupt-lockouts.json");
    writeFileSync(badPath, "{broken");
    expect(() =>
      recordConfirmedStalePass(badPath, {
        gate: "G3",
        inputModelHash: sha("1"),
        key: sha("2"),
        detectedAt: "2026-12-08T10:05:00.000Z",
        reason: "r",
      }),
    ).toThrow("cannot update corrupt lockout store");
  });

  test("rejects non-strict UTC timestamps in lockout records and stale-pass recordings", () => {
    const dir = makeTempDir("superman-elig-utc-");
    const lf = join(dir, "lockouts.json");
    expect(() =>
      recordConfirmedStalePass(lf, {
        gate: "G3",
        inputModelHash: sha("1"),
        key: sha("2"),
        detectedAt: "Dec 8 2026",
        reason: "loose date",
      }),
    ).toThrow("invalid stale-pass detectedAt timestamp");

    writeFileSync(
      lf,
      JSON.stringify({
        version: 1,
        lockouts: [
          {
            version: 1,
            gate: "G3",
            inputModelHash: sha("1"),
            key: sha("2"),
            detectedAt: "Dec 8 2026",
            reason: "loose date",
            status: "locked",
          },
        ],
      }),
    );
    expect(readLockouts(lf)).toEqual({ ok: false, reason: "invalid record in stale-pass lockout store" });

    writeFileSync(
      lf,
      JSON.stringify({
        version: 1,
        lockouts: [
          {
            version: 1,
            gate: "G3",
            inputModelHash: sha("1"),
            key: sha("2"),
            detectedAt: "2026-12-08T00:00:00.000Z",
            reason: "loose cleared",
            status: "cleared",
            clearedAt: "Dec 8 2026 01:00:00 GMT",
            clearedBy: {
              commitSha: "a".repeat(40),
              reviewRef: "PR#1",
              newInputModelHash: sha("9"),
              invalidationFixtures: ["test/ok.test.ts"],
              receiptSha: "c".repeat(64),
              evaluatedSha: "b".repeat(40),
            },
          },
        ],
      }),
    );
    expect(readLockouts(lf)).toEqual({ ok: false, reason: "invalid record in stale-pass lockout store" });
  });
});

describe("Stale-pass lockout clearance proof validation", () => {
  const makeClearFixture = () => {
    const dir = makeTempDir("superman-elig-clear-");
    const lf = join(dir, "lockouts.json");
    recordConfirmedStalePass(lf, {
      gate: "G2-test",
      inputModelHash: sha("1"),
      key: sha("2"),
      detectedAt: "2026-12-08T00:00:00.000Z",
      reason: "stale G2-test",
    });
    recordConfirmedStalePass(lf, {
      gate: "G3",
      inputModelHash: sha("3"),
      key: sha("4"),
      detectedAt: "2026-12-08T00:10:00.000Z",
      reason: "stale G3",
    });
    const baseClear = {
      gate: "G2-test",
      inputModelHash: sha("1"),
      reviewedFix: { commitSha: "a".repeat(40), reviewRef: "PR#1", newInputModelHash: sha("9") },
      invalidationFixtures: ["test/ok.test.ts"],
      freshUncachedFullEvidence: {
        uncachedFull: true,
        verdict: "pass" as const,
        receiptSha: "c".repeat(64),
        evaluatedSha: "b".repeat(40),
        executedAt: "2026-12-08T00:30:00.000Z",
      },
      now: new Date("2026-12-08T01:00:00.000Z"),
    };
    return { dir, lf, baseClear };
  };

  test.each([
    {
      label: "unmatched gate",
      mutate: (b: ReturnType<typeof makeClearFixture>["baseClear"]) => ({ ...b, gate: "G10" }),
      expected: `no active stale-pass lockout for G10/${sha("1")}`,
    },
    {
      label: "unmatched inputModelHash",
      mutate: (b: ReturnType<typeof makeClearFixture>["baseClear"]) => ({ ...b, inputModelHash: sha("8") }),
      expected: `no active stale-pass lockout for G2-test/${sha("8")}`,
    },
    {
      label: "invalid clearance timestamp now",
      mutate: (b: ReturnType<typeof makeClearFixture>["baseClear"]) => ({ ...b, now: new Date(Number.NaN) }),
      expected: "invalid clearance timestamp",
    },
    {
      label: "blank invalidation fixture entry",
      mutate: (b: ReturnType<typeof makeClearFixture>["baseClear"]) => ({
        ...b,
        invalidationFixtures: ["test/ok.test.ts", " "],
      }),
      expected: "at least one relevant invalidation fixture is required",
    },
    {
      label: "executedAt equal to detectedAt",
      mutate: (b: ReturnType<typeof makeClearFixture>["baseClear"]) => ({
        ...b,
        freshUncachedFullEvidence: { ...b.freshUncachedFullEvidence, executedAt: "2026-12-08T00:00:00.000Z" },
      }),
      expected: "executedAt must be after detection",
    },
    {
      label: "executedAt beyond future skew boundary",
      mutate: (b: ReturnType<typeof makeClearFixture>["baseClear"]) => ({
        ...b,
        freshUncachedFullEvidence: { ...b.freshUncachedFullEvidence, executedAt: "2026-12-08T01:01:00.001Z" },
      }),
      expected: "executedAt must be after detection",
    },
    {
      label: "non-strict UTC executedAt string",
      mutate: (b: ReturnType<typeof makeClearFixture>["baseClear"]) => ({
        ...b,
        freshUncachedFullEvidence: { ...b.freshUncachedFullEvidence, executedAt: "Dec 8 2026 00:30:00 GMT" },
      }),
      expected: "executedAt must be after detection",
    },
    {
      label: "resetAt preceding detection",
      mutate: (b: ReturnType<typeof makeClearFixture>["baseClear"]) => ({ ...b, resetAt: "2026-12-07T23:59:59.999Z" }),
      expected: "resetAt cannot precede detection or be future-dated",
    },
    {
      label: "resetAt beyond future skew boundary",
      mutate: (b: ReturnType<typeof makeClearFixture>["baseClear"]) => ({ ...b, resetAt: "2026-12-08T01:01:00.001Z" }),
      expected: "resetAt cannot precede detection or be future-dated",
    },
    {
      label: "non-strict UTC resetAt string",
      mutate: (b: ReturnType<typeof makeClearFixture>["baseClear"]) => ({ ...b, resetAt: "Dec 8 2026 00:30:00 GMT" }),
      expected: "resetAt cannot precede detection or be future-dated",
    },
  ])("clearStalePassLockout rejects $label", ({ mutate, expected }) => {
    const { lf, baseClear } = makeClearFixture();
    const res = clearStalePassLockout(lf, mutate(baseClear));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reasons.join("; ")).toContain(expected);
  });

  test("clearStalePassLockout aggregates all ten proof field violations together", () => {
    const { lf } = makeClearFixture();
    const allBad = clearStalePassLockout(lf, {
      gate: "G2-test",
      inputModelHash: sha("1"),
      reviewedFix: { commitSha: "", reviewRef: "", newInputModelHash: sha("1") },
      invalidationFixtures: [],
      freshUncachedFullEvidence: {
        uncachedFull: false,
        verdict: "fail",
        receiptSha: "",
        evaluatedSha: "",
        executedAt: "not-a-date",
      },
      resetAt: "not-a-timestamp",
      now: new Date("2026-12-08T01:00:00.000Z"),
    });
    expect(allBad.ok).toBe(false);
    if (!allBad.ok) expect(allBad.reasons).toHaveLength(10);
  });

  test("clearStalePassLockout clears only the matching target at valid timestamp boundaries and blocks re-clearing", () => {
    const { lf, baseClear } = makeClearFixture();
    const clearedAtSkewBoundary = clearStalePassLockout(lf, {
      ...baseClear,
      freshUncachedFullEvidence: { ...baseClear.freshUncachedFullEvidence, executedAt: "2026-12-08T01:01:00.000Z" },
      resetAt: "2026-12-08T00:00:00.000Z",
    });
    expect(clearedAtSkewBoundary.ok).toBe(true);
    expect(clearStalePassLockout(lf, baseClear).ok).toBe(false);

    const reloaded = readLockouts(lf);
    expect(reloaded.ok).toBe(true);
    if (reloaded.ok) {
      expect(reloaded.records.map((r: StalePassLockoutRecord) => `${r.gate}:${r.status}`)).toEqual([
        "G2-test:cleared",
        "G3:locked",
      ]);
      expect(findActiveLockout("G2-test", reloaded.records)).toBeUndefined();
      expect(findActiveLockout("G3", reloaded.records)?.record?.gate).toBe("G3");
    }

    expect(
      clearStalePassLockout(lf, {
        ...baseClear,
        gate: "G3",
        inputModelHash: sha("3"),
        resetAt: "2026-12-08T01:01:00.000Z",
      }).ok,
    ).toBe(true);

    recordConfirmedStalePass(lf, {
      gate: "G10",
      inputModelHash: sha("5"),
      key: sha("6"),
      detectedAt: "2026-12-08T00:00:00.000Z",
      reason: "stale biome",
    });
    expect(
      clearStalePassLockout(lf, {
        ...baseClear,
        gate: "G10",
        inputModelHash: sha("5"),
        resetAt: undefined,
      }).ok,
    ).toBe(true);
  });

  test("clearStalePassLockout fails closed on corrupt lockout stores and cleans up temp files on write failure", () => {
    const { dir, baseClear } = makeClearFixture();
    const corruptPath = join(dir, "corrupt.json");
    writeFileSync(corruptPath, "{broken");
    expect(clearStalePassLockout(corruptPath, baseClear)).toEqual({
      ok: false,
      reasons: ["malformed stale-pass lockout store"],
    });

    const cleanupDir = makeTempDir("superman-elig-cleanup-");
    const cleanupPath = join(cleanupDir, "lockouts.json");
    recordConfirmedStalePass(cleanupPath, {
      gate: "G3",
      inputModelHash: sha("1"),
      key: sha("2"),
      detectedAt: "2026-12-08T10:00:00.000Z",
      reason: "stale pass",
    });
    const sabotagingNow = new Date("2026-12-08T12:00:00.000Z");
    const origIso = sabotagingNow.toISOString.bind(sabotagingNow);
    sabotagingNow.toISOString = () => {
      rmSync(cleanupPath, { force: true });
      mkdirSync(cleanupPath, { recursive: true });
      return origIso();
    };
    const cleanupFail = clearStalePassLockout(cleanupPath, {
      gate: "G3",
      inputModelHash: sha("1"),
      reviewedFix: { commitSha: "a".repeat(40), reviewRef: "PR#90", newInputModelHash: sha("9") },
      invalidationFixtures: ["fixture-a"],
      freshUncachedFullEvidence: {
        receiptSha: "b".repeat(40),
        evaluatedSha: "c".repeat(40),
        uncachedFull: true,
        verdict: "pass",
        executedAt: "2026-12-08T11:00:00.000Z",
      },
      now: sabotagingNow,
    });
    expect(cleanupFail.ok).toBe(false);
    expect(readdirSync(cleanupDir).filter((n) => n.startsWith(".lockouts-"))).toEqual([]);
  });
});
