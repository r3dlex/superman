import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { sha256Hex } from "../src/core/hash.ts";
import { validateReviewedDispositions } from "../src/gates/mutation.ts";
import {
  buildPolyglotMutationDelegations,
  checkLegHardSecondsBudget,
  computeEngineMutantIdentity,
  type EngineMutantRecord,
  type EngineReviewedDisposition,
  evaluateEngineOutcomes,
  type G6OutcomeClass,
  type MutationEngineConfigEntry,
  normalizePlatformLeg,
  planEngineSelection,
  resolveEngineLegDelegation,
  resolveStageEngineLeg,
  validateEngineDispositions,
  validateEngineOptions,
  validateMutationEnginesConfig,
} from "../src/gates/mutationEngine.ts";
import { readDiskBytes } from "../src/gates/mutationEngineRunner.ts";
import type { GateStatusDeclaration } from "../src/gates/qualityPolicy.ts";
import * as qualityRecord from "../src/gates/qualityRecord.ts";
import {
  compareQualityRecordTransition,
  computeSourceDigest,
  type QualityProfileRecord,
  readQualityRecord,
  validateProfileReadBack,
} from "../src/gates/qualityRecord.ts";
import { validateRatchetChange } from "../src/gates/ratchetPolicy.ts";
import { readStrykerInstalledVersion, readStrykerPackagePin, readStrykerPin } from "../src/gates/strykerEngine.ts";
import { responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const lookupEngineQualityProfile = (
  qualityRecord as unknown as {
    lookupEngineQualityProfile: (
      record: { version: 1; decision?: string; profiles: Record<string, QualityProfileRecord> },
      profile: "product" | "broad",
      engine: string,
    ) => { status: "present"; profile: QualityProfileRecord } | { status: "uninitialized" };
  }
).lookupEngineQualityProfile;

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const OUTCOMES: Readonly<Record<string, G6OutcomeClass>> = {
  caught: "killed",
  missed: "survived",
  timed_out: "timeout",
  equiv: "equivalent",
  unviable: "compiler-rejected",
  broken: "invalid",
};

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "superman-eng-unit-"));
  tempDirs.push(dir);
  return dir;
}

function writeText(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function baseDisposition(overrides: Partial<EngineReviewedDisposition> = {}): EngineReviewedDisposition {
  return {
    engine: "fake-mutator",
    version: "1.2.3",
    file: "lib/a.ex",
    fileSha256: SHA_A,
    line: 1,
    span: { startLine: 1, startColumn: 2, endLine: 1, endColumn: 5 },
    mutation: { op: "add-to-sub" },
    kind: "equivalent",
    approved: "2026-12-16",
    behaviour: "identity",
    domain: "int",
    argument: "algebraic identity",
    evidence: "unit check",
    assumptions: [{ path: "lib/dep.ex", sha256: SHA_B }],
    ...overrides,
  };
}

function makeMutant(overrides: Partial<EngineMutantRecord> = {}): EngineMutantRecord {
  return {
    id: "m1",
    file: "lib/a.ex",
    line: 1,
    span: { startLine: 1, startColumn: 2, endLine: 1, endColumn: 5 },
    rawOutcome: "missed",
    mutation: { op: "add-to-sub" },
    ...overrides,
  };
}

test("Stryker package pin reads dependencies when devDependencies is absent", () => {
  const dir = makeTempDir();
  writeText(dir, "package.json", JSON.stringify({ name: "pkg", dependencies: { "@stryker-mutator/core": "10.2.0" } }));
  expect(readStrykerPackagePin(dir)).toBe("10.2.0");
});

test("Stryker pin prefers scanRoot package.json over lockfile and policy tools", () => {
  const scanRoot = makeTempDir();
  writeText(scanRoot, "package.json", JSON.stringify({ devDependencies: { "@stryker-mutator/core": "10.3.0" } }));
  expect(readStrykerPin({ scanRoot, lockTools: { stryker: "10.5.0" }, policyTools: { stryker: "10.6.0" } })).toBe(
    "10.3.0",
  );
});

test("Stryker pin falls back to lockfile tools before policy tools when scanRoot omits package.json", () => {
  const scanRoot = makeTempDir();
  expect(readStrykerPin({ scanRoot, lockTools: { stryker: "10.5.0" }, policyTools: { stryker: "10.6.0" } })).toBe(
    "10.5.0",
  );
});

test("Stryker pin falls back to policy tools when package.json and lockfile omit stryker", () => {
  const scanRoot = makeTempDir();
  expect(readStrykerPin({ scanRoot, lockTools: {}, policyTools: { stryker: "10.6.0" } })).toBe("10.6.0");
});

test("Stryker PATH version probe parses multi-digit prerelease semver", async () => {
  const dir = makeTempDir();
  const { host } = responderHost([
    [({ program }) => program === "stryker", { status: 0, stdout: "stryker 10.12.34-rc.1\n" }],
  ]);
  const res = await readStrykerInstalledVersion({ cwd: dir, env: {}, host });
  expect(res).toEqual({ ok: true, version: "10.12.34-rc.1" });
});

test("Stryker PATH version probe reports failed-command on non-zero exit", async () => {
  const dir = makeTempDir();
  const { host } = responderHost([[({ program }) => program === "stryker", { status: 1, stderr: "boom" }]]);
  const res = await readStrykerInstalledVersion({ cwd: dir, env: {}, host });
  expect(res).toEqual({ ok: false, kind: "failed-command", reason: "stryker --version failed" });
});

test("Stryker PATH version probe reports policy-refusal when output lacks semver", async () => {
  const dir = makeTempDir();
  const { host } = responderHost([[({ program }) => program === "stryker", { status: 0, stdout: "unknown build\n" }]]);
  const res = await readStrykerInstalledVersion({ cwd: dir, env: {}, host });
  expect(res).toEqual({ ok: false, kind: "policy-refusal", reason: "stryker version is missing" });
});

test.each([
  { label: "darwin-arm64 to macos-arm64", input: "darwin-arm64", expected: "macos-arm64" },
  { label: "linux-x64 unchanged", input: "linux-x64", expected: "linux-x64" },
])("platform leg normalization maps $label", ({ input, expected }) => {
  expect(normalizePlatformLeg(input)).toBe(expected);
});

test.each([
  {
    label: "non-object normalLane",
    entry: { language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [], normalLane: null },
  },
  {
    label: "unknown normalLane key",
    entry: {
      language: "elixir",
      tool: "muex",
      scope: ["lib/**/*.ex"],
      options: [],
      normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 20, extra: 1 },
    },
  },
  {
    label: "zero normalLane budget",
    entry: {
      language: "elixir",
      tool: "muex",
      scope: ["lib/**/*.ex"],
      options: [],
      normalLane: { budget: 0, p95TargetSeconds: 10, hardSeconds: 20 },
    },
  },
  {
    label: "fractional normalLane budget",
    entry: {
      language: "elixir",
      tool: "muex",
      scope: ["lib/**/*.ex"],
      options: [],
      normalLane: { budget: 1.5, p95TargetSeconds: 10, hardSeconds: 20 },
    },
  },
  {
    label: "zero normalLane p95TargetSeconds",
    entry: {
      language: "elixir",
      tool: "muex",
      scope: ["lib/**/*.ex"],
      options: [],
      normalLane: { budget: 10, p95TargetSeconds: 0, hardSeconds: 20 },
    },
  },
  {
    label: "zero normalLane hardSeconds",
    entry: {
      language: "elixir",
      tool: "muex",
      scope: ["lib/**/*.ex"],
      options: [],
      normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: 0 },
    },
  },
  {
    label: "non-number p95 with valid hardSeconds",
    entry: {
      language: "elixir",
      tool: "muex",
      scope: ["lib/**/*.ex"],
      options: [],
      normalLane: { budget: 10, p95TargetSeconds: "10", hardSeconds: 20 },
    },
  },
  {
    label: "valid p95 with non-number hardSeconds",
    entry: {
      language: "elixir",
      tool: "muex",
      scope: ["lib/**/*.ex"],
      options: [],
      normalLane: { budget: 10, p95TargetSeconds: 10, hardSeconds: "20" },
    },
  },
  {
    label: "unsupported language",
    entry: { language: "go", tool: "go-mutesting", scope: ["**/*.go"], options: [] },
  },
  {
    label: "whitespace tool name",
    entry: { language: "elixir", tool: "   ", scope: ["lib/**/*.ex"], options: [] },
  },
  {
    label: "empty scope array",
    entry: { language: "elixir", tool: "muex", scope: [], options: [] },
  },
  {
    label: "whitespace scope pattern",
    entry: { language: "elixir", tool: "muex", scope: ["lib/**/*.ex", "  "], options: [] },
  },
  {
    label: "whitespace declared option",
    entry: { language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: ["  "] },
  },
  { label: "non-object engine entry", entry: "bad" },
  { label: "unsupported n/a status", entry: { language: "elixir", status: "deferred", reason: "wrong" } },
  {
    label: "unsafe tool identifier",
    entry: { language: "elixir", tool: "muex;evil", scope: ["lib/**/*.ex"], options: [] },
  },
  { label: "non-array scope field", entry: { language: "elixir", tool: "muex", scope: "lib/**/*.ex", options: [] } },
  {
    label: "non-array options field",
    entry: { language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: "--jobs" },
  },
])("engine config validation rejects $label", ({ entry }) => {
  const errors = validateMutationEnginesConfig([entry as unknown as MutationEngineConfigEntry]);
  expect(errors.length).toBeGreaterThan(0);
});

