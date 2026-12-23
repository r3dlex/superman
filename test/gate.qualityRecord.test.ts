import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { sha256Hex } from "../src/core/hash.ts";
import {
  compareQualityRecordTransition,
  computeSourceDigest,
  evaluateBroadFloor,
  evaluateSameScopeMutation,
  type FileByteReader,
  lookupQualityProfile,
  type MutationCounts,
  type QualityProfileKind,
  type QualityProfileRecord,
  type ReviewedDisposition,
  readQualityRecord,
  validateProfileReadBack,
} from "../src/gates/qualityRecord.ts";

const HASH_A = "0123456789abcdef".repeat(4);
const HASH_B = "b".repeat(64);
const RECEIPT_DIGEST = "c".repeat(64);
const SHA_40 = "d".repeat(40);
const SHA_64 = "e".repeat(64);

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeReader(entries: Record<string, string>): FileByteReader {
  return (relPath: string) => (Object.hasOwn(entries, relPath) ? Buffer.from(entries[relPath], "utf8") : undefined);
}

function makeCounts(overrides: Partial<MutationCounts> = {}): MutationCounts {
  const base: MutationCounts = {
    Killed: 8,
    Survived: 2,
    NoCoverage: 0,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    totalMutants: 10,
    ...overrides,
  };
  if (overrides.totalMutants === undefined) {
    base.totalMutants = base.Killed + base.Survived + base.NoCoverage + base.Timeout;
  }
  return base;
}

function makeDisposition(overrides: Partial<ReviewedDisposition> = {}): ReviewedDisposition {
  return {
    identity: "mut-1",
    file: "src/a.ts",
    kind: "equivalent",
    status: "Survived",
    approved: "2026-12-05",
    behaviour: "equivalent branch",
    domain: "internal helper",
    argument: "dead guard produces identical return value",
    evidence: "gate1-preparation.md#61",
    assumptions: [{ path: "src/a.ts", sha256: sha("export const x = 1;\n") }],
    ...overrides,
  };
}

function makeProfile(
  profile: QualityProfileKind,
  fileMap: Record<string, string>,
  overrides: Partial<QualityProfileRecord> = {},
): QualityProfileRecord {
  const files = Object.fromEntries(Object.entries(fileMap).map(([path, text]) => [path, sha(text)]));
  const counts = overrides.counts ?? makeCounts();
  const score =
    overrides.mutationScore ??
    (counts.totalMutants > 0 ? Number(((counts.Killed / counts.totalMutants) * 100).toFixed(2)) : 0);
  const defaultLane = profile === "broad" ? "broad" : profile === "product" ? "corpus" : "bounded";
  const defaultScope = profile === "broad" ? "whole-operational" : profile === "product" ? "src/**/*.ts" : "critical-8";
  return {
    profile,
    engine: "stryker",
    scope: defaultScope,
    lane: defaultLane,
    qualityInputsHash: HASH_A,
    sourceDigest: computeSourceDigest(files),
    files,
    mutationScore: score,
    counts,
    receiptRef: {
      receiptDigest: RECEIPT_DIGEST,
      verdict: "pass",
      inputIntegrityStatus: "pass",
      gateStatus: "pass",
      reportPresent: true,
    },
    dispositions: [],
    ...overrides,
  };
}

const FILES_A = { "src/a.ts": "export const x = 1;\n" };
const FILES_AB = { "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 2;\n" };

describe("readQualityRecord: versioned and legacy round-trip", () => {
  test("round-trips versioned profiles and canonical source digests", () => {
    expect(sha256Hex("abc")).toBe(sha("abc"));
    expect(computeSourceDigest({ "src/b.ts": HASH_B, "src/a.ts": HASH_A })).toBe(
      computeSourceDigest({ "src/a.ts": HASH_A, "src/b.ts": HASH_B }),
    );
    const bounded = makeProfile("bounded", FILES_A, { evaluatedSha: SHA_40, decision: "gate1#10" });
    const product = makeProfile("product", FILES_A, {
      jscpdPct: 1.5,
      evaluatedSha: SHA_64,
      dispositions: [
        makeDisposition(),
        makeDisposition({ identity: "mut-2", kind: "equivalent", status: "NoCoverage" }),
        makeDisposition({ identity: "mut-3", kind: "temporal", status: "Timeout", assumptions: [] }),
      ],
    });
    const broad = makeProfile("broad", FILES_A);
    const parsed = readQualityRecord(
      JSON.stringify({ version: 1, decision: "gate1-preparation.md#49", profiles: { bounded, product, broad } }),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.format === "versioned") {
      expect(lookupQualityProfile(parsed.record, "bounded")).toEqual({ status: "present", profile: bounded });
      expect(lookupQualityProfile(parsed.record, "product")).toEqual({ status: "present", profile: product });
      expect(lookupQualityProfile(parsed.record, "broad")).toEqual({ status: "present", profile: broad });
    }
  });

  test("round-trips legacy scalar records and returns uninitialized for absent or legacy profiles", () => {
    const legacy = { jscpdPct: 0, mutationScore: 100, qualityInputsHash: HASH_A, decision: "gate1#64" };
    expect(readQualityRecord(JSON.stringify(legacy))).toEqual({ ok: true, format: "legacy", record: legacy });
    const minimal = { jscpdPct: 2.5, mutationScore: 84.2, qualityInputsHash: HASH_B };
    expect(readQualityRecord(JSON.stringify(minimal))).toEqual({ ok: true, format: "legacy", record: minimal });
    expect(lookupQualityProfile(undefined, "product")).toEqual({ status: "uninitialized" });
    const onlyBounded = readQualityRecord(
      JSON.stringify({ version: 1, profiles: { bounded: makeProfile("bounded", FILES_A) } }),
    );
    expect(onlyBounded.ok && lookupQualityProfile(onlyBounded.record, "product")).toEqual({ status: "uninitialized" });
    expect(onlyBounded.ok && lookupQualityProfile(onlyBounded.record, "broad")).toEqual({ status: "uninitialized" });
    expect(lookupQualityProfile(legacy, "bounded")).toEqual({ status: "uninitialized" });
  });
});

describe("readQualityRecord: rejects malformed top-level and legacy schemas", () => {
  test("rejects malformed JSON, non-objects, unsupported versions, and extra top-level fields", () => {
    expect(readQualityRecord("{bad")).toEqual({ ok: false, errors: ["quality record is not valid JSON"] });
    for (const bad of ["[]", "null", "42", '"text"']) {
      expect(readQualityRecord(bad).ok, bad).toBe(false);
    }
    const missingVer = readQualityRecord(JSON.stringify({ profiles: {} }));
    expect(missingVer.ok).toBe(false);
    if (!missingVer.ok) expect(missingVer.errors.join("\n")).toContain("unsupported schema version");
    const missingProfiles = readQualityRecord(JSON.stringify({ version: 1 }));
    expect(missingProfiles.ok).toBe(false);
    if (!missingProfiles.ok) expect(missingProfiles.errors.join("\n")).toContain("profiles must be an object");
    const nullProfiles = readQualityRecord(JSON.stringify({ version: 1, profiles: null }));
    expect(nullProfiles.ok).toBe(false);
    if (!nullProfiles.ok) expect(nullProfiles.errors.join("\n")).toContain("profiles must be an object");
    const cases: unknown[] = [
      { version: 2, profiles: {} },
      { version: 0, profiles: {} },
      { version: "1", profiles: {} },
      { version: 1, profiles: {}, extra: true },
      { version: 1, profiles: {}, decision: "bad-decision" },
      { version: 1, profiles: {}, decision: " gate1#1" },
      { version: 1, profiles: {}, decision: "gate1#1x" },
      { version: 1, profiles: {}, decision: ["gate1#1"] },
    ];
    for (const doc of cases) expect(readQualityRecord(JSON.stringify(doc)).ok, JSON.stringify(doc)).toBe(false);
  });

  test("rejects invalid legacy scalar bounds, hashes, decisions, and unknown fields", () => {
    const cases: unknown[] = [
      { jscpdPct: -0.1, mutationScore: 80, qualityInputsHash: HASH_A },
      { jscpdPct: 100.1, mutationScore: 80, qualityInputsHash: HASH_A },
      { jscpdPct: "0", mutationScore: 80, qualityInputsHash: HASH_A },
      { jscpdPct: 0, mutationScore: -1, qualityInputsHash: HASH_A },
      { jscpdPct: 0, mutationScore: 101, qualityInputsHash: HASH_A },
      { jscpdPct: 0, mutationScore: 80, qualityInputsHash: "not-hex" },
      { jscpdPct: 0, mutationScore: 80, qualityInputsHash: `!${HASH_A}` },
      { jscpdPct: 0, mutationScore: 80, qualityInputsHash: `${HASH_A}!` },
      { jscpdPct: 0, mutationScore: 80, qualityInputsHash: [HASH_A] },
      { jscpdPct: 0, mutationScore: 80, qualityInputsHash: HASH_A, decision: "no-hash" },
      { jscpdPct: 0, mutationScore: 80, qualityInputsHash: HASH_A, extra: 1 },
      { jscpdPct: 0, qualityInputsHash: HASH_A },
    ];
    for (const doc of cases) expect(readQualityRecord(JSON.stringify(doc)).ok, JSON.stringify(doc)).toBe(false);
  });
});

