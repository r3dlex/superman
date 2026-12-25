import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { createReceipt, type ReceiptInput, receiptDirectory, serializeReceipt, writeReceipt } from "../src/receipt.ts";

const BASE = "1".repeat(40);
const HEAD = "2".repeat(40);
const MERGE = "3".repeat(40);
const PRODUCER = "4".repeat(40);
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function input(): ReceiptInput {
  return {
    kind: "gate.pre-pr",
    repo: "r3dlex/superman",
    baseSha: BASE,
    headSha: HEAD,
    testedMergeSha: MERGE,
    evaluatedSha: MERGE,
    branch: "ticket/superman-v0-02",
    prKind: "ticket",
    tools: { superman: "0.1.0", node: "26.5.0" },
    results: [
      { gate: "G1", status: "pass", durationMs: 41 },
      {
        gate: "G2",
        status: "pass",
        target: "src/receipt.ts",
        durationMs: 50,
        cached: { key: "sha256-abc", tier: "local", producerSha: PRODUCER },
      },
      {
        gate: "G6",
        status: "fail",
        target: "src/receipt.ts",
        durationMs: 120,
        score: 74.1,
        baseScore: 80,
        survivors: [{ file: "src/x.ts", line: 12, mutator: "ConditionalExpression" }],
      },
    ],
    unarmed: [{ rule: "SUP-007", reason: "no tracked .trivyignore" }],
    verdict: "fail",
    startedAt: "2026-11-30T00:00:00.000Z",
    durationMs: 48210,
  };
}

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== "startedAt" && key !== "durationMs")
      .map(([key, entry]) => [key, redact(entry)]),
  );
}

test("the writer emits the golden receipt byte for byte", () => {
  const directory = mkdtempSync(join(tmpdir(), "superman-receipt-"));
  directories.push(directory);
  const path = join(directory, "receipt.json");
  writeReceipt(path, input());
  expect(readFileSync(path, "utf8")).toBe(
    readFileSync(new URL("./fixtures/receipt.golden.json", import.meta.url), "utf8"),
  );
});

test("two runs differ only in startedAt and durationMs", () => {
  const first = createReceipt({ ...input(), startedAt: "2026-11-30T00:00:00.000Z", durationMs: 1 });
  const second = createReceipt({ ...input(), startedAt: "2026-11-30T01:00:00.000Z", durationMs: 2 });
  expect(redact(second)).toEqual(redact(first));
  expect(serializeReceipt(second)).not.toBe(serializeReceipt(first));
});

test("every object key is sorted", () => {
  const receipt = createReceipt(input());
  const sorted = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) sorted(entry);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const keys = Object.keys(value);
    expect(keys).toEqual([...keys].sort());
    for (const key of keys) sorted((value as Record<string, unknown>)[key]);
  };
  sorted(JSON.parse(serializeReceipt(receipt)));
});

test("a disabled gate is n/a with a reason and never pass", () => {
  const receipt = createReceipt({
    ...input(),
    results: [{ gate: "G11", applicable: false, reason: "local pre-commit omits G11" }],
    verdict: "fail",
  });
  expect(receipt.results).toEqual([{ gate: "G11", status: "n/a", reason: "local pre-commit omits G11" }]);
  expect(() =>
    createReceipt({
      ...input(),
      results: [{ gate: "G11", applicable: false, status: "pass", reason: "local" }],
      verdict: "fail",
    }),
  ).toThrow("a disabled gate cannot be reported as pass");
});

test("a receipt with no applicable result cannot pass", () => {
  expect(() =>
    createReceipt({
      ...input(),
      results: [{ gate: "G11", applicable: false, reason: "local" }],
      verdict: "pass",
    }),
  ).toThrow("a receipt with no passing result cannot pass");
});

test("a missing tool or report is fail, never n/a", () => {
  const tool = createReceipt({
    ...input(),
    results: [{ gate: "G11", evidence: "missing-tool" }],
    verdict: "fail",
  });
  expect(tool.results).toEqual([{ gate: "G11", status: "fail", reason: "missing tool" }]);
  expect(() =>
    createReceipt({
      ...input(),
      results: [{ gate: "G11", evidence: "missing-report", status: "n/a", reason: "not generated" }],
      verdict: "fail",
    }),
  ).toThrow("missing-report cannot be reported as n/a");
});