test("engine config validation rejects non-array engines input", () => {
  const errors = validateMutationEnginesConfig("bad");
  expect(errors).toEqual([{ pointer: "/gates/mutation/engines", message: "engines must be an array" }]);
});

test("engine config validation rejects distinct tools colliding on workflow job slug", () => {
  const errors = validateMutationEnginesConfig([
    { language: "elixir", tool: "foo.bar", scope: ["lib/**/*.ex"], options: [] },
    { language: "rust", tool: "foo-bar", scope: ["src/**/*.rs"], options: [] },
  ]);
  expect(errors.some((e: { message: string }) => e.message.includes("collides with workflow job slug"))).toBe(true);
});

test("engine config validation reports duplicate declaration for identical tool names", () => {
  const errors = validateMutationEnginesConfig([
    { language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [] },
    { language: "rust", tool: "muex", scope: ["src/**/*.rs"], options: [] },
  ]);
  expect(errors.some((e: { message: string }) => e.message.includes('duplicate declaration for tool "muex"'))).toBe(
    true,
  );
});

test("engine config validation reports only the invalid field when hardSeconds is zero", () => {
  const errors = validateMutationEnginesConfig([
    {
      language: "elixir",
      tool: "muex",
      scope: ["lib/**/*.ex"],
      options: [],
      normalLane: { budget: 10, p95TargetSeconds: 30, hardSeconds: 0 },
    },
  ]);
  expect(errors).toHaveLength(1);
  expect(errors[0]?.pointer).toBe("/gates/mutation/engines/0/normalLane/hardSeconds");
});

test("engine config validation accepts p95TargetSeconds equal to hardSeconds", () => {
  const errors = validateMutationEnginesConfig([
    {
      language: "elixir",
      tool: "muex",
      scope: ["lib/**/*.ex"],
      options: [],
      normalLane: { budget: 1, p95TargetSeconds: 30, hardSeconds: 30 },
    },
  ]);
  expect(errors).toEqual([]);
});

test.each([
  { label: "double-dash separator", options: ["--"], expected: "-- separator" },
  { label: "bare positional path", options: ["lib/a.ex"], expected: "positional argument" },
  { label: "single dash token", options: ["-"], expected: "positional argument" },
])("engine option validator names $label in refusal reason", ({ options, expected }) => {
  const res = validateEngineOptions(options, [{ flag: "--jobs", kind: "value" }]);
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.reason).toContain(expected);
});

test("engine option validator preserves argument order across value and boolean flags", () => {
  const res = validateEngineOptions(
    ["--jobs", "4", "--fast"],
    [
      { flag: "--jobs", kind: "value" },
      { flag: "--fast", kind: "boolean" },
    ],
  );
  expect(res).toEqual({ ok: true, args: ["--jobs", "4", "--fast"], omissions: [] });
});