describe("readQualityRecord: rejects invalid profile, counts, receiptRef, and disposition schemas", () => {
  test("rejects invalid profile names, mismatches, extra keys, and bad core fields", () => {
    const v = makeProfile("product", FILES_A);
    const badProfileName = readQualityRecord(
      JSON.stringify({ version: 1, profiles: { corpus: { ...v, profile: "corpus" } } }),
    );
    expect(badProfileName.ok).toBe(false);
    if (!badProfileName.ok) expect(badProfileName.errors.join("\n")).toContain('invalid profile name "corpus"');
    const cases: unknown[] = [
      { version: 1, profiles: { corpus: v } },
      { version: 1, profiles: { product: null } },
      { version: 1, profiles: { bounded: v } },
      { version: 1, profiles: { product: { ...v, unknownField: 1 } } },
      { version: 1, profiles: { product: { ...v, engine: "  " } } },
      { version: 1, profiles: { product: { ...v, scope: "" } } },
      { version: 1, profiles: { product: { ...v, lane: "" } } },
      { version: 1, profiles: { product: { ...v, qualityInputsHash: "abc" } } },
      { version: 1, profiles: { product: { ...v, sourceDigest: "A".repeat(64) } } },
      { version: 1, profiles: { product: { ...v, mutationScore: 120 } } },
      { version: 1, profiles: { product: { ...v, jscpdPct: -1 } } },
      { version: 1, profiles: { product: { ...v, decision: "invalid" } } },
      { version: 1, profiles: { product: { ...v, evaluatedSha: "short" } } },
      { version: 1, profiles: { product: { ...v, evaluatedSha: `!${SHA_40}` } } },
      { version: 1, profiles: { product: { ...v, evaluatedSha: `${SHA_40}!` } } },
      { version: 1, profiles: { product: { ...v, evaluatedSha: [SHA_40] } } },
    ];
    for (const doc of cases) expect(readQualityRecord(JSON.stringify(doc)).ok, JSON.stringify(doc)).toBe(false);
  });

  test("rejects invalid files, counts, receiptRef, and dispositions shapes", () => {
    const v = makeProfile("product", FILES_A);
    const d = makeDisposition();
    const cases: unknown[] = [
      { ...v, files: {} },
      { ...v, files: { "": HASH_A } },
      { ...v, files: { "   ": HASH_A } },
      { ...v, files: { " src/a.ts": HASH_A } },
      { ...v, files: { "/etc/passwd": HASH_A } },
      { ...v, files: { "../secret.ts": HASH_A } },
      { ...v, files: { "src/../secret.ts": HASH_A } },
      { ...v, files: { "..": HASH_A } },
      { ...v, files: { "src\\a.ts": HASH_A } },
      { ...v, files: { "src/a.ts\0.png": HASH_A } },
      { ...v, files: { "src/a.ts": "short" } },
      { ...v, files: null },
      { ...v, counts: null },
      { ...v, counts: { ...v.counts, Killed: -1 } },
      { ...v, counts: { ...v.counts, Killed: 1.5 } },
      { ...v, counts: { ...v.counts, extra: 0 } },
      { ...v, receiptRef: null },
      { ...v, receiptRef: { ...v.receiptRef, receiptDigest: "short" } },
      { ...v, receiptRef: { ...v.receiptRef, verdict: "unknown" } },
      { ...v, receiptRef: { ...v.receiptRef, inputIntegrityStatus: 1 } },
      { ...v, receiptRef: { ...v.receiptRef, gateStatus: "unknown" } },
      { ...v, receiptRef: { ...v.receiptRef, reportPresent: "yes" } },
      { ...v, receiptRef: { ...v.receiptRef, extra: 1 } },
      { ...v, dispositions: "none" },
      { ...v, dispositions: [null] },
      { ...v, dispositions: [{ ...d, extra: 1 }] },
      { ...v, dispositions: [{ ...d, identity: "" }] },
      { ...v, dispositions: [{ ...d, file: "/etc/passwd" }] },
      { ...v, dispositions: [{ ...d, file: "../a.ts" }] },
      { ...v, dispositions: [{ ...d, file: 123 }] },
      { ...v, dispositions: [{ ...d, kind: "waiver" }] },
      { ...v, dispositions: [{ ...d, status: "Killed" }] },
      { ...v, dispositions: [{ ...d, approved: "2026/12/05" }] },
      { ...v, dispositions: [{ ...d, approved: "x2026-12-05" }] },
      { ...v, dispositions: [{ ...d, approved: "2026-12-05x" }] },
      { ...v, dispositions: [{ ...d, approved: ["2026-12-05"] }] },
      { ...v, dispositions: [{ ...d, assumptions: "bad" }] },
      { ...v, dispositions: [{ ...d, assumptions: {} }] },
      { ...v, dispositions: [{ ...d, assumptions: [null] }] },
      { ...v, dispositions: [{ ...d, assumptions: [{ path: 123, sha256: HASH_A }] }] },
      { ...v, dispositions: [{ ...d, assumptions: [{ path: "src/a.ts", sha256: "bad" }] }] },
      { ...v, dispositions: [{ ...d, assumptions: [{ path: "", sha256: HASH_A }] }] },
      { ...v, dispositions: [{ ...d, assumptions: [{ path: "/etc/passwd", sha256: HASH_A }] }] },
      { ...v, dispositions: [{ ...d, assumptions: [{ path: "../secret.ts", sha256: HASH_A }] }] },
      { ...v, dispositions: [{ ...d, assumptions: [{ path: "src/../secret.ts", sha256: HASH_A }] }] },
      { ...v, dispositions: [{ ...d, assumptions: [{ path: "src\\a.ts", sha256: HASH_A }] }] },
      { ...v, dispositions: [{ ...d, assumptions: [{ path: "src/a.ts\0", sha256: HASH_A }] }] },
      { ...v, dispositions: [{ ...d, assumptions: [{ path: "src/a.ts", sha256: HASH_A, extra: 1 }] }] },
    ];
    for (const profile of cases) {
      expect(readQualityRecord(JSON.stringify({ version: 1, profiles: { product: profile } })).ok).toBe(false);
    }
    const objAssumptions = readQualityRecord(
      JSON.stringify({ version: 1, profiles: { product: { ...v, dispositions: [{ ...d, assumptions: {} }] } } }),
    );
    expect(objAssumptions.ok).toBe(false);
    if (!objAssumptions.ok) expect(objAssumptions.errors.join("\n")).toContain("assumptions: must be an array");
    const dottedFile = makeProfile("product", { "src/a..b.ts": "export const y = 2;\n" });
    expect(readQualityRecord(JSON.stringify({ version: 1, profiles: { product: dottedFile } })).ok).toBe(true);
  });
});

describe("validateProfileReadBack: roles, identity, source binding, and provenance", () => {
  test("validates bounded, product, and broad identically on proposed and approved-base", () => {
    for (const role of ["proposed", "approved-base"] as const) {
      for (const kind of ["bounded", "product", "broad"] as const) {
        const record = makeProfile(kind, FILES_AB, {
          counts: makeCounts({ Killed: 2, Survived: 1, totalMutants: 3 }),
          mutationScore: 66.67,
        });
        const res = validateProfileReadBack({
          record,
          role,
          expectedProfile: kind,
          expectedScope: record.scope,
          expectedEngine: "stryker",
          readFile: makeReader(FILES_AB),
        });
        expect(res.ok, res.errors.join("; ")).toBe(true);
        expect(res.role).toBe(role);
        expect(res.computedScore).toBeCloseTo(66.6667, 3);
      }
    }
  });

  test("rejects profile, scope, engine mismatches, wrong bytes, missing files, and bad sourceDigest", () => {
    const rec = makeProfile("bounded", FILES_AB);
    const reader = makeReader(FILES_AB);
    for (const role of ["proposed", "approved-base"] as const) {
      expect(validateProfileReadBack({ record: rec, role, expectedProfile: "product", readFile: reader }).ok).toBe(
        false,
      );
      expect(
        validateProfileReadBack({ record: rec, role, expectedProfile: "bounded", expectedScope: "x", readFile: reader })
          .ok,
      ).toBe(false);
      expect(
        validateProfileReadBack({
          record: rec,
          role,
          expectedProfile: "bounded",
          expectedEngine: "x",
          readFile: reader,
        }).ok,
      ).toBe(false);
      const diffBytes = validateProfileReadBack({
        record: rec,
        role,
        expectedProfile: "bounded",
        readFile: makeReader({ ...FILES_AB, "src/a.ts": "changed\n" }),
      });
      expect(diffBytes.ok).toBe(false);
      expect(diffBytes.errors.join("\n")).toContain("bytes mismatch");
      expect(
        validateProfileReadBack({
          record: rec,
          role,
          expectedProfile: "bounded",
          readFile: makeReader({ "src/a.ts": FILES_AB["src/a.ts"] }),
        }).ok,
      ).toBe(false);
    }
    expect(
      validateProfileReadBack({
        record: { ...rec, sourceDigest: HASH_B },
        role: "proposed",
        expectedProfile: "bounded",
        readFile: reader,
      }).ok,
    ).toBe(false);
    expect(
      validateProfileReadBack({
        record: { ...rec, files: {}, sourceDigest: computeSourceDigest({}) },
        role: "proposed",
        expectedProfile: "bounded",
        readFile: reader,
      }).ok,
    ).toBe(false);
  });

  test("rejects missing report and G6-pass inside verdict-fail or inputIntegrity-fail receipts", () => {
    const base = makeProfile("bounded", FILES_AB);
    const badRefs = [
      { ...base.receiptRef, reportPresent: false },
      { ...base.receiptRef, verdict: "fail" as const, gateStatus: "pass" as const },
      { ...base.receiptRef, verdict: "deferred" as const, gateStatus: "pass" as const },
      { ...base.receiptRef, inputIntegrityStatus: "fail" as const, gateStatus: "pass" as const },
      { ...base.receiptRef, gateStatus: "fail" as const },
      { ...base.receiptRef, receiptDigest: "not-a-digest" },
    ];
    for (const receiptRef of badRefs) {
      expect(
        validateProfileReadBack({
          record: { ...base, receiptRef },
          role: "proposed",
          expectedProfile: "bounded",
          readFile: makeReader(FILES_AB),
        }).ok,
      ).toBe(false);
    }
  });
});