test("a PR receipt requires a tested merge and evaluates it", () => {
  expect(() => createReceipt({ ...input(), testedMergeSha: undefined, evaluatedSha: HEAD })).toThrow(
    "testedMergeSha is required",
  );
  expect(() => createReceipt({ ...input(), evaluatedSha: HEAD })).toThrow("evaluatedSha must be the tested merge");
  expect(createReceipt(input())).toMatchObject({
    schema: "superman.receipt/1",
    baseSha: BASE,
    headSha: HEAD,
    testedMergeSha: MERGE,
    evaluatedSha: MERGE,
  });
});

test("a cached result and a fresh result for one target stay distinct", () => {
  const receipt = createReceipt(input());
  expect(receipt.results[1]).toMatchObject({ gate: "G2", target: "src/receipt.ts", cached: { tier: "local" } });
  expect(receipt.results[2]).toMatchObject({ gate: "G6", target: "src/receipt.ts", status: "fail" });
  expect(receipt.results[2].cached).toBeUndefined();
});

test("an empty receipt cannot pass", () => {
  expect(() => createReceipt({ ...input(), results: [], verdict: "pass" })).toThrow(
    "a receipt with no passing result cannot pass",
  );
  expect(createReceipt({ ...input(), results: [], verdict: "fail" }).verdict).toBe("fail");
});

test("a disabled gate without a reason and an applicable gate without a status are refused", () => {
  expect(() => createReceipt({ ...input(), results: [{ gate: "G11", applicable: false }], verdict: "fail" })).toThrow(
    "a disabled gate needs a reason",
  );
  expect(() => createReceipt({ ...input(), results: [{ gate: "G1" }], verdict: "fail" })).toThrow(
    "an applicable gate needs a status",
  );
  expect(() => createReceipt({ ...input(), results: [{ gate: "G1", status: "n/a" }], verdict: "fail" })).toThrow(
    "n/a needs a reason",
  );
});

test("an invalid commit id and a passing verdict over a failure are refused", () => {
  expect(() => createReceipt({ ...input(), baseSha: "not-a-sha" })).toThrow("baseSha is not a commit id");
  expect(() => createReceipt({ ...input(), results: [{ gate: "G1", status: "fail" }], verdict: "pass" })).toThrow(
    "a passing verdict cannot contain a failing result",
  );
});

test("writeReceipt refuses a receipt that does not validate against its schema", () => {
  const directory = mkdtempSync(join(tmpdir(), "superman-receipt-invalid-"));
  directories.push(directory);
  const bad = { ...input(), kind: "doctor" as const, prKind: "bogus" as "ticket" };
  expect(() => writeReceipt(join(directory, "bad.json"), bad)).toThrow("invalid receipt");
});

test("writeReceipt writes no file for a receipt that does not validate against its schema", () => {
  const directory = mkdtempSync(join(tmpdir(), "superman-receipt-invalid-"));
  directories.push(directory);
  const bad = { ...input(), kind: "doctor" as const, prKind: "bogus" as "ticket" };
  const path = join(directory, "nested", "bad.json");
  expect(() => writeReceipt(path, bad)).toThrow("invalid receipt");
  expect(existsSync(path)).toBe(false);
  expect(existsSync(join(directory, "nested"))).toBe(false);
});

test("SHA validation anchors both ends, accepts SHA-256, and enforces gate.ci commit ids", () => {
  const sha256 = "abcdef01".repeat(8);
  const ci = createReceipt({
    ...input(),
    kind: "gate.ci",
    baseSha: sha256,
    headSha: sha256,
    testedMergeSha: sha256,
    evaluatedSha: sha256,
    verdict: undefined,
    results: [{ gate: "G1", status: "pass" }],
  });
  expect(ci.verdict).toBe("pass");
  expect(ci.baseSha).toBe(sha256);

  for (const badSha of [`x${BASE}`, `${BASE}x`, "A".repeat(40), "a".repeat(39), "a".repeat(63)]) {
    expect(() => createReceipt({ ...input(), baseSha: badSha })).toThrow("baseSha is not a commit id");
  }
  expect(() => createReceipt({ ...input(), kind: "gate.ci", baseSha: undefined })).toThrow(
    "gate.ci: baseSha is required",
  );
  expect(() => createReceipt({ ...input(), kind: "gate.ci", headSha: undefined })).toThrow(
    "gate.ci: headSha is required",
  );
});

