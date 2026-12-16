import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { computeAffectedPolicyHash, resolveSafetyLedger } from "../src/affected/safetyLedger.ts";
import type { SupermanConfig } from "../src/config.ts";
import { writeFixtureFile } from "./support/gateCacheFixtures.ts";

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

const FIXED_NOW = () => new Date("2026-12-08T12:00:00.000Z");

function validLedgerDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    repo: "acme/widgets",
    state: "on",
    updatedAt: "2026-12-08T10:00:00.000Z",
    selectionMissRate: 0,
    cacheQuarantines: [],
    ...overrides,
  };
}

function writeLedger(root: string, doc: unknown, rel = ".superman-ci/safety-ledger.json"): string {
  return writeFixtureFile(root, rel, typeof doc === "string" ? doc : JSON.stringify(doc));
}

describe("computeAffectedPolicyHash", () => {
  test("produces identical hashes for equivalent affected configs with reordered keys", () => {
    const a = { enabled: true, providers: "auto" } as unknown as SupermanConfig["affected"];
    const b = { providers: "auto", enabled: true } as unknown as SupermanConfig["affected"];
    expect(computeAffectedPolicyHash(a)).toBe(computeAffectedPolicyHash(b));
    expect(computeAffectedPolicyHash(a)).toMatch(/^sha256-[0-9a-f]{64}$/u);
  });

  test("hashes undefined affected config as canonical null distinct from an empty object", () => {
    const undefHash = computeAffectedPolicyHash(undefined);
    const emptyHash = computeAffectedPolicyHash({} as unknown as SupermanConfig["affected"]);
    expect(undefHash).toMatch(/^sha256-[0-9a-f]{64}$/u);
    expect(undefHash).not.toBe(emptyHash);
  });
});