describe("validateProfileReadBack: counts, dispositions, and broad narrowed-PR guard", () => {
  const reader = makeReader(FILES_A);

  test("validateProfileReadBack accepts exact 0.01 score tolerance boundaries and sums all four raw statuses", () => {
    const base = makeProfile("product", FILES_A);
    for (const score of [80.01, 79.99]) {
      expect(
        validateProfileReadBack({
          record: { ...base, mutationScore: score },
          role: "proposed",
          expectedProfile: "product",
          readFile: reader,
        }).ok,
      ).toBe(true);
    }
    expect(
      validateProfileReadBack({
        record: makeProfile("product", FILES_A, {
          counts: makeCounts({ Killed: 0, Survived: 10, totalMutants: 10 }),
          mutationScore: 0.01 + 1e-9,
        }),
        role: "proposed",
        expectedProfile: "product",
        readFile: reader,
      }).ok,
    ).toBe(true);
    const allFour = makeProfile("product", FILES_A, {
      counts: makeCounts({ Killed: 4, Survived: 2, NoCoverage: 2, Timeout: 2, totalMutants: 10 }),
      mutationScore: 40,
    });
    expect(
      validateProfileReadBack({ record: allFour, role: "proposed", expectedProfile: "product", readFile: reader }).ok,
    ).toBe(true);
  });

  test("validateProfileReadBack leaves computedScore undefined on zero totals or non-integer counts", () => {
    const base = makeProfile("product", FILES_A);
    const zeroTotalRes = validateProfileReadBack({
      record: { ...base, counts: makeCounts({ Killed: 0, Survived: 0, totalMutants: 0 }), mutationScore: 0 },
      role: "proposed",
      expectedProfile: "product",
      readFile: reader,
    });
    expect(zeroTotalRes.ok).toBe(false);
    expect(zeroTotalRes.computedScore).toBeUndefined();

    const nonIntRes = validateProfileReadBack({
      record: { ...base, counts: makeCounts({ Killed: 8.5, Survived: 1.5, totalMutants: 10 }), mutationScore: 85 },
      role: "proposed",
      expectedProfile: "product",
      readFile: reader,
    });
    expect(nonIntRes.ok).toBe(false);
    expect(nonIntRes.computedScore).toBeUndefined();
    expect(nonIntRes.errors.join("\n")).toContain("counts.Killed must be a non-negative integer");
  });

  test("validateProfileReadBack rejects invalidating statuses, zero, negative, or mismatched counts, and score drift beyond 0.01", () => {
    const base = makeProfile("product", FILES_A);
    const invalidCases: Partial<QualityProfileRecord>[] = [
      { counts: makeCounts({ CompileError: 1 }) },
      { counts: makeCounts({ RuntimeError: 1 }) },
      { counts: makeCounts({ Ignored: 1 }) },
      { counts: makeCounts({ Pending: 1 }) },
      { counts: makeCounts({ Killed: 0, Survived: 0, totalMutants: 0 }), mutationScore: 0 },
      { counts: makeCounts({ Killed: 8, Survived: 2, totalMutants: 9 }), mutationScore: 80 },
      { counts: makeCounts({ Killed: -1, Survived: 2, totalMutants: 1 }), mutationScore: 0 },
      { counts: makeCounts({ Killed: 8, Survived: 2, totalMutants: 10 }), mutationScore: 80.02 },
      { counts: makeCounts({ Killed: 8, Survived: 2, totalMutants: 10 }), mutationScore: 79.98 },
    ];
    for (const patch of invalidCases) {
      expect(
        validateProfileReadBack({
          record: { ...base, ...patch },
          role: "proposed",
          expectedProfile: "product",
          readFile: reader,
        }).ok,
      ).toBe(false);
    }
  });

  test("validateProfileReadBack accepts reviewed dispositions beside unchanged raw counts and rejects Survived counts relabeled as Killed", () => {
    const eqS = makeDisposition({ identity: "m-s", kind: "equivalent", status: "Survived" });
    const eqN = makeDisposition({ identity: "m-n", kind: "equivalent", status: "NoCoverage" });
    const temp = makeDisposition({ identity: "m-t", kind: "temporal", status: "Timeout", assumptions: [] });
    const valid = makeProfile("bounded", FILES_A, {
      counts: makeCounts({ Killed: 7, Survived: 1, NoCoverage: 1, Timeout: 1, totalMutants: 10 }),
      mutationScore: 70,
      dispositions: [eqS, eqN, temp],
    });
    expect(
      validateProfileReadBack({ record: valid, role: "proposed", expectedProfile: "bounded", readFile: reader }).ok,
    ).toBe(true);
    expect(
      validateProfileReadBack({
        record: makeProfile("bounded", FILES_A, {
          counts: makeCounts({ Killed: 10, Survived: 0, totalMutants: 10 }),
          mutationScore: 100,
          dispositions: [eqS],
        }),
        role: "proposed",
        expectedProfile: "bounded",
        readFile: reader,
      }).ok,
    ).toBe(false);
  });

  test("validateProfileReadBack rejects stale or missing assumption files and duplicate dispositions", () => {
    const eqS = makeDisposition({ identity: "m-s", kind: "equivalent", status: "Survived" });
    const eqN = makeDisposition({ identity: "m-n", kind: "equivalent", status: "NoCoverage" });
    const temp = makeDisposition({ identity: "m-t", kind: "temporal", status: "Timeout", assumptions: [] });
    const valid = makeProfile("bounded", FILES_A, {
      counts: makeCounts({ Killed: 7, Survived: 1, NoCoverage: 1, Timeout: 1, totalMutants: 10 }),
      mutationScore: 70,
      dispositions: [eqS, eqN, temp],
    });
    const staleDep = validateProfileReadBack({
      record: makeProfile("bounded", FILES_A, {
        counts: makeCounts({ Killed: 9, Survived: 1, totalMutants: 10 }),
        mutationScore: 90,
        dispositions: [makeDisposition({ assumptions: [{ path: "src/dep.ts", sha256: sha("v1\n") }] })],
      }),
      role: "proposed",
      expectedProfile: "bounded",
      readFile: makeReader({ ...FILES_A, "src/dep.ts": "v2\n" }),
    });
    expect(staleDep.ok).toBe(false);
    expect(staleDep.errors.join("\n")).toContain("stale disposition");

    const dupDisp = validateProfileReadBack({
      record: makeProfile("bounded", FILES_A, {
        counts: makeCounts({ Killed: 8, Survived: 2, totalMutants: 10 }),
        mutationScore: 80,
        dispositions: [eqS, { ...eqS }],
      }),
      role: "proposed",
      expectedProfile: "bounded",
      readFile: reader,
    });
    expect(dupDisp.ok).toBe(false);
    expect(dupDisp.errors.join("\n")).toContain("duplicate disposition");

    expect(
      validateProfileReadBack({
        record: valid,
        role: "proposed",
        expectedProfile: "bounded",
        readFile: makeReader({ "src/a.ts": "changed\n" }),
      }).ok,
    ).toBe(false);
    expect(
      validateProfileReadBack({
        record: makeProfile("bounded", FILES_A, {
          counts: makeCounts({ Killed: 9, Survived: 1, totalMutants: 10 }),
          mutationScore: 90,
          dispositions: [makeDisposition({ assumptions: [{ path: "src/missing.ts", sha256: HASH_A }] })],
        }),
        role: "proposed",
        expectedProfile: "bounded",
        readFile: reader,
      }).ok,
    ).toBe(false);
  });

  test("validateProfileReadBack rejects dispositions whose kind does not fit the status, that lack assumptions, that repeat, or whose file the record does not bind", () => {
    const eqS = makeDisposition({ identity: "m-s", kind: "equivalent", status: "Survived" });
    const badLists: ReviewedDisposition[][] = [
      [makeDisposition({ kind: "equivalent", status: "Timeout" })],
      [makeDisposition({ kind: "equivalent", status: "Survived", assumptions: [] })],
      [makeDisposition({ kind: "temporal", status: "Survived", assumptions: [] })],
      [makeDisposition({ kind: "temporal", status: "NoCoverage", assumptions: [] })],
      [eqS, { ...eqS }],
      [makeDisposition({ file: "src/unbound.ts" })],
      [makeDisposition({ file: "toString" })],
    ];
    for (const dispositions of badLists) {
      const rec = makeProfile("bounded", FILES_A, {
        counts: makeCounts({ Killed: 7, Survived: 1, NoCoverage: 1, Timeout: 1, totalMutants: 10 }),
        mutationScore: 70,
        dispositions,
      });
      expect(
        validateProfileReadBack({ record: rec, role: "proposed", expectedProfile: "bounded", readFile: reader }).ok,
      ).toBe(false);
    }
  });

  test("validateProfileReadBack rejects unsafe file and assumption paths before invoking readFile", () => {
    const unsafePaths = ["/etc/passwd", "../escape.ts", "src/../escape.ts", "src\\a.ts", "src/a.ts\0", ""];
    for (const badPath of unsafePaths) {
      const readCalls: string[] = [];
      const trackingReader: FileByteReader = (p: string) => {
        readCalls.push(p);
        return reader(p);
      };
      const badFileMap = { [badPath]: sha("x") };
      const badFileRec = makeProfile("bounded", FILES_A, {
        files: badFileMap,
        sourceDigest: computeSourceDigest(badFileMap),
      });
      const fileRes = validateProfileReadBack({
        record: badFileRec,
        role: "proposed",
        expectedProfile: "bounded",
        readFile: trackingReader,
      });
      expect(fileRes.ok, badPath).toBe(false);
      expect(readCalls).not.toContain(badPath);

      const badAssumpRec = makeProfile("bounded", FILES_A, {
        counts: makeCounts({ Killed: 9, Survived: 1, totalMutants: 10 }),
        mutationScore: 90,
        dispositions: [makeDisposition({ assumptions: [{ path: badPath, sha256: sha("x") }] })],
      });
      const assumpRes = validateProfileReadBack({
        record: badAssumpRec,
        role: "proposed",
        expectedProfile: "bounded",
        readFile: trackingReader,
      });
      expect(assumpRes.ok, badPath).toBe(false);
      expect(readCalls).not.toContain(badPath);
    }
  });

  test("validateProfileReadBack rejects narrowed PR lane or scope on broad profiles", () => {
    const narrowed = [
      { lane: " PR ", scope: "whole-operational" },
      { lane: "pull-request", scope: "whole-operational" },
      { lane: "broad", scope: "changed-hunks" },
      { lane: "broad", scope: "src:changed-lines" },
      { lane: "broad", scope: "pr" },
      { lane: "broad", scope: "narrowed-pr" },
    ];
    for (const patch of narrowed) {
      const res = validateProfileReadBack({
        record: makeProfile("broad", FILES_A, patch),
        role: "proposed",
        expectedProfile: "broad",
        readFile: reader,
      });
      expect(res.ok, JSON.stringify(patch)).toBe(false);
      expect(res.errors.join("\n")).toContain("narrowed PR");
    }
  });

  test("validateProfileReadBack allows narrowed PR records on non-broad profiles and broad scopes containing the word product", () => {
    expect(
      validateProfileReadBack({
        record: makeProfile("product", FILES_A, { lane: "pr", scope: "changed-hunks" }),
        role: "proposed",
        expectedProfile: "product",
        readFile: reader,
      }).ok,
    ).toBe(true);
    expect(
      validateProfileReadBack({
        record: makeProfile("broad", FILES_A, { lane: "broad", scope: "product-operational" }),
        role: "proposed",
        expectedProfile: "broad",
        readFile: reader,
      }).ok,
    ).toBe(true);
  });

  test("validateProfileReadBack catches narrowed PR provenance whether the expected profile or the record's own profile is broad", () => {
    expect(
      validateProfileReadBack({
        record: makeProfile("product", FILES_A, { lane: "pr", scope: "changed-hunks" }),
        role: "proposed",
        expectedProfile: "broad",
        readFile: reader,
      }).errors.join("\n"),
    ).toContain("narrowed PR");
    expect(
      validateProfileReadBack({
        record: makeProfile("broad", FILES_A, { lane: "pr", scope: "changed-hunks" }),
        role: "proposed",
        expectedProfile: "product",
        readFile: reader,
      }).errors.join("\n"),
    ).toContain("narrowed PR");
  });
});