test("engine option validator rejects whitespace value passed as separate token", () => {
  const res = validateEngineOptions(["--jobs", "   "], [{ flag: "--jobs", kind: "value" }]);
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.reason).toContain("non-empty value");
});

test("engine option validator records omission for space-separated omission flag", () => {
  const res = validateEngineOptions(["--preset", "phoenix"], [{ flag: "--preset", kind: "value", omission: true }]);
  expect(res).toEqual({ ok: true, args: ["--preset", "phoenix"], omissions: ["--preset=phoenix"] });
});

test("engine option validator omits inline non-omission value option from omissions list", () => {
  const res = validateEngineOptions(["--jobs=4"], [{ flag: "--jobs", kind: "value" }]);
  expect(res).toEqual({ ok: true, args: ["--jobs", "4"], omissions: [] });
});

test("leg hardSeconds budget check allows total exactly equal to 4500 seconds", () => {
  const exact = checkLegHardSecondsBudget({
    leg: "linux-arm64",
    nonStrykerEngines: [{ tool: "muex", hardSeconds: 4440 }],
    strykerRunsOnLeg: true,
  });
  expect(exact).toEqual({ ok: true, totalHardSeconds: 4500 });
});

test("disposition identity returns a 64-char hex digest invariant to mutation field order", () => {
  const first = computeEngineMutantIdentity({
    engine: "muex",
    version: "1.0.0",
    file: "lib/a.ex",
    fileSha256: SHA_A,
    line: 1,
    span: { startLine: 1, startColumn: 2, endLine: 1, endColumn: 5 },
    mutation: { a: "1", b: "2" },
  });
  const reordered = computeEngineMutantIdentity({
    engine: "muex",
    version: "1.0.0",
    file: "lib/a.ex",
    fileSha256: SHA_A,
    line: 1,
    span: { startLine: 1, startColumn: 2, endLine: 1, endColumn: 5 },
    mutation: { b: "2", a: "1" },
  });
  expect(first).toMatch(/^[a-f0-9]{64}$/u);
  expect(first).toBe(reordered);
});

test.each([
  { label: "omitting startColumn", span: { startLine: 1, endLine: 1, endColumn: 5 } },
  { label: "omitting endColumn", span: { startLine: 1, startColumn: 2, endLine: 1 } },
])("disposition identity changes when $label", ({ span }) => {
  const full = computeEngineMutantIdentity({
    engine: "muex",
    version: "1.0.0",
    file: "lib/a.ex",
    fileSha256: SHA_A,
    line: 1,
    span: { startLine: 1, startColumn: 2, endLine: 1, endColumn: 5 },
    mutation: { a: "1", b: "2" },
  });
  const partial = computeEngineMutantIdentity({
    engine: "muex",
    version: "1.0.0",
    file: "lib/a.ex",
    fileSha256: SHA_A,
    line: 1,
    span,
    mutation: { a: "1", b: "2" },
  });
  expect(full).not.toBe(partial);
});

test("disposition validator omits undefined span columns on parsed span", () => {
  const disp = baseDisposition({ span: { startLine: 2, endLine: 3 } });
  const res = validateEngineDispositions({ version: 1, dispositions: [disp] });
  expect(res.ok).toBe(true);
  if (res.ok) {
    expect(Object.hasOwn(res.dispositions[0]?.span as object, "startColumn")).toBe(false);
    expect(Object.hasOwn(res.dispositions[0]?.span as object, "endColumn")).toBe(false);
  }
});

test("disposition validator skips legacy entries without an engine field", () => {
  const disp = baseDisposition({ kind: "temporal", span: { startLine: 2, startColumn: 10, endLine: 3, endColumn: 4 } });
  const res = validateEngineDispositions({
    version: 1,
    dispositions: [{ file: "src/legacy.ts", kind: "equivalent" }, disp],
  });
  expect(res).toEqual({ ok: true, dispositions: [disp] });
});

test("disposition validator accepts single-column span where startColumn equals endColumn", () => {
  const sameCol = baseDisposition({ line: 4, span: { startLine: 4, startColumn: 5, endLine: 4, endColumn: 5 } });
  const res = validateEngineDispositions({ version: 1, dispositions: [sameCol] });
  expect(res).toEqual({ ok: true, dispositions: [sameCol] });
});

test("disposition validator returns empty ok result when raw input is undefined", () => {
  expect(validateEngineDispositions(undefined)).toEqual({ ok: true, dispositions: [] });
});