describe("resolveSafetyLedger override and path confinement", () => {
  test("returns override with sorted cacheQuarantines without mutating caller array", () => {
    const inputQuarantines = ["G5", "G10", "G2"];
    const root = makeTempDir("superman-ledger-override-");
    const res = resolveSafetyLedger({
      root,
      repo: "acme/widgets",
      override: { state: "on", selectionMissRate: 0.1, cacheQuarantines: inputQuarantines, reason: "injected" },
    });
    expect(res).toEqual({
      state: "on",
      selectionMissRate: 0.1,
      cacheQuarantines: ["G10", "G2", "G5"],
      reason: "injected",
    });
    expect(inputQuarantines).toEqual(["G5", "G10", "G2"]);
  });

  test("reports missing state when default safety ledger file does not exist", () => {
    const root = makeTempDir("superman-ledger-missing-");
    const res = resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW });
    expect(res).toEqual({
      state: "missing",
      selectionMissRate: null,
      cacheQuarantines: [],
      reason: "safety ledger file missing: .superman-ci/safety-ledger.json",
    });
  });

  test("reports missing state with explicit display path when SUPERMAN_SAFETY_LEDGER is absent", () => {
    const root = makeTempDir("superman-ledger-explicit-missing-");
    const res = resolveSafetyLedger({
      root,
      repo: "acme/widgets",
      env: { SUPERMAN_SAFETY_LEDGER: "custom/ledger.json" },
      now: FIXED_NOW,
    });
    expect(res).toEqual({
      state: "missing",
      selectionMissRate: null,
      cacheQuarantines: [],
      reason: "safety ledger file missing: custom/ledger.json",
    });
  });

  test("ignores blank SUPERMAN_SAFETY_LEDGER and reads the default ledger path", () => {
    const root = makeTempDir("superman-ledger-blank-env-");
    writeLedger(root, validLedgerDoc());
    const res = resolveSafetyLedger({
      root,
      repo: "acme/widgets",
      env: { SUPERMAN_SAFETY_LEDGER: "   " },
      now: FIXED_NOW,
    });
    expect(res.state).toBe("on");
  });

  test("returns untrustworthy when safety ledger path cannot be stat'd", () => {
    const root = makeTempDir("superman-ledger-stat-err-");
    writeFixtureFile(root, "not-a-dir", "plain file");
    const res = resolveSafetyLedger({
      root,
      repo: "acme/widgets",
      env: { SUPERMAN_SAFETY_LEDGER: "not-a-dir/ledger.json" },
      now: FIXED_NOW,
    });
    expect(res.state).toBe("untrustworthy");
    expect(res.reason).toBe("cannot stat safety ledger path: not-a-dir/ledger.json");
  });

  test("returns untrustworthy when safety ledger path is a directory or symlink", () => {
    const root = makeTempDir("superman-ledger-nonfile-");
    mkdirSync(join(root, ".superman-ci", "safety-ledger.json"), { recursive: true });
    const dirRes = resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW });
    expect(dirRes.state).toBe("untrustworthy");
    expect(dirRes.reason).toBe("safety ledger path is not a regular file: .superman-ci/safety-ledger.json");

    rmSync(join(root, ".superman-ci", "safety-ledger.json"), { recursive: true });
    const target = writeFixtureFile(root, "other.json", JSON.stringify(validLedgerDoc()));
    symlinkSync(target, join(root, ".superman-ci", "safety-ledger.json"));
    const symRes = resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW });
    expect(symRes.state).toBe("untrustworthy");
    expect(symRes.reason).toBe("safety ledger path is not a regular file: .superman-ci/safety-ledger.json");
  });

  test("returns untrustworthy when default .superman-ci directory is a symlink escaping repo root", () => {
    const root = makeTempDir("superman-ledger-escape-root-");
    const outside = makeTempDir("superman-ledger-escape-out-");
    writeFixtureFile(outside, "safety-ledger.json", JSON.stringify(validLedgerDoc()));
    symlinkSync(outside, join(root, ".superman-ci"));
    const res = resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW });
    expect(res.state).toBe("untrustworthy");
    expect(res.reason).toBe("safety ledger escapes .superman-ci directory: .superman-ci/safety-ledger.json");
  });

  test("reads explicit SUPERMAN_SAFETY_LEDGER outside .superman-ci when path is a regular file", () => {
    const root = makeTempDir("superman-ledger-explicit-ok-");
    const outside = makeTempDir("superman-ledger-explicit-out-");
    const file = writeFixtureFile(outside, "trusted.json", JSON.stringify(validLedgerDoc({ reason: "external" })));
    const res = resolveSafetyLedger({
      root,
      repo: "acme/widgets",
      env: { SUPERMAN_SAFETY_LEDGER: file },
      now: FIXED_NOW,
    });
    expect(res).toEqual({ state: "on", selectionMissRate: 0, cacheQuarantines: [], reason: "external" });
  });

  test("returns untrustworthy when ledger file cannot be read", () => {
    const root = makeTempDir("superman-ledger-unreadable-");
    const file = writeLedger(root, validLedgerDoc());
    chmodSync(file, 0o000);
    try {
      const res = resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW });
      expect(res.state).toBe("untrustworthy");
      expect(res.reason).toContain("cannot read safety ledger file:");
    } finally {
      chmodSync(file, 0o600);
    }
  });
});