describe("evaluateSameScopeMutation: regressions, critical blockers, and dispositions", () => {
  const reader = makeReader(FILES_A);

  test("passes improving noncritical legacy file (20% -> 30%), ties, and fails regressions", () => {
    const improved = evaluateSameScopeMutation({
      base: makeCounts({ Killed: 2, Survived: 8, totalMutants: 10 }),
      candidate: makeCounts({ Killed: 3, Survived: 7, totalMutants: 10 }),
      outcomes: [{ identity: "nc-1", file: "src/a.ts", status: "Survived", critical: false }],
    });
    expect(improved.ok).toBe(true);
    expect(improved.baseScore).toBe(20);
    expect(improved.candidateScore).toBe(30);

    expect(
      evaluateSameScopeMutation({
        base: makeCounts({ Killed: 2, Survived: 1, totalMutants: 3 }),
        candidate: makeCounts({ Killed: 3, Survived: 2, totalMutants: 5 }),
      }).ok,
    ).toBe(false);

    expect(
      evaluateSameScopeMutation({
        base: makeCounts({ Killed: 1, Survived: 2, totalMutants: 3 }),
        candidate: makeCounts({ Killed: 2, Survived: 4, totalMutants: 6 }),
      }).ok,
    ).toBe(true);
  });

  test("evaluateSameScopeMutation blocks an unresolved mandatory critical Survived mutant despite aggregate improvement", () => {
    expect(
      evaluateSameScopeMutation({
        base: makeCounts({ Killed: 2, Survived: 8, totalMutants: 10 }),
        candidate: makeCounts({ Killed: 9, Survived: 1, totalMutants: 10 }),
        outcomes: [{ identity: "crit-1", file: "src/a.ts", status: "Survived", critical: true }],
      }).ok,
    ).toBe(false);
  });

  test("evaluateSameScopeMutation rejects a NoCoverage equivalent disposition applied to a Survived critical mutant", () => {
    const wrongStatus = makeDisposition({ identity: "crit-2", status: "NoCoverage", kind: "equivalent" });
    expect(
      evaluateSameScopeMutation({
        candidate: makeCounts({ Killed: 9, Survived: 1, totalMutants: 10 }),
        outcomes: [{ identity: "crit-2", file: "src/a.ts", status: "Survived", critical: true }],
        dispositions: [wrongStatus],
        readFile: reader,
      }).ok,
    ).toBe(false);
  });

  test("resolves critical equivalence and confirmed temporal faults while preserving raw counts and score", () => {
    const eqDisp = makeDisposition({ identity: "crit-eq", status: "NoCoverage", kind: "equivalent" });
    const tempDisp = makeDisposition({ identity: "crit-to", status: "Timeout", kind: "temporal", assumptions: [] });
    const res = evaluateSameScopeMutation({
      base: makeCounts({ Killed: 8, Survived: 2, totalMutants: 10 }),
      candidate: makeCounts({ Killed: 8, Survived: 0, NoCoverage: 1, Timeout: 1, totalMutants: 10 }),
      outcomes: [
        { identity: "k-1", file: "src/a.ts", status: "Killed", critical: true, failOpenControl: true },
        { identity: "crit-eq", file: "src/a.ts", status: "NoCoverage", critical: true },
        {
          identity: "crit-to",
          file: "src/a.ts",
          status: "Timeout",
          critical: true,
          temporalEvidence: {
            healthyControls: true,
            attributedToMutation: true,
            diagnosticReplays: 2,
            withinLaneBudget: true,
            terminationContract: true,
          },
        },
      ],
      dispositions: [eqDisp, tempDisp],
      readFile: reader,
    });
    expect(res.ok, res.errors.join("; ")).toBe(true);
    expect(res.candidateScore).toBe(80);
    expect(res.preservedCounts).toEqual(makeCounts({ Killed: 8, Survived: 0, NoCoverage: 1, Timeout: 1 }));
    expect(res.resolved).toEqual([
      { identity: "crit-eq", file: "src/a.ts", kind: "equivalent", rawStatus: "NoCoverage" },
      { identity: "crit-to", file: "src/a.ts", kind: "temporal", rawStatus: "Timeout" },
    ]);
  });

  test("forbids resolving named fail-open controls with equivalence or temporal dispositions", () => {
    const eqDisp = makeDisposition({ identity: "fo-1", status: "Survived", kind: "equivalent" });
    const tempDisp = makeDisposition({ identity: "fo-2", status: "Timeout", kind: "temporal", assumptions: [] });
    const resEq = evaluateSameScopeMutation({
      candidate: makeCounts({ Killed: 9, Survived: 1, totalMutants: 10 }),
      outcomes: [{ identity: "fo-1", file: "src/a.ts", status: "Survived", critical: true, failOpenControl: true }],
      dispositions: [eqDisp],
      readFile: reader,
    });
    expect(resEq.ok).toBe(false);
    expect(resEq.errors.join("\n")).toContain("fail-open");

    const resTo = evaluateSameScopeMutation({
      candidate: makeCounts({ Killed: 9, Survived: 0, Timeout: 1, totalMutants: 10 }),
      outcomes: [
        {
          identity: "fo-2",
          file: "src/a.ts",
          status: "Timeout",
          critical: true,
          failOpenControl: true,
          temporalEvidence: {
            healthyControls: true,
            attributedToMutation: true,
            diagnosticReplays: 1,
            withinLaneBudget: true,
            terminationContract: true,
          },
        },
      ],
      dispositions: [tempDisp],
      readFile: reader,
    });
    expect(resTo.ok).toBe(false);
    expect(resTo.errors.join("\n")).toContain("fail-open");
  });
});