test.each([
  { label: "non-object root", raw: "bad" },
  { label: "wrong root version", raw: { version: 2, dispositions: [] } },
  { label: "non-array dispositions", raw: { version: 1, dispositions: "bad" } },
  { label: "non-object entry", raw: { version: 1, dispositions: [null] } },
  { label: "empty engine text", raw: { version: 1, dispositions: [{ ...baseDisposition(), engine: " " }] } },
  { label: "empty version text", raw: { version: 1, dispositions: [{ ...baseDisposition(), version: "" }] } },
  { label: "empty behaviour text", raw: { version: 1, dispositions: [{ ...baseDisposition(), behaviour: "" }] } },
  { label: "empty domain text", raw: { version: 1, dispositions: [{ ...baseDisposition(), domain: "" }] } },
  { label: "empty argument text", raw: { version: 1, dispositions: [{ ...baseDisposition(), argument: "" }] } },
  { label: "empty evidence text", raw: { version: 1, dispositions: [{ ...baseDisposition(), evidence: "" }] } },
  { label: "unsafe file path", raw: { version: 1, dispositions: [{ ...baseDisposition(), file: "../a.ex" }] } },
  {
    label: "non-string fileSha256",
    raw: { version: 1, dispositions: [{ ...baseDisposition(), fileSha256: { toString: (): string => SHA_A } }] },
  },
  {
    label: "prefixed fileSha256",
    raw: { version: 1, dispositions: [{ ...baseDisposition(), fileSha256: `x${SHA_A}` }] },
  },
  {
    label: "suffixed fileSha256",
    raw: { version: 1, dispositions: [{ ...baseDisposition(), fileSha256: `${SHA_A}x` }] },
  },
  { label: "non-positive line", raw: { version: 1, dispositions: [{ ...baseDisposition(), line: 0 }] } },
  { label: "non-object span", raw: { version: 1, dispositions: [{ ...baseDisposition(), span: null }] } },
  {
    label: "zero span startLine",
    raw: { version: 1, dispositions: [{ ...baseDisposition(), span: { startLine: 0, endLine: 1 } }] },
  },
  {
    label: "zero span endLine",
    raw: { version: 1, dispositions: [{ ...baseDisposition(), span: { startLine: 1, endLine: 0 } }] },
  },
  {
    label: "inverted span lines",
    raw: { version: 1, dispositions: [{ ...baseDisposition(), span: { startLine: 3, endLine: 2 } }] },
  },
  {
    label: "zero span startColumn",
    raw: { version: 1, dispositions: [{ ...baseDisposition(), span: { startLine: 1, startColumn: 0, endLine: 1 } }] },
  },
  {
    label: "zero span endColumn",
    raw: { version: 1, dispositions: [{ ...baseDisposition(), span: { startLine: 1, endLine: 1, endColumn: 0 } }] },
  },
  {
    label: "inverted same-line span columns",
    raw: {
      version: 1,
      dispositions: [{ ...baseDisposition(), span: { startLine: 1, startColumn: 6, endLine: 1, endColumn: 5 } }],
    },
  },
  { label: "non-object mutation map", raw: { version: 1, dispositions: [{ ...baseDisposition(), mutation: null }] } },
  { label: "empty mutation map", raw: { version: 1, dispositions: [{ ...baseDisposition(), mutation: {} }] } },
  {
    label: "whitespace mutation key",
    raw: { version: 1, dispositions: [{ ...baseDisposition(), mutation: { " ": "x" } }] },
  },
  {
    label: "non-string mutation value",
    raw: { version: 1, dispositions: [{ ...baseDisposition(), mutation: { op: 5 } }] },
  },
  { label: "unknown disposition kind", raw: { version: 1, dispositions: [{ ...baseDisposition(), kind: "other" }] } },
  {
    label: "non-string approved date",
    raw: { version: 1, dispositions: [{ ...baseDisposition(), approved: { toString: (): string => "2026-12-16" } }] },
  },
  {
    label: "prefixed approved date",
    raw: { version: 1, dispositions: [{ ...baseDisposition(), approved: "x2026-12-16" }] },
  },
  {
    label: "suffixed approved date",
    raw: { version: 1, dispositions: [{ ...baseDisposition(), approved: "2026-12-16x" }] },
  },
  { label: "empty-string assumptions", raw: { version: 1, dispositions: [{ ...baseDisposition(), assumptions: "" }] } },
  {
    label: "non-object assumption entry",
    raw: { version: 1, dispositions: [{ ...baseDisposition(), assumptions: [null] }] },
  },
  {
    label: "unsafe assumption path",
    raw: { version: 1, dispositions: [{ ...baseDisposition(), assumptions: [{ path: "/abs.ex", sha256: SHA_B }] }] },
  },
  {
    label: "invalid assumption sha256",
    raw: {
      version: 1,
      dispositions: [{ ...baseDisposition(), assumptions: [{ path: "lib/dep.ex", sha256: "short" }] }],
    },
  },
  {
    label: "duplicate disposition location",
    raw: { version: 1, dispositions: [baseDisposition(), baseDisposition()] },
  },
])("disposition validator rejects $label", ({ raw }) => {
  const res = validateEngineDispositions(raw);
  expect(res.ok).toBe(false);
});

test("outcome evaluator resolves timeout mutant with matching temporal disposition", () => {
  const source = Buffer.from("src");
  const dep = Buffer.from("dep");
  const disp = baseDisposition({
    fileSha256: createHash("sha256").update(source).digest("hex"),
    kind: "temporal",
    assumptions: [{ path: "lib/dep.ex", sha256: createHash("sha256").update(dep).digest("hex") }],
  });
  const res = evaluateEngineOutcomes({
    engine: "fake-mutator",
    version: "1.2.3",
    lane: "normal",
    outcomeTable: OUTCOMES,
    mutants: [makeMutant({ rawOutcome: "timed_out" })],
    dispositions: [disp],
    readFileBytes: (p: string) => (p === "lib/a.ex" ? source : p === "lib/dep.ex" ? dep : undefined),
  });
  expect(res.ok).toBe(true);
  if (res.ok) {
    expect(res.blocking).toEqual([]);
    expect(res.resolved).toHaveLength(1);
    expect(res.resolved[0]?.kind).toBe("temporal");
    expect(res.denominator).toBe(1);
  }
});

test("outcome evaluator reopens timeout mutant when disposition kind is equivalent", () => {
  const source = Buffer.from("src");
  const disp = baseDisposition({
    fileSha256: createHash("sha256").update(source).digest("hex"),
    kind: "equivalent",
    assumptions: [],
  });
  const res = evaluateEngineOutcomes({
    engine: "fake-mutator",
    version: "1.2.3",
    lane: "normal",
    outcomeTable: OUTCOMES,
    mutants: [makeMutant({ rawOutcome: "timed_out" })],
    dispositions: [disp],
    readFileBytes: () => source,
  });
  expect(res.ok).toBe(true);
  if (res.ok) {
    expect(res.blocking[0]?.reopened).toContain("temporal");
  }
});

test("outcome evaluator reopens survivor when disposition kind is temporal", () => {
  const source = Buffer.from("src");
  const disp = baseDisposition({
    fileSha256: createHash("sha256").update(source).digest("hex"),
    kind: "temporal",
    assumptions: [],
  });
  const res = evaluateEngineOutcomes({
    engine: "fake-mutator",
    version: "1.2.3",
    lane: "normal",
    outcomeTable: OUTCOMES,
    mutants: [makeMutant({ rawOutcome: "missed" })],
    dispositions: [disp],
    readFileBytes: () => source,
  });
  expect(res.ok).toBe(true);
  if (res.ok) {
    expect(res.blocking[0]?.reopened).toContain("equivalent");
  }
});