describe("resolveSafetyLedger schema, repo, state, and timestamp validation", () => {
  test("rejects malformed JSON and non-object top-level values", () => {
    const root = makeTempDir("superman-ledger-json-");
    writeLedger(root, "{broken");
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW })).toEqual({
      state: "untrustworthy",
      selectionMissRate: null,
      cacheQuarantines: [],
      reason: "malformed safety ledger JSON",
    });

    for (const raw of ["null", "[]", '"text"', "42"]) {
      writeLedger(root, raw);
      const res = resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW });
      expect(res.state).toBe("untrustworthy");
      expect(res.reason).toBe("safety ledger must be a JSON object");
    }
  });

  test("rejects unsupported version, repo mismatch, and unknown state values", () => {
    const root = makeTempDir("superman-ledger-topfields-");
    writeLedger(root, validLedgerDoc({ version: 2 }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).reason).toBe(
      "unsupported safety ledger version: 2",
    );

    writeLedger(root, validLedgerDoc({ repo: "other/repo" }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).reason).toBe(
      "safety ledger repo mismatch: expected acme/widgets, got other/repo",
    );

    writeLedger(root, validLedgerDoc({ repo: "  " }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).reason).toContain("repo mismatch");

    writeLedger(root, validLedgerDoc({ state: "paused" }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).reason).toBe(
      "invalid safety ledger state: paused",
    );

    writeLedger(root, validLedgerDoc({ state: "" }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).reason).toContain(
      "invalid safety ledger state",
    );

    for (const state of ["on", "off", "quarantined", "missing", "untrustworthy"] as const) {
      writeLedger(root, validLedgerDoc({ state }));
      expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).state).toBe(state);
    }
  });

  test("enforces maxAgeHours bounds and rejects expired or future-dated updatedAt timestamps", () => {
    const root = makeTempDir("superman-ledger-age-");
    writeLedger(root, validLedgerDoc());
    for (const badMax of [0, -1, 49, Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = resolveSafetyLedger({ root, repo: "acme/widgets", maxAgeHours: badMax, now: FIXED_NOW });
      expect(res.state, `maxAgeHours=${String(badMax)}`).toBe("untrustworthy");
      expect(res.reason).toContain("invalid safety ledger maxAgeHours");
    }

    writeLedger(root, validLedgerDoc({ updatedAt: "2026-12-06T12:00:00.000Z" }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).state).toBe("on");

    writeLedger(root, validLedgerDoc({ updatedAt: "2026-12-06T11:59:59.999Z" }));
    const expired = resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW });
    expect(expired.state).toBe("untrustworthy");
    expect(expired.reason).toBe("safety ledger expired (age 48h > 48h max)");

    writeLedger(root, validLedgerDoc({ updatedAt: "2026-12-08T12:01:00.000Z" }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).state).toBe("on");

    writeLedger(root, validLedgerDoc({ updatedAt: "2026-12-08T12:01:00.001Z" }));
    const future = resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW });
    expect(future.state).toBe("untrustworthy");
    expect(future.reason).toBe("safety ledger updatedAt is future-dated: 2026-12-08T12:01:00.001Z");
  });

  test("validates strict UTC calendar and time bounds on updatedAt and supports explicit offsets", () => {
    const root = makeTempDir("superman-ledger-utc-");
    writeLedger(root, validLedgerDoc({ updatedAt: "" }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).reason).toBe(
      "safety ledger missing updatedAt timestamp",
    );

    const invalidTimestamps = [
      "2026-12-08 10:00:00Z",
      "2026-12-08T10:00:00",
      "2026-12-08T24:00:00Z",
      "2026-12-08T10:60:00Z",
      "2026-12-08T10:00:60Z",
      "2026-02-29T10:00:00Z",
      "2026-04-31T10:00:00Z",
      "2026-13-01T10:00:00Z",
      "2026-00-01T10:00:00Z",
      "2026-01-00T10:00:00Z",
      "2026-12-08T10:00:00+24:00",
      "2026-12-08T10:00:00+00:60",
      "2026-12-08T10:00:00.1234567890Z",
      "x2026-12-08T10:00:00Z",
      "2026-12-08T10:00:00Zx",
      "2026-12-08T12:00:00.Z",
    ];
    for (const ts of invalidTimestamps) {
      writeLedger(root, validLedgerDoc({ updatedAt: ts }));
      const res = resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW });
      expect(res.state, `ts=${ts}`).toBe("untrustworthy");
      expect(res.reason, `ts=${ts}`).toContain("invalid updatedAt timestamp");
    }

    writeLedger(root, validLedgerDoc({ updatedAt: "2024-02-29T23:59:59+23:59" }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: () => new Date("2024-02-29T00:01:00Z") }).state).toBe(
      "on",
    );

    writeLedger(root, validLedgerDoc({ updatedAt: "2026-12-08T12:00:00.123456789+02:00" }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).state).toBe("on");

    writeLedger(root, validLedgerDoc({ updatedAt: "2026-12-07T23:59:59-01:59" }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).state).toBe("on");

    writeLedger(root, validLedgerDoc({ updatedAt: "2026-12-08T23:59:59+23:59" }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).state).toBe("on");

    writeLedger(root, validLedgerDoc({ updatedAt: new Date().toISOString() }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets" }).state).toBe("on");
  });
});