describe("evaluateSameScopeMutation: timeout evidence, invalid counts, and disposition edge cases", () => {
  const reader = makeReader(FILES_A);
  const validTemporal = {
    healthyControls: true,
    attributedToMutation: true,
    diagnosticReplays: 1,
    withinLaneBudget: true,
    terminationContract: true,
  };

  test("evaluateSameScopeMutation rejects malformed temporal evidence and missing or wrong-kind temporal dispositions", () => {
    const tempDisp = makeDisposition({ identity: "to-1", status: "Timeout", kind: "temporal", assumptions: [] });
    const badEvidence = [
      undefined,
      { ...validTemporal, healthyControls: false },
      { ...validTemporal, attributedToMutation: false },
      { ...validTemporal, diagnosticReplays: 0 },
      { ...validTemporal, diagnosticReplays: 3 },
      { ...validTemporal, diagnosticReplays: 1.5 },
      { ...validTemporal, withinLaneBudget: false },
      { ...validTemporal, terminationContract: false },
    ];
    for (const temporalEvidence of badEvidence) {
      expect(
        evaluateSameScopeMutation({
          candidate: makeCounts({ Killed: 9, Survived: 0, Timeout: 1, totalMutants: 10 }),
          outcomes: [{ identity: "to-1", file: "src/a.ts", status: "Timeout", temporalEvidence }],
          dispositions: [tempDisp],
          readFile: reader,
        }).ok,
      ).toBe(false);
    }
    const noDisp = evaluateSameScopeMutation({
      candidate: makeCounts({ Killed: 9, Survived: 0, Timeout: 1, totalMutants: 10 }),
      outcomes: [{ identity: "to-1", file: "src/a.ts", status: "Timeout", temporalEvidence: validTemporal }],
    });
    expect(noDisp.ok).toBe(false);
    expect(noDisp.errors.join("\n")).toContain("missing fresh temporal disposition");

    const eqInstead = makeDisposition({ identity: "to-1", status: "Survived", kind: "equivalent" });
    expect(
      evaluateSameScopeMutation({
        candidate: makeCounts({ Killed: 9, Survived: 0, Timeout: 1, totalMutants: 10 }),
        outcomes: [{ identity: "to-1", file: "src/a.ts", status: "Timeout", temporalEvidence: validTemporal }],
        dispositions: [eqInstead],
        readFile: reader,
      }).ok,
    ).toBe(false);
  });

  test("evaluateSameScopeMutation reports remaining unexplained timeouts and rejects duplicate confirmed timeout entries", () => {
    const tempDisp = makeDisposition({ identity: "to-1", status: "Timeout", kind: "temporal", assumptions: [] });
    const partial = evaluateSameScopeMutation({
      candidate: makeCounts({ Killed: 8, Survived: 0, Timeout: 2, totalMutants: 10 }),
      outcomes: [{ identity: "to-1", file: "src/a.ts", status: "Timeout", temporalEvidence: validTemporal }],
      dispositions: [tempDisp],
      readFile: reader,
    });
    expect(partial.ok).toBe(false);
    expect(partial.errors.join("\n")).toContain("1 unexplained Timeout");

    const dupTimeout = evaluateSameScopeMutation({
      candidate: makeCounts({ Killed: 8, Survived: 0, Timeout: 2, totalMutants: 10 }),
      outcomes: [
        { identity: "to-1", file: "src/a.ts", status: "Timeout", temporalEvidence: validTemporal },
        { identity: "to-1", file: "src/a.ts", status: "Timeout", temporalEvidence: validTemporal },
      ],
      dispositions: [tempDisp],
      readFile: reader,
    });
    expect(dupTimeout.ok).toBe(false);
    expect(dupTimeout.errors.join("\n")).toContain("duplicate mutant outcome");
    expect(dupTimeout.errors.join("\n")).toContain("1 unexplained Timeout");
  });

  test("evaluateSameScopeMutation rejects duplicate Killed outcomes for the same file and identity while allowing same identity in different files", () => {
    const tempDisp = makeDisposition({ identity: "to-1", status: "Timeout", kind: "temporal", assumptions: [] });
    const dupKilled = evaluateSameScopeMutation({
      candidate: makeCounts({ Killed: 10, Survived: 0, totalMutants: 10 }),
      outcomes: [
        { identity: "k-1", file: "src/a.ts", status: "Killed" },
        { identity: "k-1", file: "src/a.ts", status: "Killed" },
      ],
    });
    expect(dupKilled.ok).toBe(false);
    expect(dupKilled.errors.join("\n")).toContain("duplicate mutant outcome");

    const diffFilesSameId = evaluateSameScopeMutation({
      candidate: makeCounts({ Killed: 8, Survived: 0, Timeout: 2, totalMutants: 10 }),
      outcomes: [
        { identity: "to-1", file: "src/a.ts", status: "Timeout", temporalEvidence: validTemporal },
        { identity: "to-1", file: "src/b.ts", status: "Timeout", temporalEvidence: validTemporal },
      ],
      dispositions: [
        tempDisp,
        makeDisposition({ identity: "to-1", file: "src/b.ts", status: "Timeout", kind: "temporal", assumptions: [] }),
      ],
      readFile: reader,
    });
    expect(diffFilesSameId.ok, diffFilesSameId.errors.join("; ")).toBe(true);
  });

  test("rejects zero/invalid counts, duplicate/stale dispositions, missing reader, and relabeled counts", () => {
    const zeroCand = evaluateSameScopeMutation({
      candidate: makeCounts({ Killed: 0, Survived: 0, totalMutants: 0 }),
    });
    expect(zeroCand.ok).toBe(false);
    expect(zeroCand.candidateScore).toBeUndefined();

    const zeroCandWithBase = evaluateSameScopeMutation({
      base: makeCounts(),
      candidate: makeCounts({ Killed: 0, Survived: 0, totalMutants: 0 }),
    });
    expect(zeroCandWithBase.ok).toBe(false);
    expect(zeroCandWithBase.baseScore).toBe(80);
    expect(zeroCandWithBase.candidateScore).toBeUndefined();
    expect(zeroCandWithBase.errors.join("\n")).not.toContain("regression");

    const zeroBase = evaluateSameScopeMutation({
      base: makeCounts({ Killed: 0, Survived: 0, totalMutants: 0 }),
      candidate: makeCounts(),
    });
    expect(zeroBase.ok).toBe(false);
    expect(zeroBase.baseScore).toBeUndefined();

    expect(evaluateSameScopeMutation({ candidate: makeCounts({ CompileError: 1 }) }).ok).toBe(false);

    const eq = makeDisposition({ identity: "d-1", status: "Survived", kind: "equivalent" });
    const dup = evaluateSameScopeMutation({
      candidate: makeCounts(),
      dispositions: [eq, { ...eq }],
      readFile: reader,
    });
    expect(dup.ok).toBe(false);
    expect(dup.errors.join("\n")).toContain("duplicate disposition");

    const invalidDispCases: [ReviewedDisposition, FileByteReader | undefined, string][] = [
      [eq, makeReader({ "src/a.ts": "changed\n" }), "stale disposition"],
      [eq, undefined, "missing assumption file"],
      [makeDisposition({ identity: "d-1", assumptions: [{ path: "../escape.ts", sha256: HASH_A }] }), reader, "unsafe"],
      [makeDisposition({ identity: "d-1", assumptions: [] }), reader, "requires at least one assumption"],
      [makeDisposition({ identity: "d-1", kind: "temporal", status: "Survived", assumptions: [] }), reader, "Timeout"],
    ];
    for (const [disp, fileReader, expectedErr] of invalidDispCases) {
      const res = evaluateSameScopeMutation({
        candidate: makeCounts({ Killed: 9, Survived: 1, totalMutants: 10 }),
        outcomes: [{ identity: "d-1", file: "src/a.ts", status: "Survived", critical: true }],
        dispositions: [disp],
        readFile: fileReader,
      });
      expect(res.ok, expectedErr).toBe(false);
      expect(res.resolved, expectedErr).toEqual([]);
      expect(res.errors.join("\n"), expectedErr).toContain(expectedErr);
      expect(res.errors.join("\n"), expectedErr).toContain("unresolved mandatory critical");
    }
    const eqTimeout = evaluateSameScopeMutation({
      candidate: makeCounts({ Killed: 9, Survived: 0, Timeout: 1, totalMutants: 10 }),
      outcomes: [{ identity: "d-1", file: "src/a.ts", status: "Timeout", temporalEvidence: validTemporal }],
      dispositions: [makeDisposition({ identity: "d-1", kind: "equivalent", status: "Timeout" })],
      readFile: reader,
    });
    expect(eqTimeout.ok).toBe(false);
    expect(eqTimeout.resolved).toEqual([]);
    expect(eqTimeout.errors.join("\n")).toContain("cannot bind Timeout status");

    expect(
      evaluateSameScopeMutation({
        candidate: makeCounts({ Killed: 10, Survived: 0, totalMutants: 10 }),
        outcomes: [{ identity: "s-1", file: "src/a.ts", status: "Survived" }],
      }).ok,
    ).toBe(false);
  });
});