test.each([
  { label: "missing assumption file", depBytes: undefined },
  { label: "modified assumption bytes", depBytes: Buffer.from("changed") },
])("outcome evaluator reopens disposition on $label", ({ depBytes }) => {
  const source = Buffer.from("src");
  const disp = baseDisposition({
    fileSha256: createHash("sha256").update(source).digest("hex"),
    assumptions: [{ path: "lib/dep.ex", sha256: createHash("sha256").update("original").digest("hex") }],
  });
  const res = evaluateEngineOutcomes({
    engine: "fake-mutator",
    version: "1.2.3",
    lane: "normal",
    outcomeTable: OUTCOMES,
    mutants: [makeMutant({ rawOutcome: "missed" })],
    dispositions: [disp],
    readFileBytes: (p: string) => (p === "lib/a.ex" ? source : depBytes),
  });
  expect(res.ok).toBe(true);
  if (res.ok) {
    expect(res.blocking[0]?.reopened).toContain("assumption");
  }
});

test("outcome evaluator ignores dispositions belonging to other engines", () => {
  const source = Buffer.from("src");
  const otherDisp = baseDisposition({
    engine: "other-engine",
    fileSha256: createHash("sha256").update(source).digest("hex"),
    assumptions: [],
  });
  const res = evaluateEngineOutcomes({
    engine: "fake-mutator",
    version: "1.2.3",
    lane: "normal",
    outcomeTable: OUTCOMES,
    mutants: [makeMutant({ rawOutcome: "missed" })],
    dispositions: [otherDisp],
    readFileBytes: () => source,
  });
  expect(res.ok).toBe(true);
  if (res.ok) {
    expect(res.blocking).toHaveLength(1);
    expect(res.blocking[0]?.reopened).toBeUndefined();
  }
});

test("outcome evaluator rejects invalidating outcome class as incomplete report", () => {
  const res = evaluateEngineOutcomes({
    engine: "fake-mutator",
    version: "1.2.3",
    lane: "normal",
    outcomeTable: OUTCOMES,
    mutants: [makeMutant({ rawOutcome: "broken" })],
    dispositions: [],
    readFileBytes: () => Buffer.from("src"),
  });
  expect(res).toMatchObject({ ok: false, kind: "incomplete-report" });
  expect(res.ok ? "" : res.reason).toContain('invalidating outcome "broken"');
});

test("outcome evaluator excludes compiler-rejected mutants from denominator", () => {
  const res = evaluateEngineOutcomes({
    engine: "fake-mutator",
    version: "1.2.3",
    lane: "slow",
    outcomeTable: OUTCOMES,
    mutants: [
      makeMutant({ id: "m1", rawOutcome: "caught" }),
      makeMutant({ id: "m2", rawOutcome: "missed" }),
      makeMutant({ id: "m3", rawOutcome: "unviable" }),
    ],
    dispositions: [],
    readFileBytes: () => Buffer.from("src"),
  });
  expect(res.ok).toBe(true);
  if (res.ok) {
    expect(res.counts.compilerRejected).toBe(1);
    expect(res.denominator).toBe(2);
  }
});

test("outcome evaluator blocks slow-lane survivors without adding absent critical or reopened keys", () => {
  const res = evaluateEngineOutcomes({
    engine: "fake-mutator",
    version: "1.2.3",
    lane: "slow",
    outcomeTable: OUTCOMES,
    mutants: [makeMutant({ id: "m2", rawOutcome: "missed" })],
    dispositions: [],
    readFileBytes: () => Buffer.from("src"),
  });
  expect(res.ok).toBe(true);
  if (res.ok) {
    expect(res.blocking).toHaveLength(1);
    expect(Object.hasOwn(res.blocking[0] as object, "critical")).toBe(false);
    expect(Object.hasOwn(res.blocking[0] as object, "reopened")).toBe(false);
  }
});

test.each([
  { label: "missing source file", mutant: makeMutant({ rawOutcome: "missed" }), bytes: undefined },
  {
    label: "traversal file path",
    mutant: makeMutant({ file: "../secret.ex", rawOutcome: "missed" }),
    bytes: Buffer.from("x"),
  },
  { label: "non-positive line", mutant: makeMutant({ line: 0, rawOutcome: "missed" }), bytes: Buffer.from("x") },
  {
    label: "invalid span",
    mutant: makeMutant({ span: { startLine: 3, endLine: 1 }, rawOutcome: "missed" }),
    bytes: Buffer.from("x"),
  },
  { label: "empty mutation map", mutant: makeMutant({ mutation: {}, rawOutcome: "missed" }), bytes: Buffer.from("x") },
])("outcome evaluator fails closed on $label", ({ mutant, bytes }) => {
  const res = evaluateEngineOutcomes({
    engine: "fake-mutator",
    version: "1.2.3",
    lane: "normal",
    outcomeTable: OUTCOMES,
    mutants: [mutant],
    dispositions: [],
    readFileBytes: () => bytes,
  });
  expect(res).toMatchObject({ ok: false, kind: "incomplete-report" });
});

test("outcome evaluator blocks timeout in corpus lane and includes timeout in denominator", () => {
  const res = evaluateEngineOutcomes({
    engine: "fake-mutator",
    version: "1.2.3",
    lane: "corpus",
    outcomeTable: OUTCOMES,
    mutants: [makeMutant({ id: "m1", rawOutcome: "caught" }), makeMutant({ id: "m2", rawOutcome: "timed_out" })],
    dispositions: [],
    readFileBytes: () => Buffer.from("src"),
  });
  expect(res.ok).toBe(true);
  if (res.ok) {
    expect(res.denominator).toBe(2);
    expect(res.score).toBe(50);
    expect(res.blocking.map((b: { id: string }) => b.id)).toEqual(["m2"]);
  }
});

