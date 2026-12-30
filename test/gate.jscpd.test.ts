import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test, vi } from "vitest";
import {
  detectSourceIgnoreRange,
  evaluateFullCorpusDuplication,
  validateJscpdConfig,
  validateJscpdReport,
} from "../src/gates/jscpd.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeWorkspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "superman-jscpd-"));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

function validReport(
  snapshot: string,
  overrides?: Partial<{
    sources: number;
    lines: number;
    tokens: number;
    duplicatedLines: number;
    duplicatedTokens: number;
    percentage: number;
    percentageTokens: number;
    clones: Record<string, unknown>[];
    detectionDate: string;
  }>,
) {
  const sources = overrides?.sources ?? 2;
  const lines = overrides?.lines ?? 40;
  const tokens = overrides?.tokens ?? 200;
  const duplicatedLines = overrides?.duplicatedLines ?? 0;
  const duplicatedTokens = overrides?.duplicatedTokens ?? 0;
  const percentage = overrides?.percentage ?? (lines ? Number(((100 * duplicatedLines) / lines).toFixed(2)) : 0);
  const percentageTokens =
    overrides?.percentageTokens ?? (tokens ? Number(((100 * duplicatedTokens) / tokens).toFixed(2)) : 0);
  const clones = overrides?.clones ?? [];
  const total = {
    clones: clones.length,
    duplicatedLines,
    duplicatedTokens,
    lines,
    newClones: 0,
    newDuplicatedLines: 0,
    percentage,
    percentageTokens,
    sources,
    tokens,
  };
  return {
    duplicates: clones,
    statistics: {
      detectionDate: overrides?.detectionDate ?? new Date().toISOString(),
      formats: sources === 0 ? {} : { typescript: { ...total } },
      total,
    },
    _snapshot: snapshot,
  };
}

const DUPLICATE_BLOCK = [
  "export function computeScore(alpha: number, beta: number, gamma: number): number {",
  "  const first = alpha * 3 + beta * 5;",
  "  const second = gamma * 7 - alpha * 2;",
  "  const third = first * second + beta;",
  "  const fourth = third - gamma * 11;",
  "  const fifth = fourth + alpha * 13;",
  "  const sixth = fifth - beta * 17;",
  "  return sixth + gamma * 19;",
  "}",
].join("\n");

const UNIQUE_ALPHA = [
  "export function alphaSummary(input: readonly number[]): number {",
  "  let total = 0;",
  "  for (const item of input) {",
  "    total += item * 2 + 1;",
  "  }",
  "  return total;",
  "}",
  'export const ALPHA_LABEL = "alpha-unique";',
].join("\n");

const UNIQUE_BETA = [
  "export function betaTransform(entries: ReadonlyMap<string, number>): string[] {",
  "  const labels: string[] = [];",
  "  for (const [key, count] of entries) {",
  '    labels.push(key + "=" + String(count));',
  "  }",
  "  return labels.sort();",
  "}",
  'export const BETA_LABEL = "beta-unique";',
].join("\n");

const JSCPD_FLOOR_CONFIG = JSON.stringify({ minTokens: 50, minLines: 5 });

const WRAPPED_IGNORE_MARKERS: ReadonlyArray<readonly [string, string, string]> = [
  ["double-quoted", 'const start = "jscpd:ignore-start";', 'const end = "jscpd:ignore-end";'],
  ["single-quoted", "const start = 'jscpd:ignore-start';", "const end = 'jscpd:ignore-end';"],
  ["template-literal", "const start = `jscpd:ignore-start`;", "const end = `jscpd:ignore-end`;"],
  ["hash-prefixed", "# jscpd:ignore-start", "# jscpd:ignore-end"],
  ["regex-literal", "const start = /jscpd:ignore-start/;", "const end = /jscpd:ignore-end/;"],
];