describe("evaluateBroadFloor: initialization, unchanged floor enforcement, and PR guard", () => {
  const baseFiles = { "src/a.ts": "export const a = 1;\n" };
  const candFiles = { "src/a.ts": "export const a = 2;\n" };
  const accepted = makeProfile("broad", baseFiles, {
    counts: makeCounts({ Killed: 85, Survived: 15, totalMutants: 100 }),
    mutationScore: 85,
    jscpdPct: 1.5,
  });
  const equal = makeProfile("broad", candFiles, {
    counts: makeCounts({ Killed: 85, Survived: 15, totalMutants: 100 }),
    mutationScore: 85,
    jscpdPct: 1.5,
  });
  const jscpdMissing = makeProfile("broad", candFiles, {
    counts: makeCounts({ Killed: 85, Survived: 15, totalMutants: 100 }),
    mutationScore: 85,
  });

  test("first accepted broad run initializes without inventing a prior floor and rejects narrowed PR", () => {
    const first = makeProfile("broad", candFiles, {
      counts: makeCounts({ Killed: 7, Survived: 3, totalMutants: 10 }),
      mutationScore: 70,
    });
    expect(
      evaluateBroadFloor({ acceptedBroad: undefined, candidate: first, candidateReadFile: makeReader(candFiles) }),
    ).toEqual({ ok: true, mode: "initialize", floorScore: undefined, candidateScore: 70, errors: [] });

    const prInit = evaluateBroadFloor({
      acceptedBroad: undefined,
      candidate: makeProfile("broad", candFiles, { lane: "pr", scope: "changed-hunks" }),
      candidateReadFile: makeReader(candFiles),
    });
    expect(prInit.ok).toBe(false);
    expect(prInit.mode).toBe("initialize");
  });

  test("evaluateBroadFloor enforces the accepted broad floor when unchanged and rejects regressions", () => {
    expect(
      evaluateBroadFloor({
        acceptedBroad: accepted,
        baseReadFile: makeReader(baseFiles),
        candidate: equal,
        candidateReadFile: makeReader(candFiles),
      }),
    ).toEqual({ ok: true, mode: "enforce", floorScore: 85, candidateScore: 85, errors: [] });

    const dropped = makeProfile("broad", candFiles, {
      counts: makeCounts({ Killed: 84, Survived: 16, totalMutants: 100 }),
      mutationScore: 84,
      jscpdPct: 1.5,
    });
    expect(
      evaluateBroadFloor({
        acceptedBroad: accepted,
        baseReadFile: makeReader(baseFiles),
        candidate: dropped,
        candidateReadFile: makeReader(candFiles),
      }).ok,
    ).toBe(false);

    const jscpdUp = makeProfile("broad", candFiles, {
      counts: makeCounts({ Killed: 85, Survived: 15, totalMutants: 100 }),
      mutationScore: 85,
      jscpdPct: 2.0,
    });
    expect(
      evaluateBroadFloor({
        acceptedBroad: accepted,
        baseReadFile: makeReader(baseFiles),
        candidate: jscpdUp,
        candidateReadFile: makeReader(candFiles),
      }).ok,
    ).toBe(false);
  });

  test("evaluateBroadFloor fails closed when candidate omits jscpdPct that the floor sets", () => {
    const missingJscpdRes = evaluateBroadFloor({
      acceptedBroad: accepted,
      baseReadFile: makeReader(baseFiles),
      candidate: jscpdMissing,
      candidateReadFile: makeReader(candFiles),
    });
    expect(missingJscpdRes.ok).toBe(false);
    expect(missingJscpdRes.errors.join("\n")).toContain("jscpdPct");
  });

  test("evaluateBroadFloor passes without jscpdPct when the floor omits it and rejects scope, engine, or base read-back drift", () => {
    const acceptedNoJscpd = makeProfile("broad", baseFiles, {
      counts: makeCounts({ Killed: 85, Survived: 15, totalMutants: 100 }),
      mutationScore: 85,
    });
    expect(
      evaluateBroadFloor({
        acceptedBroad: acceptedNoJscpd,
        baseReadFile: makeReader(baseFiles),
        candidate: jscpdMissing,
        candidateReadFile: makeReader(candFiles),
      }).ok,
    ).toBe(true);

    expect(
      evaluateBroadFloor({ acceptedBroad: accepted, candidate: equal, candidateReadFile: makeReader(candFiles) }).ok,
    ).toBe(false);
    expect(
      evaluateBroadFloor({
        acceptedBroad: accepted,
        baseReadFile: makeReader({ "src/a.ts": "corrupted\n" }),
        candidate: equal,
        candidateReadFile: makeReader(candFiles),
      }).ok,
    ).toBe(false);
    const scopeDrift = evaluateBroadFloor({
      acceptedBroad: accepted,
      baseReadFile: makeReader(baseFiles),
      candidate: { ...equal, scope: "different-scope" },
      candidateReadFile: makeReader(candFiles),
    });
    expect(scopeDrift.ok).toBe(false);
    expect(scopeDrift.errors.join("\n")).toContain("scope mismatch");

    const engineDrift = evaluateBroadFloor({
      acceptedBroad: accepted,
      baseReadFile: makeReader(baseFiles),
      candidate: { ...equal, engine: "other-engine" },
      candidateReadFile: makeReader(candFiles),
    });
    expect(engineDrift.ok).toBe(false);
    expect(engineDrift.errors.join("\n")).toContain("engine mismatch");

    const initScopeMismatch = evaluateBroadFloor({
      acceptedBroad: undefined,
      candidate: equal,
      candidateReadFile: makeReader(candFiles),
      expectedScope: "other-scope",
      expectedEngine: "other-engine",
    });
    expect(initScopeMismatch.ok).toBe(false);
    expect(initScopeMismatch.errors.join("\n")).toContain("scope mismatch");
    expect(initScopeMismatch.errors.join("\n")).toContain("engine mismatch");
  });
});