test("outcome evaluator blocks critical survivor in corpus lane while leaving regular survivor non-blocking", () => {
  const res = evaluateEngineOutcomes({
    engine: "fake-mutator",
    version: "1.2.3",
    lane: "corpus",
    outcomeTable: OUTCOMES,
    mutants: [
      makeMutant({ id: "m1", rawOutcome: "caught" }),
      makeMutant({ id: "m2", rawOutcome: "missed", critical: "auth-guard" }),
      makeMutant({ id: "m3", rawOutcome: "missed" }),
    ],
    dispositions: [],
    readFileBytes: () => Buffer.from("src"),
  });
  expect(res.ok).toBe(true);
  if (res.ok) {
    expect(res.blocking.map((b: { id: string }) => b.id)).toEqual(["m2"]);
    expect(res.blocking[0]?.critical).toBe("auth-guard");
  }
});

test("selection planner sorts in-scope candidate files in corpus lane", () => {
  const corpus = planEngineSelection({
    selectionRule: "rule",
    scope: ["lib/**/*.ex"],
    baseFiles: ["lib/b.ex", "lib/a.ex", "docs/readme.md"],
    candidateFiles: ["lib/b.ex", "docs/readme.md", "lib/a.ex"],
    changedFiles: ["lib/b.ex"],
    lane: "corpus",
    measureNewSource: true,
  });
  expect(corpus.wholeFiles).toEqual(["lib/a.ex", "lib/b.ex"]);
});

test("selection planner excludes unchanged in-scope files in pull-request normal lane", () => {
  const pr = planEngineSelection({
    selectionRule: "rule",
    scope: ["lib/**/*.ex"],
    baseFiles: ["lib/a.ex", "lib/b.ex"],
    candidateFiles: ["lib/a.ex", "lib/b.ex"],
    changedFiles: ["lib/b.ex"],
    lane: "normal",
    measureNewSource: true,
  });
  expect(pr.changedLineFiles).toEqual(["lib/b.ex"]);
});

test.each([
  {
    label: "wrong gate",
    decl: { gate: "G5", engine: "muex", stage: "ci", leg: "linux-x64", status: "n/a", reason: "r" },
  },
  {
    label: "wrong engine",
    decl: { gate: "G6", engine: "other", stage: "ci", leg: "linux-x64", status: "n/a", reason: "r" },
  },
  {
    label: "gate-level declaration without engine",
    decl: { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "r" },
  },
  {
    label: "wrong stage",
    decl: { gate: "G6", engine: "muex", stage: "nightly", leg: "linux-x64", status: "n/a", reason: "r" },
  },
  {
    label: "wrong leg",
    decl: { gate: "G6", engine: "muex", stage: "ci", leg: "macos-arm64", status: "n/a", reason: "r" },
  },
  {
    label: "non-na status",
    decl: { gate: "G6", engine: "muex", stage: "ci", leg: "linux-x64", status: "deferred", reason: "r" },
  },
  {
    label: "empty reason",
    decl: { gate: "G6", engine: "muex", stage: "ci", leg: "linux-x64", status: "n/a", reason: "  " },
  },
  {
    label: "self-delegation to current leg",
    decl: {
      gate: "G6",
      engine: "muex",
      stage: "ci",
      leg: "linux-x64",
      status: "n/a",
      delegatedTo: "linux-x64",
      reason: "bad self",
    },
  },
  {
    label: "mismatched delegatedTo target leg",
    decl: {
      gate: "G6",
      engine: "muex",
      stage: "ci",
      leg: "linux-x64",
      status: "n/a",
      delegatedTo: "macos-arm64",
      reason: "wrong target",
    },
  },
])("delegation resolver refuses $label", ({ decl }) => {
  const res = resolveEngineLegDelegation({
    engine: "muex",
    targetLeg: "linux-arm64",
    stage: "ci",
    leg: "linux-x64",
    declarations: [decl as GateStatusDeclaration],
  });
  expect(res).toMatchObject({ ok: false, kind: "policy-refusal" });
});

test("delegation resolver normalizes darwin-arm64 target leg on delegatedTo check", () => {
  const res = resolveEngineLegDelegation({
    engine: "muex",
    targetLeg: "macos-arm64",
    stage: "ci",
    leg: "linux-x64",
    declarations: [
      {
        gate: "G6",
        engine: "muex",
        stage: "ci",
        leg: "linux-x64",
        status: "n/a",
        delegatedTo: "darwin-arm64",
        reason: "mac only",
      } as unknown as GateStatusDeclaration,
    ],
  });
  expect(res).toEqual({ ok: true, mode: "delegated", delegatedTo: "macos-arm64", reason: "mac only" });
});

test("delegation resolver defaults delegatedTo to targetLeg when omitted in declaration", () => {
  const res = resolveEngineLegDelegation({
    engine: "muex",
    targetLeg: "linux-arm64",
    stage: "ci",
    leg: "linux-x64",
    declarations: [{ gate: "G6", engine: "muex", stage: "ci", leg: "linux-x64", status: "n/a", reason: "arm only" }],
  });
  expect(res).toEqual({ ok: true, mode: "delegated", delegatedTo: "linux-arm64", reason: "arm only" });
});

test("stage leg resolver maps default or all-leg Stryker to linux-x64 on nightly", () => {
  expect(
    resolveStageEngineLeg(
      { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [], leg: "all" },
      "nightly",
    ),
  ).toBe("linux-x64");
});

test("stage leg resolver preserves explicit single platform leg on nightly Stryker", () => {
  expect(
    resolveStageEngineLeg(
      { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [], leg: "linux-arm64" },
      "nightly",
    ),
  ).toBe("linux-arm64");
});

test("polyglot delegation builder sorts engines and omits Stryker delegation on CI", () => {
  const decls = buildPolyglotMutationDelegations([
    { language: "python", status: "n/a", reason: "no python suite" },
    { language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [], leg: "linux-arm64" },
    { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] },
    { language: "rust", tool: "cargo-mutants", scope: ["src/**/*.rs"], options: [], leg: "linux-arm64" },
  ]);
  type PolyglotDecl = { stage: string; engine?: string; leg: string; delegatedTo?: string };
  const ciDecls = decls.filter((d: PolyglotDecl) => d.stage === "ci");
  expect(ciDecls.map((d: PolyglotDecl) => `${d.engine ?? "gate"}:${d.leg}->${d.delegatedTo ?? "na"}`)).toEqual([
    "cargo-mutants:linux-x64->linux-arm64",
    "cargo-mutants:macos-arm64->linux-arm64",
    "muex:linux-x64->linux-arm64",
    "muex:macos-arm64->linux-arm64",
  ]);
});