describe("G5 jscpd config, ignore-range detection, and full-corpus report validation", () => {
  test("validates .jscpd.json clone floors and refuses threshold or ignore fields", () => {
    expect(validateJscpdConfig({ minTokens: 50, minLines: 5 }, { minTokens: 50, minLines: 5 })).toEqual({
      ok: true,
      errors: [],
    });
    expect(validateJscpdConfig({ minTokens: 40, minLines: 5 }, { minTokens: 50, minLines: 5 }).ok).toBe(false);
    expect(validateJscpdConfig({ minTokens: 50, minLines: 3 }, { minTokens: 50, minLines: 5 }).ok).toBe(false);
    expect(validateJscpdConfig({ minTokens: 50, minLines: 5, threshold: 10 }, { minTokens: 50, minLines: 5 }).ok).toBe(
      false,
    );
    expect(
      validateJscpdConfig({ minTokens: 50, minLines: 5, ignore: ["src/**"] }, { minTokens: 50, minLines: 5 }).ok,
    ).toBe(false);
    expect(
      validateJscpdConfig({ minTokens: 50, minLines: 5, ignorePattern: ["foo"] }, { minTokens: 50, minLines: 5 }).ok,
    ).toBe(false);
  });

  test("detects paired and unpaired source-level jscpd ignore markers anywhere in source", () => {
    expect(detectSourceIgnoreRange("const a = 1;\n")).toBe(false);
    expect(detectSourceIgnoreRange('const x = "ignore-start ignore-end";\n')).toBe(false);
    expect(detectSourceIgnoreRange('const x = "jscpd:ignore-other";\n')).toBe(false);
    expect(detectSourceIgnoreRange("const start = 1;\nconst end = 2;\n")).toBe(false);

    const forbiddenSamples = [
      "// jscpd:ignore-start\nconst a = 1;\n// jscpd:ignore-end\n",
      "// jscpd:ignore-start\nconst a = 1;\n",
      "// jscpd:ignore-end\nconst a = 1;\n",
      "/* jscpd:ignore-start */\nconst a = 1;\n/* jscpd:ignore-end */\n",
      "/* jscpd:ignore-start jscpd:ignore-end */\nconst a = 1;\n",
      "/* jscpd:ignore-start\nconst a = 1;\n",
      "/* jscpd:ignore-end */\nconst a = 1;\n",
      'const s = "jscpd:ignore-start";\nconst a = 1;\nconst e = "jscpd:ignore-end";\n',
      'const s = "jscpd:ignore-start";\n',
      'const e = "jscpd:ignore-end";\n',
      "const s = 'jscpd:ignore-start';\nconst a = 1;\nconst e = 'jscpd:ignore-end';\n",
      "const s = 'jscpd:ignore-start';\n",
      "const e = 'jscpd:ignore-end';\n",
      "const s = `jscpd:ignore-start`;\nconst a = 1;\nconst e = `jscpd:ignore-end`;\n",
      "const s = `jscpd:ignore-start`;\n",
      "const e = `jscpd:ignore-end`;\n",
      "# jscpd:ignore-start\nconst a = 1;\n# jscpd:ignore-end\n",
      "# jscpd:ignore-start\nconst a = 1;\n",
      "# jscpd:ignore-end\nconst a = 1;\n",
      "const s = /jscpd:ignore-start/;\nconst a = 1;\nconst e = /jscpd:ignore-end/;\n",
      "const s = /jscpd:ignore-start/;\n",
      "const e = /jscpd:ignore-end/;\n",
      "jscpd:ignore-start\nconst a = 1;\njscpd:ignore-end\n",
      "jscpd:ignore-start\n",
      "jscpd:ignore-end\n",
      "const a = 1;\r\n// jscpd:ignore-start\r\n",
      "const a = 1;\0jscpd:ignore-start\n",
    ];
    for (const sample of forbiddenSamples) {
      expect(detectSourceIgnoreRange(sample), sample).toBe(true);
    }

    expect(detectSourceIgnoreRange(readFileSync(new URL("../src/gates/jscpd.ts", import.meta.url), "utf8"))).toBe(
      false,
    );
  });

  test("real jscpd refuses duplicate blocks wrapped in string-literal, template-literal, hash, or regex ignore markers", async () => {
    const bootstrap = JSON.parse(readFileSync(new URL("../.superman/ci/bootstrap.json", import.meta.url), "utf8")) as {
      tools: { jscpd: string };
    };
    const expectedVersion = bootstrap.tools.jscpd;
    const repoBin = fileURLToPath(new URL("../node_modules/.bin", import.meta.url));
    const env = { ...process.env, PATH: process.env.PATH ? `${repoBin}:${process.env.PATH}` : repoBin };
    const baseFiles = {
      "package.json": "{}",
      ".jscpd.json": JSCPD_FLOOR_CONFIG,
      "src/a.ts": `${UNIQUE_ALPHA}\n\n${DUPLICATE_BLOCK}\n`,
    };
    const runReal = (bSource: string) =>
      evaluateFullCorpusDuplication({
        snapshot: makeWorkspace({ ...baseFiles, "src/b.ts": bSource }),
        corpusFiles: ["src/a.ts", "src/b.ts"],
        expectedVersion,
        baselinePct: 0,
        host: nodeHost(),
        env,
      });

    const plainRes = await runReal(`${UNIQUE_BETA}\n\n${DUPLICATE_BLOCK}\n`);
    expect(plainRes.ok).toBe(false);
    if (!plainRes.ok) {
      expect(plainRes.kind).toBe("policy-refusal");
      expect(plainRes.reason).toContain("full-corpus duplication regression");
      expect(plainRes.toolVersion).toBe(expectedVersion);
    }

    for (const [label, startMarker, endMarker] of WRAPPED_IGNORE_MARKERS) {
      const res = await runReal(`${UNIQUE_BETA}\n\n${startMarker}\n${DUPLICATE_BLOCK}\n${endMarker}\n`);
      expect(res, label).toEqual({
        ok: false,
        kind: "policy-refusal",
        reason: "G5: source-level jscpd ignore range is forbidden: src/b.ts",
      });
    }
  });

  test("rejects partial/undersized corpus, clipped percentage, and clone escaping corpus", () => {
    const body = "export const a = 1;\n".repeat(10);
    const snap = makeWorkspace({ "src/a.ts": body, "src/b.ts": body });
    const partial = validReport(snap, { sources: 1 });
    delete (partial as Record<string, unknown>)._snapshot;
    const partialRes = validateJscpdReport({
      report: partial,
      snapshot: snap,
      corpusFiles: ["src/a.ts", "src/b.ts"],
    });
    expect(partialRes.ok).toBe(false);
    if (!partialRes.ok) expect(partialRes.reason).toContain("corpus");

    const clipped = validReport(snap, {
      sources: 2,
      lines: 20,
      tokens: 120,
      duplicatedLines: 10,
      duplicatedTokens: 60,
      percentage: 10,
      percentageTokens: 50,
    });
    delete (clipped as Record<string, unknown>)._snapshot;
    const clippedRes = validateJscpdReport({
      report: clipped,
      snapshot: snap,
      corpusFiles: ["src/a.ts", "src/b.ts"],
    });
    expect(clippedRes.ok).toBe(false);
    if (!clippedRes.ok) expect(clippedRes.reason).toContain("clipped");

    const escaped = validReport(snap, {
      sources: 2,
      lines: 20,
      tokens: 120,
      duplicatedLines: 5,
      duplicatedTokens: 50,
      clones: [
        {
          firstFile: {
            name: join(snap, "src/a.ts"),
            start: 1,
            end: 5,
            startLoc: { line: 1, column: 1, position: 0 },
            endLoc: { line: 5, column: 1, position: 80 },
          },
          secondFile: {
            name: join(snap, "src/outside.ts"),
            start: 1,
            end: 5,
            startLoc: { line: 1, column: 1, position: 0 },
            endLoc: { line: 5, column: 1, position: 80 },
          },
          format: "typescript",
          fragment: "export const a = 1;",
          isNew: false,
          kind: "exact",
          lines: 5,
          tokens: 50,
        },
      ],
    });
    writeFileSync(join(snap, "src/outside.ts"), body, "utf8");
    delete (escaped as Record<string, unknown>)._snapshot;
    const escapedRes = validateJscpdReport({
      report: escaped,
      snapshot: snap,
      corpusFiles: ["src/a.ts", "src/b.ts"],
    });
    expect(escapedRes.ok).toBe(false);
    if (!escapedRes.ok) expect(escapedRes.reason).toContain("escaped");
  });

  function setupDuplicatedBaselineFixture() {
    const body = "export function duplicated(x: number): number {\n  return x + 1;\n}\n".repeat(4);
    const snap = makeWorkspace({
      ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5 }),
      "src/changed.ts": body,
      "src/unchanged.ts": body,
    });
    const clone = {
      firstFile: {
        name: join(snap, "src/changed.ts"),
        start: 1,
        end: 6,
        startLoc: { line: 1, column: 1, position: 0 },
        endLoc: { line: 6, column: 1, position: 80 },
      },
      secondFile: {
        name: join(snap, "src/unchanged.ts"),
        start: 1,
        end: 6,
        startLoc: { line: 1, column: 1, position: 0 },
        endLoc: { line: 6, column: 1, position: 80 },
      },
      format: "typescript",
      fragment: body.slice(0, 60),
      isNew: false,
      kind: "exact",
      lines: 6,
      tokens: 60,
    };
    const reportObj = validReport(snap, {
      sources: 2,
      lines: 24,
      tokens: 160,
      duplicatedLines: 6,
      duplicatedTokens: 60,
      percentage: 25,
      percentageTokens: 37.5,
      clones: [clone],
    });
    delete (reportObj as Record<string, unknown>)._snapshot;
    const makeHost = () =>
      responderHost(
        [
          [({ args }) => args.includes("--version"), { stdout: "jscpd 5.4.2\n" }],
          [
            ({ args }) => args.includes("jscpd"),
            (call) => {
              const outIdx = call.args.indexOf("--output");
              const outDir = call.args[outIdx + 1];
              mkdirSync(outDir, { recursive: true });
              writeFileSync(join(outDir, "jscpd-report.json"), JSON.stringify(reportObj), "utf8");
              return { status: 0, stdout: "" };
            },
          ],
        ],
        snap,
      );
    return { snap, makeHost };
  }

  test("evaluateFullCorpusDuplication fails when total duplication percentage exceeds a 20 percent approved baseline", async () => {
    const { snap, makeHost } = setupDuplicatedBaselineFixture();
    const regressed = await evaluateFullCorpusDuplication({
      snapshot: snap,
      corpusFiles: ["src/changed.ts", "src/unchanged.ts"],
      expectedVersion: "5.4.2",
      baselinePct: 20,
      host: makeHost().host,
    });
    expect(regressed.ok).toBe(false);
    if (!regressed.ok) {
      expect(regressed.reason).toContain("regression");
      expect(regressed.toolVersion).toBe("5.4.2");
    }
  });

  test("evaluateFullCorpusDuplication fails when total duplication percentage exceeds a 0 percent approved baseline", async () => {
    const { snap, makeHost } = setupDuplicatedBaselineFixture();
    const zeroBaselineRegressed = await evaluateFullCorpusDuplication({
      snapshot: snap,
      corpusFiles: ["src/changed.ts", "src/unchanged.ts"],
      expectedVersion: "5.4.2",
      baselinePct: 0,
      host: makeHost().host,
    });
    expect(zeroBaselineRegressed).toEqual({
      ok: false,
      kind: "policy-refusal",
      reason: "G5: full-corpus duplication regression 25% > approved 0%",
      toolVersion: "5.4.2",
    });
  });

  test("evaluateFullCorpusDuplication passes when total duplication percentage matches a non-zero 25 percent approved baseline", async () => {
    const { snap, makeHost } = setupDuplicatedBaselineFixture();
    const nonZeroBaseline = await evaluateFullCorpusDuplication({
      snapshot: snap,
      corpusFiles: ["src/changed.ts", "src/unchanged.ts"],
      expectedVersion: "5.4.2",
      baselinePct: 25,
      host: makeHost().host,
    });
    expect(nonZeroBaseline.ok).toBe(true);
    if (nonZeroBaseline.ok) {
      expect(nonZeroBaseline.percentage).toBe(25);
      expect(nonZeroBaseline.clones).toHaveLength(1);
      expect(nonZeroBaseline.clones[0]).toMatchObject({
        firstFile: { name: "src/changed.ts", start: 1, end: 6 },
        secondFile: { name: "src/unchanged.ts", start: 1, end: 6 },
        lines: 6,
        tokens: 60,
      });
      expect(nonZeroBaseline.toolVersion).toBe("5.4.2");
    }
  });

  test("handles below-clone-floor small files via complexity control count and rejects missing report or wrong pin", async () => {
    const snap = makeWorkspace({
      ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5 }),
      "src/small.ts": "export const x = 1;\n",
      "src/big.ts": "export function big(a: number): number {\n  return a * 2;\n}\n".repeat(5),
    });
    const scanReport = validReport(snap, { sources: 1, lines: 15, tokens: 100 });
    delete (scanReport as Record<string, unknown>)._snapshot;
    const controlReport = {
      summary: {
        by: "complexity",
        totalFiles: 2,
        totalFolders: 1,
        folders: [],
        files: [
          {
            path: join(snap, "src/small.ts"),
            format: "typescript",
            bytes: 20,
            complexity: 1,
            duplicatedLines: 0,
            duplicatedTokens: 0,
            lines: 1,
            tokens: 5,
          },
          {
            path: join(snap, "src/big.ts"),
            format: "typescript",
            bytes: 250,
            complexity: 5,
            duplicatedLines: 0,
            duplicatedTokens: 0,
            lines: 15,
            tokens: 100,
          },
        ],
      },
    };
    const { host, calls } = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "jscpd 5.4.2\n" }],
        [
          ({ args }) => args.includes("--complexity"),
          (call) => {
            const outDir = call.args[call.args.indexOf("--output") + 1];
            mkdirSync(outDir, { recursive: true });
            writeFileSync(join(outDir, "jscpd-complexity.json"), JSON.stringify(controlReport), "utf8");
            return { status: 0 };
          },
        ],
        [
          ({ args }) => args.includes("jscpd"),
          (call) => {
            const outDir = call.args[call.args.indexOf("--output") + 1];
            mkdirSync(outDir, { recursive: true });
            writeFileSync(join(outDir, "jscpd-report.json"), JSON.stringify(scanReport), "utf8");
            return { status: 0 };
          },
        ],
      ],
      snap,
    );
    const okRes = await evaluateFullCorpusDuplication({
      snapshot: snap,
      corpusFiles: ["src/big.ts", "src/small.ts"],
      expectedVersion: "5.4.2",
      baselinePct: 0,
      host,
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.belowFloor).toEqual([{ file: "src/small.ts", tokens: 5, lines: 1 }]);
      expect(okRes.sources).toBe(2);
    }
    const expectedMaxBytes = String(
      Math.max(readFileSync(join(snap, "src/big.ts")).length, readFileSync(join(snap, "src/small.ts")).length),
    );
    const scanCall = calls.find(
      (c) => c.args.includes("jscpd") && !c.args.includes("--version") && !c.args.includes("--complexity"),
    );
    const ctrlCall = calls.find((c) => c.args.includes("--complexity"));
    expect(scanCall?.args[scanCall.args.indexOf("--max-size") + 1]).toBe(expectedMaxBytes);
    expect(ctrlCall?.args[ctrlCall.args.indexOf("--max-size") + 1]).toBe(expectedMaxBytes);

    const wrongPin = responderHost([[({ args }) => args.includes("--version"), { stdout: "jscpd 9.9.9\n" }]], snap);
    const pinRes = await evaluateFullCorpusDuplication({
      snapshot: snap,
      corpusFiles: ["src/big.ts", "src/small.ts"],
      expectedVersion: "5.4.2",
      baselinePct: 0,
      host: wrongPin.host,
    });
    expect(pinRes.ok).toBe(false);
    if (!pinRes.ok) expect(pinRes.reason).toContain("pin");
  });

  test("evaluateFullCorpusDuplication fails as policy-refusal on an empty corpus", async () => {
    const body = "export const a = 1;\n".repeat(10);
    const snap = makeWorkspace({
      ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5 }),
      "src/a.ts": body,
    });

    const emptyRes = await evaluateFullCorpusDuplication({
      snapshot: snap,
      corpusFiles: [],
      expectedVersion: "5.4.2",
      host: responderHost([], snap).host,
    });
    expect(emptyRes).toEqual({
      ok: false,
      kind: "policy-refusal",
      reason: "G5: empty duplication corpus is forbidden",
    });
  });

  test("evaluateFullCorpusDuplication removes pre-existing stale jscpd-report.json before scanning", async () => {
    const body = "export const a = 1;\n".repeat(10);
    const snap = makeWorkspace({
      ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5 }),
      "src/a.ts": body,
    });

    const staleOutDir = join(snap, ".superman-ci", "duplication");
    mkdirSync(staleOutDir, { recursive: true });
    const oldReport = validReport(snap, { sources: 1, lines: 10, tokens: 60 });
    delete (oldReport as Record<string, unknown>)._snapshot;
    writeFileSync(join(staleOutDir, "jscpd-report.json"), JSON.stringify(oldReport), "utf8");
    const noWriteHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "jscpd 5.4.2\n" }],
        [({ args }) => args.includes("jscpd"), { status: 0, stdout: "" }],
      ],
      snap,
    );
    const missingAfterClean = await evaluateFullCorpusDuplication({
      snapshot: snap,
      corpusFiles: ["src/a.ts"],
      expectedVersion: "5.4.2",
      host: noWriteHost.host,
    });
    expect(missingAfterClean.ok).toBe(false);
    if (!missingAfterClean.ok) {
      expect(missingAfterClean.kind).toBe("incomplete-report");
      expect(missingAfterClean.reason).toContain("missing jscpd-report.json");
    }
  });

  test("evaluateFullCorpusDuplication rejects stale detectionDate below startedMs minus 1000ms and accepts exact boundary", async () => {
    const body = "export const a = 1;\n".repeat(10);
    const snap = makeWorkspace({
      ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5 }),
      "src/a.ts": body,
    });

    const fixedNow = () => new Date("2026-12-07T12:00:00.000Z");
    const staleDateReport = validReport(snap, {
      sources: 1,
      lines: 10,
      tokens: 60,
      detectionDate: "2026-12-07T11:59:58.000Z",
    });
    delete (staleDateReport as Record<string, unknown>)._snapshot;
    const staleHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "jscpd 5.4.2\n" }],
        [
          ({ args }) => args.includes("jscpd"),
          (call) => {
            const outDir = call.args[call.args.indexOf("--output") + 1];
            writeFileSync(join(outDir, "jscpd-report.json"), JSON.stringify(staleDateReport), "utf8");
            return { status: 0 };
          },
        ],
      ],
      snap,
    );
    const staleRes = await evaluateFullCorpusDuplication({
      snapshot: snap,
      corpusFiles: ["src/a.ts"],
      expectedVersion: "5.4.2",
      host: staleHost.host,
      now: fixedNow,
    });
    expect(staleRes.ok).toBe(false);
    if (!staleRes.ok) {
      expect(staleRes.kind).toBe("stale-report");
      expect(staleRes.reason).toContain("stale");
    }

    const exactBoundaryDateReport = validReport(snap, {
      sources: 1,
      lines: 10,
      tokens: 60,
      detectionDate: "2026-12-07T11:59:59.000Z",
    });
    delete (exactBoundaryDateReport as Record<string, unknown>)._snapshot;
    const boundaryDateHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "jscpd 5.4.2\n" }],
        [
          ({ args }) => args.includes("jscpd"),
          (call) => {
            const outDir = call.args[call.args.indexOf("--output") + 1];
            writeFileSync(join(outDir, "jscpd-report.json"), JSON.stringify(exactBoundaryDateReport), "utf8");
            return { status: 0 };
          },
        ],
      ],
      snap,
    );
    const boundaryDateRes = await evaluateFullCorpusDuplication({
      snapshot: snap,
      corpusFiles: ["src/a.ts"],
      expectedVersion: "5.4.2",
      baselinePct: 0,
      host: boundaryDateHost.host,
      now: fixedNow,
    });
    expect(boundaryDateRes.ok).toBe(true);
  });

  test("validateJscpdReport reports a nonexistent clone file path as incomplete-report instead of throwing", () => {
    const body = "export const a = 1;\n".repeat(10);
    const snap = makeWorkspace({
      ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5 }),
      "src/a.ts": body,
    });

    const missingClonePath = validReport(snap, {
      sources: 1,
      lines: 10,
      tokens: 60,
      duplicatedLines: 5,
      duplicatedTokens: 30,
      clones: [
        {
          firstFile: {
            name: join(snap, "src/nonexistent.ts"),
            start: 1,
            end: 5,
            startLoc: { line: 1, column: 1, position: 0 },
            endLoc: { line: 5, column: 1, position: 20 },
          },
          secondFile: {
            name: join(snap, "src/a.ts"),
            start: 1,
            end: 5,
            startLoc: { line: 1, column: 1, position: 0 },
            endLoc: { line: 5, column: 1, position: 20 },
          },
          format: "typescript",
          fragment: "export const a = 1;",
          isNew: false,
          kind: "exact",
          lines: 5,
          tokens: 30,
        },
      ],
    });
    delete (missingClonePath as Record<string, unknown>)._snapshot;
    const missingCloneRes = validateJscpdReport({
      report: missingClonePath,
      snapshot: snap,
      corpusFiles: ["src/a.ts"],
    });
    expect(missingCloneRes).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: `G5: unreadable jscpd clone file path: ${join(snap, "src/nonexistent.ts")}`,
    });
  });

  test("evaluateFullCorpusDuplication reports a nonexistent complexity-control path as incomplete-report instead of throwing", async () => {
    const snap = makeWorkspace({
      ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5 }),
      "src/a.ts": "export const a = 1;\n".repeat(10),
    });

    const zeroSources = validReport(snap, { sources: 0, lines: 0, tokens: 0 });
    delete (zeroSources as Record<string, unknown>)._snapshot;
    const badCtrlHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "jscpd 5.4.2\n" }],
        [
          ({ args }) => args.includes("--complexity"),
          (call) => {
            const outDir = call.args[call.args.indexOf("--output") + 1];
            mkdirSync(outDir, { recursive: true });
            writeFileSync(
              join(outDir, "jscpd-complexity.json"),
              JSON.stringify({
                summary: {
                  by: "complexity",
                  totalFiles: 1,
                  totalFolders: 1,
                  folders: [],
                  files: [
                    {
                      path: join(snap, "src/does-not-exist.ts"),
                      format: "typescript",
                      bytes: 10,
                      complexity: 1,
                      duplicatedLines: 0,
                      duplicatedTokens: 0,
                      lines: 1,
                      tokens: 5,
                    },
                  ],
                },
              }),
              "utf8",
            );
            return { status: 0 };
          },
        ],
        [
          ({ args }) => args.includes("jscpd"),
          (call) => {
            const outDir = call.args[call.args.indexOf("--output") + 1];
            writeFileSync(join(outDir, "jscpd-report.json"), JSON.stringify(zeroSources), "utf8");
            return { status: 0 };
          },
        ],
      ],
      snap,
    );
    const badCtrlRes = await evaluateFullCorpusDuplication({
      snapshot: snap,
      corpusFiles: ["src/a.ts"],
      expectedVersion: "5.4.2",
      host: badCtrlHost.host,
    });
    expect(badCtrlRes).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: `G5: unreadable jscpd control path: ${join(snap, "src/does-not-exist.ts")}`,
      toolVersion: "5.4.2",
    });
  });

  function makeConsistentReport(snap: string, patch: Record<string, unknown>, sources = 1) {
    const r = validReport(snap, { sources, lines: sources ? 10 : 0, tokens: sources ? 60 : 0 });
    delete (r as Record<string, unknown>)._snapshot;
    Object.assign(r.statistics.total, patch);
    if (sources > 0) {
      Object.assign((r.statistics.formats as { typescript: Record<string, unknown> }).typescript, patch);
    }
    return r;
  }

  test("validateJscpdConfig refuses a config that is not an object", () => {
    expect(validateJscpdConfig(null, { minTokens: 50, minLines: 5 }).ok).toBe(false);
  });

  test("validateJscpdReport rejects malformed report schemas, counter mismatches, and non-finite or out-of-range percentages", () => {
    const body = "export const a = 1;\n".repeat(10);
    const snap = makeWorkspace({
      "src/a.ts": body,
      "src/empty.ts": "",
      "src/blank.ts": "   \n\t\n",
      "src/notrail.ts": "const y = 2;",
    });
    expect(validateJscpdReport({ report: null, snapshot: snap, corpusFiles: ["src/a.ts"] })).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: "G5: jscpd report is not a JSON object",
    });
    expect(validateJscpdReport({ report: {}, snapshot: snap, corpusFiles: ["src/a.ts"] })).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: "G5: unknown jscpd reporter schema",
    });
    expect(
      validateJscpdReport({ report: { duplicates: [], statistics: null }, snapshot: snap, corpusFiles: ["src/a.ts"] }),
    ).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: "G5: unknown jscpd reporter schema",
    });

    const baseValid = () => {
      const r = validReport(snap, { sources: 1, lines: 10, tokens: 60 });
      delete (r as Record<string, unknown>)._snapshot;
      return r as Record<string, unknown>;
    };
    const schemaFaults: Record<string, unknown>[] = [
      { ...baseValid(), extra: 1 },
      { ...baseValid(), duplicates: "not-array" },
      (() => {
        const r = baseValid();
        (r.statistics as Record<string, unknown>).detectionDate = "not-a-date";
        return r;
      })(),
      (() => {
        const r = baseValid();
        (r.statistics as Record<string, unknown>).detectionDate = 2026;
        return r;
      })(),
      (() => {
        const r = baseValid();
        const stats = r.statistics as { total: Record<string, unknown> };
        stats.total = { ...stats.total, extra: 1 };
        return r;
      })(),
      (() => {
        const r = baseValid();
        const stats = r.statistics as { formats: Record<string, unknown> };
        stats.formats = { ...stats.formats, extra: {} };
        return r;
      })(),
      (() => {
        const r = baseValid();
        const stats = r.statistics as { formats: { typescript: Record<string, unknown> } };
        stats.formats.typescript = { ...stats.formats.typescript, extra: 1 };
        return r;
      })(),
    ];
    for (const badSchema of schemaFaults) {
      expect(validateJscpdReport({ report: badSchema, snapshot: snap, corpusFiles: ["src/a.ts"] })).toEqual({
        ok: false,
        kind: "incomplete-report",
        reason: "G5: unknown jscpd reporter schema",
      });
    }

    const badFormatZero = validReport(snap, { sources: 0, lines: 0, tokens: 0 });
    delete (badFormatZero as Record<string, unknown>)._snapshot;
    (badFormatZero.statistics as Record<string, unknown>).formats = { extra: {} };
    expect(validateJscpdReport({ report: badFormatZero, snapshot: snap, corpusFiles: [] })).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: "G5: unknown jscpd reporter schema",
    });

    const basicCounterFaults: Record<string, unknown>[] = [
      { tokens: 60.5 },
      { duplicatedTokens: -1, percentageTokens: (100 * -1) / 60 },
      { tokens: "60" },
      { lines: 0, percentage: 0 },
      { tokens: 0, percentageTokens: 0 },
      { duplicatedLines: 11, percentage: 110 },
      { duplicatedTokens: 61, percentageTokens: (100 * 61) / 60 },
      { clones: 1 },
      { newClones: 1 },
      { newDuplicatedLines: 1 },
    ];
    for (const patch of basicCounterFaults) {
      expect(
        validateJscpdReport({ report: makeConsistentReport(snap, patch), snapshot: snap, corpusFiles: ["src/a.ts"] }),
      ).toEqual({
        ok: false,
        kind: "incomplete-report",
        reason: "G5: invalid or ambiguous jscpd report counters",
      });
    }

    const badFormatMismatch = validReport(snap, { sources: 1, lines: 10, tokens: 60 });
    delete (badFormatMismatch as Record<string, unknown>)._snapshot;
    (badFormatMismatch.statistics.formats as { typescript: { lines: number } }).typescript.lines = 999;
    expect(validateJscpdReport({ report: badFormatMismatch, snapshot: snap, corpusFiles: ["src/a.ts"] })).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: "G5: inconsistent jscpd format or percentage counters",
    });

    const zeroSourcesPctFaults: Record<string, unknown>[] = [
      { percentage: Number.NaN, percentageTokens: 0 },
      { percentage: 0, percentageTokens: Number.NaN },
      { percentage: "0", percentageTokens: 0 },
      { percentage: 0, percentageTokens: "0" },
      { percentage: 50, percentageTokens: 0 },
      { percentage: 0, percentageTokens: 50 },
    ];
    for (const patch of zeroSourcesPctFaults) {
      expect(
        validateJscpdReport({ report: makeConsistentReport(snap, patch, 0), snapshot: snap, corpusFiles: [] }),
      ).toEqual({
        ok: false,
        kind: "incomplete-report",
        reason: "G5: inconsistent jscpd format or percentage counters",
      });
    }

    for (const patch of [
      { percentage: 50, percentageTokens: 0 },
      { percentage: 0, percentageTokens: 50 },
    ]) {
      expect(
        validateJscpdReport({ report: makeConsistentReport(snap, patch), snapshot: snap, corpusFiles: ["src/a.ts"] }),
      ).toEqual({
        ok: false,
        kind: "incomplete-report",
        reason: "G5: inconsistent jscpd format or percentage counters",
      });
    }
  });

  test("validateJscpdReport accepts exact PERCENT_TOLERANCE boundaries and all-zero empty or below-floor files", () => {
    const body = "export const a = 1;\n".repeat(10);
    const snap = makeWorkspace({
      "src/a.ts": body,
      "src/empty.ts": "",
      "src/blank.ts": "   \n\t\n",
      "src/notrail.ts": "const y = 2;",
    });

    const exactClipBoundary = makeConsistentReport(snap, {
      lines: 100,
      tokens: 200,
      duplicatedLines: 10,
      duplicatedTokens: 0,
      percentage: 10 - 0.0051,
      percentageTokens: 0,
    });
    expect(validateJscpdReport({ report: exactClipBoundary, snapshot: snap, corpusFiles: ["src/a.ts"] }).ok).toBe(true);

    const exactHighBoundary = makeConsistentReport(snap, {
      lines: 100,
      tokens: 200,
      duplicatedLines: 0,
      duplicatedTokens: 0,
      percentage: 0.0051,
      percentageTokens: 0.0051,
    });
    expect(validateJscpdReport({ report: exactHighBoundary, snapshot: snap, corpusFiles: ["src/a.ts"] }).ok).toBe(true);

    const allZero = validReport(snap, { sources: 0, lines: 0, tokens: 0 });
    delete (allZero as Record<string, unknown>)._snapshot;
    const zeroOk = validateJscpdReport({
      report: allZero,
      snapshot: snap,
      corpusFiles: ["src/empty.ts", "src/blank.ts", "src/notrail.ts"],
      controlCounts: new Map([["src/notrail.ts", { tokens: 4, lines: 1 }]]),
    });
    expect(zeroOk.ok).toBe(true);
    if (zeroOk.ok) {
      expect(zeroOk.belowFloor).toEqual([
        { file: "src/empty.ts", tokens: 0, lines: 0 },
        { file: "src/blank.ts", tokens: 0, lines: 2 },
        { file: "src/notrail.ts", tokens: 4, lines: 1 },
      ]);
    }
  });

  test("validateJscpdReport enforces exact minTokens/minLines floor boundaries and rejects missing controlCounts or source/token/line mismatches", () => {
    const body = "export const a = 1;\n".repeat(10);
    const snap = makeWorkspace({
      "src/a.ts": body,
      "src/notrail.ts": "const y = 2;",
    });
    const allZero = validReport(snap, { sources: 0, lines: 0, tokens: 0 });
    delete (allZero as Record<string, unknown>)._snapshot;

    const floorSnap = makeWorkspace({
      "src/exact.ts": "export const a = 1;\n".repeat(5),
      "src/lowtok.ts": "export const b = 2;\n".repeat(5),
      "src/lowline.ts": "export const c = 3;\n".repeat(4),
    });
    const floorReport = validReport(floorSnap, { sources: 1, lines: 5, tokens: 50 });
    delete (floorReport as Record<string, unknown>)._snapshot;
    const floorRes = validateJscpdReport({
      report: floorReport,
      snapshot: floorSnap,
      corpusFiles: ["src/exact.ts", "src/lowtok.ts", "src/lowline.ts"],
      controlCounts: new Map([
        ["src/exact.ts", { tokens: 50, lines: 5 }],
        ["src/lowtok.ts", { tokens: 49, lines: 5 }],
        ["src/lowline.ts", { tokens: 50, lines: 4 }],
      ]),
      floors: { minTokens: 50, minLines: 5 },
    });
    expect(floorRes.ok).toBe(true);
    if (floorRes.ok) {
      expect(floorRes.belowFloor).toEqual([
        { file: "src/lowtok.ts", tokens: 49, lines: 5 },
        { file: "src/lowline.ts", tokens: 50, lines: 4 },
      ]);
    }

    expect(
      validateJscpdReport({
        report: allZero,
        snapshot: snap,
        corpusFiles: ["src/a.ts"],
        controlCounts: new Map(),
      }),
    ).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: "G5: jscpd control count omitted non-empty file src/a.ts",
    });

    expect(
      validateJscpdReport({
        report: allZero,
        snapshot: snap,
        corpusFiles: ["src/a.ts"],
        controlCounts: new Map([["src/a.ts", { tokens: 100, lines: 10 }]]),
      }),
    ).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: "G5: incomplete jscpd corpus counters: expected 1 sources, actual 0",
    });

    for (const wrongTotals of [
      validReport(snap, { sources: 1, lines: 99, tokens: 100 }),
      validReport(snap, { sources: 1, lines: 10, tokens: 99 }),
    ]) {
      delete (wrongTotals as Record<string, unknown>)._snapshot;
      expect(
        validateJscpdReport({
          report: wrongTotals,
          snapshot: snap,
          corpusFiles: ["src/a.ts", "src/notrail.ts"],
          controlCounts: new Map([
            ["src/a.ts", { tokens: 100, lines: 10 }],
            ["src/notrail.ts", { tokens: 4, lines: 1 }],
          ]),
        }),
      ).toEqual({
        ok: false,
        kind: "incomplete-report",
        reason: "G5: scanned corpus token/line totals disagree with above-floor files",
      });
    }
  });

  test("validateJscpdReport rejects malformed clone entries and out-of-bounds locations while accepting exact clone boundaries", () => {
    const body = "export const a = 1;\n".repeat(10);
    const snap = makeWorkspace({ "src/a.ts": body });

    const makeCloneReport = (clone: Record<string, unknown>, totalOverrides?: { lines: number; tokens: number }) => {
      const r = validReport(snap, {
        sources: 1,
        lines: totalOverrides?.lines ?? 10,
        tokens: totalOverrides?.tokens ?? 60,
        duplicatedLines: totalOverrides ? totalOverrides.lines : 5,
        duplicatedTokens: totalOverrides ? totalOverrides.tokens : 30,
        clones: [clone],
      });
      delete (r as Record<string, unknown>)._snapshot;
      return r;
    };
    const validLoc = {
      name: join(snap, "src/a.ts"),
      start: 1,
      end: 5,
      startLoc: { line: 1, column: 1, position: 0 },
      endLoc: { line: 5, column: 1, position: 20 },
    };
    const baseClone = {
      firstFile: validLoc,
      secondFile: validLoc,
      format: "typescript",
      fragment: "export const a = 1;",
      isNew: false,
      kind: "exact",
      lines: 5,
      tokens: 30,
    };
    for (const badClone of [
      { ...baseClone, format: "javascript" },
      { ...baseClone, kind: "fuzzy" },
      { ...baseClone, isNew: true },
      { ...baseClone, fragment: 123 },
      { ...baseClone, lines: 0 },
      { ...baseClone, tokens: 0 },
      { ...baseClone, tokens: 61 },
    ]) {
      expect(
        validateJscpdReport({
          report: makeCloneReport(badClone),
          snapshot: snap,
          corpusFiles: ["src/a.ts"],
        }),
      ).toEqual({
        ok: false,
        kind: "incomplete-report",
        reason: "G5: unknown jscpd clone schema",
      });
    }

    for (const badLocSchema of [{}, { ...validLoc, extra: 1 }]) {
      expect(
        validateJscpdReport({
          report: makeCloneReport({ ...baseClone, firstFile: badLocSchema }),
          snapshot: snap,
          corpusFiles: ["src/a.ts"],
        }),
      ).toEqual({
        ok: false,
        kind: "incomplete-report",
        reason: "G5: invalid jscpd clone location schema",
      });
    }

    for (const badIdentity of [
      { ...validLoc, name: 123 },
      { ...validLoc, name: "src/a.ts" },
      { ...validLoc, start: 1.5 },
      { ...validLoc, start: 0 },
      { ...validLoc, end: 5.5 },
      { ...validLoc, start: 5, end: 4 },
    ]) {
      expect(
        validateJscpdReport({
          report: makeCloneReport({ ...baseClone, firstFile: badIdentity }),
          snapshot: snap,
          corpusFiles: ["src/a.ts"],
        }),
      ).toEqual({
        ok: false,
        kind: "incomplete-report",
        reason: "G5: invalid jscpd clone file identity",
      });
    }

    const bodyByteLen = Buffer.byteLength(body, "utf8");
    const bodyMaxLine = body.split("\n").length;
    for (const badBounds of [
      { ...validLoc, startLoc: { line: 1, column: 1, position: 0, extra: 1 } },
      { ...validLoc, startLoc: { line: 1, column: -1, position: 0 } },
      { ...validLoc, startLoc: { line: 1.5, column: 1, position: 0 } },
      { ...validLoc, startLoc: { line: 0, column: 1, position: 0 } },
      { ...validLoc, endLoc: { line: bodyMaxLine + 1, column: 1, position: 0 } },
      { ...validLoc, endLoc: { line: 1, column: 1, position: bodyByteLen + 1 } },
    ]) {
      expect(
        validateJscpdReport({
          report: makeCloneReport({ ...baseClone, firstFile: badBounds }),
          snapshot: snap,
          corpusFiles: ["src/a.ts"],
        }),
      ).toEqual({
        ok: false,
        kind: "incomplete-report",
        reason: "G5: invalid jscpd clone location bounds",
      });
    }

    const boundaryLoc = {
      name: join(snap, "src/a.ts"),
      start: 5,
      end: 5,
      startLoc: { line: 1, column: 0, position: 0 },
      endLoc: { line: bodyMaxLine, column: 0, position: bodyByteLen },
    };
    const boundaryCloneRes = validateJscpdReport({
      report: makeCloneReport(
        { ...baseClone, firstFile: boundaryLoc, secondFile: boundaryLoc, lines: 1, tokens: 1 },
        { lines: 1, tokens: 1 },
      ),
      snapshot: snap,
      corpusFiles: ["src/a.ts"],
    });
    expect(boundaryCloneRes.ok).toBe(true);
    if (boundaryCloneRes.ok) {
      expect(boundaryCloneRes.clones).toHaveLength(1);
      expect(boundaryCloneRes.clones[0]).toMatchObject({
        firstFile: { name: "src/a.ts", start: 5, end: 5 },
        secondFile: { name: "src/a.ts", start: 5, end: 5 },
        lines: 1,
        tokens: 1,
      });
    }
  });

  test("evaluateFullCorpusDuplication refuses a missing or invalid .jscpd.json and ignore markers, and reports a missing tool, a failed version or scan command, and a malformed report", async () => {
    const noCfgSnap = makeWorkspace({ "src/a.ts": "export const a = 1;\n" });
    expect(
      await evaluateFullCorpusDuplication({
        snapshot: noCfgSnap,
        corpusFiles: ["src/a.ts"],
        expectedVersion: "5.4.2",
        host: responderHost([], noCfgSnap).host,
      }),
    ).toEqual({ ok: false, kind: "policy-refusal", reason: "G5: missing .jscpd.json" });

    const badJsonSnap = makeWorkspace({ ".jscpd.json": "{bad", "src/a.ts": "export const a = 1;\n" });
    expect(
      await evaluateFullCorpusDuplication({
        snapshot: badJsonSnap,
        corpusFiles: ["src/a.ts"],
        expectedVersion: "5.4.2",
        host: responderHost([], badJsonSnap).host,
      }),
    ).toEqual({ ok: false, kind: "policy-refusal", reason: "G5: malformed .jscpd.json" });

    const badCfgSnap = makeWorkspace({
      ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5, threshold: 5 }),
      "src/a.ts": "export const a = 1;\n",
    });
    expect(
      await evaluateFullCorpusDuplication({
        snapshot: badCfgSnap,
        corpusFiles: ["src/a.ts"],
        expectedVersion: "5.4.2",
        host: responderHost([], badCfgSnap).host,
      }),
    ).toEqual({ ok: false, kind: "policy-refusal", reason: "G5: .jscpd.json must not own a duplication threshold" });

    const ignoreSnap = makeWorkspace({
      ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5 }),
      "src/a.ts": "// jscpd:ignore-start\nexport const a = 1;\n",
    });
    expect(
      await evaluateFullCorpusDuplication({
        snapshot: ignoreSnap,
        corpusFiles: ["src/a.ts"],
        expectedVersion: "5.4.2",
        host: responderHost([], ignoreSnap).host,
      }),
    ).toEqual({
      ok: false,
      kind: "policy-refusal",
      reason: "G5: source-level jscpd ignore range is forbidden: src/a.ts",
    });

    const snap = makeWorkspace({
      ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5 }),
      "src/a.ts": "export const a = 1;\n".repeat(10),
    });

    const missingBin = responderHost([[() => true, { throwNotFound: true }]], snap);
    const enoentRes = await evaluateFullCorpusDuplication({
      snapshot: snap,
      corpusFiles: ["src/a.ts"],
      expectedVersion: "5.4.2",
      host: missingBin.host,
    });
    expect(enoentRes).toEqual({ ok: false, kind: "missing-tool", reason: "G5: jscpd is missing" });

    const badVerCmd = responderHost([[() => true, { status: 1 }]], snap);
    const badVerRes = await evaluateFullCorpusDuplication({
      snapshot: snap,
      corpusFiles: ["src/a.ts"],
      expectedVersion: "5.4.2",
      host: badVerCmd.host,
    });
    expect(badVerRes).toEqual({ ok: false, kind: "failed-command", reason: "G5: jscpd --version failed" });

    const scanFailHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "jscpd 5.4.2\n" }],
        [({ args }) => args.includes("jscpd"), { status: 1 }],
      ],
      snap,
    );
    const scanFail = await evaluateFullCorpusDuplication({
      snapshot: snap,
      corpusFiles: ["src/a.ts"],
      expectedVersion: "5.4.2",
      host: scanFailHost.host,
    });
    expect(scanFail).toEqual({
      ok: false,
      kind: "failed-command",
      reason: "G5: jscpd scan command failed",
      toolVersion: "5.4.2",
    });

    const malformedReportHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "jscpd 5.4.2\n" }],
        [
          ({ args }) => args.includes("jscpd"),
          (call) => {
            writeFileSync(join(call.args[call.args.indexOf("--output") + 1], "jscpd-report.json"), "{bad", "utf8");
            return { status: 0 };
          },
        ],
      ],
      snap,
    );
    expect(
      await evaluateFullCorpusDuplication({
        snapshot: snap,
        corpusFiles: ["src/a.ts"],
        expectedVersion: "5.4.2",
        host: malformedReportHost.host,
      }),
    ).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: "G5: malformed jscpd-report.json",
      toolVersion: "5.4.2",
    });
  });

  test("evaluateFullCorpusDuplication rejects non-object reports, missing statistics, bad detectionDate, and string sources without triggering complexity control", async () => {
    const snap = makeWorkspace({
      ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5 }),
      "src/a.ts": "export const a = 1;\n".repeat(10),
    });

    const rawReportCases: Array<[string, string]> = [
      ["null", "G5: jscpd report is not a JSON object"],
      [JSON.stringify({ duplicates: [] }), "G5: unknown jscpd reporter schema"],
      [JSON.stringify({ duplicates: [], statistics: {} }), "G5: unknown jscpd reporter schema"],
      [
        JSON.stringify({
          duplicates: [],
          statistics: { detectionDate: 2000, formats: {}, total: { sources: 1 } },
        }),
        "G5: unknown jscpd reporter schema",
      ],
    ];
    for (const [bodyText, expectedReason] of rawReportCases) {
      const h = responderHost(
        [
          [({ args }) => args.includes("--version"), { stdout: "jscpd 5.4.2\n" }],
          [
            ({ args }) => args.includes("jscpd"),
            (call) => {
              writeFileSync(join(call.args[call.args.indexOf("--output") + 1], "jscpd-report.json"), bodyText, "utf8");
              return { status: 0 };
            },
          ],
        ],
        snap,
      );
      expect(
        await evaluateFullCorpusDuplication({
          snapshot: snap,
          corpusFiles: ["src/a.ts"],
          expectedVersion: "5.4.2",
          host: h.host,
          now: () => new Date("2026-12-07T12:00:00.000Z"),
        }),
      ).toEqual({
        ok: false,
        kind: "incomplete-report",
        reason: expectedReason,
        toolVersion: "5.4.2",
      });
    }

    const stringSourcesReport = validReport(snap, { sources: 1, lines: 10, tokens: 60 });
    delete (stringSourcesReport as Record<string, unknown>)._snapshot;
    (stringSourcesReport.statistics.total as Record<string, unknown>).sources = "0";
    const stringSourcesHost = responderHost(
      [
        [({ args }) => args.includes("--version"), { stdout: "jscpd 5.4.2\n" }],
        [
          ({ args }) => args.includes("jscpd"),
          (call) => {
            writeFileSync(
              join(call.args[call.args.indexOf("--output") + 1], "jscpd-report.json"),
              JSON.stringify(stringSourcesReport),
              "utf8",
            );
            return { status: 0 };
          },
        ],
      ],
      snap,
    );
    const stringSourcesRes = await evaluateFullCorpusDuplication({
      snapshot: snap,
      corpusFiles: ["src/a.ts"],
      expectedVersion: "5.4.2",
      host: stringSourcesHost.host,
    });
    expect(stringSourcesHost.calls.filter((c) => c.args.includes("--complexity"))).toHaveLength(0);
    expect(stringSourcesRes).toEqual({
      ok: false,
      kind: "incomplete-report",
      reason: "G5: partial/undersized jscpd corpus: expected 1 sources, got 0",
      toolVersion: "5.4.2",
    });
  });

  test("evaluateFullCorpusDuplication rejects forged proposedPct, accepts matching proposedPct, and reports complexity-control failures on below-floor files", async () => {
    const snap = makeWorkspace({
      ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5 }),
      "src/a.ts": "export const a = 1;\n".repeat(10),
    });

    const okReport = validReport(snap, { sources: 1, lines: 10, tokens: 60 });
    delete (okReport as Record<string, unknown>)._snapshot;
    const makeOkHost = () =>
      responderHost(
        [
          [({ args }) => args.includes("--version"), { stdout: "jscpd 5.4.2\n" }],
          [
            ({ args }) => args.includes("jscpd"),
            (call) => {
              writeFileSync(
                join(call.args[call.args.indexOf("--output") + 1], "jscpd-report.json"),
                JSON.stringify(okReport),
                "utf8",
              );
              return { status: 0 };
            },
          ],
        ],
        snap,
      ).host;
    const forgedProposed = await evaluateFullCorpusDuplication({
      snapshot: snap,
      corpusFiles: ["src/a.ts"],
      expectedVersion: "5.4.2",
      proposedPct: 1,
      host: makeOkHost(),
    });
    expect(forgedProposed).toEqual({
      ok: false,
      kind: "policy-refusal",
      reason: "G5: forged proposed jscpdPct 1 != measured 0",
      toolVersion: "5.4.2",
    });
    expect(
      (
        await evaluateFullCorpusDuplication({
          snapshot: snap,
          corpusFiles: ["src/a.ts"],
          expectedVersion: "5.4.2",
          proposedPct: 0,
          host: makeOkHost(),
        })
      ).ok,
    ).toBe(true);

    const bothUndefined = await evaluateFullCorpusDuplication({
      snapshot: snap,
      corpusFiles: ["src/a.ts"],
      expectedVersion: "5.4.2",
      host: makeOkHost(),
    });
    expect(bothUndefined).toEqual({
      ok: false,
      kind: "policy-refusal",
      reason: "G5: missing approved duplication baseline (neither baselinePct nor proposedPct is defined)",
      toolVersion: "5.4.2",
    });

    const threeCaseTable: Array<{
      label: string;
      baselinePct?: number;
      proposedPct?: number;
      expectedOk: boolean;
      expectedReason?: string;
    }> = [
      { label: "defined baselinePct passes at or below floor", baselinePct: 0, expectedOk: true },
      {
        label: "undefined baselinePct with matching proposedPct passes",
        proposedPct: 0,
        expectedOk: true,
      },
      {
        label: "undefined baselinePct with mismatched proposedPct refuses forged mismatch",
        proposedPct: 2,
        expectedOk: false,
        expectedReason: "forged proposed jscpdPct",
      },
      {
        label: "both baselinePct and proposedPct undefined refuses explicitly",
        expectedOk: false,
        expectedReason: "missing approved duplication baseline",
      },
    ];
    for (const row of threeCaseTable) {
      const outcome = await evaluateFullCorpusDuplication({
        snapshot: snap,
        corpusFiles: ["src/a.ts"],
        expectedVersion: "5.4.2",
        baselinePct: row.baselinePct,
        proposedPct: row.proposedPct,
        host: makeOkHost(),
      });
      expect(outcome.ok, row.label).toBe(row.expectedOk);
      if (!outcome.ok && row.expectedReason) {
        expect(outcome.kind, row.label).toBe("policy-refusal");
        expect(outcome.reason, row.label).toContain(row.expectedReason);
      }
    }

    const smallSnap = makeWorkspace({
      ".jscpd.json": JSON.stringify({ minTokens: 50, minLines: 5 }),
      "src/small.ts": "export const s = 1;\n",
      "src/outside.ts": "export const z = 1;\n",
    });
    const zeroReport = validReport(smallSnap, { sources: 0, lines: 0, tokens: 0 });
    delete (zeroReport as Record<string, unknown>)._snapshot;
    const validSmallEntry = {
      path: join(smallSnap, "src/small.ts"),
      format: "typescript",
      bytes: 20,
      complexity: 1,
      duplicatedLines: 0,
      duplicatedTokens: 0,
      lines: 1,
      tokens: 5,
    };
    const outsideEntry = { ...validSmallEntry, path: join(smallSnap, "src/outside.ts") };
    const writeControlJson = (d: string, content: string) => {
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "jscpd-complexity.json"), content, "utf8");
    };
    const ctrlModes: Array<[(outDir: string) => { status: number; stdout?: string }, string]> = [
      [
        (d) => {
          writeControlJson(
            d,
            JSON.stringify({
              summary: { by: "complexity", totalFiles: 1, totalFolders: 1, folders: [], files: [validSmallEntry] },
            }),
          );
          return { status: 1 };
        },
        "G5: jscpd complexity control command failed",
      ],
      [
        (d) => {
          writeControlJson(
            d,
            JSON.stringify({
              summary: { by: "complexity", totalFiles: 1, totalFolders: 1, folders: [], files: [validSmallEntry] },
            }),
          );
          return { status: 0, stdout: "x".repeat(1024 * 1024 + 1) };
        },
        "G5: jscpd complexity control command failed",
      ],
      [() => ({ status: 0 }), "G5: missing jscpd complexity control report"],
      [
        (d) => {
          writeControlJson(d, "{bad");
          return { status: 0 };
        },
        "G5: malformed jscpd complexity control report JSON",
      ],
      [
        (d) => {
          writeControlJson(d, "null");
          return { status: 0 };
        },
        "G5: unknown jscpd control count schema",
      ],
      [
        (d) => {
          writeControlJson(
            d,
            JSON.stringify({
              summary: {
                by: "complexity",
                totalFiles: 1,
                totalFolders: 1,
                folders: [],
                files: [validSmallEntry],
                extra: 1,
              },
            }),
          );
          return { status: 0 };
        },
        "G5: unknown jscpd control count schema",
      ],
      [
        (d) => {
          writeControlJson(
            d,
            JSON.stringify({
              summary: { by: "other", totalFiles: 1, totalFolders: 1, folders: [], files: [validSmallEntry] },
            }),
          );
          return { status: 0 };
        },
        "G5: unknown jscpd control count schema",
      ],
      [
        (d) => {
          writeControlJson(
            d,
            JSON.stringify({
              summary: { by: "complexity", totalFiles: 1, totalFolders: 1, folders: [], files: "x" },
            }),
          );
          return { status: 0 };
        },
        "G5: unknown jscpd control count schema",
      ],
      [
        (d) => {
          writeControlJson(
            d,
            JSON.stringify({
              summary: { by: "complexity", totalFiles: 2, totalFolders: 1, folders: [], files: [validSmallEntry] },
            }),
          );
          return { status: 0 };
        },
        "G5: unknown jscpd control count schema",
      ],
      ...[
        { ...validSmallEntry, extra: 1 },
        { ...validSmallEntry, format: "javascript" },
        { ...validSmallEntry, path: 123 },
        { ...validSmallEntry, path: "src/small.ts" },
        { ...validSmallEntry, tokens: 5.5 },
        { ...validSmallEntry, lines: 1.5 },
      ].map((badEntry): [(outDir: string) => { status: number }, string] => [
        (d) => {
          writeControlJson(
            d,
            JSON.stringify({
              summary: { by: "complexity", totalFiles: 1, totalFolders: 1, folders: [], files: [badEntry] },
            }),
          );
          return { status: 0 };
        },
        "G5: invalid jscpd control entry schema",
      ]),
      [
        (d) => {
          writeControlJson(
            d,
            JSON.stringify({
              summary: {
                by: "complexity",
                totalFiles: 2,
                totalFolders: 1,
                folders: [],
                files: [validSmallEntry, outsideEntry],
              },
            }),
          );
          return { status: 0 };
        },
        "G5: jscpd control count named src/outside.ts outside corpus or twice",
      ],
      [
        (d) => {
          writeControlJson(
            d,
            JSON.stringify({
              summary: {
                by: "complexity",
                totalFiles: 2,
                totalFolders: 1,
                folders: [],
                files: [validSmallEntry, validSmallEntry],
              },
            }),
          );
          return { status: 0 };
        },
        "G5: jscpd control count named src/small.ts outside corpus or twice",
      ],
    ];
    for (const [ctrlFn, expectedReason] of ctrlModes) {
      const h = responderHost(
        [
          [({ args }) => args.includes("--version"), { stdout: "jscpd 5.4.2\n" }],
          [({ args }) => args.includes("--complexity"), (call) => ctrlFn(call.args[call.args.indexOf("--output") + 1])],
          [
            ({ args }) => args.includes("jscpd"),
            (call) => {
              writeFileSync(
                join(call.args[call.args.indexOf("--output") + 1], "jscpd-report.json"),
                JSON.stringify(zeroReport),
                "utf8",
              );
              return { status: 0 };
            },
          ],
        ],
        smallSnap,
      );
      const res = await evaluateFullCorpusDuplication({
        snapshot: smallSnap,
        corpusFiles: ["src/small.ts"],
        expectedVersion: "5.4.2",
        host: h.host,
      });
      expect(res).toEqual({
        ok: false,
        kind: "incomplete-report",
        reason: expectedReason,
        toolVersion: "5.4.2",
      });
    }
  });
});