describe("compareQualityRecordTransition: ticket tightening and profile isolation", () => {
  const sharedBase = { "src/a.ts": "v1\n", "src/core.ts": "core\n" };
  const sharedCand = { "src/a.ts": "v2\n", "src/core.ts": "core\n" };
  const bCore = makeProfile("bounded", { "src/core.ts": "core\n" });
  const broadCore = makeProfile("broad", { "src/core.ts": "core\n" });
  const prodBefore = makeProfile(
    "product",
    { "src/a.ts": "v1\n" },
    { counts: makeCounts({ Killed: 8, Survived: 2, totalMutants: 10 }), mutationScore: 80, jscpdPct: 2 },
  );
  const prodAfter = makeProfile(
    "product",
    { "src/a.ts": "v2\n" },
    { counts: makeCounts({ Killed: 9, Survived: 1, totalMutants: 10 }), mutationScore: 90, jscpdPct: 1.5 },
  );
  const multiFilesBase = { "src/a.ts": "v1\n", "src/b.ts": "b1\n" };
  const prodTwoFiles = makeProfile("product", multiFilesBase, {
    counts: makeCounts({ Killed: 8, Survived: 2, totalMutants: 10 }),
    mutationScore: 80,
  });

  test("compareQualityRecordTransition tightens product mutation and jscpd together while isolating bounded and broad", () => {
    const res = compareQualityRecordTransition({
      baseText: JSON.stringify({ version: 1, profiles: { bounded: bCore, product: prodBefore, broad: broadCore } }),
      proposedText: JSON.stringify({ version: 1, profiles: { bounded: bCore, product: prodAfter, broad: broadCore } }),
      prKind: "ticket",
      baseReadFile: makeReader(sharedBase),
      proposedReadFile: makeReader(sharedCand),
    });
    expect(res.ok, res.errors.join("; ")).toBe(true);
    expect(res.profiles).toEqual([
      { profile: "bounded", action: "unchanged", baseScore: 80, proposedScore: 80 },
      { profile: "product", action: "tightened", baseScore: 80, proposedScore: 90 },
      { profile: "broad", action: "unchanged", baseScore: 80, proposedScore: 80 },
    ]);
  });

  test("compareQualityRecordTransition passes tightening mutationScore alone with jscpdPct unchanged", () => {
    const mutOnly = makeProfile(
      "product",
      { "src/a.ts": "v2\n" },
      { counts: makeCounts({ Killed: 9, Survived: 1, totalMutants: 10 }), mutationScore: 90, jscpdPct: 2 },
    );
    expect(
      compareQualityRecordTransition({
        baseText: JSON.stringify({ version: 1, profiles: { product: prodBefore } }),
        proposedText: JSON.stringify({ version: 1, profiles: { product: mutOnly } }),
        prKind: "ticket",
        baseReadFile: makeReader(sharedBase),
        proposedReadFile: makeReader(sharedCand),
      }).ok,
    ).toBe(true);
  });

  test("compareQualityRecordTransition passes tightening jscpdPct alone or mutationScore without jscpdPct", () => {
    const jscpdOnly = makeProfile("product", { "src/a.ts": "v2\n" }, { mutationScore: 80, jscpdPct: 1 });
    expect(
      compareQualityRecordTransition({
        baseText: JSON.stringify({ version: 1, profiles: { product: prodBefore } }),
        proposedText: JSON.stringify({ version: 1, profiles: { product: jscpdOnly } }),
        prKind: "ticket",
        baseReadFile: makeReader(sharedBase),
        proposedReadFile: makeReader(sharedCand),
      }).ok,
    ).toBe(true);

    const noJscpdBefore = makeProfile("product", { "src/a.ts": "v1\n" });
    const noJscpdAfter = makeProfile(
      "product",
      { "src/a.ts": "v2\n" },
      { counts: makeCounts({ Killed: 9, Survived: 1, totalMutants: 10 }), mutationScore: 90 },
    );
    expect(
      compareQualityRecordTransition({
        baseText: JSON.stringify({ version: 1, profiles: { product: noJscpdBefore } }),
        proposedText: JSON.stringify({ version: 1, profiles: { product: noJscpdAfter } }),
        prKind: "ticket",
        baseReadFile: makeReader(sharedBase),
        proposedReadFile: makeReader(sharedCand),
      }).ok,
    ).toBe(true);
  });

  test("compareQualityRecordTransition passes a ticket PR when neither side has a quality record", () => {
    const baseR = makeReader(sharedBase);
    const candR = makeReader(sharedCand);
    expect(
      compareQualityRecordTransition({
        baseText: undefined,
        proposedText: undefined,
        prKind: "ticket",
        baseReadFile: baseR,
        proposedReadFile: candR,
      }),
    ).toEqual({ ok: true, profiles: [], errors: [] });
  });

  test("compareQualityRecordTransition refuses chore PRs, regressions, non-tightening edits, immutable/disposition/decision changes, and profile additions or removals", () => {
    const baseR = makeReader(sharedBase);
    const candR = makeReader(sharedCand);
    expect(
      compareQualityRecordTransition({
        baseText: undefined,
        proposedText: undefined,
        prKind: "chore",
        baseReadFile: baseR,
        proposedReadFile: candR,
      }).ok,
    ).toBe(false);

    const baseDoc = JSON.stringify({ version: 1, decision: "gate1#1", profiles: { product: prodBefore } });
    const badProposedDocs = [
      JSON.stringify({ version: 1, decision: "gate1#2", profiles: { product: prodAfter } }),
      JSON.stringify({ version: 1, decision: "gate1#1", profiles: { product: { ...prodAfter, scope: "other" } } }),
      JSON.stringify({
        version: 1,
        decision: "gate1#1",
        profiles: {
          product: {
            ...prodAfter,
            dispositions: [makeDisposition({ assumptions: [{ path: "src/a.ts", sha256: sha("v2\n") }] })],
          },
        },
      }),
      JSON.stringify({ version: 1, decision: "gate1#1", profiles: { product: { ...prodAfter, jscpdPct: undefined } } }),
      JSON.stringify({ version: 1, decision: "gate1#1", profiles: { product: { ...prodAfter, jscpdPct: 3 } } }),
      JSON.stringify({
        version: 1,
        decision: "gate1#1",
        profiles: { product: makeProfile("product", { "src/a.ts": "v2\n" }, { mutationScore: 80, jscpdPct: 2 }) },
      }),
      JSON.stringify({ version: 1, decision: "gate1#1", profiles: { product: prodAfter, broad: broadCore } }),
      JSON.stringify({ version: 1, decision: "gate1#1", profiles: {} }),
    ];
    for (const proposedText of badProposedDocs) {
      expect(
        compareQualityRecordTransition({
          baseText: baseDoc,
          proposedText,
          prKind: "ticket",
          baseReadFile: baseR,
          proposedReadFile: candR,
        }).ok,
      ).toBe(false);
    }
  });

  test("compareQualityRecordTransition refuses ticket edits to broad profiles and dropped bound files", () => {
    const baseR = makeReader(sharedBase);
    const candR = makeReader(sharedCand);
    const broadTightened = makeProfile(
      "broad",
      { "src/core.ts": "core\n" },
      { counts: makeCounts({ Killed: 9, Survived: 1, totalMutants: 10 }), mutationScore: 90 },
    );
    const ticketTouchesBroad = compareQualityRecordTransition({
      baseText: JSON.stringify({ version: 1, profiles: { broad: broadCore } }),
      proposedText: JSON.stringify({ version: 1, profiles: { broad: broadTightened } }),
      prKind: "ticket",
      baseReadFile: baseR,
      proposedReadFile: candR,
    });
    expect(ticketTouchesBroad.ok).toBe(false);
    expect(ticketTouchesBroad.errors.join("\n")).toContain("broad");

    const multiFilesDropped = { "src/a.ts": "v2\n" };
    const prodDroppedFile = makeProfile("product", multiFilesDropped, {
      counts: makeCounts({ Killed: 9, Survived: 1, totalMutants: 10 }),
      mutationScore: 90,
    });
    const droppedRes = compareQualityRecordTransition({
      baseText: JSON.stringify({ version: 1, profiles: { product: prodTwoFiles } }),
      proposedText: JSON.stringify({ version: 1, profiles: { product: prodDroppedFile } }),
      prKind: "ticket",
      baseReadFile: makeReader(multiFilesBase),
      proposedReadFile: makeReader(multiFilesDropped),
    });
    expect(droppedRes.ok).toBe(false);
    expect(droppedRes.errors.join("\n")).toContain("src/b.ts");
  });

  test("compareQualityRecordTransition accepts a ticket tightening that adds a bound file", () => {
    const multiFilesAdded = { "src/a.ts": "v2\n", "src/b.ts": "b1\n", "src/c.ts": "c1\n" };
    const prodAddedFile = makeProfile("product", multiFilesAdded, {
      counts: makeCounts({ Killed: 9, Survived: 1, totalMutants: 10 }),
      mutationScore: 90,
    });
    const addedRes = compareQualityRecordTransition({
      baseText: JSON.stringify({ version: 1, profiles: { product: prodTwoFiles } }),
      proposedText: JSON.stringify({ version: 1, profiles: { product: prodAddedFile } }),
      prKind: "ticket",
      baseReadFile: makeReader(multiFilesBase),
      proposedReadFile: makeReader(multiFilesAdded),
    });
    expect(addedRes.ok, addedRes.errors.join("; ")).toBe(true);
  });

  test("compareQualityRecordTransition refuses ticket PRs that lower mutationScore while jscpdPct tightens, add or remove jscpdPct, or edit a profile without jscpdPct and tighten nothing", () => {
    const baseR = makeReader(sharedBase);
    const candR = makeReader(sharedCand);
    const mutLowerJscpdTight = compareQualityRecordTransition({
      baseText: JSON.stringify({ version: 1, profiles: { product: prodBefore } }),
      proposedText: JSON.stringify({
        version: 1,
        profiles: {
          product: makeProfile(
            "product",
            { "src/a.ts": "v2\n" },
            { counts: makeCounts({ Killed: 7, Survived: 3, totalMutants: 10 }), mutationScore: 70, jscpdPct: 1 },
          ),
        },
      }),
      prKind: "ticket",
      baseReadFile: baseR,
      proposedReadFile: candR,
    });
    expect(mutLowerJscpdTight.ok).toBe(false);
    expect(mutLowerJscpdTight.errors.join("\n")).toContain("mutation score lowered");

    const noJscpdBase = makeProfile("product", { "src/a.ts": "v1\n" });
    const addJscpd = compareQualityRecordTransition({
      baseText: JSON.stringify({ version: 1, profiles: { product: noJscpdBase } }),
      proposedText: JSON.stringify({ version: 1, profiles: { product: prodAfter } }),
      prKind: "ticket",
      baseReadFile: baseR,
      proposedReadFile: candR,
    });
    expect(addJscpd.ok).toBe(false);
    expect(addJscpd.errors.join("\n")).toContain("adding or removing jscpdPct");

    const removeJscpdNoTight = compareQualityRecordTransition({
      baseText: JSON.stringify({ version: 1, profiles: { product: prodBefore } }),
      proposedText: JSON.stringify({
        version: 1,
        profiles: { product: makeProfile("product", { "src/a.ts": "v2\n" }) },
      }),
      prKind: "ticket",
      baseReadFile: baseR,
      proposedReadFile: candR,
    });
    expect(removeJscpdNoTight.ok).toBe(false);
    expect(removeJscpdNoTight.errors.join("\n")).toContain("adding or removing jscpdPct");
    expect(removeJscpdNoTight.errors.join("\n")).toContain("valid tightening");

    const noJscpdNoTight = compareQualityRecordTransition({
      baseText: JSON.stringify({ version: 1, profiles: { product: noJscpdBase } }),
      proposedText: JSON.stringify({
        version: 1,
        profiles: { product: makeProfile("product", { "src/a.ts": "v2\n" }) },
      }),
      prKind: "ticket",
      baseReadFile: baseR,
      proposedReadFile: candR,
    });
    expect(noJscpdNoTight.ok).toBe(false);
    expect(noJscpdNoTight.errors.join("\n")).toContain("valid tightening");
  });

  test("compareQualityRecordTransition reports exact errors on ticket create, delete, and parse failures", () => {
    const baseR = makeReader(sharedBase);
    const baseDoc = JSON.stringify({ version: 1, decision: "gate1#1", profiles: { product: prodBefore } });
    expect(
      compareQualityRecordTransition({
        baseText: undefined,
        proposedText: baseDoc,
        prKind: "ticket",
        baseReadFile: baseR,
        proposedReadFile: baseR,
      }),
    ).toEqual({
      ok: false,
      profiles: [],
      errors: ["ticket PRs cannot create or delete superman.ratchet.json"],
    });
    expect(
      compareQualityRecordTransition({
        baseText: baseDoc,
        proposedText: undefined,
        prKind: "ticket",
        baseReadFile: baseR,
        proposedReadFile: baseR,
      }),
    ).toEqual({
      ok: false,
      profiles: [],
      errors: ["ticket PRs cannot create or delete superman.ratchet.json"],
    });
    expect(
      compareQualityRecordTransition({
        baseText: "{bad",
        proposedText: baseDoc,
        prKind: "ticket",
        baseReadFile: baseR,
        proposedReadFile: baseR,
      }),
    ).toEqual({ ok: false, profiles: [], errors: ["[approved-base] quality record is not valid JSON"] });
    expect(
      compareQualityRecordTransition({
        baseText: baseDoc,
        proposedText: "{bad",
        prKind: "ticket",
        baseReadFile: baseR,
        proposedReadFile: baseR,
      }),
    ).toEqual({ ok: false, profiles: [], errors: ["[proposed] quality record is not valid JSON"] });
    expect(
      compareQualityRecordTransition({
        baseText: "{bad",
        proposedText: undefined,
        prKind: "spec",
        baseReadFile: baseR,
        proposedReadFile: baseR,
      }),
    ).toEqual({ ok: false, profiles: [], errors: ["[approved-base] quality record is not valid JSON"] });
  });
});