test("polyglot delegation builder delegates Stryker to linux-x64 on nightly and marks macos-arm64 gate n/a", () => {
  const decls = buildPolyglotMutationDelegations([
    { language: "python", status: "n/a", reason: "no python suite" },
    { language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [], leg: "linux-arm64" },
    { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] },
    { language: "rust", tool: "cargo-mutants", scope: ["src/**/*.rs"], options: [], leg: "linux-arm64" },
  ]);
  type PolyglotDecl = { stage: string; engine?: string; leg: string; delegatedTo?: string };
  const nightlyDecls = decls.filter((d: PolyglotDecl) => d.stage === "nightly");
  expect(nightlyDecls.map((d: PolyglotDecl) => `${d.engine ?? "gate"}:${d.leg}->${d.delegatedTo ?? "na"}`)).toEqual([
    "cargo-mutants:linux-x64->linux-arm64",
    "cargo-mutants:macos-arm64->linux-arm64",
    "muex:linux-x64->linux-arm64",
    "muex:macos-arm64->linux-arm64",
    "stryker:linux-arm64->linux-x64",
    "stryker:macos-arm64->linux-x64",
    "gate:macos-arm64->na",
  ]);
});

test("polyglot delegation builder emits no declarations when all languages are n/a", () => {
  expect(buildPolyglotMutationDelegations([{ language: "elixir", status: "n/a", reason: "none" }])).toEqual([]);
});

function makeQualityProfile(overrides: Partial<QualityProfileRecord> = {}): QualityProfileRecord {
  const content = "export const a = 1;\n";
  const files = { "src/a.ts": sha256Hex(content) };
  return {
    profile: "product",
    engine: "muex",
    scope: "src/a.ts",
    lane: "corpus",
    qualityInputsHash: SHA_A,
    sourceDigest: computeSourceDigest(files),
    files,
    mutationScore: 75,
    counts: {
      Killed: 3,
      Survived: 1,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      totalMutants: 4,
    },
    receiptRef: {
      receiptDigest: SHA_A,
      verdict: "pass",
      inputIntegrityStatus: "pass",
      gateStatus: "pass",
      reportPresent: true,
    },
    dispositions: [],
    evaluatedSha: "1".repeat(40),
    ...overrides,
  };
}

test("legacy reviewed disposition validator skips engine-scoped disposition entries", () => {
  const res = validateReviewedDispositions({ version: 1, dispositions: [baseDisposition()] }, () => undefined);
  expect(res).toEqual([]);
});

test.each([
  { label: "negative Equivalent count", counts: { Equivalent: -1 } },
  { label: "fractional CompilerRejected count", counts: { CompilerRejected: 1.5 } },
])("quality record schema rejects $label", ({ counts }) => {
  const base = makeQualityProfile();
  const doc = {
    version: 1,
    decision: "gate1.md#1",
    profiles: { "product:muex": { ...base, counts: { ...base.counts, ...counts } } },
  };
  const res = readQualityRecord(JSON.stringify(doc));
  expect(res.ok).toBe(false);
});

test.each([
  { label: "prefixed engine profile key", key: "xproduct:muex" },
  { label: "suffixed engine profile key", key: "product:muex!" },
])("quality record profile key validation rejects $label", ({ key }) => {
  const doc = { version: 1, decision: "gate1.md#1", profiles: { [key]: makeQualityProfile() } };
  expect(readQualityRecord(JSON.stringify(doc)).ok).toBe(false);
});

test("quality record schema rejects mismatched profile engine under engine-scoped key", () => {
  const doc = {
    version: 1,
    decision: "gate1.md#1",
    profiles: { "product:muex": makeQualityProfile({ engine: "other" }) },
  };
  const res = readQualityRecord(JSON.stringify(doc));
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.errors.some((e) => e.includes('must equal "muex"'))).toBe(true);
});

test("lookupEngineQualityProfile matches legacy profile key only when engine matches", () => {
  const legacyProfile = makeQualityProfile({ engine: "stryker" });
  const record = { version: 1 as const, decision: "gate1.md#1", profiles: { product: legacyProfile } };
  expect(lookupEngineQualityProfile(record, "product", "stryker")).toEqual({
    status: "present",
    profile: legacyProfile,
  });
  expect(lookupEngineQualityProfile(record, "product", "muex")).toEqual({ status: "uninitialized" });
});

test.each([
  { label: "negative Equivalent count", counts: { Equivalent: -1 } },
  { label: "fractional CompilerRejected count", counts: { CompilerRejected: 1.5 } },
])("profile read-back rejects $label", ({ counts }) => {
  const base = makeQualityProfile();
  const res = validateProfileReadBack({
    record: { ...base, counts: { ...base.counts, ...counts } },
    role: "proposed",
    expectedProfile: "product",
    readFile: () => Buffer.from("export const a = 1;\n"),
  });
  expect(res.ok).toBe(false);
  expect(res.errors).toHaveLength(1);
});

function makeEquivalentPair(): { base: QualityProfileRecord; tightened: QualityProfileRecord } {
  const base = makeQualityProfile({
    mutationScore: 50,
    counts: {
      Killed: 3,
      Survived: 1,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      Equivalent: 2,
      totalMutants: 6,
    } as QualityProfileRecord["counts"],
  });
  const tightened = makeQualityProfile({
    mutationScore: (4 / 6) * 100,
    evaluatedSha: "2".repeat(40),
    counts: {
      Killed: 4,
      Survived: 0,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      Equivalent: 2,
      totalMutants: 6,
    } as QualityProfileRecord["counts"],
  });
  return { base, tightened };
}

test("profile read-back includes Equivalent count in totalMutants sum", () => {
  const { base } = makeEquivalentPair();
  const readBack = validateProfileReadBack({
    record: base,
    role: "proposed",
    expectedProfile: "product",
    readFile: () => Buffer.from("export const a = 1;\n"),
  });
  expect(readBack.ok).toBe(true);
});

