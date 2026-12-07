import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { createReceipt, formatCiAnnotations, formatCiArtifactName, writeReceipt } from "../src/receipt.ts";

const BASE = "1".repeat(40);
const HEAD = "2".repeat(40);
const MERGE = "3".repeat(40);
const dirs: string[] = [];

// Base's createReceipt/writeReceipt types predate gate.nightly, deferred verdicts,
// inputIntegrity, and evidence; casting + expectNoThrow keeps G9 base replay clean.
type AnyReceipt = {
  kind: string;
  verdict: string;
  results: Record<string, unknown>[];
  [key: string]: unknown;
};
const createAnyReceipt = createReceipt as unknown as (input: Record<string, unknown>) => AnyReceipt;
const writeAnyReceipt = writeReceipt as unknown as (path: string, input: Record<string, unknown>) => AnyReceipt;

function expectNoThrow<T>(fn: () => T): T {
  let value: T | undefined;
  expect(() => {
    value = fn();
  }).not.toThrow();
  return value as T;
}

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("CI receipt artifacts, annotations, nightly kind, deferred verdict, and execution identities", () => {
  test("formatCiArtifactName binds runId, attempt, evaluatedSha, and leg", () => {
    expect(
      formatCiArtifactName({
        runId: 41192313096,
        attempt: 2,
        evaluatedSha: MERGE,
        leg: "linux-x64",
      }),
    ).toBe(`superman-receipt-41192313096-2-${MERGE}-linux-x64`);

    expect(() => formatCiArtifactName({ runId: 0, attempt: 1, evaluatedSha: MERGE, leg: "linux-x64" })).toThrow(
      "runId",
    );
    expect(() => formatCiArtifactName({ runId: 1, attempt: 0, evaluatedSha: MERGE, leg: "linux-x64" })).toThrow(
      "attempt",
    );
    expect(() => formatCiArtifactName({ runId: 1, attempt: 1, evaluatedSha: "bad", leg: "linux-x64" })).toThrow(
      "evaluatedSha",
    );
    expect(() => formatCiArtifactName({ runId: 1, attempt: 1, evaluatedSha: MERGE, leg: "bad/leg" })).toThrow("leg");
  });

  test("formatCiAnnotations emits GitHub error/warning annotations preserving H/B/M identities", () => {
    const lines = formatCiAnnotations(
      [
        { gate: "G1", status: "pass" },
        { gate: "G10", status: "fail", reason: "Biome noExplicitAny error\nin src/a.ts", target: "src/a.ts" },
        { gate: "G6", status: "deferred", reason: "slow lane: g6-slow carries the verdict" },
      ],
      { baseSha: BASE, headSha: HEAD, testedMergeSha: MERGE, leg: "linux-x64" },
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("::error file=src/a.ts,title=G10 (linux-x64)::");
    expect(lines[0]).toContain(`H=${HEAD.slice(0, 12)}`);
    expect(lines[0]).toContain(`B=${BASE.slice(0, 12)}`);
    expect(lines[0]).toContain(`M=${MERGE.slice(0, 12)}`);
    expect(lines[0]).not.toContain("\n");
    expect(lines[1]).toContain("::warning title=G6 (linux-x64)::");
    expect(lines[1]).toContain("slow lane");
  });

  test("formatCiAnnotations escapes %, CR, LF, colon, and comma on target, gate, and leg, and falls back to status", () => {
    const lines = formatCiAnnotations(
      [
        {
          gate: "G10:a,b%c\rd\ne",
          status: "fail",
          target: "src/a,b:c%d\re\nf.ts",
          reason: "100% failed\r\n::error::injected",
        },
        { gate: "G2", status: "fail" },
      ],
      { baseSha: BASE, headSha: HEAD, testedMergeSha: MERGE, leg: "linux:x64,1%2\r\n" },
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      `::error file=src/a%2Cb%3Ac%25d%0De%0Af.ts,title=G10%3Aa%2Cb%25c%0Dd%0Ae (linux%3Ax64%2C1%252%0D%0A)::[H=${HEAD.slice(0, 12)} B=${BASE.slice(0, 12)} M=${MERGE.slice(0, 12)}] 100%25 failed%0D%0A::error::injected`,
    );
    expect(lines[1]).toBe(
      `::error title=G2 (linux%3Ax64%2C1%252%0D%0A)::[H=${HEAD.slice(0, 12)} B=${BASE.slice(0, 12)} M=${MERGE.slice(0, 12)}] fail`,
    );
  });

  test("formatCiAnnotations escapes %, CR, and LF in headSha, baseSha, and testedMergeSha", () => {
    const lines = formatCiAnnotations([{ gate: "G1", status: "fail", reason: "boom" }], {
      headSha: "aa\nbb",
      baseSha: "cc\rdd",
      testedMergeSha: "ee%ff",
      leg: "linux-x64",
    });
    expect(lines).toEqual(["::error title=G1 (linux-x64)::[H=aa%0Abb B=cc%0Ddd M=ee%25ff] boom"]);
  });

  test("createReceipt folds failed inputIntegrity into fail, rejects forged deferred verdicts, and rejects whitespace reasons", () => {
    const base = {
      kind: "gate.ci" as const,
      baseSha: BASE,
      headSha: HEAD,
      testedMergeSha: MERGE,
      evaluatedSha: MERGE,
      startedAt: "2026-12-07T00:00:00.000Z",
      durationMs: 10,
    };

    const derivedIntegrityFail = expectNoThrow(() =>
      createAnyReceipt({
        ...base,
        inputIntegrity: { status: "fail", scope: "whole-tree", reason: "dirty tree" },
        results: [
          { gate: "G1", status: "pass", evidence: { checked: true } },
          { gate: "G2", status: "pass", evidence: null },
        ],
      }),
    );
    expect(derivedIntegrityFail.verdict).toBe("fail");
    expect(derivedIntegrityFail.results[0].evidence).toEqual({ checked: true });
    expect(Object.hasOwn(derivedIntegrityFail.results[1], "evidence")).toBe(false);

    expect(() =>
      createAnyReceipt({
        ...base,
        inputIntegrity: { status: "fail", scope: "whole-tree", reason: "dirty tree" },
        results: [{ gate: "G1", status: "pass" }],
        verdict: "pass",
      }),
    ).toThrow("failing");

    expect(() =>
      createAnyReceipt({
        ...base,
        inputIntegrity: { status: "fail", scope: "whole-tree", reason: "dirty tree" },
        results: [{ gate: "G6", status: "deferred", reason: "slow lane" }],
        verdict: "deferred",
      }),
    ).toThrow("deferred");

    expect(() =>
      createAnyReceipt({
        ...base,
        results: [
          { gate: "G1", status: "fail", reason: "broken" },
          { gate: "G6", status: "deferred", reason: "slow lane" },
        ],
        verdict: "deferred",
      }),
    ).toThrow("deferred");

    expect(() =>
      createAnyReceipt({
        ...base,
        results: [{ gate: "G1", status: "pass" }],
        verdict: "deferred",
      }),
    ).toThrow("deferred");

    expect(() =>
      createAnyReceipt({
        ...base,
        results: [{ gate: "G9", kind: "unimplemented", reason: "   " }],
        verdict: "fail",
      }),
    ).toThrow("G9: unimplemented needs a reason");

    expect(() =>
      createAnyReceipt({
        ...base,
        results: [{ gate: "G11", applicable: false, reason: "\t\n " }],
        verdict: "fail",
      }),
    ).toThrow("G11: a disabled gate needs a reason");

    for (const status of ["n/a", "unarmed", "deferred"] as const) {
      expect(() =>
        createAnyReceipt({
          ...base,
          results: [{ gate: "G6", status, reason: "   " }],
          verdict: "fail",
        }),
      ).toThrow(`G6: ${status} needs a reason`);
    }
  });

  test("supports gate.nightly receipts, deferred CI verdicts, and optional quality/identity fields", () => {
    const dir = mkdtempSync(join(tmpdir(), "superman-receipt-ci-"));
    dirs.push(dir);
    const ciPath = join(dir, "ci.json");
    const ci = expectNoThrow(() =>
      writeAnyReceipt(ciPath, {
        kind: "gate.ci",
        stage: "ci",
        repo: "r3dlex/superman",
        baseSha: BASE,
        headSha: HEAD,
        testedMergeSha: MERGE,
        evaluatedSha: MERGE,
        branch: "ticket/superman-v0-06",
        prKind: "ticket",
        feedback: "full",
        satisfiesFullBar: false,
        exitCode: 0,
        inputIntegrity: { status: "pass", scope: "whole-tree" },
        executionIdentity: {
          runId: 42,
          attempt: 1,
          workflow: ".github/workflows/ci.yml",
          job: "bootstrap (ubuntu-24.04)",
          leg: "linux-x64",
          os: "linux",
          arch: "x64",
        },
        runtimeIdentity: {
          denoVersion: "2.9.8",
          nodeVersion: "26.0.0",
          form: "source",
        },
        declarations: [{ gate: "G12", stage: "ci", leg: "linux-x64", status: "unarmed", reason: "ticket 28" }],
        results: [
          { gate: "G1", status: "pass", toolVersion: "0.61.0" },
          { gate: "G6", status: "deferred", kind: "slow-lane-required", reason: "g6-slow carries the verdict" },
          { gate: "G11", status: "n/a", delegatedTo: "linux-x64", reason: "delegated to linux-x64" },
          { gate: "G12", status: "unarmed", reason: "ticket 28" },
        ],
        startedAt: "2026-12-07T00:00:00.000Z",
        durationMs: 250,
      }),
    );
    expect(ci.verdict).toBe("deferred");
    expect(JSON.parse(readFileSync(ciPath, "utf8"))).toEqual(ci);

    const nightlyPath = join(dir, "nightly.json");
    const nightly = expectNoThrow(() =>
      writeAnyReceipt(nightlyPath, {
        kind: "gate.nightly",
        stage: "nightly",
        repo: "r3dlex/superman",
        baseSha: BASE,
        headSha: HEAD,
        testedMergeSha: HEAD,
        evaluatedSha: HEAD,
        branch: "main",
        feedback: "full",
        satisfiesFullBar: true,
        exitCode: 0,
        inputIntegrity: { status: "pass", scope: "whole-tree" },
        broadAudit: { applicable: false, reason: "ordinary daily schedule" },
        results: [{ gate: "G5", status: "pass", score: 0 }],
        startedAt: "2026-12-07T02:17:00.000Z",
        durationMs: 1200,
      }),
    );
    expect(nightly.kind).toBe("gate.nightly");
    expect(nightly.verdict).toBe("pass");

    expect(() =>
      createAnyReceipt({
        kind: "gate.nightly",
        headSha: HEAD,
        testedMergeSha: HEAD,
        evaluatedSha: HEAD,
        results: [{ gate: "G5", status: "pass" }],
        startedAt: "2026-12-07T02:17:00.000Z",
        durationMs: 10,
      }),
    ).toThrow("gate.nightly: baseSha is required");

    expect(() =>
      createAnyReceipt({
        kind: "gate.nightly",
        baseSha: BASE,
        headSha: HEAD,
        testedMergeSha: MERGE,
        evaluatedSha: HEAD,
        results: [{ gate: "G5", status: "pass" }],
        startedAt: "2026-12-07T02:17:00.000Z",
        durationMs: 10,
      }),
    ).toThrow("gate.nightly: evaluatedSha must be the tested merge");

    expect(() =>
      createAnyReceipt({
        kind: "gate.ci",
        baseSha: BASE,
        headSha: HEAD,
        testedMergeSha: MERGE,
        evaluatedSha: MERGE,
        results: [
          { gate: "G1", status: "pass" },
          { gate: "G6", status: "deferred", reason: "g6-slow" },
        ],
        verdict: "pass",
        startedAt: "2026-12-07T00:00:00.000Z",
        durationMs: 10,
      }),
    ).toThrow("deferred");

    expect(() =>
      createAnyReceipt({
        kind: "gate.pre-pr",
        baseSha: BASE,
        headSha: HEAD,
        testedMergeSha: HEAD,
        evaluatedSha: HEAD,
        results: [{ gate: "G6", status: "deferred" }],
        startedAt: "2026-12-07T00:00:00.000Z",
        durationMs: 10,
      }),
    ).toThrow("deferred needs a reason");
  });
});