describe("compareQualityRecordTransition: spec-kind and legacy transitions", () => {
  const baseFiles = { "src/a.ts": "export const a = 1;\n" };
  const candFiles = { "src/a.ts": "export const a = 2;\n" };
  const baseR = makeReader(baseFiles);
  const candR = makeReader(candFiles);
  const prodNoDec = makeProfile("product", candFiles, {
    counts: makeCounts({ Killed: 7, Survived: 3, totalMutants: 10 }),
    mutationScore: 70,
  });
  const baseVer = JSON.stringify({ version: 1, profiles: { product: makeProfile("product", baseFiles) } });
  const legBase = JSON.stringify({ jscpdPct: 2, mutationScore: 80, qualityInputsHash: HASH_A });
  const legDec = JSON.stringify({ jscpdPct: 3, mutationScore: 70, qualityInputsHash: HASH_B, decision: "gate1#64" });
  const verDoc = JSON.stringify({
    version: 1,
    decision: "gate1#70",
    profiles: { product: makeProfile("product", candFiles) },
  });

  test("compareQualityRecordTransition accepts spec init with a decision citation and rejects missing decisions on init, refresh, and removal", () => {
    const prodInit = makeProfile("product", candFiles, { decision: "gate1-preparation.md#49" });
    expect(
      compareQualityRecordTransition({
        baseText: undefined,
        proposedText: JSON.stringify({ version: 1, profiles: { product: prodInit } }),
        prKind: "spec",
        baseReadFile: baseR,
        proposedReadFile: candR,
      }),
    ).toEqual({ ok: true, profiles: [{ profile: "product", action: "initialized", proposedScore: 80 }], errors: [] });

    expect(
      compareQualityRecordTransition({
        baseText: undefined,
        proposedText: JSON.stringify({ version: 1, profiles: { product: prodNoDec } }),
        prKind: "spec",
        baseReadFile: baseR,
        proposedReadFile: candR,
      }).ok,
    ).toBe(false);
    expect(
      compareQualityRecordTransition({
        baseText: baseVer,
        proposedText: JSON.stringify({ version: 1, profiles: { product: prodNoDec } }),
        prKind: "spec",
        baseReadFile: baseR,
        proposedReadFile: candR,
      }).ok,
    ).toBe(false);
    expect(
      compareQualityRecordTransition({
        baseText: baseVer,
        proposedText: JSON.stringify({ version: 1, profiles: {} }),
        prKind: "spec",
        baseReadFile: baseR,
        proposedReadFile: candR,
      }).ok,
    ).toBe(false);
  });

  test("compareQualityRecordTransition accepts spec refresh and profile removal with a top-level decision, and whole-file deletion without one", () => {
    expect(
      compareQualityRecordTransition({
        baseText: baseVer,
        proposedText: JSON.stringify({ version: 1, decision: "gate1#50", profiles: { product: prodNoDec } }),
        prKind: "spec",
        baseReadFile: baseR,
        proposedReadFile: candR,
      }),
    ).toEqual({
      ok: true,
      profiles: [{ profile: "product", action: "refreshed", baseScore: 80, proposedScore: 70 }],
      errors: [],
    });
    expect(
      compareQualityRecordTransition({
        baseText: baseVer,
        proposedText: JSON.stringify({ version: 1, decision: "gate1#51", profiles: {} }),
        prKind: "spec",
        baseReadFile: baseR,
        proposedReadFile: candR,
      }),
    ).toEqual({ ok: true, profiles: [{ profile: "product", action: "removed", baseScore: 80 }], errors: [] });
    expect(
      compareQualityRecordTransition({
        baseText: baseVer,
        proposedText: undefined,
        prKind: "spec",
        baseReadFile: baseR,
        proposedReadFile: candR,
      }),
    ).toEqual({ ok: true, profiles: [{ profile: "product", action: "removed", baseScore: 80 }], errors: [] });
  });

  test("compareQualityRecordTransition rejects failed receipts and corrupted approved-base bytes during spec refresh", () => {
    expect(
      compareQualityRecordTransition({
        baseText: baseVer,
        proposedText: JSON.stringify({
          version: 1,
          decision: "gate1#52",
          profiles: { product: { ...prodNoDec, receiptRef: { ...prodNoDec.receiptRef, verdict: "fail" } } },
        }),
        prKind: "spec",
        baseReadFile: baseR,
        proposedReadFile: candR,
      }).ok,
    ).toBe(false);
    const badBase = compareQualityRecordTransition({
      baseText: baseVer,
      proposedText: JSON.stringify({ version: 1, decision: "gate1#52", profiles: { product: prodNoDec } }),
      prKind: "spec",
      baseReadFile: candR,
      proposedReadFile: candR,
    });
    expect(badBase.ok).toBe(false);
    expect(badBase.errors.join("\n")).toContain("[approved-base]");
  });

  test("compareQualityRecordTransition accepts single-metric and dual-metric ticket tightening on legacy scalar records", () => {
    const legTight = JSON.stringify({ jscpdPct: 1.5, mutationScore: 85, qualityInputsHash: HASH_A });

    for (const good of [
      legTight,
      JSON.stringify({ jscpdPct: 1.5, mutationScore: 80, qualityInputsHash: HASH_A }),
      JSON.stringify({ jscpdPct: 2, mutationScore: 85, qualityInputsHash: HASH_A }),
    ]) {
      expect(
        compareQualityRecordTransition({
          baseText: legBase,
          proposedText: good,
          prKind: "ticket",
          baseReadFile: baseR,
          proposedReadFile: candR,
        }).ok,
      ).toBe(true);
    }
  });

  test("compareQualityRecordTransition refuses ticket PRs that lower the score, raise duplication, change the hash, decision, or schema, or create or delete a legacy scalar record", () => {
    const legacyFailCases: [string | undefined, string | undefined, string][] = [
      [legBase, JSON.stringify({ jscpdPct: 2, mutationScore: 75, qualityInputsHash: HASH_A }), "mutationScore lowered"],
      [legBase, JSON.stringify({ jscpdPct: 2.5, mutationScore: 80, qualityInputsHash: HASH_A }), "jscpdPct raised"],
      [legBase, JSON.stringify({ jscpdPct: 2, mutationScore: 80, qualityInputsHash: HASH_B }), "qualityInputsHash"],
      [
        legBase,
        JSON.stringify({ jscpdPct: 2, mutationScore: 80, qualityInputsHash: HASH_A, decision: "gate1#1" }),
        "legacy decision",
      ],
      [legBase, JSON.stringify({ version: 1, profiles: {} }), "changing quality record schema"],
      [legBase, verDoc, "changing quality record schema"],
      [undefined, legDec, "cannot create or delete"],
      [legBase, undefined, "cannot create or delete"],
    ];
    for (const [baseText, proposedText, expected] of legacyFailCases) {
      const res = compareQualityRecordTransition({
        baseText,
        proposedText,
        prKind: "ticket",
        baseReadFile: baseR,
        proposedReadFile: candR,
      });
      expect(res.ok, expected).toBe(false);
      expect(res.errors.join("\n"), expected).toContain(expected);
    }
  });

  test("compareQualityRecordTransition requires a decision for spec legacy init, refresh, and versioned-to-legacy migration, and accepts legacy records left unchanged, deleted, or migrated to a cited versioned record", () => {
    const legNoDec = JSON.stringify({ jscpdPct: 3, mutationScore: 70, qualityInputsHash: HASH_B });

    expect(
      compareQualityRecordTransition({
        baseText: undefined,
        proposedText: legNoDec,
        prKind: "spec",
        baseReadFile: baseR,
        proposedReadFile: candR,
      }).ok,
    ).toBe(false);
    expect(
      compareQualityRecordTransition({
        baseText: undefined,
        proposedText: legDec,
        prKind: "spec",
        baseReadFile: baseR,
        proposedReadFile: candR,
      }).ok,
    ).toBe(true);
    expect(
      compareQualityRecordTransition({
        baseText: legBase,
        proposedText: legBase,
        prKind: "spec",
        baseReadFile: baseR,
        proposedReadFile: candR,
      }).ok,
    ).toBe(true);
    expect(
      compareQualityRecordTransition({
        baseText: legBase,
        proposedText: legNoDec,
        prKind: "spec",
        baseReadFile: baseR,
        proposedReadFile: candR,
      }).ok,
    ).toBe(false);
    expect(
      compareQualityRecordTransition({
        baseText: legBase,
        proposedText: legDec,
        prKind: "spec",
        baseReadFile: baseR,
        proposedReadFile: candR,
      }).ok,
    ).toBe(true);
    expect(
      compareQualityRecordTransition({
        baseText: legBase,
        proposedText: undefined,
        prKind: "spec",
        baseReadFile: baseR,
        proposedReadFile: candR,
      }).ok,
    ).toBe(true);
    expect(
      compareQualityRecordTransition({
        baseText: legBase,
        proposedText: verDoc,
        prKind: "spec",
        baseReadFile: baseR,
        proposedReadFile: candR,
      }).ok,
    ).toBe(true);
    expect(
      compareQualityRecordTransition({
        baseText: verDoc,
        proposedText: legNoDec,
        prKind: "spec",
        baseReadFile: candR,
        proposedReadFile: candR,
      }).ok,
    ).toBe(false);
    expect(
      compareQualityRecordTransition({
        baseText: verDoc,
        proposedText: legDec,
        prKind: "spec",
        baseReadFile: candR,
        proposedReadFile: candR,
      }),
    ).toEqual({ ok: true, profiles: [{ profile: "product", action: "removed", baseScore: 80 }], errors: [] });
  });

  test("compareQualityRecordTransition validates approved-base versioned read-back when migrating versioned to legacy", () => {
    const badBaseToLegacy = compareQualityRecordTransition({
      baseText: verDoc,
      proposedText: legDec,
      prKind: "spec",
      baseReadFile: baseR,
      proposedReadFile: candR,
    });
    expect(badBaseToLegacy.ok).toBe(false);
    expect(badBaseToLegacy.errors.join("\n")).toContain("[approved-base]");
  });
});