test("ratchet policy accepts tightening when totalMutants includes Equivalent count", () => {
  const { base, tightened } = makeEquivalentPair();
  const beforeDoc = JSON.stringify({ version: 1, decision: "gate1.md#1", profiles: { "product:muex": base } });
  const afterDoc = JSON.stringify({ version: 1, decision: "gate1.md#1", profiles: { "product:muex": tightened } });
  expect(validateRatchetChange({ beforeText: beforeDoc, afterText: afterDoc, prKind: "ticket" })).toEqual({
    ok: true,
    errors: [],
  });
});

test("quality record transition sorts extra engine profiles deterministically", () => {
  const content = "export const a = 1;\n";
  const zProf = makeQualityProfile({ engine: "z-eng" });
  const aProf = makeQualityProfile({ engine: "a-eng" });
  const doc = JSON.stringify({
    version: 1,
    decision: "gate1.md#1",
    profiles: { "product:z-eng": zProf, "product:a-eng": aProf },
  });
  const res = compareQualityRecordTransition({
    baseText: doc,
    proposedText: doc,
    prKind: "ticket",
    baseReadFile: () => Buffer.from(content),
    proposedReadFile: () => Buffer.from(content),
  });
  expect(res.ok).toBe(true);
  expect(res.profiles.map((p) => p.profile)).toEqual(["product:a-eng", "product:z-eng"]);
});

test("ratchet policy rejects modifying an engine-scoped broad profile on a non-spec pull request", () => {
  const before = JSON.stringify({
    version: 1,
    decision: "gate1.md#1",
    profiles: {
      "broad:muex": makeQualityProfile({
        profile: "broad",
        lane: "broad",
        mutationScore: 75,
        counts: {
          Killed: 3,
          Survived: 1,
          NoCoverage: 0,
          Timeout: 0,
          CompileError: 0,
          RuntimeError: 0,
          Ignored: 0,
          Pending: 0,
          totalMutants: 4,
        },
      }),
    },
  });
  const after = JSON.stringify({
    version: 1,
    decision: "gate1.md#1",
    profiles: {
      "broad:muex": makeQualityProfile({
        profile: "broad",
        lane: "broad",
        mutationScore: 100,
        evaluatedSha: "2".repeat(40),
        counts: {
          Killed: 4,
          Survived: 0,
          NoCoverage: 0,
          Timeout: 0,
          CompileError: 0,
          RuntimeError: 0,
          Ignored: 0,
          Pending: 0,
          totalMutants: 4,
        },
      }),
    },
  });
  const res = validateRatchetChange({ beforeText: before, afterText: after, prKind: "ticket" });
  expect(res.ok).toBe(false);
  expect(res.errors.some((e) => e.includes("may not modify broad profile"))).toBe(true);
});

describe("validateMutationEnginesConfig leg validation", () => {
  test.each([
    { label: "unknown platform string", leg: "windows-x64" },
    { label: "non-string leg", leg: 42 },
  ])("config validation rejects $label on engine entry", ({ leg }) => {
    const errors = validateMutationEnginesConfig([
      { language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [], leg },
    ]);
    expect(errors).toContainEqual({
      pointer: "/gates/mutation/engines/0/leg",
      message: 'leg must be "macos-arm64", "linux-x64", "linux-arm64", or "all"',
    });
  });

  test.each(["macos-arm64", "linux-x64", "linux-arm64", "all"] as const)(
    "config validation accepts valid leg %s on engine entry",
    (leg) => {
      const errors = validateMutationEnginesConfig([
        { language: "elixir", tool: "muex", scope: ["lib/**/*.ex"], options: [], leg },
      ]);
      expect(errors).toEqual([]);
    },
  );
});

describe("validateEngineOptions control character bounds", () => {
  const allowlist = [{ flag: "--preset", kind: "value" as const }];

  test.each([
    { label: "tab control char", value: "a\tb" },
    { label: "unit separator 0x1f", value: "a\u001fb" },
    { label: "DEL control char 0x7f", value: "a\u007fb" },
  ])("option allowlist rejects $label in value", ({ value }) => {
    const res = validateEngineOptions(["--preset", value], allowlist);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("control characters");
  });

  test.each([
    { label: "internal space 0x20", value: "a b" },
    { label: "tilde boundary 0x7e", value: "a~b" },
  ])("option allowlist accepts printable ASCII boundary $label", ({ value }) => {
    const res = validateEngineOptions(["--preset", value], allowlist);
    expect(res).toEqual({ ok: true, args: ["--preset", value], omissions: [] });
  });
});

describe("readDiskBytes path containment", () => {
  test("readDiskBytes refuses unsafe relative paths with traversal", () => {
    const dir = makeTempDir();
    writeText(dir, "lib/a.ex", "defmodule A do end\n");
    expect(readDiskBytes(dir, "../escape.ex")).toBeUndefined();
  });

  test("readDiskBytes refuses non-canonical parent-segment path resolving inside scanRoot", () => {
    const dir = makeTempDir();
    writeText(dir, "lib/a.ex", "defmodule A do end\n");
    expect(readDiskBytes(dir, "lib/../lib/a.ex")).toBeUndefined();
  });

  test("readDiskBytes refuses file symlink even when target lies inside scanRoot", () => {
    const dir = makeTempDir();
    writeText(dir, "lib/a.ex", "defmodule A do end\n");
    symlinkSync(join(dir, "lib", "a.ex"), join(dir, "lib", "link.ex"));
    expect(readDiskBytes(dir, "lib/link.ex")).toBeUndefined();
  });

  test("readDiskBytes refuses regular file accessed through symlinked parent directory escaping scanRoot", () => {
    const dir = makeTempDir();
    const outside = makeTempDir();
    writeText(dir, "lib/a.ex", "defmodule A do end\n");
    writeText(outside, "secret.ex", "defmodule Secret do end\n");
    symlinkSync(outside, join(dir, "lib", "ext"));
    expect(readDiskBytes(dir, "lib/ext/secret.ex")).toBeUndefined();
  });
});