test("result mapping handles missing-report, explicit fail/n-a/unarmed statuses, derived verdicts, and optional fields", () => {
  const report = createReceipt({
    kind: "doctor",
    results: [
      { gate: "G11", evidence: "missing-report" },
      { gate: "G10", evidence: "missing-tool", status: "fail", durationMs: 5 },
      { gate: "G7", applicable: false, status: "n/a", reason: "not enabled" },
      { gate: "G3", status: "unarmed", reason: "no rules" },
    ],
    feedback: "partial",
    exitCode: 1,
    mergeReady: { pr: 7 },
    startedAt: "2026-11-30T00:00:00.000Z",
    durationMs: 12,
  } as ReceiptInput);
  expect(report.verdict).toBe("fail");
  expect(report.feedback).toBe("partial");
  expect(report.exitCode).toBe(1);
  expect((report as Record<string, unknown>).mergeReady).toEqual({ pr: 7 });
  expect(report.results).toEqual([
    { gate: "G11", status: "fail", reason: "missing report" },
    { gate: "G10", durationMs: 5, status: "fail", reason: "missing tool" },
    { gate: "G7", status: "n/a", reason: "not enabled" },
    { gate: "G3", status: "unarmed", reason: "no rules" },
  ]);
  for (const absent of [
    "repo",
    "baseSha",
    "headSha",
    "testedMergeSha",
    "evaluatedSha",
    "branch",
    "prKind",
    "tools",
    "unarmed",
  ]) {
    expect(Object.hasOwn(report, absent)).toBe(false);
  }
  expect(() => createReceipt({ ...input(), results: [{ gate: "G3", status: "unarmed" }], verdict: "fail" })).toThrow(
    "G3: unarmed needs a reason",
  );
});

test("writeReceipt creates nested parent directories and receiptDirectory resolves gitPath against cwd", () => {
  const directory = mkdtempSync(join(tmpdir(), "superman-receipt-nested-"));
  directories.push(directory);
  const nestedPath = join(directory, "deep", "dir", "receipt.json");
  const written = writeReceipt(nestedPath, {
    kind: "doctor",
    results: [{ gate: "G1", status: "pass" }],
    startedAt: "2026-11-30T00:00:00.000Z",
    durationMs: 1,
  });
  expect(written.verdict).toBe("pass");
  expect(JSON.parse(readFileSync(nestedPath, "utf8"))).toEqual(written);
  expect(receiptDirectory("/repo/worktree", ".git/superman/receipts")).toBe("/repo/worktree/.git/superman/receipts");
});