describe("resolveSafetyLedger policyHash, providers, reset timestamps, and metrics", () => {
  test("validates policyHash presence, type, and expected match", () => {
    const root = makeTempDir("superman-ledger-policy-");
    writeLedger(root, validLedgerDoc({ policyHash: "  " }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).reason).toBe(
      "safety ledger policyHash must be a non-empty string",
    );

    writeLedger(root, validLedgerDoc({ policyHash: "sha256-aaa" }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).state).toBe("on");
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", policyHash: "sha256-bbb", now: FIXED_NOW }).reason).toBe(
      "safety ledger policyHash mismatch: expected sha256-bbb, got sha256-aaa",
    );

    expect(resolveSafetyLedger({ root, repo: "acme/widgets", policyHash: "sha256-aaa", now: FIXED_NOW }).state).toBe(
      "on",
    );
  });

  test.each([
    [
      "empty entry in providerQuarantines",
      { providerQuarantines: [""] },
      undefined,
      "safety ledger providerQuarantines must be an array of non-empty strings",
    ],
    [
      "nested array in cacheQuarantines",
      { cacheQuarantines: [["nested"]] },
      undefined,
      "safety ledger cacheQuarantines must be an array of non-empty strings",
    ],
    [
      "empty string in providers array",
      { providers: ["ts", ""] },
      undefined,
      "safety ledger providers array must contain non-empty strings",
    ],
    ["string providers value", { providers: "ts" }, undefined, "safety ledger providers must be an array or object"],
    [
      "invalid status in providers map",
      { providers: { ts: "invalid" } },
      undefined,
      "safety ledger providers map has invalid status for ts: invalid",
    ],
    [
      "quarantined active provider",
      { providerQuarantines: ["ts"] },
      ["ts"],
      "safety ledger quarantines active provider: ts",
    ],
    [
      "unauthorized active provider outside array",
      { providers: ["ts", "glob"] },
      ["elixir"],
      "safety ledger providers do not authorize active provider: elixir",
    ],
    [
      "inactive provider in providers map",
      { providers: { ts: "on", glob: "off", elixir: "quarantined" } },
      ["glob"],
      "safety ledger provider glob is not active (status: off)",
    ],
    [
      "missing provider in providers map",
      { providers: { ts: "on", glob: "off", elixir: "quarantined" } },
      ["nx"],
      "safety ledger provider nx is not active (status: undefined)",
    ],
  ] as const)("rejects ledger with %s", (_label, patch, activeProviders, expectedReason) => {
    const root = makeTempDir("superman-ledger-providers-bad-");
    writeLedger(root, validLedgerDoc(patch));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", activeProviders, now: FIXED_NOW }).reason).toBe(
      expectedReason,
    );
  });

  test("accepts null selectionMissRate and authorized non-quarantined active providers", () => {
    const root = makeTempDir("superman-ledger-providers-ok-");
    writeLedger(root, validLedgerDoc({ selectionMissRate: null }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW })).toEqual({
      state: "on",
      selectionMissRate: null,
      cacheQuarantines: [],
    });

    writeLedger(root, validLedgerDoc({ providerQuarantines: ["ts"] }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", activeProviders: ["glob"], now: FIXED_NOW }).state).toBe(
      "on",
    );

    writeLedger(root, validLedgerDoc({ providers: ["ts", "glob"] }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", activeProviders: ["ts"], now: FIXED_NOW }).state).toBe(
      "on",
    );

    writeLedger(root, validLedgerDoc({ providers: { ts: "on", glob: "off", elixir: "quarantined" } }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", activeProviders: ["ts"], now: FIXED_NOW }).state).toBe(
      "on",
    );
  });

  test("validates missResetAt and cacheResetAt format, skew, and expected binding", () => {
    const root = makeTempDir("superman-ledger-resets-");
    for (const field of ["missResetAt", "cacheResetAt"] as const) {
      writeLedger(root, validLedgerDoc({ [field]: "not-a-timestamp" }));
      expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).reason).toBe(
        `safety ledger has invalid ${field} timestamp: not-a-timestamp`,
      );

      writeLedger(root, validLedgerDoc({ [field]: 123 }));
      expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).reason).toContain(
        `invalid ${field} timestamp`,
      );

      writeLedger(root, validLedgerDoc({ [field]: "2026-12-08T12:01:00.001Z" }));
      expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).reason).toBe(
        `safety ledger ${field} is future-dated: 2026-12-08T12:01:00.001Z`,
      );

      writeLedger(root, validLedgerDoc({ [field]: "2026-12-08T12:01:00.000Z" }));
      expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).state).toBe("on");

      writeLedger(root, validLedgerDoc());
      expect(
        resolveSafetyLedger({ root, repo: "acme/widgets", [field]: "2026-12-07T00:00:00.000Z", now: FIXED_NOW }).reason,
      ).toBe(`safety ledger ${field} mismatch: expected 2026-12-07T00:00:00.000Z, got null`);
      expect(resolveSafetyLedger({ root, repo: "acme/widgets", [field]: null, now: FIXED_NOW }).state).toBe("on");

      writeLedger(root, validLedgerDoc({ [field]: "2026-12-07T00:00:00.000Z" }));
      expect(
        resolveSafetyLedger({ root, repo: "acme/widgets", [field]: "2026-12-07T00:00:00.000Z", now: FIXED_NOW }).state,
      ).toBe("on");
      expect(resolveSafetyLedger({ root, repo: "acme/widgets", [field]: null, now: FIXED_NOW }).reason).toBe(
        `safety ledger ${field} mismatch: expected null, got 2026-12-07T00:00:00.000Z`,
      );
    }
  });

  test("deduplicates and sorts cacheQuarantines, validates selectionMissRate, and preserves optional reason", () => {
    const root = makeTempDir("superman-ledger-quarantines-");
    writeLedger(root, validLedgerDoc({ cacheQuarantines: ["G5", "G10", "G5", "G2"] }));
    const sortedRes = resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW });
    expect(sortedRes.cacheQuarantines).toEqual(["G10", "G2", "G5"]);
    expect("reason" in sortedRes).toBe(false);

    writeLedger(root, validLedgerDoc({ cacheQuarantines: undefined, selectionMissRate: undefined, reason: "  " }));
    const defaultsRes = resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW });
    expect(defaultsRes).toEqual({ state: "on", selectionMissRate: null, cacheQuarantines: [] });

    writeLedger(root, validLedgerDoc({ cacheQuarantines: ["G2", ""] }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).reason).toBe(
      "safety ledger cacheQuarantines must be an array of non-empty strings",
    );

    writeLedger(root, validLedgerDoc({ selectionMissRate: null }));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).selectionMissRate).toBeNull();

    for (const rate of [0, 0.25, 1]) {
      writeLedger(root, validLedgerDoc({ selectionMissRate: rate }));
      expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).selectionMissRate).toBe(rate);
    }

    for (const badRate of [-0.01, 1.01, "0"]) {
      writeLedger(root, validLedgerDoc({ selectionMissRate: badRate }));
      expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW }).reason).toBe(
        "safety ledger selectionMissRate must be null or in [0, 1]",
      );
    }
  });

  test("rejects safety ledger files exceeding the configured maximum byte size", () => {
    const root = makeTempDir("superman-ledger-size-");
    const path = writeLedger(root, validLedgerDoc());
    const exactSize = Buffer.byteLength(JSON.stringify(validLedgerDoc()));
    expect(resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW, maxBytes: exactSize }).state).toBe("on");
    const oversized = resolveSafetyLedger({ root, repo: "acme/widgets", now: FIXED_NOW, maxBytes: exactSize - 1 });
    expect(oversized.state).toBe("untrustworthy");
    expect(oversized.reason).toContain("exceeds maximum size limit");
    expect(path).toContain("safety-ledger.json");
  });
});