test("receipt supports behaviorReplay, refactorReplay, and fail-closed unimplemented result kind (GC03)", () => {
  const directory = mkdtempSync(join(tmpdir(), "superman-receipt-replay-"));
  directories.push(directory);
  const hash = "a".repeat(64);
  const behaviorPath = join(directory, "behavior.json");
  const behavior = writeReceipt(
    behaviorPath,
    Object.assign(input(), {
      results: [{ gate: "G9", status: "pass" as const }],
      behaviorReplay: {
        baseSha: BASE,
        candidateSha: HEAD,
        tests: ["test/feature.test.ts"],
        testInputs: ["test/feature.test.ts"],
        testInputsHash: hash,
        baseOutcome: {
          status: "feature-red" as const,
          classification: "assertion" as const,
          total: 1,
          passed: 0,
          failed: 1,
          skipped: 0,
          pending: 0,
          todo: 0,
          suites: 1,
          failedSuites: 1,
        },
        candidateOutcome: {
          status: "pass" as const,
          total: 1,
          passed: 1,
          failed: 0,
          skipped: 0,
          pending: 0,
          todo: 0,
          suites: 1,
          failedSuites: 0,
        },
      },
      verdict: "pass" as const,
    }),
  );
  expect((behavior as Record<string, unknown>).behaviorReplay).toMatchObject({
    testInputsHash: hash,
    baseOutcome: { classification: "assertion" },
  });

  const unimplPath = join(directory, "unimpl.json");
  const unimpl = writeReceipt(
    unimplPath,
    Object.assign(input(), {
      results: [
        Object.assign(
          { gate: "G9" },
          { kind: "unimplemented" as const, reason: "approved-base replay unsupported for custom runner" },
        ),
      ],
      verdict: "fail" as const,
    }),
  );
  expect(unimpl.results).toEqual([
    {
      gate: "G9",
      status: "fail",
      kind: "unimplemented",
      reason: "approved-base replay unsupported for custom runner",
    },
  ]);

  const unimplExplicit = createReceipt(
    Object.assign(input(), {
      results: [
        Object.assign(
          { gate: "G9", status: "fail" as const, durationMs: 3 },
          { kind: "unimplemented" as const, reason: "missing replay path" },
        ),
      ],
      verdict: "fail" as const,
    }),
  );
  expect(unimplExplicit.results).toEqual([
    { gate: "G9", durationMs: 3, status: "fail", kind: "unimplemented", reason: "missing replay path" },
  ]);

  const refactorPath = join(directory, "refactor.json");
  const refactor = writeReceipt(
    refactorPath,
    Object.assign(input(), {
      results: [{ gate: "G9", status: "pass" as const }],
      refactorReplay: {
        baseSha: BASE,
        candidateSha: HEAD,
        commits: [{ sha: HEAD, status: "pass" as const }],
      },
      verdict: "pass" as const,
    }),
  );
  expect((refactor as Record<string, unknown>).refactorReplay).toMatchObject({
    commits: [{ sha: HEAD, status: "pass" }],
  });

  expect(() =>
    createReceipt(
      Object.assign(input(), {
        results: [
          Object.assign({ gate: "G9", status: "pass" as const }, { kind: "unimplemented" as const, reason: "missing" }),
        ],
        verdict: "fail" as const,
      }),
    ),
  ).toThrow("G9: unimplemented cannot be reported as pass");
  expect(() =>
    createReceipt(
      Object.assign(input(), {
        results: [
          Object.assign({ gate: "G9", status: "n/a" as const }, { kind: "unimplemented" as const, reason: "missing" }),
        ],
        verdict: "fail" as const,
      }),
    ),
  ).toThrow("G9: unimplemented cannot be reported as n/a");
  expect(() =>
    createReceipt(
      Object.assign(input(), {
        results: [Object.assign({ gate: "G9" }, { kind: "unimplemented" as const })],
        verdict: "fail" as const,
      }),
    ),
  ).toThrow("G9: unimplemented needs a reason");

  for (const absent of ["behaviorReplay", "refactorReplay"]) {
    expect(Object.hasOwn(unimpl, absent)).toBe(false);
  }
});

test("writeReceipt validates top-level and mergeReady versionBump records against receipt.v1.json", () => {
  const directory = mkdtempSync(join(tmpdir(), "superman-receipt-vb-"));
  directories.push(directory);
  const versionBump = {
    bumpClass: "minor" as const,
    rationale: "Adds PR-carried version-bump protocol.",
    declarationDigest: "a".repeat(64),
    baseVersion: "0.1.0",
    headVersion: "0.2.0",
    expectedHeadVersion: "0.2.0",
    matches: true,
    derivedSynced: true,
  };
  const ciPath = join(directory, "gate-ci.json");
  const ciInput: ReceiptInput = Object.assign(
    {
      ...input(),
      kind: "gate.ci" as const,
      results: [{ gate: "G8", status: "pass" as const }],
      verdict: "pass" as const,
    },
    { versionBump },
  );
  const ciReceipt = writeReceipt(ciPath, ciInput);
  expect((ciReceipt as unknown as Record<string, unknown>).versionBump).toEqual(versionBump);

  const mrPath = join(directory, "merge-ready.json");
  const mrReceipt = writeReceipt(mrPath, {
    kind: "merge-ready",
    repo: "r3dlex/superman",
    branch: "ticket/superman-v0-81",
    prKind: "ticket",
    headSha: HEAD,
    baseSha: BASE,
    testedMergeSha: MERGE,
    results: [{ gate: "§9.2 condition 8", status: "pass" }],
    verdict: "pass",
    mergeReady: Object.assign(
      {
        pr: 81,
        author: "r3dlex-superman-bot[bot]",
        currentBaseSha: BASE,
        baseFreshness: "strict" as const,
        checks: [],
      },
      { versionBump: { ...versionBump, reviewedDeclarationMatches: true } },
    ),
    startedAt: "2026-12-24T23:00:00.000Z",
    durationMs: 12,
  });
  expect((mrReceipt.mergeReady as Record<string, unknown>).versionBump).toMatchObject({
    bumpClass: "minor",
    reviewedDeclarationMatches: true,
  });
});
