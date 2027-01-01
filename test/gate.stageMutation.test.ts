import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { sha256Hex } from "../src/core/hash.ts";
import { mutantIdentity, sourceShape } from "../src/gates/mutationScope.ts";
import type { GateStatusDeclaration } from "../src/gates/qualityPolicy.ts";
import { computeSourceDigest, type QualityProfileRecord } from "../src/gates/qualityRecord.ts";
import { executeStageG6, inspectQualityRatchet, type StageMutationContext } from "../src/gates/stageMutation.ts";
import { evaluateFullStageQuality } from "../src/gates/stageQuality.ts";
import { configTemplate } from "../src/templates/config.ts";
import { type Call, nodeHost, type Row, responderHost } from "./support/execHost.ts";

const fsControl = vi.hoisted(() => ({ failWrite: false, failMkdtemp: false }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    mkdtempSync: (...args: Parameters<typeof actual.mkdtempSync>) => {
      if (fsControl.failMkdtemp && String(args[0]).includes("superman-stryker-events-")) {
        fsControl.failMkdtemp = false;
        throw new Error("simulated event recorder temp directory failure");
      }
      return actual.mkdtempSync(...args);
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (fsControl.failWrite && String(args[0]).includes("superman-stryker-events-")) {
        fsControl.failWrite = false;
        throw new Error("simulated event recorder config write failure");
      }
      return actual.writeFileSync(...args);
    },
  };
});

vi.setConfig({ testTimeout: 7_260_000, hookTimeout: 7_260_000 });

async function loadStageMutationModule(): Promise<Record<string, unknown>> {
  return (await import("../src/gates/stageMutation.ts")) as unknown as Record<string, unknown>;
}

type SlowLaneInspection =
  | {
      ok: true;
      ratchet: { tightening: boolean; proposed?: Record<string, unknown> };
      scope: string[];
    }
  | { ok: false; kind: string; reason: string };

type SlowLaneInspectionParams = {
  root: string;
  baseSha: string;
  evaluatedSha: string;
  branch: string;
  host?: StageMutationContext["host"];
  env: Record<string, string | undefined>;
  allowDiskBootstrapFallback?: boolean;
};

type InspectStrykerSlowLane = (params: SlowLaneInspectionParams) => Promise<SlowLaneInspection>;

async function inspectStrykerSlowLane(params: SlowLaneInspectionParams): Promise<SlowLaneInspection> {
  const mod = await loadStageMutationModule();
  expect(typeof mod.inspectStrykerSlowLane).toBe("function");
  const inspect = mod.inspectStrykerSlowLane as InspectStrykerSlowLane;
  return inspect(params);
}

type BootstrapMutationPolicyShape = {
  scope: string[];
  pullRequestScope?: string[];
  pullRequestSelection?: "changed-hunks" | "risk-affected";
  concurrency?: number;
  budget?: number;
  critical: unknown[];
};

type BootstrapMutationPolicyParseResult =
  { ok: true; policy: BootstrapMutationPolicyShape } | { ok: false; reason: string };

type ParseBootstrapMutationPolicy = (raw: unknown) => BootstrapMutationPolicyParseResult;

async function parseBootstrapMutationPolicy(raw: unknown): Promise<BootstrapMutationPolicyParseResult> {
  const mod = await loadStageMutationModule();
  expect(typeof mod.parseBootstrapMutationPolicy).toBe("function");
  const parse = mod.parseBootstrapMutationPolicy as ParseBootstrapMutationPolicy;
  return parse(raw);
}

const SRC_A = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
const SRC_B = "export function mul(a: number, b: number): number {\n  return a * b;\n}\n";
const BASE_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);
const MERGE_SHA = "c".repeat(40);
const FIXED_TIME = "2026-12-07T12:00:00.000Z";
const DEFAULT_DECLS: GateStatusDeclaration[] = [
  { gate: "G6", stage: "pre-pr", leg: "linux-x64", status: "n/a", reason: "declared pre-pr n/a" },
  { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "declared ci n/a" },
  { gate: "G6", stage: "nightly", leg: "linux-x64", status: "n/a", reason: "declared nightly daily-skip" },
];

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(prefix = "superman-g6-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

type MutantOverride = {
  id?: string;
  mutatorName?: string;
  replacement?: string;
  status?: "Killed" | "Survived" | "NoCoverage" | "Timeout" | "RuntimeError";
  static?: boolean;
  statusReason?: string;
  killedBy?: string[];
  coveredBy?: string[];
  testsCompleted?: number;
  location?: { start: { line: number; column: number }; end: { line: number; column: number } };
};

function makeMutant(index: number, ov?: MutantOverride): Record<string, unknown> {
  const status = ov?.status ?? "Killed";
  const base: Record<string, unknown> = {
    id: ov?.id ?? `m${index}`,
    mutatorName: ov?.mutatorName ?? "ArithmeticOperator",
    replacement: ov?.replacement ?? "a - b",
    location: ov?.location ?? { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
    status,
  };
  if (ov?.static !== undefined) base.static = ov.static;
  if (ov?.statusReason !== undefined) base.statusReason = ov.statusReason;
  if (status === "Killed") {
    base.killedBy = ov?.killedBy ?? ["t1"];
    base.testsCompleted = ov?.testsCompleted ?? 1;
  } else if (status === "Survived") {
    base.testsCompleted = ov?.testsCompleted ?? 1;
  }
  if (ov?.coveredBy !== undefined) base.coveredBy = ov.coveredBy;
  return base;
}

type ReportOptions = {
  selectors: string[];
  files: string[];
  mutantsByFile?: Record<string, Record<string, unknown>[]>;
  testFiles?: Record<string, unknown>;
  strykerVersion?: string;
  tsVersion?: string;
  excludedMutations?: string[];
};

function writeStrykerReport(cwd: string, opts: ReportOptions): void {
  const filesMap: Record<string, unknown> = {};
  let idx = 1;
  for (const file of opts.files) {
    const source = readFileSync(join(cwd, file), "utf8");
    const index = idx++;
    filesMap[file] = {
      language: "typescript",
      source,
      mutants: opts.mutantsByFile?.[file] ?? [makeMutant(index)],
    };
  }
  writeFile(
    cwd,
    ".superman-ci/mutation.json",
    JSON.stringify({
      schemaVersion: "1.0",
      framework: {
        name: "StrykerJS",
        version: opts.strykerVersion ?? "10.1.1",
        dependencies: { typescript: opts.tsVersion ?? "5.9.3" },
      },
      projectRoot: realpathSync(cwd),
      thresholds: { high: 80, low: 60, break: null },
      config: {
        inPlace: true,
        force: true,
        incremental: false,
        dryRunOnly: false,
        testRunner: "vitest",
        mutate: opts.selectors,
        mutator: { excludedMutations: opts.excludedMutations ?? ["StringLiteral"] },
      },
      testFiles: opts.testFiles ?? {
        "test/a.test.ts": { tests: [{ id: "t1", name: "adds numbers" }] },
      },
      files: filesMap,
    }),
  );
}

function parseSelectors(args: string[]): { selectors: string[]; files: string[] } {
  const idx = args.indexOf("--mutate");
  const selectors = idx >= 0 ? args[idx + 1].split(",") : ["src/a.ts"];
  const files = [...new Set(selectors.map((s) => s.split(":")[0]))];
  return { selectors, files };
}

type EventRecorderConfig = {
  reporters?: unknown;
  eventReporter?: { baseDir?: unknown; [key: string]: unknown };
};

function eventRecorderConfigFromCall(call: Call): EventRecorderConfig {
  const runIdx = call.args.indexOf("run");
  const configArg = runIdx >= 0 ? call.args[runIdx + 1] : undefined;
  if (!configArg) throw new Error("missing stryker config argument");
  const configPath = isAbsolute(configArg) ? configArg : join(call.cwd ?? ".", configArg);
  return JSON.parse(readFileSync(configPath, "utf8")) as EventRecorderConfig;
}

function eventRecorderBaseDir(call: Call): string {
  const baseDir = eventRecorderConfigFromCall(call).eventReporter?.baseDir;
  expect(typeof baseDir, "missing event recorder baseDir").toBe("string");
  return baseDir as string;
}

function writeStrykerDryRunEvent(
  call: Call,
  timing: unknown,
  fileName = "00000-onDryRunCompleted.json",
  rawContent?: string,
): void {
  const baseDir = eventRecorderBaseDir(call);
  mkdirSync(baseDir, { recursive: true });
  writeFileSync(
    join(baseDir, fileName),
    rawContent ?? JSON.stringify({ timing, result: { tests: [] }, capabilities: {} }),
  );
}

type RunHookResult = {
  status?: number;
  stdout?: string;
  stderr?: string;
  throwNotFound?: boolean;
  skipReport?: boolean;
  mutantsByFile?: Record<string, Record<string, unknown>[]>;
  testFiles?: Record<string, unknown>;
  strykerVersion?: string;
  tsVersion?: string;
};

type HostOptions = {
  criticalStatus?: number;
  dryRun?: { status?: number; stdout?: string; stderr?: string; throwNotFound?: boolean };
  onDryRun?: (
    call: Call,
    parsed: { selectors: string[]; files: string[] },
  ) => { status?: number; stdout?: string; stderr?: string; throwNotFound?: boolean };
  onRun?: (call: Call, parsed: { selectors: string[]; files: string[] }) => RunHookResult;
};

function makeHost(root: string, opts: HostOptions = {}): { host: StageMutationContext["host"]; calls: Call[] } {
  const rows: Row[] = [
    [
      ({ program, args }) => program === "node" && args.includes("--test"),
      { status: opts.criticalStatus ?? 0, stdout: "ok\n" },
    ],
    [
      ({ args }) => args.includes("vitest"),
      () => ({
        status: opts.criticalStatus ?? 0,
        stdout:
          (opts.criticalStatus ?? 0) === 0
            ? JSON.stringify({
                success: true,
                numTotalTests: 1,
                numPassedTests: 1,
                numFailedTests: 0,
                numPendingTests: 0,
              })
            : "failed\n",
      }),
    ],
    [
      ({ args }) => args.includes("stryker") && args.includes("--dryRunOnly"),
      (call) => {
        const parsed = parseSelectors(call.args);
        const cfg = opts.onDryRun?.(call, parsed) ?? opts.dryRun;
        const defaultCount = Math.max(1, parsed.files.length);
        return {
          status: cfg?.status ?? 0,
          stdout: cfg?.stdout ?? `Instrumented ${defaultCount} source file(s) with ${defaultCount} mutant(s)\n`,
          stderr: cfg?.stderr ?? "",
          throwNotFound: cfg?.throwNotFound,
        };
      },
    ],
    [
      ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
      (call) => {
        const parsed = parseSelectors(call.args);
        const cfg = opts.onRun?.(call, parsed) ?? {};
        if (cfg.throwNotFound) return { throwNotFound: true };
        const status = cfg.status ?? 0;
        if (status === 0 && !cfg.skipReport) {
          writeStrykerReport(call.cwd ?? root, {
            selectors: parsed.selectors,
            files: parsed.files,
            mutantsByFile: cfg.mutantsByFile,
            testFiles: cfg.testFiles,
            strykerVersion: cfg.strykerVersion,
            tsVersion: cfg.tsVersion,
          });
        }
        return { status, stdout: cfg.stdout ?? "", stderr: cfg.stderr ?? "" };
      },
    ],
  ];
  return responderHost(rows, root);
}

function setupRepo(opts?: { omitStrykerConfig?: boolean }): string {
  const dir = makeDir();
  writeFile(dir, "src/a.ts", SRC_A);
  writeFile(dir, "README.md", "# Demo\n");
  if (!opts?.omitStrykerConfig) {
    writeFile(
      dir,
      "stryker.config.json",
      JSON.stringify({ testRunner: "vitest", incremental: false, mutator: { excludedMutations: ["StringLiteral"] } }),
    );
  }
  return dir;
}

function makeCtx(
  dir: string,
  host: StageMutationContext["host"],
  overrides?: Partial<StageMutationContext>,
): StageMutationContext {
  return {
    root: dir,
    scanRoot: dir,
    stage: "pre-pr",
    leg: "linux-x64",
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    testedMergeSha: MERGE_SHA,
    evaluatedSha: MERGE_SHA,
    baseFiles: ["src/a.ts", "README.md"],
    candidateFiles: ["src/a.ts", "README.md"],
    changedFiles: ["src/a.ts"],
    policyInputs: ["stryker.config.json"],
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    mutationPolicy: { scope: ["src/**/*.ts", "!**/*.test.ts"], budget: 300, critical: [] },
    gateDeclarations: DEFAULT_DECLS,
    host,
    env: {},
    now: () => new Date(FIXED_TIME),
    readGitBlob: async (_sha: string, path: string) =>
      path === "stryker.config.json" ? '{"testRunner":"vitest"}' : undefined,
    readUnifiedDiff: async () => undefined,
    ...overrides,
  };
}

function makeBroadProfile(dir: string, files: string[], killed: number, survived = 0): QualityProfileRecord {
  const map: Record<string, string> = {};
  for (const rel of files) {
    map[rel] = sha256Hex(readFileSync(join(dir, rel)));
  }
  const total = killed + survived;
  return {
    profile: "broad",
    engine: "stryker@10.1.1",
    scope: "src/**/*.ts",
    lane: "broad",
    qualityInputsHash: "1".repeat(64),
    sourceDigest: computeSourceDigest(map),
    files: map,
    mutationScore: total > 0 ? (killed / total) * 100 : 100,
    counts: {
      Killed: killed,
      Survived: survived,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      totalMutants: total,
    },
    receiptRef: {
      receiptDigest: "2".repeat(64),
      verdict: "pass",
      inputIntegrityStatus: "pass",
      gateStatus: "pass",
      reportPresent: true,
    },
    dispositions: [],
    evaluatedSha: BASE_SHA,
  };
}

function makeClock(stepMs: number): () => Date {
  let cursor = Date.parse(FIXED_TIME);
  return () => {
    const current = new Date(cursor);
    cursor += stepMs;
    return current;
  };
}

function writeCampaign(dir: string, id: string, moduleFile: string): void {
  writeFile(
    dir,
    ".superman/ci/critical-campaign.json",
    JSON.stringify({
      version: 1,
      root: "src",
      groups: [
        {
          id,
          case: "test/a.test.ts",
          name: "add",
          platform: "all",
          spans: [{ module: moduleFile, anchor: "return a + b;" }],
        },
      ],
    }),
  );
}

test("G6 fresh critical cases fail closed without invoking Stryker", async () => {
  const dir = setupRepo();
  const { host, calls } = makeHost(dir, { criticalStatus: 1 });
  const out = await executeStageG6(
    makeCtx(dir, host, {
      mutationPolicy: {
        scope: ["src/**/*.ts"],
        budget: 300,
        critical: [{ id: "crit-1", module: "src/a.ts", case: "test/a.test.ts", runner: "vitest" }],
      },
    }),
  );
  expect(out.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expect(out.result.reason).toContain("fresh critical case crit-1 failed");
  expect(calls.some((c) => c.args.includes("stryker"))).toBe(false);
});

test("G6 fresh critical cases pass, map criticalModules, and track faultControlsTriggered", async () => {
  const dir = setupRepo();
  writeFile(dir, "src/b.ts", SRC_B);
  const { host, calls } = makeHost(dir);
  const critRes = await executeStageG6(
    makeCtx(dir, host, {
      baseFiles: ["src/a.ts", "src/b.ts"],
      candidateFiles: ["src/a.ts", "src/b.ts"],
      changedFiles: ["test/a.test.ts"],
      mutationPolicy: {
        scope: ["src/**/*.ts"],
        budget: 300,
        critical: [{ id: "crit-node", module: "src/a.ts", case: "test/a.test.ts", runner: "node-test" }],
      },
    }),
  );
  expect(critRes.result.status).toBe("pass");
  expect(critRes.quality).toMatchObject({
    existingFiles: ["src/a.ts"],
    broadened: false,
    faultControlsTriggered: true,
  });
  expect(calls.some((c) => c.program === "node" && c.args.includes("test/a.test.ts"))).toBe(true);

  const quiet = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, {
      stage: "ci",
      broadAudit: true,
      changedFiles: ["README.md"],
      mutationPolicy: { scope: ["src/**/*.ts"], budget: 300, critical: [] },
    }),
  );
  expect(quiet.result.status).toBe("pass");
  expect(quiet.quality).toMatchObject({ lane: "broad", faultControlsTriggered: false });
  expect("performanceDebt" in (quiet.quality ?? {})).toBe(false);
});

test("G6 nightly refuses malformed, non-object, incomplete broad-audit-state.json, or missing activatedAt", async () => {
  const dir = setupRepo();
  const { host } = makeHost(dir);

  writeFile(dir, ".superman/ci/broad-audit-state.json", "{bad json");
  const badJson = await executeStageG6(makeCtx(dir, host, { stage: "nightly" }));
  expect(badJson.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(badJson.result.reason).toContain("malformed JSON");

  writeFile(dir, ".superman/ci/broad-audit-state.json", "[]");
  const nonObj = await executeStageG6(makeCtx(dir, host, { stage: "nightly" }));
  expect(nonObj.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(nonObj.result.reason).toContain("must be a JSON object");

  const partialLastCases = [
    { completedAt: "2026-12-05T00:00:00.000Z", qualityInputsHash: "h" },
    { sha: BASE_SHA, qualityInputsHash: "h" },
    { sha: BASE_SHA, completedAt: "2026-12-05T00:00:00.000Z" },
  ];
  for (const lastAccepted of partialLastCases) {
    writeFile(dir, ".superman/ci/broad-audit-state.json", JSON.stringify({ lastAccepted }));
    const res = await executeStageG6(makeCtx(dir, host, { stage: "nightly" }));
    expect(res.result).toMatchObject({
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      reason: "G6: broad-audit-state.json missing activatedAt",
    });
  }

  rmSync(join(dir, ".superman/ci/broad-audit-state.json"));
  const noState = await executeStageG6(makeCtx(dir, host, { stage: "nightly" }));
  expect(noState.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "policy-refusal",
    reason: "G6: nightly broad audit state missing activatedAt",
  });
});

function expectedNightlySortedPolicyHash(): string {
  const blobLine = (path: string, text: string): [string, string] => {
    const bytes = Buffer.from(text, "utf8");
    const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    return [path, `100644 blob ${oid}\t${path}\0`];
  };
  return sha256(
    JSON.stringify({
      schema: "superman.bootstrap-quality/4",
      tools: { stryker: "10.1.1", typescript: "5.9.3" },
      policies: [blobLine("a.json", '{"ok":true}'), blobLine("z.json", '{"z":1}')],
      scopes: {
        duplication: ["src/**/*.ts"],
        mutation: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequest: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestSelection: "changed-files",
      },
      execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
      critical: [],
    }),
  );
}

test("executeStageG6 nightly fails closed as policy-refusal on a releaseRevision mismatch or a policy input missing from the candidate", async () => {
  const dir = setupRepo();
  const { host } = makeHost(dir);

  const badRel = await executeStageG6(
    makeCtx(dir, host, { stage: "nightly", releaseRevision: BASE_SHA, evaluatedSha: MERGE_SHA }),
  );
  expect(badRel.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(badRel.result.reason).toContain("releaseRevision");

  writeFile(
    dir,
    ".superman/ci/broad-audit-state.json",
    JSON.stringify({
      lastAccepted: { sha: BASE_SHA, completedAt: "2026-12-05T00:00:00.000Z", qualityInputsHash: "a".repeat(64) },
    }),
  );
  const missingInput = await executeStageG6(
    makeCtx(dir, host, {
      stage: "nightly",
      policyInputs: ["z.json", "a.json"],
      readGitBlob: async (_sha: string, p: string) => (p === "a.json" ? '{"ok":true}' : undefined),
    }),
  );
  expect(missingInput.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(missingInput.result.reason).toContain("quality policy input is missing from the candidate: z.json");
});

test("executeStageG6 nightly returns the declared n/a when it falls back to lastAccepted.completedAt and the hash of the sorted policyInputs still matches", async () => {
  const dir = setupRepo();
  const { host } = makeHost(dir);
  const expectedHash = expectedNightlySortedPolicyHash();
  writeFile(
    dir,
    ".superman/ci/broad-audit-state.json",
    JSON.stringify({
      lastAccepted: { sha: BASE_SHA, completedAt: "2026-12-05T00:00:00.000Z", qualityInputsHash: expectedHash },
      attempts: "not-an-array",
      findings: [
        {
          id: "f-ok",
          kind: "noncritical-regression",
          severity: "noncritical",
          status: "triaged",
          owner: "alice",
          openedAt: "2026-12-06T00:00:00.000Z",
        },
      ],
    }),
  );

  const seenShas: string[] = [];
  const declared = await executeStageG6(
    makeCtx(dir, host, {
      stage: "nightly",
      policyInputs: ["z.json", "a.json"],
      approvers: ["alice"],
      readGitBlob: async (sha: string, p: string) => {
        if (p === "a.json" || p === "z.json") seenShas.push(sha);
        if (p === "a.json") return '{"ok":true}';
        if (p === "z.json") return '{"z":1}';
        return undefined;
      },
    }),
  );
  expect(declared.result).toEqual({
    gate: "G6",
    status: "n/a",
    reason: "ordinary daily nightly run within 7-day cadence does not require a daily broad audit",
    engine: "stryker",
    version: "10.1.1",
    leg: "linux-x64",
    selectionRule: "whole-scope",
  });
  expect(seenShas).toEqual([MERGE_SHA, MERGE_SHA]);
  const ba = declared.broadAudit as {
    applicability: { required: boolean; requiredQualityInputsHash: string };
    clock: { invalidOwnershipFindings: { id: string }[]; attemptHistory: unknown[]; blocked: boolean };
  };
  expect(ba.applicability.required).toBe(false);
  expect(ba.applicability.requiredQualityInputsHash).toBe(expectedHash);
  expect(ba.clock.invalidOwnershipFindings).toEqual([]);
  expect(ba.clock.attemptHistory).toEqual([]);
  expect(ba.clock.blocked).toBe(false);
});

test("executeStageG6 nightly fails closed as policy-refusal when clock.blocked is true even if broad audit is not required", async () => {
  const dir = setupRepo();
  const { host } = makeHost(dir);
  const expectedHash = expectedNightlySortedPolicyHash();
  writeFile(
    dir,
    ".superman/ci/broad-audit-state.json",
    JSON.stringify({
      lastAccepted: { sha: BASE_SHA, completedAt: "2026-12-05T00:00:00.000Z", qualityInputsHash: expectedHash },
      findings: [
        {
          id: "f-bad",
          kind: "noncritical-regression",
          severity: "noncritical",
          status: "triaged",
          owner: "mallory",
          openedAt: "2026-12-06T00:00:00.000Z",
        },
      ],
    }),
  );
  const blockedDaily = await executeStageG6(
    makeCtx(dir, host, {
      stage: "nightly",
      policyInputs: ["z.json", "a.json"],
      env: { SUPERMAN_APPROVER: "alice" },
      readGitBlob: async (_sha: string, p: string) =>
        p === "a.json" ? '{"ok":true}' : p === "z.json" ? '{"z":1}' : undefined,
    }),
  );
  expect(blockedDaily.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(blockedDaily.result.reason).toContain("broad audit clock blocked");
  expect(
    (blockedDaily.broadAudit as { clock: { invalidOwnershipFindings: { id: string }[] } }).clock
      .invalidOwnershipFindings,
  ).toHaveLength(1);
});

test("G6 nightly emits raw n/a for wrapper accounting and preserves broadAudit on downstream policy error", async () => {
  const dir = setupRepo({ omitStrykerConfig: true });
  const { host } = makeHost(dir);
  writeFile(dir, ".superman/ci/broad-audit-state.json", JSON.stringify({ activatedAt: "2026-12-05T00:00:00.000Z" }));

  const rawNa = await executeStageG6(makeCtx(dir, host, { stage: "nightly", gateDeclarations: [] }));
  expect(rawNa.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(rawNa.broadAudit).toBeDefined();

  const missingCfg = await executeStageG6(makeCtx(dir, host, { stage: "nightly", broadAudit: true }));
  expect(missingCfg.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(missingCfg.broadAudit).toBeDefined();
});

test("executeStageG6 nightly runs the broad lane in first-audit mode for broadAudit and in release mode for a matching releaseRevision", async () => {
  const dir = setupRepo();
  const { host } = makeHost(dir);

  const first = await executeStageG6(makeCtx(dir, host, { stage: "nightly", broadAudit: true }));
  expect(first.result.status).toBe("pass");
  expect(first.quality).toMatchObject({ lane: "broad" });
  expect((first.broadAudit as { applicability: { mode: string } }).applicability.mode).toBe("first-audit");

  const rel = await executeStageG6(makeCtx(dir, host, { stage: "nightly", releaseRevision: MERGE_SHA }));
  expect(rel.result.status).toBe("pass");
  expect(rel.quality).toMatchObject({ lane: "broad" });
  expect((rel.broadAudit as { applicability: { mode: string } }).applicability.mode).toBe("release");
});

test("executeStageG6 nightly compares a weekly audit with the last accepted SHA after 8.5 days, keeps activatedAt and the attempt history, and accepts the default approver as finding owner", async () => {
  const dir = setupRepo();
  const baseDir = setupRepo();
  const { host } = makeHost(dir);

  const prevAuditSha = "d".repeat(40);
  writeFile(
    dir,
    ".superman/ci/broad-audit-state.json",
    JSON.stringify({
      activatedAt: "2026-11-29T00:00:00.000Z",
      lastAccepted: { sha: prevAuditSha, completedAt: "2026-11-29T00:00:00.000Z", qualityInputsHash: "0".repeat(64) },
      attempts: [
        {
          id: "a1",
          sha: prevAuditSha,
          completedAt: "2026-12-06T00:00:00.000Z",
          status: "accepted",
          profile: "broad",
          qualityInputsHash: "0".repeat(64),
        },
      ],
      findings: [
        {
          id: "f-def",
          kind: "noncritical-regression",
          severity: "noncritical",
          status: "triaged",
          owner: "approver",
          openedAt: "2026-12-06T00:00:00.000Z",
        },
      ],
    }),
  );
  const materializedOverrides: (string | undefined)[] = [];
  const weekly = await executeStageG6(
    makeCtx(dir, host, {
      stage: "nightly",
      materializeBaseSnapshot: async (_files: readonly string[], override?: string) => {
        materializedOverrides.push(override);
        return baseDir;
      },
    }),
  );
  expect(weekly.result.status).toBe("pass");
  expect(weekly.quality).toMatchObject({ lane: "broad" });
  expect(materializedOverrides).toEqual([prevAuditSha]);
  const clock = (
    weekly.broadAudit as {
      clock: {
        activatedAt: string;
        attemptHistory: unknown[];
        nonResettingAttemptIds: string[];
        invalidOwnershipFindings: unknown[];
      };
    }
  ).clock;
  expect(clock.activatedAt).toBe("2026-11-29T00:00:00.000Z");
  expect(clock.attemptHistory).toHaveLength(1);
  expect(clock.nonResettingAttemptIds).toEqual(["a1"]);
  expect(clock.invalidOwnershipFindings).toEqual([]);
});

test("executeStageG6 nightly fails closed on an overdue broad audit clock even when lastAccepted is non-object", async () => {
  const dir = setupRepo();
  const { host } = makeHost(dir);

  writeFile(
    dir,
    ".superman/ci/broad-audit-state.json",
    JSON.stringify({ activatedAt: "2026-11-01T00:00:00.000Z", lastAccepted: "not-an-object" }),
  );
  const overdueBlocked = await executeStageG6(makeCtx(dir, host, { stage: "nightly" }));
  expect(overdueBlocked.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(overdueBlocked.result.reason).toContain("14-calendar-day freshness window");
});

test("G6 refuses missing, malformed, or invalid stryker.config.json", async () => {
  const dir = setupRepo({ omitStrykerConfig: true });
  const { host } = makeHost(dir);

  const missing = await executeStageG6(makeCtx(dir, host));
  expect(missing.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(missing.result.reason).toContain("stryker.config.json must be a JSON object");

  writeFile(dir, "stryker.config.json", "{invalid");
  const malformed = await executeStageG6(makeCtx(dir, host));
  expect(malformed.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(malformed.result.reason).toContain("malformed JSON");

  writeFile(dir, "stryker.config.json", JSON.stringify({ testRunner: "vitest", incremental: true }));
  const invalid = await executeStageG6(makeCtx(dir, host));
  expect(invalid.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(invalid.result.reason).toContain("incremental");
});

test("G6 refuses malformed or schema-invalid campaign and disposition files", async () => {
  const dir = setupRepo();
  const { host } = makeHost(dir);

  writeFile(dir, ".superman/ci/critical-campaign.json", "{bad");
  const badCamp = await executeStageG6(makeCtx(dir, host));
  expect(badCamp.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(badCamp.result.reason).toContain("malformed JSON");

  writeFile(dir, ".superman/ci/critical-campaign.json", JSON.stringify({ version: 2 }));
  const badCampSchema = await executeStageG6(makeCtx(dir, host));
  expect(badCampSchema.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(badCampSchema.result.reason).toContain("invalid critical-campaign.json header");
  rmSync(join(dir, ".superman/ci/critical-campaign.json"));

  writeFile(dir, ".superman/ci/mutation-dispositions.json", "{bad");
  const badDisp = await executeStageG6(makeCtx(dir, host));
  expect(badDisp.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(badDisp.result.reason).toContain("malformed JSON");

  writeFile(dir, ".superman/ci/mutation-dispositions.json", JSON.stringify({ version: 99 }));
  const badDispSchema = await executeStageG6(makeCtx(dir, host));
  expect(badDispSchema.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(badDispSchema.result.reason).toContain("invalid mutation-dispositions.json");
});

test("G6 resolves fresh disposition assumptions from disk and reopens missing assumption files", async () => {
  const dir = setupRepo();
  const identity = mutantIdentity(
    {
      mutatorName: "ArithmeticOperator",
      replacement: "a - b",
      location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
    },
    sourceShape(SRC_A),
  ).identity;
  writeCampaign(dir, "grp-a", "a.ts");
  const survHost = makeHost(dir, {
    onRun: () => ({ mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Survived" })] } }),
  });
  const baseDisp = {
    identity,
    file: "src/a.ts",
    kind: "equivalent",
    status: "Survived",
    approved: "2026-12-01",
    behaviour: "b",
    domain: "d",
    argument: "a",
    evidence: "e",
  };

  writeFile(
    dir,
    ".superman/ci/mutation-dispositions.json",
    JSON.stringify({
      version: 1,
      dispositions: [{ ...baseDisp, assumptions: [{ path: "src/a.ts", sha256: sha256(SRC_A) }] }],
    }),
  );
  const freshOk = await executeStageG6(makeCtx(dir, survHost.host));
  expect(freshOk.result.status).toBe("pass");

  writeFile(
    dir,
    ".superman/ci/mutation-dispositions.json",
    JSON.stringify({
      version: 1,
      dispositions: [{ ...baseDisp, assumptions: [{ path: "src/missing.ts", sha256: "0".repeat(64) }] }],
    }),
  );
  const reopenedFail = await executeStageG6(makeCtx(dir, survHost.host));
  expect(reopenedFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "critical-survivor" });
});

test("G6 handles empty scope, whole enclosing files without a narrowing proof, dependency broadening, and missing source", async () => {
  const dir = setupRepo();
  writeFile(dir, "src/b.ts", SRC_B);
  const { host, calls } = makeHost(dir);

  const naOk = await executeStageG6(makeCtx(dir, host, { changedFiles: ["README.md"] }));
  expect(naOk.result).toMatchObject({
    gate: "G6",
    status: "n/a",
    reason: "no risk-affected product mutation scope; critical cases executed fresh",
  });

  const naRaw = await executeStageG6(makeCtx(dir, host, { changedFiles: ["README.md"], gateDeclarations: [] }));
  expect(naRaw.result).toMatchObject({
    gate: "G6",
    status: "n/a",
    reason: "no risk-affected product mutation scope; critical cases executed fresh",
  });

  const narrowed = await executeStageG6(
    makeCtx(dir, host, {
      baseFiles: ["src/a.ts", "src/b.ts"],
      candidateFiles: ["src/a.ts", "src/b.ts"],
      changedFiles: ["src/a.ts"],
      readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
    }),
  );
  expect(narrowed.result.status).toBe("pass");
  const dryCall = calls.find((c) => c.args.includes("--dryRunOnly"));
  expect(dryCall?.args).toContain("src/a.ts");
  const candCall = calls.find((c) => c.args.includes("stryker") && !c.args.includes("--dryRunOnly"));
  expect(candCall?.args).toContain("3");

  const outOfScope = await executeStageG6(
    makeCtx(dir, host, {
      baseFiles: ["src/a.ts", "scripts/helper.sh"],
      candidateFiles: ["src/a.ts", "scripts/helper.sh"],
      changedFiles: ["scripts/helper.sh"],
    }),
  );
  expect(outOfScope.result.status).toBe("pass");
  expect(outOfScope.quality).toMatchObject({
    broadened: true,
    broadenedReasons: ["unknown-impact"],
    existingFiles: ["src/a.ts"],
  });

  const broadened = await executeStageG6(
    makeCtx(dir, host, {
      baseFiles: ["src/a.ts", "src/b.ts"],
      candidateFiles: ["src/a.ts", "src/b.ts"],
      changedFiles: ["package.json"],
    }),
  );
  expect(broadened.result.status).toBe("pass");
  expect(broadened.quality).toMatchObject({
    broadened: true,
    broadenedReasons: ["dependency-change"],
    existingFiles: ["src/a.ts", "src/b.ts"],
  });

  const missingSrc = await executeStageG6(
    makeCtx(dir, host, {
      baseFiles: ["src/ghost.ts"],
      candidateFiles: ["src/ghost.ts"],
      changedFiles: ["src/ghost.ts"],
    }),
  );
  expect(missingSrc.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "incomplete-report",
    reason: "G6: missing source src/ghost.ts",
  });
});

test("G6 dry-run failures fail closed (ENOENT, exit stderr, missing count)", async () => {
  const dir = setupRepo();

  const enoent = await executeStageG6(makeCtx(dir, makeHost(dir, { dryRun: { throwNotFound: true } }).host));
  expect(enoent.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command", toolVersion: "10.1.1" });
  expect(enoent.result.reason).toContain("ENOENT");

  const stderrFail = await executeStageG6(
    makeCtx(dir, makeHost(dir, { dryRun: { status: 1, stderr: "  boom  " } }).host),
  );
  expect(stderrFail.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "failed-command",
    reason: "G6: Stryker dry run failed: boom",
  });

  const noCount = await executeStageG6(makeCtx(dir, makeHost(dir, { dryRun: { stdout: "Done\n" } }).host));
  expect(noCount.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
});

test("G6 budget boundaries pass at exact limit or unbounded and route CI defer vs pre-pr fail", async () => {
  const dir = setupRepo();

  const exactHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 12 source file(s) with 12 mutant(s)\n" },
    onRun: () => ({
      mutantsByFile: { "src/a.ts": Array.from({ length: 12 }, (_, idx) => makeMutant(idx + 1)) },
    }),
  });
  const exact = await executeStageG6(
    makeCtx(dir, exactHost.host, { mutationPolicy: { scope: ["src/**/*.ts"], budget: 12, critical: [] } }),
  );
  expect(exact.result).toMatchObject({ status: "pass", metrics: { mutants: 12, dryRunMutants: 12 } });

  const unbounded = await executeStageG6(
    makeCtx(dir, exactHost.host, { mutationPolicy: { scope: ["src/**/*.ts"], critical: [] } }),
  );
  expect(unbounded.result.status).toBe("pass");

  const overHost = makeHost(dir, { dryRun: { stdout: "Instrumented 1 source file(s) with 42 mutant(s)\n" } });
  const ciDefer = await executeStageG6(
    makeCtx(dir, overHost.host, { stage: "ci", mutationPolicy: { scope: ["src/**/*.ts"], budget: 10, critical: [] } }),
  );
  expect(ciDefer.result).toMatchObject({
    gate: "G6",
    status: "deferred",
    kind: "slow-lane-required",
    reason: "slow lane: g6-slow carries the verdict (42 > 10)",
    toolVersion: "10.1.1",
  });
  expect(ciDefer.quality).toMatchObject({ lane: "normal", mutantCount: 42 });

  const prePrFail = await executeStageG6(
    makeCtx(dir, overHost.host, {
      stage: "pre-pr",
      mutationPolicy: { scope: ["src/**/*.ts"], budget: 10, critical: [] },
    }),
  );
  expect(prePrFail.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "slow-lane-required",
    reason: "G6: slow lane required (42 mutants exceed budget 10)",
  });
});

function makeFortyTwoMutantHost(dir: string) {
  return makeHost(dir, {
    dryRun: { stdout: "Instrumented 1 source file(s) with 42 mutant(s)\n" },
    onRun: () => ({
      mutantsByFile: { "src/a.ts": Array.from({ length: 42 }, (_, idx) => makeMutant(idx + 1)) },
    }),
  });
}

test("executeStageG6 slow lane returns declared n/a when selection is within budget without SUPERMAN_SLOW_REASON", async () => {
  const dir = setupRepo();
  const { host } = makeFortyTwoMutantHost(dir);

  const inBudget = await executeStageG6(makeCtx(dir, host, { stage: "ci", mutationLane: "slow", env: {} }));
  expect(inBudget.result).toMatchObject({ gate: "G6", status: "n/a", reason: "slow lane not required (42 <= 300)" });

  const exactInBudget = await executeStageG6(
    makeCtx(dir, host, {
      stage: "ci",
      mutationLane: "slow",
      mutationPolicy: { scope: ["src/**/*.ts"], budget: 42, critical: [] },
      env: {},
    }),
  );
  expect(exactInBudget.result).toMatchObject({
    gate: "G6",
    status: "n/a",
    reason: "slow lane not required (42 <= 42)",
  });
});

test("executeStageG6 slow lane enters slow lane on explicit SUPERMAN_SLOW_REASON and fails closed when unbounded without reason", async () => {
  const dir = setupRepo();
  const { host } = makeFortyTwoMutantHost(dir);

  const exactWithReason = await executeStageG6(
    makeCtx(dir, host, {
      stage: "ci",
      mutationLane: "slow",
      mutationPolicy: { scope: ["src/**/*.ts"], budget: 42, critical: [] },
      env: { SUPERMAN_SLOW_REASON: "normal wall-clock exhausted" },
    }),
  );
  expect(exactWithReason.result.status).toBe("pass");

  const noReason = await executeStageG6(
    makeCtx(dir, host, {
      stage: "ci",
      mutationLane: "slow",
      mutationPolicy: { scope: ["src/**/*.ts"], critical: [] },
      env: {},
    }),
  );
  expect(noReason.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(noReason.result.reason).toContain("slow lane entry requires");
});

test("executeStageG6 slow lane auto-justifies on dry-run budget exceedance without SUPERMAN_SLOW_REASON", async () => {
  const dir = setupRepo();
  const { host } = makeFortyTwoMutantHost(dir);

  const autoJustified = await executeStageG6(
    makeCtx(dir, host, {
      stage: "ci",
      mutationLane: "slow",
      mutationPolicy: { scope: ["src/**/*.ts"], budget: 10, critical: [] },
      env: {},
    }),
  );
  expect(autoJustified.result.status).toBe("pass");
  expect(autoJustified.quality).toMatchObject({ lane: "slow" });
});

test("executeStageG6 slow lane rejects mismatched originating H/B/M env values and passes on matching H/B/M", async () => {
  const dir = setupRepo();
  const { host } = makeFortyTwoMutantHost(dir);

  for (const env of [
    { SUPERMAN_ORIGINATING_HEAD_SHA: "f".repeat(40) },
    { SUPERMAN_ORIGINATING_BASE_SHA: "f".repeat(40) },
    { SUPERMAN_ORIGINATING_MERGE_SHA: "f".repeat(40) },
  ]) {
    const mismatch = await executeStageG6(
      makeCtx(dir, host, {
        stage: "ci",
        mutationLane: "slow",
        mutationPolicy: { scope: ["src/**/*.ts"], budget: 10, critical: [] },
        env,
      }),
    );
    expect(mismatch.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
    expect(mismatch.result.reason).toContain("exact same H/B/M identity");
  }

  const matchingHbm = await executeStageG6(
    makeCtx(dir, host, {
      stage: "ci",
      mutationLane: "slow",
      mutationPolicy: { scope: ["src/**/*.ts"], budget: 10, critical: [] },
      env: {
        SUPERMAN_ORIGINATING_HEAD_SHA: HEAD_SHA,
        SUPERMAN_ORIGINATING_BASE_SHA: BASE_SHA,
        SUPERMAN_ORIGINATING_MERGE_SHA: MERGE_SHA,
      },
    }),
  );
  expect(matchingHbm.result.status).toBe("pass");
});

test("executeStageG6 slow lane refuses malformed SUPERMAN_PRIOR_FAILURES and passes on a valid failure list", async () => {
  const dir = setupRepo();
  const { host } = makeFortyTwoMutantHost(dir);

  for (const raw of ["{bad", "{}"]) {
    const res = await executeStageG6(
      makeCtx(dir, host, {
        stage: "ci",
        mutationLane: "slow",
        env: { SUPERMAN_SLOW_REASON: "budget exceeded", SUPERMAN_PRIOR_FAILURES: raw },
      }),
    );
    expect(res.result).toMatchObject({
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      reason: "G6: malformed SUPERMAN_PRIOR_FAILURES",
    });
  }

  const validWithPrior = await executeStageG6(
    makeCtx(dir, host, {
      stage: "ci",
      mutationLane: "slow",
      mutationPolicy: { scope: ["src/**/*.ts"], budget: 10, critical: [] },
      env: {
        SUPERMAN_SLOW_REASON: "normal budget exceeded",
        SUPERMAN_PRIOR_FAILURES: JSON.stringify([
          { attempt: 1, gate: "G6", kind: "slow-lane-required", reason: "42 > 10" },
        ]),
      },
    }),
  );
  expect(validWithPrior.result.status).toBe("pass");
});

test("G6 fails on Stryker command errors, unrestored files, and missing/stale/malformed reports", async () => {
  const dir = setupRepo();

  const enoent = await executeStageG6(makeCtx(dir, makeHost(dir, { onRun: () => ({ throwNotFound: true }) }).host));
  expect(enoent.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expect(enoent.result.reason).toContain("ENOENT");

  const stderrFail = await executeStageG6(
    makeCtx(dir, makeHost(dir, { onRun: () => ({ status: 1, stderr: "crash\n" }) }).host),
  );
  expect(stderrFail.result.reason).toBe("G6: Stryker run failed: crash");

  const emptyStderr = await executeStageG6(
    makeCtx(dir, makeHost(dir, { onRun: () => ({ status: 2, stderr: "   " }) }).host),
  );
  expect(emptyStderr.result.reason).toBe("G6: Stryker run failed: exit 2");

  const dirtyHost = makeHost(dir, {
    onRun: () => {
      writeFile(dir, "src/a.ts", "// mutated and left dirty\n");
      return {};
    },
  });
  const unrestored = await executeStageG6(makeCtx(dir, dirtyHost.host));
  expect(unrestored.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "incomplete-report",
    reason: "G6: Stryker did not restore src/a.ts",
  });
  writeFile(dir, "src/a.ts", SRC_A);

  writeStrykerReport(dir, { selectors: ["src/a.ts"], files: ["src/a.ts"] });
  const missingRep = await executeStageG6(makeCtx(dir, makeHost(dir, { onRun: () => ({ skipReport: true }) }).host));
  expect(missingRep.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "incomplete-report",
    reason: "G6: missing or malformed Stryker report",
  });

  const malformedRep = await executeStageG6(
    makeCtx(
      dir,
      makeHost(dir, {
        onRun: () => {
          writeFile(dir, ".superman-ci/mutation.json", "{bad");
          return { skipReport: true };
        },
      }).host,
    ),
  );
  expect(malformedRep.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
});

test("G6 enforces framework pins, supports default/custom pins, and passes NoCoverage with healthy controls", async () => {
  const dir = setupRepo();

  const badVer = await executeStageG6(makeCtx(dir, makeHost(dir, { onRun: () => ({ strykerVersion: "9.0.0" }) }).host));
  expect(badVer.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report", toolVersion: "10.1.1" });
  expect(badVer.result.reason).toContain("framework pin");

  const customVerHost = makeHost(dir, {
    onRun: () => ({ strykerVersion: "10.2.0", tsVersion: "5.9.4" }),
  });
  const customOk = await executeStageG6(
    makeCtx(dir, customVerHost.host, { tools: { stryker: "10.2.0", typescript: "5.9.4" } }),
  );
  expect(customOk.result).toMatchObject({ status: "pass", toolVersion: "10.2.0" });

  const noCovHost = makeHost(dir, {
    onRun: () => ({ mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "NoCoverage" })] } }),
  });
  const noCovOk = await executeStageG6(makeCtx(dir, noCovHost.host, { tools: {} }));
  expect(noCovOk.result.status).toBe("pass");
});

test("executeStageG6 skips base comparison when baseSha equals evaluatedSha", async () => {
  const dir = setupRepo();
  const baseDir = setupRepo();

  let matCalls = 0;
  const sameShaHost = makeHost(dir);
  const sameSha = await executeStageG6(
    makeCtx(dir, sameShaHost.host, {
      baseSha: MERGE_SHA,
      evaluatedSha: MERGE_SHA,
      readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
      materializeBaseSnapshot: async () => {
        matCalls += 1;
        return baseDir;
      },
    }),
  );
  expect(sameSha.result.status).toBe("pass");
  expect(matCalls).toBe(0);
  const sameShaCand = sameShaHost.calls.find((c) => c.args.includes("stryker") && !c.args.includes("--dryRunOnly"));
  expect(sameShaCand?.args).toContain("src/a.ts");
});

test("executeStageG6 fails closed when base snapshot materialization is missing for differing SHAs", async () => {
  const dir = setupRepo();

  const undefSnap = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, { materializeBaseSnapshot: async () => undefined }),
  );
  expect(undefSnap.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "incomplete-report",
    toolVersion: "10.1.1",
  });
  expect(undefSnap.result.reason).toContain("failed to materialize base snapshot");
});

test("executeStageG6 fails as failed-command when the Stryker run on the base snapshot fails", async () => {
  const dir = setupRepo();
  const baseDir = setupRepo();

  const baseFailHost = makeHost(dir, {
    onRun: (call) => (call.cwd === baseDir ? { status: 1, stderr: "base failed" } : {}),
  });
  const baseFail = await executeStageG6(
    makeCtx(dir, baseFailHost.host, { materializeBaseSnapshot: async () => baseDir }),
  );
  expect(baseFail.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "failed-command",
    reason: "G6: Stryker run failed: base failed",
  });
});

test("executeStageG6 runs timeout confirmation on base measurements, failing unconfirmed timeouts and passing confirmed ones", async () => {
  const dir = setupRepo();
  const baseDir = setupRepo();

  const baseTimeoutFailHost = makeHost(dir, {
    onRun: (call) =>
      call.cwd === baseDir
        ? { mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out" })] } }
        : {},
  });
  const baseTimeoutFail = await executeStageG6(
    makeCtx(dir, baseTimeoutFailHost.host, { materializeBaseSnapshot: async () => baseDir }),
  );
  expect(baseTimeoutFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(baseTimeoutFail.result.reason).toContain("unexplained mutant timeout");

  let baseRuns = 0;
  const baseTimeoutOkHost = makeHost(dir, {
    onRun: (call) => {
      if (call.cwd !== baseDir) return {};
      baseRuns += 1;
      return {
        mutantsByFile: {
          "src/a.ts": [
            makeMutant(1, {
              status: "Timeout",
              statusReason: baseRuns > 1 ? "Hit limit reached (500/500)" : "Timed out",
            }),
          ],
        },
      };
    },
  });
  const baseTimeoutOk = await executeStageG6(
    makeCtx(dir, baseTimeoutOkHost.host, { materializeBaseSnapshot: async () => baseDir }),
  );
  expect(baseTimeoutOk.result.status).toBe("pass");
});

test("executeStageG6 refuses a same-scope mutation regression when a mutant killed on the base survives on the candidate", async () => {
  const dir = setupRepo();
  const baseDir = setupRepo();

  const regHost = makeHost(dir, {
    onRun: (call) =>
      call.cwd === dir
        ? { mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Survived" })] } }
        : { mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Killed" })] } },
  });
  const reg = await executeStageG6(makeCtx(dir, regHost.host, { materializeBaseSnapshot: async () => baseDir }));
  expect(reg.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal", toolVersion: "10.1.1" });
  expect(reg.result.reason).toContain("same-scope mutation regression");
});

test("executeStageG6 runs base and candidate on equivalent existingFiles populations and records enclosing-file selectors", async () => {
  const dir = setupRepo();
  const baseDir = setupRepo();

  const okHost = makeHost(dir);
  const okBase = await executeStageG6(
    makeCtx(dir, okHost.host, {
      readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
      materializeBaseSnapshot: async () => baseDir,
    }),
  );
  expect(okBase.result.status).toBe("pass");
  const candCall = okHost.calls.find(
    (c) => c.cwd === dir && c.args.includes("stryker") && !c.args.includes("--dryRunOnly"),
  );
  const baseCall = okHost.calls.find((c) => c.cwd === baseDir && c.args.includes("stryker"));
  expect(candCall?.args).toContain("src/a.ts");
  expect(baseCall?.args).toContain("src/a.ts");
  expect(okBase.quality?.existingSelectors).toEqual(["src/a.ts"]);
});

test("executeStageG6 measures new-only files and fails closed on any non-critical survivor under requireAllKilled", async () => {
  const dir = setupRepo();
  writeFile(dir, "src/newOnly.ts", SRC_A);

  const passNew = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, {
      baseFiles: [],
      candidateFiles: ["src/newOnly.ts"],
      changedFiles: ["src/newOnly.ts"],
    }),
  );
  expect(passNew.result).toMatchObject({ status: "pass", score: 100, metrics: { mutants: 1, dryRunMutants: 1 } });
  expect(passNew.quality).toMatchObject({ existingFiles: [], newFiles: ["src/newOnly.ts"] });

  const newSurvHost = makeHost(dir, {
    onRun: () => ({ mutantsByFile: { "src/newOnly.ts": [makeMutant(1, { status: "Survived" })] } }),
  });
  const newSurvFail = await executeStageG6(
    makeCtx(dir, newSurvHost.host, {
      baseFiles: [],
      candidateFiles: ["src/newOnly.ts"],
      changedFiles: ["src/newOnly.ts"],
    }),
  );
  expect(newSurvFail.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "mutation-survivor",
    toolVersion: "10.1.1",
  });
});

test("executeStageG6 combines existing and new file mutant counts and scores accurately", async () => {
  const dir = setupRepo();
  writeFile(dir, "src/newOnly.ts", SRC_A);

  const mixedHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 2 source file(s) with 3 mutant(s)\n" },
    onRun: (_call, parsed): RunHookResult =>
      parsed.files.includes("src/a.ts")
        ? {
            mutantsByFile: {
              "src/a.ts": [makeMutant(1, { status: "Killed" }), makeMutant(2, { status: "Survived" })],
            },
          }
        : { mutantsByFile: { "src/newOnly.ts": [makeMutant(3, { status: "Killed" })] } },
  });
  const mixedPass = await executeStageG6(
    makeCtx(dir, mixedHost.host, {
      baseFiles: ["src/a.ts"],
      candidateFiles: ["src/a.ts", "src/newOnly.ts"],
      changedFiles: ["src/a.ts", "src/newOnly.ts"],
    }),
  );
  expect(mixedPass.result.status).toBe("pass");
  expect(mixedPass.result.metrics).toEqual({ mutants: 3, dryRunMutants: 3 });
  expect(mixedPass.result.score).toBeCloseTo(200 / 3, 5);
  expect(mixedPass.quality).toMatchObject({ totalMutants: 3 });
});

test("executeStageG6 computes a 100 percent score cleanly when mixed existing and new files produce zero mutants", async () => {
  const dir = setupRepo();
  writeFile(dir, "src/newOnly.ts", SRC_A);

  const zeroMixedHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 2 source file(s) with 0 mutant(s)\n" },
    onRun: (_call, parsed) => ({ mutantsByFile: Object.fromEntries(parsed.files.map((f) => [f, []])) }),
  });
  const zeroMixed = await executeStageG6(
    makeCtx(dir, zeroMixedHost.host, {
      baseFiles: ["src/a.ts"],
      candidateFiles: ["src/a.ts", "src/newOnly.ts"],
      changedFiles: ["src/a.ts", "src/newOnly.ts"],
    }),
  );
  expect(zeroMixed.result).toMatchObject({ status: "pass", score: 100, metrics: { mutants: 0, dryRunMutants: 0 } });
});

test("executeStageG6 fails as failed-command when the Stryker run of the new files fails after the existing files pass", async () => {
  const dir = setupRepo();
  writeFile(dir, "src/newOnly.ts", SRC_A);

  const failCmd = await executeStageG6(
    makeCtx(
      dir,
      makeHost(dir, {
        onRun: (_call, parsed) => (parsed.files.includes("src/newOnly.ts") ? { status: 1, stderr: "new failed" } : {}),
      }).host,
      {
        baseFiles: ["src/a.ts"],
        candidateFiles: ["src/a.ts", "src/newOnly.ts"],
        changedFiles: ["src/a.ts", "src/newOnly.ts"],
      },
    ),
  );
  expect(failCmd.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "failed-command",
    reason: "G6: Stryker run failed: new failed",
  });
});

test("executeStageG6 reports a survivor in a new-only campaign file as critical-survivor", async () => {
  const dir = setupRepo();
  writeFile(dir, "src/newOnly.ts", SRC_A);

  writeCampaign(dir, "grp-1", "newOnly.ts");
  const critHost = makeHost(dir, {
    onRun: () => ({ mutantsByFile: { "src/newOnly.ts": [makeMutant(1, { status: "Survived" })] } }),
  });
  const critFail = await executeStageG6(
    makeCtx(dir, critHost.host, {
      baseFiles: [],
      candidateFiles: ["src/newOnly.ts"],
      changedFiles: ["src/newOnly.ts"],
    }),
  );
  expect(critFail.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "critical-survivor",
    toolVersion: "10.1.1",
  });
});

test("executeStageG6 fails closed when triggered fault controls observe zero dry-run mutants or missing campaign files in sorted order", async () => {
  const dir = setupRepo();
  writeCampaign(dir, "grp-a", "a.ts");

  const zeroDryHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 1 source file(s) with 0 mutant(s)\n" },
    onRun: () => ({ mutantsByFile: { "src/a.ts": [] } }),
  });
  const zeroDryFail = await executeStageG6(makeCtx(dir, zeroDryHost.host));
  expect(zeroDryFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(zeroDryFail.result.reason).toContain("dry run instrumented 0 mutants");

  writeFile(dir, "src/b.ts", SRC_B);
  const missingFromScope = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, {
      baseFiles: ["src/b.ts"],
      candidateFiles: ["src/b.ts"],
      changedFiles: ["src/b.ts"],
    }),
  );
  expect(missingFromScope.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(missingFromScope.result.reason).toContain("missing campaign file(s): src/a.ts");

  const missingOnDisk = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, {
      baseFiles: ["src/a.ts", "src/ghost.ts"],
      candidateFiles: ["src/a.ts", "src/ghost.ts"],
      changedFiles: ["src/a.ts"],
    }),
  );
  writeCampaign(dir, "grp-ghost", "ghost.ts");
  const ghostDiskFail = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, {
      baseFiles: ["src/a.ts", "src/ghost.ts"],
      candidateFiles: ["src/a.ts", "src/ghost.ts"],
      changedFiles: ["src/a.ts"],
    }),
  );
  expect(missingOnDisk.result.status).toBe("pass");
  expect(ghostDiskFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(ghostDiskFail.result.reason).toContain("missing campaign file(s): src/ghost.ts");

  writeFile(
    dir,
    ".superman/ci/critical-campaign.json",
    JSON.stringify({
      version: 1,
      root: "src",
      groups: [
        {
          id: "grp-multi",
          case: "test/a.test.ts",
          name: "multi",
          platform: "all",
          spans: [
            { module: "z.ts", anchor: "return z;" },
            { module: "b.ts", anchor: "return b;" },
          ],
        },
      ],
    }),
  );
  const multiMissingFail = await executeStageG6(makeCtx(dir, makeHost(dir).host, { changedFiles: ["src/a.ts"] }));
  expect(multiMissingFail.result.reason).toBe(
    "G6: bounded fault controls failed: missing campaign file(s): src/b.ts, src/z.ts",
  );
});

test("executeStageG6 passes a Killed broad run without triggered fault controls but marks activationPassed and attributionPassed false when the campaign file is missing", async () => {
  const dir = setupRepo();
  writeCampaign(dir, "grp-ghost", "ghost.ts");

  const broadMissingCamp = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, {
      stage: "ci",
      broadAudit: true,
      changedFiles: ["README.md"],
    }),
  );
  expect(broadMissingCamp.result.status).toBe("pass");
  expect(broadMissingCamp.quality?.controls).toEqual({
    discoveryPassed: true,
    activationPassed: false,
    attributionPassed: false,
  });
});

test("executeStageG6 passes with zero dry-run mutants and an empty campaign, with or without triggered fault controls, and marks only activationPassed true", async () => {
  const dir = setupRepo();
  const zeroDryHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 1 source file(s) with 0 mutant(s)\n" },
    onRun: () => ({ mutantsByFile: { "src/a.ts": [] } }),
  });

  const zeroTriggeredEmptyCamp = await executeStageG6(makeCtx(dir, zeroDryHost.host, { changedFiles: ["src/a.ts"] }));
  expect(zeroTriggeredEmptyCamp.result.status).toBe("pass");
  expect(zeroTriggeredEmptyCamp.quality?.controls).toEqual({
    discoveryPassed: false,
    activationPassed: true,
    attributionPassed: false,
  });

  const zeroKilled = await executeStageG6(
    makeCtx(dir, zeroDryHost.host, { stage: "ci", broadAudit: true, changedFiles: ["README.md"] }),
  );
  expect(zeroKilled.result.status).toBe("pass");
  expect(zeroKilled.quality?.controls).toEqual({
    discoveryPassed: false,
    activationPassed: true,
    attributionPassed: false,
  });
});

test("executeStageG6 refuses NoCoverage and Timeout mutants when zero dry-run mutants leave the controls unhealthy", async () => {
  const dir = setupRepo();

  const zeroNoCovHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 1 source file(s) with 0 mutant(s)\n" },
    onRun: () => ({ mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "NoCoverage" })] } }),
  });
  const zeroNoCov = await executeStageG6(
    makeCtx(dir, zeroNoCovHost.host, { stage: "ci", broadAudit: true, changedFiles: ["README.md"] }),
  );
  expect(zeroNoCov.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(zeroNoCov.result.reason).toContain("controls must pass before NoCoverage");

  const zeroTimeoutHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 1 source file(s) with 0 mutant(s)\n" },
    onRun: () => ({
      mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out" })] },
    }),
  });
  const zeroTimeout = await executeStageG6(
    makeCtx(dir, zeroTimeoutHost.host, { stage: "ci", broadAudit: true, changedFiles: ["README.md"] }),
  );
  expect(zeroTimeout.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(zeroTimeout.result.reason).toContain("without healthy control checks");
});

test("executeStageG6 confirms valid timeout replays and rejects unconfirmed timeouts", async () => {
  const dir = setupRepo();

  let runCount = 0;
  const confirmedHost = makeHost(dir, {
    onRun: () => {
      runCount += 1;
      return {
        mutantsByFile: {
          "src/a.ts": [
            makeMutant(1, {
              status: "Timeout",
              statusReason: runCount > 1 ? "Hit limit reached (500/500)" : "Timed out",
            }),
          ],
        },
      };
    },
  });
  const confirmed = await executeStageG6(makeCtx(dir, confirmedHost.host));
  expect(confirmed.result.status).toBe("pass");
  const replayCall = confirmedHost.calls.find(
    (c) => c.args.includes("stryker") && c.args.includes("--concurrency") && c.args.includes("1"),
  );
  expect(replayCall?.args).toContain("src/a.ts:2:9-2:14");

  const unconfirmedHost = makeHost(dir, {
    onRun: () => ({
      mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out" })] },
    }),
  });
  const unconfirmed = await executeStageG6(makeCtx(dir, unconfirmedHost.host));
  expect(unconfirmed.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "incomplete-report",
    toolVersion: "10.1.1",
  });
  expect(unconfirmed.result.reason).toContain("unexplained mutant timeout");
});

test("executeStageG6 fails as failed-command when the Stryker run of a timeout replay crashes", async () => {
  const dir = setupRepo();

  let failCount = 0;
  const crashHost = makeHost(dir, {
    onRun: () => {
      failCount += 1;
      return failCount === 1
        ? { mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out" })] } }
        : { status: 1, stderr: "replay crashed" };
    },
  });
  const crashed = await executeStageG6(makeCtx(dir, crashHost.host));
  expect(crashed.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "failed-command",
    reason: "G6: Stryker run failed: replay crashed",
  });
});

test("executeStageG6 fails closed on unexpected Error and non-Error throws inside replayMutant", async () => {
  const dir = setupRepo();

  for (const thrown of [new Error("unexpected replay error"), "raw-replay-throw"] as const) {
    let seenRuns = 0;
    const baseHost = makeHost(dir, {
      onRun: () => {
        seenRuns += 1;
        return { mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out" })] } };
      },
    }).host as NonNullable<StageMutationContext["host"]>;
    const throwingHost: NonNullable<StageMutationContext["host"]> = {
      ...baseHost,
      Command: class {
        constructor(
          private readonly program: string,
          private readonly opts: ConstructorParameters<NonNullable<StageMutationContext["host"]>["Command"]>[1],
        ) {}
        spawn() {
          if (seenRuns >= 1 && this.opts.args.includes("--concurrency") && this.opts.args.includes("1")) {
            throw thrown;
          }
          return new baseHost.Command(this.program, this.opts).spawn();
        }
      } as unknown as NonNullable<StageMutationContext["host"]>["Command"],
    };
    const res = await executeStageG6(makeCtx(dir, throwingHost));
    expect(res.result).toMatchObject({
      gate: "G6",
      status: "fail",
      kind: "failed-command",
      toolVersion: "10.1.1",
    });
    expect(res.result.reason).toContain(thrown instanceof Error ? thrown.message : thrown);
  }
});

test("G6 fails timeout confirmation when replay exceeds the lane deadline", async () => {
  const dir = setupRepo();
  let runCount = 0;
  const slowReplayHost = makeHost(dir, {
    onRun: () => {
      runCount += 1;
      return {
        mutantsByFile: {
          "src/a.ts": [
            makeMutant(1, {
              status: "Timeout",
              statusReason: runCount > 1 ? "Hit limit reached (500/500)" : "Timed out",
            }),
          ],
        },
      };
    },
  });
  let step = 0;
  const timestampsOverrunningDuringReplay = [
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 350_000,
  ];
  const clockOverrunningDuringReplay = () =>
    new Date(timestampsOverrunningDuringReplay[Math.min(step++, timestampsOverrunningDuringReplay.length - 1)]);
  const res = await executeStageG6(makeCtx(dir, slowReplayHost.host, { now: clockOverrunningDuringReplay }));
  expect(runCount).toBe(2);
  expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(res.result.reason).toContain("exceeded aggregate mutation deadline");
});

async function recordTimeoutDelays(run: (delays: readonly number[]) => Promise<void>): Promise<void> {
  const origSetTimeout = globalThis.setTimeout;
  const delays: number[] = [];
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: Parameters<typeof setTimeout>[0],
    ms?: number,
    ...rest: unknown[]
  ) => {
    if (typeof ms === "number") delays.push(ms);
    return origSetTimeout(fn, ms, ...rest);
  }) as typeof globalThis.setTimeout);
  try {
    await run(delays);
  } finally {
    spy.mockRestore();
  }
}

test("executeStageG6 runs normal-lane dry-run under the decoupled 1260s timeout and grants measurement a fresh 300s mutation cap plus the bounded internal dry-run allowance", async () => {
  const dir = setupRepo();
  await recordTimeoutDelays(async (delays) => {
    let clockMs = 0;
    const timedHost = makeHost(dir, {
      onDryRun: () => {
        clockMs += 10_000;
        return { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" };
      },
      onRun: () => {
        clockMs += 5_000;
        return {};
      },
    });
    const res = await executeStageG6(makeCtx(dir, timedHost.host, { now: () => new Date(clockMs) }));
    expect(res.result.status).toBe("pass");
    expect(delays).toContain(1_260_000);
    expect(delays).toContain(1_560_000);
    expect(res.quality?.wallMs).toBe(5_000);
    expect(res.quality?.phases).toMatchObject({
      startup: 0,
      controls: 0,
      dryRun: 10_000,
      candidateRun: 5_000,
      baseRun: 0,
      replays: 0,
      reporting: 0,
      cleanup: 0,
    });
  });
});

test("executeStageG6 decouples Stryker's internal initial test run from the normal-lane 300s mutation deadline when mutation work fits", async () => {
  const dir = setupRepo();
  writeFile(
    dir,
    "stryker.config.json",
    JSON.stringify({
      testRunner: "vitest",
      incremental: false,
      mutator: { excludedMutations: ["StringLiteral"] },
      reporters: ["clear-text", "json"],
    }),
  );
  let observed: EventRecorderConfig | undefined;
  await recordTimeoutDelays(async (delays) => {
    let clock = 0;
    const host = makeHost(dir, {
      onDryRun: () => {
        clock += 10_000;
        return { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" };
      },
      onRun: (call) => {
        clock += 420_000;
        observed = eventRecorderConfigFromCall(call);
        writeStrykerDryRunEvent(call, { net: 399000.4, overhead: 999.7 });
        return {
          stdout:
            "13:27:00 (42) INFO DryRunExecutor Initial test run succeeded. Ran 10 tests in 6 minutes 40 seconds (net 999999 ms, overhead 0 ms).\n",
        };
      },
    });
    const passed = await executeStageG6(makeCtx(dir, host.host, { now: () => new Date(clock) }));
    expect(passed.result.status, passed.result.reason).toBe("pass");
    expect(delays).toContain(1_560_000);
    expect(passed.quality?.wallMs).toBe(20_000);
    expect(passed.quality?.phases).toMatchObject({ dryRun: 410_000, candidateRun: 20_000 });
  });
  expect(observed?.reporters).toEqual(["clear-text", "json", "event-recorder"]);
  expect(typeof observed?.eventReporter?.baseDir).toBe("string");
  expect(existsSync(dirname(observed?.eventReporter?.baseDir as string))).toBe(false);
});

test("executeStageG6 preserves existing eventRecorder reporters and eventReporter options", async () => {
  const dir = setupRepo();
  writeFile(
    dir,
    "stryker.config.json",
    JSON.stringify({
      testRunner: "vitest",
      incremental: false,
      mutator: { excludedMutations: ["StringLiteral"] },
      reporters: ["clear-text", "event-recorder"],
      eventReporter: { foo: "bar" },
    }),
  );
  let observed: EventRecorderConfig | undefined;
  let clock = 0;
  const host = makeHost(dir, {
    onDryRun: () => {
      clock += 10_000;
      return { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" };
    },
    onRun: (call) => {
      clock += 420_000;
      observed = eventRecorderConfigFromCall(call);
      writeStrykerDryRunEvent(call, { net: 399000.4, overhead: 999.7 });
      return {};
    },
  });
  const result = await executeStageG6(makeCtx(dir, host.host, { now: () => new Date(clock) }));
  expect(result.result.status, result.result.reason).toBe("pass");
  expect(observed?.reporters).toEqual(["clear-text", "event-recorder"]);
  expect(observed?.eventReporter).toMatchObject({ foo: "bar" });
  expect(typeof observed?.eventReporter?.baseDir).toBe("string");
});

test("executeStageG6 still fails normal-lane mutation work that exceeds 300s after a decoupled internal initial test run", async () => {
  const dir = setupRepo();
  let clock = 0;
  const host = makeHost(dir, {
    onDryRun: () => {
      clock += 10_000;
      return { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" };
    },
    onRun: (call) => {
      clock += 720_000;
      writeStrykerDryRunEvent(call, { net: 399000.4, overhead: 999.7 });
      return {};
    },
  });
  const over = await executeStageG6(makeCtx(dir, host.host, { now: () => new Date(clock) }));
  expect(over.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(over.result.reason).toContain("exceeded aggregate mutation deadline");
  expect(over.quality?.phases).toMatchObject({ dryRun: 410_000, candidateRun: 320_000 });
});

test("executeStageG6 bounds and validates structured Stryker dry-run event timing", async () => {
  const fakeLine =
    "13:27:00 (42) INFO DryRunExecutor Initial test run succeeded. Ran 10 tests in 6 minutes 40 seconds (net 400000 ms, overhead 0 ms).\n";
  const cases: Array<{
    name: string;
    writeEvent?: (call: Call) => void;
    stdout?: string;
    stepMs: number;
    status: "pass" | "fail";
    wallMs?: number;
    dryRun: number;
    candidateRun: number;
  }> = [
    {
      name: "missing event charges the whole run",
      stdout: fakeLine,
      stepMs: 120_000,
      status: "pass",
      wallMs: 120_000,
      dryRun: 10_000,
      candidateRun: 120_000,
    },
    {
      name: "malformed event JSON charges the whole run",
      writeEvent: (call) => writeStrykerDryRunEvent(call, undefined, undefined, "{broken"),
      stepMs: 20_000,
      status: "pass",
      wallMs: 20_000,
      dryRun: 10_000,
      candidateRun: 20_000,
    },
    {
      name: "non-numeric timing charges the whole run",
      writeEvent: (call) => writeStrykerDryRunEvent(call, { net: "399000", overhead: 1000 }),
      stepMs: 20_000,
      status: "pass",
      wallMs: 20_000,
      dryRun: 10_000,
      candidateRun: 20_000,
    },
    {
      name: "negative timing charges the whole run",
      writeEvent: (call) => writeStrykerDryRunEvent(call, { net: -1, overhead: 1000 }),
      stepMs: 20_000,
      status: "pass",
      wallMs: 20_000,
      dryRun: 10_000,
      candidateRun: 20_000,
    },
    {
      name: "duplicate dry-run events charge the whole run",
      writeEvent: (call) => {
        writeStrykerDryRunEvent(call, { net: 100_000, overhead: 0 }, "00000-onDryRunCompleted.json");
        writeStrykerDryRunEvent(call, { net: 100_000, overhead: 0 }, "00001-onDryRunCompleted.json");
      },
      stepMs: 120_000,
      status: "pass",
      wallMs: 120_000,
      dryRun: 10_000,
      candidateRun: 120_000,
    },
    {
      name: "fractional millisecond timing is accepted",
      writeEvent: (call) => writeStrykerDryRunEvent(call, { net: 399000.4, overhead: 999.7 }),
      stepMs: 420_000,
      status: "pass",
      wallMs: 20_000,
      dryRun: 410_000,
      candidateRun: 20_000,
    },
    {
      name: "exactly DRY_RUN_COUNT_MS is accepted",
      writeEvent: (call) => writeStrykerDryRunEvent(call, { net: 1_260_000, overhead: 0 }),
      stepMs: 1_400_000,
      status: "pass",
      wallMs: 140_000,
      dryRun: 1_270_000,
      candidateRun: 140_000,
    },
    {
      name: "above DRY_RUN_COUNT_MS fails closed",
      writeEvent: (call) => writeStrykerDryRunEvent(call, { net: 1_260_001, overhead: 0 }),
      stepMs: 1_400_000,
      status: "fail",
      dryRun: 10_000,
      candidateRun: 1_400_000,
    },
    {
      name: "timing at or above total run time fails closed",
      writeEvent: (call) => writeStrykerDryRunEvent(call, { net: 500_000, overhead: 0 }),
      stepMs: 420_000,
      status: "fail",
      dryRun: 10_000,
      candidateRun: 420_000,
    },
    {
      name: "timing exactly at total run time fails closed",
      writeEvent: (call) => writeStrykerDryRunEvent(call, { net: 420_000, overhead: 0 }),
      stepMs: 420_000,
      status: "fail",
      dryRun: 10_000,
      candidateRun: 420_000,
    },
    {
      name: "empty event directory charges the whole run",
      writeEvent: (call) => mkdirSync(eventRecorderBaseDir(call), { recursive: true }),
      stepMs: 120_000,
      status: "pass",
      wallMs: 120_000,
      dryRun: 10_000,
      candidateRun: 120_000,
    },
    {
      name: "non-event files beside one event keep its timing",
      writeEvent: (call) => {
        writeStrykerDryRunEvent(call, { net: 399000.4, overhead: 999.7 });
        writeFileSync(join(eventRecorderBaseDir(call), "notes.txt"), "ignored");
      },
      stepMs: 420_000,
      status: "pass",
      wallMs: 20_000,
      dryRun: 410_000,
      candidateRun: 20_000,
    },
    {
      name: "event filename with a prefix is ignored",
      writeEvent: (call) =>
        writeStrykerDryRunEvent(call, { net: 60000, overhead: 10000 }, "x00000-onDryRunCompleted.json"),
      stepMs: 120_000,
      status: "pass",
      wallMs: 120_000,
      dryRun: 10_000,
      candidateRun: 120_000,
    },
    {
      name: "event filename with a suffix is ignored",
      writeEvent: (call) =>
        writeStrykerDryRunEvent(call, { net: 60000, overhead: 10000 }, "00000-onDryRunCompleted.json.bak"),
      stepMs: 120_000,
      status: "pass",
      wallMs: 120_000,
      dryRun: 10_000,
      candidateRun: 120_000,
    },
    {
      name: "dangling event file symlink charges the whole run",
      writeEvent: (call) => {
        const baseDir = eventRecorderBaseDir(call);
        mkdirSync(baseDir, { recursive: true });
        symlinkSync(join(baseDir, "missing-target.json"), join(baseDir, "00000-onDryRunCompleted.json"));
      },
      stepMs: 120_000,
      status: "pass",
      wallMs: 120_000,
      dryRun: 10_000,
      candidateRun: 120_000,
    },
    {
      name: "event without timing charges the whole run",
      writeEvent: (call) => writeStrykerDryRunEvent(call, undefined),
      stepMs: 20_000,
      status: "pass",
      wallMs: 20_000,
      dryRun: 10_000,
      candidateRun: 20_000,
    },
    {
      name: "event with null timing charges the whole run",
      writeEvent: (call) => writeStrykerDryRunEvent(call, undefined, undefined, '{"timing":null}'),
      stepMs: 20_000,
      status: "pass",
      wallMs: 20_000,
      dryRun: 10_000,
      candidateRun: 20_000,
    },
    {
      name: "non-numeric net timing charges the whole run",
      writeEvent: (call) => writeStrykerDryRunEvent(call, { net: "5", overhead: 0 }),
      stepMs: 120_000,
      status: "pass",
      wallMs: 120_000,
      dryRun: 10_000,
      candidateRun: 120_000,
    },
    {
      name: "non-numeric overhead timing charges the whole run",
      writeEvent: (call) => writeStrykerDryRunEvent(call, { net: 5, overhead: "0" }),
      stepMs: 120_000,
      status: "pass",
      wallMs: 120_000,
      dryRun: 10_000,
      candidateRun: 120_000,
    },
    {
      name: "negative overhead timing charges the whole run",
      writeEvent: (call) => writeStrykerDryRunEvent(call, { net: 5, overhead: -1 }),
      stepMs: 120_000,
      status: "pass",
      wallMs: 120_000,
      dryRun: 10_000,
      candidateRun: 120_000,
    },
    {
      name: "zero net with positive overhead is accepted",
      writeEvent: (call) => writeStrykerDryRunEvent(call, { net: 0, overhead: 5000 }),
      stepMs: 120_000,
      status: "pass",
      wallMs: 115_000,
      dryRun: 15_000,
      candidateRun: 115_000,
    },
  ];
  for (const item of cases) {
    const dir = setupRepo();
    let clock = 0;
    const host = makeHost(dir, {
      onDryRun: () => {
        clock += 10_000;
        return { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" };
      },
      onRun: (call) => {
        clock += item.stepMs;
        item.writeEvent?.(call);
        return { stdout: item.stdout ?? "" };
      },
    });
    const result = await executeStageG6(makeCtx(dir, host.host, { now: () => new Date(clock) }));
    expect(result.result.status, `${item.name}: ${result.result.reason}`).toBe(item.status);
    if (item.status === "fail") {
      expect(result.result.reason, item.name).toMatch(/exceeded (aggregate mutation deadline|job cap)/u);
    } else {
      expect(result.quality?.wallMs, item.name).toBe(item.wallMs);
    }
    expect(result.quality?.phases, item.name).toMatchObject({
      dryRun: item.dryRun,
      candidateRun: item.candidateRun,
    });
  }
});

test("executeStageG6 falls back to charging the whole run when Stryker config cannot carry the event recorder", async () => {
  const baseConfig = {
    testRunner: "vitest",
    incremental: false,
    mutator: { excludedMutations: ["StringLiteral"] },
  };
  const cases: Array<{
    name: string;
    config?: Record<string, unknown>;
    onDryRun?: (dir: string) => void;
  }> = [
    { name: "reporters string", config: { ...baseConfig, reporters: "clear-text" } },
    { name: "reporters empty array", config: { ...baseConfig, reporters: [] } },
    { name: "reporter empty string", config: { ...baseConfig, reporters: [""] } },
    { name: "reporter non-string", config: { ...baseConfig, reporters: ["clear-text", 42] } },
    { name: "reporter array entry", config: { ...baseConfig, reporters: ["clear-text", ["nested"]] } },
    { name: "eventReporter string", config: { ...baseConfig, eventReporter: "reports" } },
    { name: "eventReporter null", config: { ...baseConfig, eventReporter: null } },
    {
      name: "config removed after preflight",
      onDryRun: (dir) => rmSync(join(dir, "stryker.config.json")),
    },
    {
      name: "config malformed after preflight",
      onDryRun: (dir) => writeFileSync(join(dir, "stryker.config.json"), "{broken"),
    },
    {
      name: "config non-object after preflight",
      onDryRun: (dir) => writeFileSync(join(dir, "stryker.config.json"), "[]"),
    },
  ];
  for (const item of cases) {
    const dir = setupRepo();
    if (item.config) writeFile(dir, "stryker.config.json", JSON.stringify(item.config));
    let clock = 0;
    const { host, calls } = makeHost(dir, {
      onDryRun: () => {
        clock += 10_000;
        item.onDryRun?.(dir);
        return { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" };
      },
      onRun: () => {
        clock += 420_000;
        return {};
      },
    });
    const result = await executeStageG6(makeCtx(dir, host, { now: () => new Date(clock) }));
    expect(result.result, item.name).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(result.result.reason, item.name).toContain("exceeded aggregate mutation deadline");
    expect(result.quality?.phases, item.name).toMatchObject({ dryRun: 10_000, candidateRun: 420_000 });
    const runCall = calls.find(
      (call) => call.args.includes("stryker") && call.args.includes("run") && !call.args.includes("--dryRunOnly"),
    );
    expect(runCall, item.name).toBeDefined();
    const runIdx = runCall?.args.indexOf("run") ?? -1;
    expect(runCall?.args[runIdx + 1], item.name).toBe("stryker.config.json");
  }
});

test("executeStageG6 charges the whole run when the event recorder temp directory cannot be created", async () => {
  const dir = setupRepo();
  let clock = 0;
  const { host } = makeHost(dir, {
    onDryRun: () => {
      clock += 10_000;
      return { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" };
    },
    onRun: () => {
      clock += 420_000;
      return {};
    },
  });
  fsControl.failMkdtemp = true;
  try {
    const result = await executeStageG6(makeCtx(dir, host, { now: () => new Date(clock) }));
    expect(fsControl.failMkdtemp).toBe(false);
    expect(result.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(result.result.reason).toContain("exceeded aggregate mutation deadline");
    expect(result.quality?.phases).toMatchObject({ dryRun: 10_000, candidateRun: 420_000 });
  } finally {
    fsControl.failMkdtemp = false;
  }
});

test("executeStageG6 removes the event recorder temp directory when the config write fails", async () => {
  const dir = setupRepo();
  const cleanupDir = makeDir("superman-g6-tmp-");
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = cleanupDir;
  try {
    let clock = 0;
    const { host } = makeHost(dir, {
      onDryRun: () => {
        clock += 10_000;
        return { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" };
      },
      onRun: () => {
        clock += 420_000;
        return {};
      },
    });
    fsControl.failWrite = true;
    const result = await executeStageG6(makeCtx(dir, host, { now: () => new Date(clock) }));
    expect(fsControl.failWrite).toBe(false);
    expect(result.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(result.result.reason).toContain("exceeded aggregate mutation deadline");
    expect(result.quality?.phases).toMatchObject({ dryRun: 10_000, candidateRun: 420_000 });
    expect(readdirSync(cleanupDir)).toEqual([]);
  } finally {
    fsControl.failWrite = false;
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    rmSync(cleanupDir, { recursive: true, force: true });
  }
});

test("executeStageG6 does not decouple internal initial test runs on normal-lane baseRun or slow-lane measurements", async () => {
  const internalDryRunLine =
    "13:27:00 (42) INFO DryRunExecutor Initial test run succeeded. Ran 10 tests in 6 minutes 40 seconds (net 399000 ms, overhead 1000 ms).\n";
  const dir = setupRepo();
  const baseDir = setupRepo();
  let normalClock = 0;
  const normalHost = makeHost(dir, {
    onDryRun: () => {
      normalClock += 10_000;
      return { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" };
    },
    onRun: (call) => {
      normalClock += 420_000;
      const runIdx = call.args.indexOf("run");
      const configArg = runIdx >= 0 ? call.args[runIdx + 1] : undefined;
      if (configArg && isAbsolute(configArg)) {
        writeStrykerDryRunEvent(call, { net: 399000.4, overhead: 999.7 });
      }
      return { stdout: internalDryRunLine };
    },
  });
  const baseRun = await executeStageG6(
    makeCtx(dir, normalHost.host, {
      now: () => new Date(normalClock),
      materializeBaseSnapshot: async () => baseDir,
    }),
  );
  expect(baseRun.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(baseRun.result.reason).toContain("exceeded aggregate mutation deadline");
  expect(baseRun.quality?.phases).toMatchObject({ dryRun: 410_000, candidateRun: 20_000, baseRun: 420_000 });

  let slowClock = 0;
  const slowHost = makeHost(dir, {
    onDryRun: () => {
      slowClock += 10_000;
      return { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" };
    },
    onRun: () => {
      slowClock += 420_000;
      return { stdout: internalDryRunLine };
    },
  });
  const slow = await executeStageG6(
    makeCtx(dir, slowHost.host, {
      mutationLane: "slow",
      now: () => new Date(slowClock),
      env: { SUPERMAN_SLOW_REASON: "normal lane budget exceeded" },
      mutationPolicy: { scope: ["src/**/*.ts"], budget: 300, critical: [] },
    }),
  );
  expect(slow.result.status, slow.result.reason).toBe("pass");
  expect(slow.quality?.wallMs).toBe(430_000);
  expect(slow.quality?.phases).toMatchObject({ dryRun: 10_000, candidateRun: 420_000 });
});

test("executeStageG6 fails closed before spawning dry-run when the slow-lane budget is already exhausted", async () => {
  const dir = setupRepo();
  let preDryStep = 0;
  const preDryTimes = [0, 0, 0, 3_600_000, 3_600_000, 3_600_000];
  const preDryHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 1 source file(s) with 400 mutant(s)\n" },
  });
  const preDryFail = await executeStageG6(
    makeCtx(dir, preDryHost.host, {
      mutationLane: "slow",
      now: () => new Date(preDryTimes[Math.min(preDryStep++, preDryTimes.length - 1)]),
    }),
  );
  expect(preDryFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(preDryFail.result.reason).toContain("before spawn");
  expect(preDryHost.calls.some((c) => c.args.includes("stryker"))).toBe(false);
});

test("executeStageG6 fails closed before spawning candidate Stryker when slow-lane or normal-lane budget is exhausted", async () => {
  const dir = setupRepo();
  let slowClockMs = 0;
  const preCandHost = makeHost(dir, {
    onDryRun: () => {
      slowClockMs += 3_600_000;
      return { stdout: "Instrumented 1 source file(s) with 400 mutant(s)\n" };
    },
  });
  const preCandFail = await executeStageG6(
    makeCtx(dir, preCandHost.host, {
      mutationLane: "slow",
      now: () => new Date(slowClockMs),
    }),
  );
  expect(preCandFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(preCandFail.result.reason).toContain("before spawn");
  expect(preCandHost.calls.filter((c) => c.args.includes("stryker"))).toHaveLength(1);

  let normStep = 0;
  const normTimes = [0, 0, 0, 0, 0, 0, 0, 0, 300_000, 300_000, 300_000];
  const normHost = makeHost(dir);
  const normFail = await executeStageG6(
    makeCtx(dir, normHost.host, {
      now: () => new Date(normTimes[Math.min(normStep++, normTimes.length - 1)]),
    }),
  );
  expect(normFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(normFail.result.reason).toContain("before spawn");
  expect(normHost.calls.filter((c) => c.args.includes("stryker"))).toHaveLength(1);
});

const MODIFIED_SRC_A = "export function add(a: number, b: number): number {\n  return a + b + 0;\n}\n";
const SRC_DEP = "export const dep = 1;\n";

async function readApprovedBaseBlob(sha: string, path: string): Promise<string | undefined> {
  if (sha === BASE_SHA && path === "src/a.ts") return SRC_A;
  if (sha === BASE_SHA && path === "src/dep.ts") return SRC_DEP;
  return path === "stryker.config.json" ? '{"testRunner":"vitest"}' : undefined;
}

function makeSurvivorHost(dir: string) {
  return makeHost(dir, {
    onRun: () => ({ mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Survived" })] } }),
  });
}

function setupCandidateChangedSinceApproval(): { dir: string; approvedProfile: QualityProfileRecord } {
  const dir = setupRepo();
  const approvedProfile = makeBroadProfile(dir, ["src/a.ts"], 1, 0);
  writeFile(dir, "src/a.ts", MODIFIED_SRC_A);
  return { dir, approvedProfile };
}

test("executeStageG6 passes a survivor in the normal lane without applying the broad floor", async () => {
  const dir = setupRepo();
  const approvedProfile = makeBroadProfile(dir, ["src/a.ts"], 1, 0);

  const normalSkipFloor = await executeStageG6(
    makeCtx(dir, makeSurvivorHost(dir).host, {
      baseBroadProfile: approvedProfile,
      readGitBlob: readApprovedBaseBlob,
    }),
  );
  expect(normalSkipFloor.result.status).toBe("pass");
});

test("executeStageG6 passes the broad floor for a changed candidate by checking the approved profile against readGitBlob base bytes", async () => {
  const { dir, approvedProfile } = setupCandidateChangedSinceApproval();
  const profileWithDisp: QualityProfileRecord = {
    ...approvedProfile,
    counts: { ...approvedProfile.counts, Killed: 1, Survived: 1, totalMutants: 2 },
    mutationScore: 50,
    dispositions: [
      {
        identity: "id-1",
        file: "src/a.ts",
        kind: "equivalent",
        status: "Survived",
        approved: "2026-12-01",
        behaviour: "b",
        domain: "d",
        argument: "a",
        evidence: "e",
        assumptions: [
          { path: "src/a.ts", sha256: sha256(SRC_A) },
          { path: "src/dep.ts", sha256: sha256(SRC_DEP) },
        ],
      },
    ],
  };
  const broadPass = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, {
      stage: "ci",
      broadAudit: true,
      baseBroadProfile: profileWithDisp,
      readGitBlob: readApprovedBaseBlob,
    }),
  );
  expect(broadPass.result.status).toBe("pass");
});

test("executeStageG6 fails closed on approved-base source bytes mismatch when base bytes are tampered", async () => {
  const { dir, approvedProfile } = setupCandidateChangedSinceApproval();

  const tamperedBase = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, {
      stage: "ci",
      broadAudit: true,
      baseBroadProfile: approvedProfile,
      readGitBlob: async (_sha: string, path: string) => (path === "src/a.ts" ? "// tampered base\n" : undefined),
    }),
  );
  expect(tamperedBase.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(tamperedBase.result.reason).toContain("source bytes mismatch");
});

test("executeStageG6 refuses a broad floor regression when the candidate source differs from the approved base", async () => {
  const { dir, approvedProfile } = setupCandidateChangedSinceApproval();

  const broadReg = await executeStageG6(
    makeCtx(dir, makeSurvivorHost(dir).host, {
      stage: "ci",
      broadAudit: true,
      baseBroadProfile: approvedProfile,
      readGitBlob: readApprovedBaseBlob,
    }),
  );
  expect(broadReg.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(broadReg.result.reason).toContain("broad floor regression");
});

test("executeStageG6 refuses an approved broad profile that binds a source file missing from the base", async () => {
  const { dir, approvedProfile } = setupCandidateChangedSinceApproval();

  const missingFiles = { "src/deleted.ts": "3".repeat(64) };
  const missingProfile: QualityProfileRecord = {
    ...approvedProfile,
    files: missingFiles,
    sourceDigest: computeSourceDigest(missingFiles),
  };
  const broadMissing = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, {
      stage: "ci",
      broadAudit: true,
      baseBroadProfile: missingProfile,
      readGitBlob: readApprovedBaseBlob,
    }),
  );
  expect(broadMissing.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(broadMissing.result.reason).toContain("missing bound source file");
});

test("executeStageG6 records performanceDebt when duration exceeds target inside the aggregate deadline", async () => {
  const dir = setupRepo();

  const debtRes = await executeStageG6(makeCtx(dir, makeHost(dir).host, { now: makeClock(15_000) }));
  expect(debtRes.result.status).toBe("pass");
  expect(debtRes.quality?.performanceDebt).toMatchObject({ targetMs: 120_000 });
});

test("executeStageG6 fails closed when a candidate run starts inside budget and finishes past the aggregate deadline", async () => {
  const dir = setupRepo();

  let overStep = 0;
  const overTimes = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 350_000, 350_000, 350_000, 350_000];
  const overRes = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, { now: () => new Date(overTimes[Math.min(overStep++, overTimes.length - 1)]) }),
  );
  expect(overRes.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(overRes.result.reason).toContain("exceeded aggregate mutation deadline");
});

test("executeStageG6 caps slow-lane isolated timeout replays at 120s while allowing the main run the full 3600s budget", async () => {
  const dir = setupRepo();
  await recordTimeoutDelays(async (delays) => {
    let runs = 0;
    const slowReplayHost = makeHost(dir, {
      dryRun: { stdout: "Instrumented 1 source file(s) with 2 mutant(s)\n" },
      onRun: (_call, parsed) => {
        runs += 1;
        return {
          mutantsByFile: {
            "src/a.ts": parsed.selectors[0].includes(":")
              ? [
                  makeMutant(1, {
                    status: "Timeout",
                    statusReason: "Hit limit reached (500/500)",
                  }),
                ]
              : [
                  makeMutant(1, { status: "Timeout", statusReason: "Timed out" }),
                  makeMutant(2, { id: "m2", replacement: "a * b", status: "Killed" }),
                ],
          },
        };
      },
    });
    const slowRes = await executeStageG6(
      makeCtx(dir, slowReplayHost.host, {
        stage: "ci",
        mutationLane: "slow",
        mutationPolicy: { scope: ["src/**/*.ts"], budget: 1, critical: [] },
      }),
    );
    expect(slowRes.result.status, slowRes.result.reason).toBe("pass");
    expect(runs).toBe(2);
    expect(delays).toContain(120_000);
    expect(delays.filter((d) => d === 3_600_000)).toHaveLength(1);
  });
});

test("executeStageG6 caps isolated timeout replays at remainingMs when remaining time is below 120s", async () => {
  const dir = setupRepo();
  await recordTimeoutDelays(async (delays) => {
    let tightRuns = 0;
    let tightClock = 0;
    const tightHost = makeHost(dir, {
      onRun: () => {
        tightRuns += 1;
        if (tightRuns === 1) tightClock += 255_000;
        return {
          mutantsByFile: {
            "src/a.ts": [
              makeMutant(1, {
                status: "Timeout",
                statusReason: tightRuns > 1 ? "Hit limit reached (500/500)" : "Timed out",
              }),
            ],
          },
        };
      },
    });
    const tightRes = await executeStageG6(
      makeCtx(dir, tightHost.host, {
        now: () => new Date(tightClock),
      }),
    );
    expect(tightRes.result.status, tightRes.result.reason).toBe("pass");
    expect(delays).toContain(45_000);
    expect(delays).not.toContain(120_000);
  });
});

test("executeStageG6 re-caps an isolated timeout replay to the smaller remainingMs when the clock advances after the replay timeout is computed but before the spawn checks the budget", async () => {
  const dir = setupRepo();
  await recordTimeoutDelays(async (delays) => {
    let shrinkRuns = 0;
    let shrinkClock = 0;
    let inReplaySetup = false;
    const shrinkHost = makeHost(dir, {
      onRun: () => {
        shrinkRuns += 1;
        if (shrinkRuns === 1) {
          shrinkClock = 220_000;
          inReplaySetup = true;
        }
        return {
          mutantsByFile: {
            "src/a.ts": [
              makeMutant(1, {
                status: "Timeout",
                statusReason: shrinkRuns > 1 ? "Hit limit reached (500/500)" : "Timed out",
              }),
            ],
          },
        };
      },
    });
    const clockReadOfSpawnBudgetCheck = 4;
    let replayTicks = 0;
    const shrinkRes = await executeStageG6(
      makeCtx(dir, shrinkHost.host, {
        now: () => {
          if (inReplaySetup) {
            replayTicks += 1;
            if (replayTicks === clockReadOfSpawnBudgetCheck) shrinkClock += 15_000;
          }
          return new Date(shrinkClock);
        },
      }),
    );
    expect(shrinkRes.result.status, shrinkRes.result.reason).toBe("pass");
    expect(delays).toContain(65_000);
    expect(delays).not.toContain(80_000);
  });
});

const TWO_SOURCES = ["src/a.ts", "src/b.ts", "README.md"];

function recordedStrykerMutateArgs(calls: readonly Call[]): string[] {
  return calls
    .filter((call) => call.args.includes("stryker"))
    .map((call) => call.args[call.args.indexOf("--mutate") + 1]);
}

function twoSourceRepo(): string {
  const dir = setupRepo();
  writeFile(dir, "src/b.ts", SRC_B);
  return dir;
}

test("executeStageG6 mutates whole enclosing files in the risk-affected lane unless function narrowing is proved", async () => {
  const dir = twoSourceRepo();
  const { host, calls } = makeHost(dir);

  const outcome = await executeStageG6(
    makeCtx(dir, host, {
      baseFiles: TWO_SOURCES,
      candidateFiles: TWO_SOURCES,
      readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
    }),
  );

  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(new Set(recordedStrykerMutateArgs(calls))).toEqual(new Set(["src/a.ts"]));
});

function affectedForceFullOption(reason: string, group: "unknown-ownership" | "unclaimed" = "unknown-ownership") {
  return { affectedForceFull: { group, reason, triggers: [{ group, reason }] } };
}

test("executeStageG6 broadens the risk-affected lane to every existing file when the change model reports a force-full trigger", async () => {
  const dir = twoSourceRepo();
  const { host, calls } = makeHost(dir);

  const outcome = await executeStageG6(
    makeCtx(dir, host, {
      baseFiles: TWO_SOURCES,
      candidateFiles: TWO_SOURCES,
      ...affectedForceFullOption("README.md has no owner"),
    }),
  );

  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(new Set(recordedStrykerMutateArgs(calls))).toEqual(new Set(["src/a.ts,src/b.ts"]));
});

test("executeStageG6 broadens the risk-affected lane when a force-full trigger reports an unclaimed path", async () => {
  const dir = twoSourceRepo();
  const { host, calls } = makeHost(dir);

  const outcome = await executeStageG6(
    makeCtx(dir, host, {
      baseFiles: TWO_SOURCES,
      candidateFiles: TWO_SOURCES,
      ...affectedForceFullOption("src/a.ts is claimed by no provider", "unclaimed"),
    }),
  );

  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(new Set(recordedStrykerMutateArgs(calls))).toEqual(new Set(["src/a.ts,src/b.ts"]));
});

test("executeStageG6 selects mapped unchanged source or broadens on a test-only change and never returns n/a", async () => {
  const dir = twoSourceRepo();
  const mapped = makeHost(dir);
  const critical = [{ id: "crit-b", module: "src/b.ts", case: "test/b.test.ts", runner: "vitest" as const }];

  const mappedOutcome = await executeStageG6(
    makeCtx(dir, mapped.host, {
      baseFiles: TWO_SOURCES,
      candidateFiles: TWO_SOURCES,
      changedFiles: ["test/b.test.ts"],
      mutationPolicy: { scope: ["src/**/*.ts", "!**/*.test.ts"], budget: 300, critical },
    }),
  );

  expect(mappedOutcome.result.status, mappedOutcome.result.reason).toBe("pass");
  expect(new Set(recordedStrykerMutateArgs(mapped.calls))).toEqual(new Set(["src/b.ts"]));

  const unmapped = makeHost(dir);
  const unmappedOutcome = await executeStageG6(
    makeCtx(dir, unmapped.host, {
      baseFiles: TWO_SOURCES,
      candidateFiles: TWO_SOURCES,
      changedFiles: ["test/fixtures/input.json"],
    }),
  );

  expect(unmappedOutcome.result.status, unmappedOutcome.result.reason).toBe("pass");
  expect(new Set(recordedStrykerMutateArgs(unmapped.calls))).toEqual(new Set(["src/a.ts,src/b.ts"]));
});

test("executeStageG6 records the scope of the lane that actually ran rather than a blanket plan label", async () => {
  const dir = twoSourceRepo();
  const run = (overrides: Partial<StageMutationContext>) =>
    executeStageG6(
      makeCtx(dir, makeHost(dir).host, { baseFiles: TWO_SOURCES, candidateFiles: TWO_SOURCES, ...overrides }),
    );
  const risk = "the risk-affected selection: whole enclosing files of changed and mapped sources";

  const narrow = await run({});
  expect(narrow.result.evidence).toEqual({
    scope: { mode: "affected", cache: "never", reason: risk, files: ["src/a.ts"] },
  });

  const none = await run({ changedFiles: ["README.md"] });
  expect(none.result).toMatchObject({ status: "n/a" });
  expect(none.result.evidence).toEqual({ scope: { mode: "affected", cache: "never", reason: risk, files: [] } });

  const forced = await run({ changedFiles: ["src/a.ts"], ...affectedForceFullOption("x") });
  expect(forced.result.evidence).toEqual({
    scope: {
      mode: "full",
      cache: "never",
      reason: "the risk-affected selection broadened to the whole declared mutation scope: unknown-impact",
      files: ["src/a.ts", "src/b.ts"],
    },
  });

  const broad = await run({ stage: "ci", broadAudit: true, changedFiles: ["README.md"] });
  expect(broad.quality).toMatchObject({ lane: "broad", broadened: false });
  expect(broad.result.evidence).toEqual({
    scope: {
      mode: "full",
      cache: "never",
      reason: "the broad audit measures the whole approved operational mutation inventory G6 declares",
      files: ["src/a.ts", "src/b.ts"],
    },
  });

  const hunks = await run({
    mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 300, critical: [] },
    readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
  });
  expect(hunks.result.status, hunks.result.reason).toBe("pass");
  expect(hunks.result.evidence).toEqual({
    scope: {
      mode: "affected",
      cache: "never",
      reason: "the reviewed pull-request lane measures the candidate's changed lines and new files",
      files: ["src/a.ts"],
    },
  });
});

type CommandOpts = ConstructorParameters<NonNullable<StageMutationContext["host"]>["Command"]>[1];
type CommandSpawnResult = ReturnType<InstanceType<NonNullable<StageMutationContext["host"]>["Command"]>["spawn"]>;

function interceptCommand(
  base: NonNullable<StageMutationContext["host"]>,
  onSpawn: (opts: CommandOpts, delegate: () => CommandSpawnResult) => CommandSpawnResult,
): NonNullable<StageMutationContext["host"]> {
  return {
    ...base,
    Command: class {
      constructor(
        private readonly program: string,
        private readonly opts: CommandOpts,
      ) {}
      spawn() {
        return onSpawn(this.opts, () => new base.Command(this.program, this.opts).spawn());
      }
    } as unknown as NonNullable<StageMutationContext["host"]>["Command"],
  };
}

function primaryTimeoutMutants() {
  return {
    "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out" })],
    "src/b.ts": [makeMutant(2, { id: "m2", status: "Killed" })],
  };
}

function setupRestoreFixture() {
  const dir = setupRepo();
  const srcSub = "export const sub = (a: number, b: number): number => a - b;\n";
  const srcClean = "export const clean = 1;\n";
  writeFile(dir, "src/sub/deleted.ts", srcSub);
  writeFile(dir, "src/clean.ts", srcClean);
  const sentinelTime = new Date("2020-01-01T00:00:00.000Z");
  utimesSync(join(dir, "src/clean.ts"), sentinelTime, sentinelTime);
  const cleanMtimeBefore = statSync(join(dir, "src/clean.ts")).mtimeMs;
  const files = ["src/a.ts", "src/sub/deleted.ts", "src/clean.ts"];
  const tamperTree = () => {
    writeFile(dir, "src/a.ts", "// instrumented by Stryker\n");
    rmSync(join(dir, "src/sub"), { recursive: true, force: true });
    writeFile(dir, ".stryker-tmp/sandbox/mutant.ts", "// temp\n");
  };
  const expectTreeClean = () => {
    expect(existsSync(join(dir, "src/a.ts"))).toBe(true);
    expect(readFileSync(join(dir, "src/a.ts"), "utf8")).toBe(SRC_A);
    expect(existsSync(join(dir, "src/sub/deleted.ts"))).toBe(true);
    expect(readFileSync(join(dir, "src/sub/deleted.ts"), "utf8")).toBe(srcSub);
    expect(readFileSync(join(dir, "src/clean.ts"), "utf8")).toBe(srcClean);
    expect(statSync(join(dir, "src/clean.ts")).mtimeMs).toBe(cleanMtimeBefore);
    expect(existsSync(join(dir, ".stryker-tmp"))).toBe(false);
  };
  return { dir, files, tamperTree, expectTreeClean };
}

test("executeStageG6 restores modified and deleted originals without touching clean files and removes .stryker-tmp across dry-run and measurement failures", async () => {
  const { dir, files, tamperTree, expectTreeClean } = setupRestoreFixture();

  const measFailHost = makeHost(dir, {
    onRun: () => {
      tamperTree();
      return { status: 1, stderr: "ETIMEDOUT" };
    },
  });
  const measFail = await executeStageG6(
    makeCtx(dir, measFailHost.host, { baseFiles: files, candidateFiles: files, changedFiles: files }),
  );
  expect(measFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expectTreeClean();

  const dryFailHost = makeHost(dir, {
    onDryRun: () => {
      tamperTree();
      return { status: 1, stderr: "dry-run timed out" };
    },
  });
  const dryFail = await executeStageG6(
    makeCtx(dir, dryFailHost.host, { baseFiles: files, candidateFiles: files, changedFiles: files }),
  );
  expect(dryFail.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "failed-command",
    reason: "G6: Stryker dry run failed: dry-run timed out",
  });
  expectTreeClean();
});

test("executeStageG6 fails closed on exit-0 unrestored files before restoring originals and removing .stryker-tmp", async () => {
  const { dir, files, tamperTree, expectTreeClean } = setupRestoreFixture();

  const measExitZeroDeletedHost = makeHost(dir, {
    onRun: () => {
      rmSync(join(dir, "src/sub"), { recursive: true, force: true });
      writeFile(dir, ".stryker-tmp/leftover.txt", "x");
      return { skipReport: true };
    },
  });
  let measExitZeroDeleted: Awaited<ReturnType<typeof executeStageG6>> | undefined;
  let thrown: unknown;
  try {
    measExitZeroDeleted = await executeStageG6(
      makeCtx(dir, measExitZeroDeletedHost.host, { baseFiles: files, candidateFiles: files, changedFiles: files }),
    );
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeUndefined();
  expect(measExitZeroDeleted?.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "incomplete-report",
    reason: "G6: Stryker did not restore src/sub/deleted.ts",
  });
  expectTreeClean();

  const dryExitZeroTamperHost = makeHost(dir, {
    onDryRun: () => {
      tamperTree();
      return { status: 0, stdout: "Instrumented 3 source file(s) with 3 mutant(s)\n" };
    },
  });
  const dryExitZeroTamper = await executeStageG6(
    makeCtx(dir, dryExitZeroTamperHost.host, { baseFiles: files, candidateFiles: files, changedFiles: files }),
  );
  expect(dryExitZeroTamper.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "incomplete-report",
    reason: "G6: Stryker did not restore src/a.ts",
  });
  expectTreeClean();
});

test("executeStageG6 restores originals and removes .stryker-tmp when Stryker spawn throws", async () => {
  const { dir, files, tamperTree, expectTreeClean } = setupRestoreFixture();
  const makeThrowingHost = (throwOnDryRun: boolean) =>
    interceptCommand(makeHost(dir).host as NonNullable<StageMutationContext["host"]>, (opts, delegate) => {
      const isDry = opts.args.includes("--dryRunOnly");
      if (opts.args.includes("stryker") && isDry === throwOnDryRun) {
        tamperTree();
        throw new Error(throwOnDryRun ? "dry-spawn-boom" : "meas-spawn-boom");
      }
      return delegate();
    });

  await expect(
    executeStageG6(
      makeCtx(dir, makeThrowingHost(true), { baseFiles: files, candidateFiles: files, changedFiles: files }),
    ),
  ).rejects.toThrow("dry-spawn-boom");
  expectTreeClean();

  await expect(
    executeStageG6(
      makeCtx(dir, makeThrowingHost(false), { baseFiles: files, candidateFiles: files, changedFiles: files }),
    ),
  ).rejects.toThrow("meas-spawn-boom");
  expectTreeClean();
});

test("executeStageG6 detects a symlinked original on exit-0 and restores it as a regular file", async () => {
  const dir = twoSourceRepo();
  const outsideDir = makeDir("superman-g6-outside-");
  const outsideSameContent = join(outsideDir, "same-b.ts");
  writeFileSync(outsideSameContent, SRC_B, "utf8");
  const files = ["src/a.ts", "src/b.ts"];

  const sameLinkHost = makeHost(dir, {
    onRun: () => {
      rmSync(join(dir, "src/b.ts"), { force: true });
      symlinkSync(outsideSameContent, join(dir, "src/b.ts"));
      return { skipReport: true };
    },
  });
  const sameLinkRes = await executeStageG6(
    makeCtx(dir, sameLinkHost.host, { baseFiles: files, candidateFiles: files, changedFiles: files }),
  );
  expect(sameLinkRes.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "incomplete-report",
    reason: "G6: Stryker did not restore src/b.ts",
  });
  expect(lstatSync(join(dir, "src/b.ts")).isFile()).toBe(true);
  expect(readFileSync(join(dir, "src/b.ts"), "utf8")).toBe(SRC_B);
});

test("executeStageG6 replaces a symlinked or directory original safely without following symlinks, preserves mode, and isolates restore errors", async () => {
  const dir = twoSourceRepo();
  const outsideDir = makeDir("superman-g6-outside-");
  const outsideSentinel = join(outsideDir, "sentinel.txt");
  writeFileSync(outsideSentinel, "do-not-overwrite\n", "utf8");
  writeFile(dir, "src/dirTarget.ts", "export const d = 1;\n");
  writeFile(dir, "src/exec.ts", "export const e = 1;\n");
  writeFile(dir, "src/locked.ts", "export const locked = 1;\n");
  chmodSync(join(dir, "src/exec.ts"), 0o755);
  const lockedPath = join(dir, "src/locked.ts");
  const failFiles = ["src/locked.ts", "src/a.ts", "src/b.ts", "src/dirTarget.ts", "src/exec.ts"];
  try {
    const complexHost = makeHost(dir, {
      onRun: () => {
        writeFile(dir, "src/locked.ts", "// tampered locked\n");
        chmodSync(lockedPath, 0o444);
        rmSync(join(dir, "src/a.ts"), { force: true });
        symlinkSync(outsideSentinel, join(dir, "src/a.ts"));
        rmSync(join(dir, "src/dirTarget.ts"), { force: true });
        writeFile(dir, "src/dirTarget.ts/nested/junk.txt", "junk");
        writeFile(dir, "src/exec.ts", "// modified exec\n");
        writeFile(dir, ".stryker-tmp/sandbox/x.ts", "tmp");
        return { status: 1, stderr: "stryker crashed" };
      },
    });
    const res = await executeStageG6(
      makeCtx(dir, complexHost.host, { baseFiles: failFiles, candidateFiles: failFiles, changedFiles: failFiles }),
    );
    expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(res.result.reason).toContain("G6: cannot restore");
    expect(readFileSync(outsideSentinel, "utf8")).toBe("do-not-overwrite\n");
    expect(lstatSync(join(dir, "src/a.ts")).isFile()).toBe(true);
    expect(readFileSync(join(dir, "src/a.ts"), "utf8")).toBe(SRC_A);
    expect(lstatSync(join(dir, "src/dirTarget.ts")).isFile()).toBe(true);
    expect(readFileSync(join(dir, "src/dirTarget.ts"), "utf8")).toBe("export const d = 1;\n");
    expect(statSync(join(dir, "src/exec.ts")).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(dir, "src/exec.ts"), "utf8")).toBe("export const e = 1;\n");
    expect(existsSync(join(dir, ".stryker-tmp"))).toBe(true);
  } finally {
    chmodSync(lockedPath, 0o644);
  }
});

test("executeStageG6 preserves strykerTail, failureTail, quality, and original files on ETIMEDOUT with partial stdout", async () => {
  const dir = setupRepo();
  const baseHost = makeHost(dir).host as NonNullable<StageMutationContext["host"]>;
  const hangingHost = interceptCommand(baseHost, (opts, delegate) => {
    if (!opts.args.includes("stryker") || opts.args.includes("--dryRunOnly")) return delegate();
    writeFile(dir, "src/a.ts", "// instrumented during timeout\n");
    writeFile(dir, ".stryker-tmp/in-flight.ts", "tmp");
    let resolveStatus!: (val: { code: number; signal: string | null }) => void;
    const status = new Promise<{ code: number; signal: string | null }>((resolve) => {
      resolveStatus = resolve;
    });
    const encoder = new TextEncoder();
    return {
      pid: 4242,
      stdout: new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode("Mutation testing 42% (21/50)\n"));
          controller.close();
        },
      }),
      stderr: new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
      status,
      kill(signal: string) {
        resolveStatus({ code: 143, signal });
      },
    };
  });

  const outcome = await executeStageG6(makeCtx(dir, hangingHost, { timeoutMs: 30 }));
  expect(outcome.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "failed-command",
    reason: "G6: Stryker run failed: spawn pnpm ETIMEDOUT (ETIMEDOUT)",
  });
  expect((outcome.result.evidence as Record<string, unknown> | undefined)?.strykerTail).toBe(
    "Mutation testing 42% (21/50)",
  );
  expect(outcome.quality).toMatchObject({ lane: "normal", failureTail: "Mutation testing 42% (21/50)" });
  expect(readFileSync(join(dir, "src/a.ts"), "utf8")).toBe(SRC_A);
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(false);
});

test("executeStageG6 removes leftover stryker-setup-<worker>.js files after Stryker runs or dry-run failures while preserving pre-existing and unrelated files", async () => {
  const dir = setupRepo();
  writeFile(dir, "stryker-setup-existing.js", "preexisting\n");
  const outsideDir = makeDir("superman-g6-setup-outside-");
  const outsideSentinel = join(outsideDir, "sentinel.txt");
  writeFileSync(outsideSentinel, "do-not-overwrite\n", "utf8");
  const runFailHost = makeHost(dir, {
    onRun: () => {
      writeFile(dir, "stryker-setup-0.js", "setup-0\n");
      writeFile(dir, "stryker-setup-1.js", "setup-1\n");
      writeFile(dir, "stryker-setup-dir.js/nested.txt", "nested\n");
      mkdirSync(join(dir, "stryker-setup-empty.js"));
      writeFile(dir, "stryker-setup-2.js", "setup-2\n");
      symlinkSync(outsideSentinel, join(dir, "stryker-setup-link.js"));
      writeFile(dir, "stryker-setup-keep.txt", "keep-ext\n");
      writeFile(dir, "other-setup-1.js", "keep-prefix\n");
      return { status: 1, stderr: "stryker killed" };
    },
  });
  const runRes = await executeStageG6(makeCtx(dir, runFailHost.host));
  expect(runRes.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expect(readFileSync(join(dir, "stryker-setup-existing.js"), "utf8")).toBe("preexisting\n");
  expect(existsSync(join(dir, "stryker-setup-0.js"))).toBe(false);
  expect(existsSync(join(dir, "stryker-setup-1.js"))).toBe(false);
  expect(existsSync(join(dir, "stryker-setup-2.js"))).toBe(false);
  expect(existsSync(join(dir, "stryker-setup-link.js"))).toBe(false);
  expect(readFileSync(outsideSentinel, "utf8")).toBe("do-not-overwrite\n");
  expect(existsSync(join(dir, "stryker-setup-dir.js/nested.txt"))).toBe(true);
  expect(existsSync(join(dir, "stryker-setup-empty.js"))).toBe(true);
  expect(existsSync(join(dir, "stryker-setup-keep.txt"))).toBe(true);
  expect(existsSync(join(dir, "other-setup-1.js"))).toBe(true);

  const dryDir = setupRepo();
  writeFile(dryDir, "stryker-setup-existing.js", "dry-preexisting\n");
  const dryFailHost = makeHost(dryDir, {
    onDryRun: () => {
      writeFile(dryDir, "stryker-setup-0.js", "dry-setup\n");
      return { status: 1, stderr: "dry run killed" };
    },
  });
  const dryRes = await executeStageG6(makeCtx(dryDir, dryFailHost.host));
  expect(dryRes.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expect(readFileSync(join(dryDir, "stryker-setup-existing.js"), "utf8")).toBe("dry-preexisting\n");
  expect(existsSync(join(dryDir, "stryker-setup-0.js"))).toBe(false);
});

const AUX_ORIGINAL = "export const aux = (a: number): number => a + 1;\n";

function plantInPlaceResidue(dir: string): void {
  writeFile(dir, "test/aux.test.ts", `// @ts-nocheck\n${AUX_ORIGINAL}`);
  writeFile(dir, ".stryker-tmp/backup-97Xk2q/test/aux.test.ts", AUX_ORIGINAL);
  writeFile(dir, "stryker-setup-0.js", "export {};\n");
}

function expectResidueSwept(dir: string): void {
  expect(readFileSync(join(dir, "test/aux.test.ts"), "utf8")).toBe(AUX_ORIGINAL);
  expect(existsSync(join(dir, "stryker-setup-0.js"))).toBe(false);
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(false);
}

test("executeStageG6 restores non-scope in-place residue from the Stryker backup and removes root setup files after a hard-killed run", async () => {
  const dir = setupRepo();
  const baseHost = makeHost(dir).host as NonNullable<StageMutationContext["host"]>;
  const killedHost = interceptCommand(baseHost, (opts, delegate) => {
    if (!opts.args.includes("stryker") || opts.args.includes("--dryRunOnly")) return delegate();
    plantInPlaceResidue(dir);
    const encoder = new TextEncoder();
    return {
      pid: 4242,
      stdout: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("Mutation testing 12% (6/50)\n"));
          controller.close();
        },
      }),
      stderr: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      }),
      status: Promise.resolve({ code: 143, signal: "SIGKILL" }),
      kill() {},
    };
  });

  const outcome = await executeStageG6(makeCtx(dir, killedHost));
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expectResidueSwept(dir);
});

test("executeStageG6 sweeps in-place residue at gate entry so a previously hard-killed run cannot poison the next gate run", async () => {
  const dir = setupRepo();
  plantInPlaceResidue(dir);

  const outcome = await executeStageG6(makeCtx(dir, makeHost(dir).host, { changedFiles: ["README.md"] }));
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a" });
  expectResidueSwept(dir);
});

function sweepAtEntry(dir: string) {
  return executeStageG6(makeCtx(dir, makeHost(dir).host, { changedFiles: ["README.md"] }));
}

test("executeStageG6 restores newest Stryker backups first so the oldest original wins", async () => {
  const dir = setupRepo();
  const backupDir = join(dir, ".stryker-tmp");
  const names = ["backup-01", "backup-02", "backup-03"];
  for (const name of names) writeFile(dir, `.stryker-tmp/${name}/test/aux.test.ts`, `export const aux = "${name}";\n`);
  writeFile(dir, "test/aux.test.ts", "// @ts-nocheck\n");
  const observed = readdirSync(backupDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  expect(observed).toHaveLength(names.length);
  expect(new Set(observed)).toEqual(new Set(names));
  const contents = ["middle", "oldest", "newest"];
  const offsets = [20_000, 10_000, 30_000];
  const baseMs = Date.parse("2020-01-01T00:00:00.000Z");
  observed.forEach((name, index) => {
    writeFile(dir, `.stryker-tmp/${name}/test/aux.test.ts`, `export const aux = "${contents[index]}";\n`);
    const time = new Date(baseMs + offsets[index]);
    utimesSync(join(backupDir, name), time, time);
  });
  const outcome = await sweepAtEntry(dir);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(readFileSync(join(dir, "test/aux.test.ts"), "utf8")).toBe('export const aux = "oldest";\n');
  expect(existsSync(backupDir)).toBe(false);
});

test("executeStageG6 leaves content-equal backup targets untouched and restores regular targets in place", async () => {
  const dir = setupRepo();
  writeFile(dir, "test/equal.ts", "export const equal = 1;\n");
  writeFile(dir, ".stryker-tmp/backup-1/test/equal.ts", "export const equal = 1;\n");
  const equalPath = join(dir, "test/equal.ts");
  utimesSync(equalPath, new Date("2020-01-01T00:00:00.000Z"), new Date("2020-01-01T00:00:00.000Z"));
  const equalMtime = statSync(equalPath).mtimeMs;
  writeFile(dir, "test/regular.ts", "tampered\n");
  const aliasPath = join(dir, "test/alias.ts");
  linkSync(join(dir, "test/regular.ts"), aliasPath);
  writeFile(dir, ".stryker-tmp/backup-1/test/regular.ts", "export const regular = 1;\n");
  const outcome = await sweepAtEntry(dir);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(statSync(equalPath).mtimeMs).toBe(equalMtime);
  expect(readFileSync(equalPath, "utf8")).toBe("export const equal = 1;\n");
  expect(readFileSync(join(dir, "test/regular.ts"), "utf8")).toBe("export const regular = 1;\n");
  expect(readFileSync(aliasPath, "utf8")).toBe("export const regular = 1;\n");
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(false);
});

test("executeStageG6 restores missing targets and nested Stryker backup paths", async () => {
  const dir = setupRepo();
  writeFile(dir, ".stryker-tmp/backup-1/test/nested/deep/aux.test.ts", AUX_ORIGINAL);
  const outcome = await sweepAtEntry(dir);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(existsSync(join(dir, "test/nested/deep/aux.test.ts"))).toBe(true);
  expect(readFileSync(join(dir, "test/nested/deep/aux.test.ts"), "utf8")).toBe(AUX_ORIGINAL);
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(false);
});

test("executeStageG6 replaces symlink and directory targets without following symlinks and skips non-file backup entries", async () => {
  const dir = setupRepo();
  const outsideDir = makeDir("superman-g6-residue-outside-");
  const outsideSentinel = join(outsideDir, "sentinel.txt");
  writeFileSync(outsideSentinel, "do-not-overwrite\n", "utf8");
  mkdirSync(join(dir, "test"), { recursive: true });
  symlinkSync(outsideSentinel, join(dir, "test/link.test.ts"));
  mkdirSync(join(dir, "test/dir.test.ts/nested"), { recursive: true });
  writeFile(dir, "test/dir.test.ts/nested/old.txt", "old\n");
  writeFile(dir, ".stryker-tmp/backup-1/test/link.test.ts", "export const linked = 1;\n");
  writeFile(dir, ".stryker-tmp/backup-1/test/dir.test.ts", "export const dir = 1;\n");
  symlinkSync(outsideSentinel, join(dir, ".stryker-tmp/backup-1/test/ignored-link.ts"));
  const outcome = await sweepAtEntry(dir);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(lstatSync(join(dir, "test/link.test.ts")).isFile()).toBe(true);
  expect(readFileSync(join(dir, "test/link.test.ts"), "utf8")).toBe("export const linked = 1;\n");
  expect(readFileSync(outsideSentinel, "utf8")).toBe("do-not-overwrite\n");
  expect(lstatSync(join(dir, "test/dir.test.ts")).isFile()).toBe(true);
  expect(readFileSync(join(dir, "test/dir.test.ts"), "utf8")).toBe("export const dir = 1;\n");
  expect(existsSync(join(dir, "test/ignored-link.ts"))).toBe(false);
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(false);
});

test("executeStageG6 ignores non-backup entries inside the Stryker temp directory", async () => {
  const dir = setupRepo();
  writeFile(dir, "test/aux.test.ts", `// @ts-nocheck\n${AUX_ORIGINAL}`);
  writeFile(dir, ".stryker-tmp/backup-1/test/aux.test.ts", AUX_ORIGINAL);
  writeFile(dir, ".stryker-tmp/other/evil.ts", "export const evil = 1;\n");
  writeFile(dir, ".stryker-tmp/notes.txt", "notes\n");
  writeFile(dir, ".stryker-tmp/backup-file", "not a directory\n");
  const outcome = await sweepAtEntry(dir);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(readFileSync(join(dir, "test/aux.test.ts"), "utf8")).toBe(AUX_ORIGINAL);
  expect(existsSync(join(dir, "test/evil.ts"))).toBe(false);
  expect(existsSync(join(dir, "test/aux.test.ts"))).toBe(true);
  expect(existsSync(join(dir, "backup-file"))).toBe(false);
  expect(existsSync(join(dir, "notes.txt"))).toBe(false);
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(false);
});

test("executeStageG6 isolates a target restore failure while restoring readable files and retaining backups", async () => {
  const dir = setupRepo();
  const lockedDir = join(dir, "locked");
  writeFile(dir, "locked/.keep", "keep\n");
  chmodSync(lockedDir, 0o555);
  writeFile(dir, ".stryker-tmp/backup-1/locked/aux.test.ts", AUX_ORIGINAL);
  writeFile(dir, ".stryker-tmp/backup-1/test/good.test.ts", "export const good = 1;\n");
  writeFile(dir, "stryker-setup-0.js", "export {};\n");
  try {
    const outcome = await sweepAtEntry(dir);
    expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(outcome.result.reason).toContain("G6: cannot restore");
    expect(readFileSync(join(dir, "test/good.test.ts"), "utf8")).toBe("export const good = 1;\n");
    expect(existsSync(join(dir, "locked/aux.test.ts"))).toBe(false);
    expect(existsSync(join(dir, ".stryker-tmp"))).toBe(true);
    expect(existsSync(join(dir, "stryker-setup-0.js"))).toBe(false);
  } finally {
    chmodSync(lockedDir, 0o755);
  }
});

test("executeStageG6 isolates an unreadable backup file while restoring readable files and retaining backups", async () => {
  const dir = setupRepo();
  writeFile(dir, ".stryker-tmp/backup-1/test/unreadable.test.ts", "export const unreadable = 1;\n");
  writeFile(dir, ".stryker-tmp/backup-1/test/good.test.ts", "export const good = 1;\n");
  const unreadableBackup = join(dir, ".stryker-tmp/backup-1/test/unreadable.test.ts");
  chmodSync(unreadableBackup, 0o000);
  try {
    const outcome = await sweepAtEntry(dir);
    expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(outcome.result.reason).toContain("G6: cannot read Stryker backup");
    expect(readFileSync(join(dir, "test/good.test.ts"), "utf8")).toBe("export const good = 1;\n");
    expect(existsSync(join(dir, "test/unreadable.test.ts"))).toBe(false);
    expect(existsSync(join(dir, ".stryker-tmp"))).toBe(true);
  } finally {
    chmodSync(unreadableBackup, 0o644);
  }
});

test("executeStageG6 retains backups and fails closed when backup metadata is unreadable", async () => {
  const dir = setupRepo();
  writeFile(dir, ".stryker-tmp/backup-1/test/aux.test.ts", AUX_ORIGINAL);
  writeFile(dir, "test/aux.test.ts", "tampered\n");
  const tempDir = join(dir, ".stryker-tmp");
  chmodSync(tempDir, 0o444);
  try {
    const outcome = await sweepAtEntry(dir);
    expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(outcome.result.reason).toContain("G6: cannot read Stryker backup metadata");
    expect(readFileSync(join(dir, "test/aux.test.ts"), "utf8")).toBe("tampered\n");
    expect(existsSync(tempDir)).toBe(true);
  } finally {
    chmodSync(tempDir, 0o755);
  }
});

test("executeStageG6 retains backups and fails closed when the Stryker temp directory is unreadable", async () => {
  const dir = setupRepo();
  writeFile(dir, ".stryker-tmp/backup-1/test/aux.test.ts", AUX_ORIGINAL);
  const tempDir = join(dir, ".stryker-tmp");
  chmodSync(tempDir, 0o000);
  try {
    const outcome = await sweepAtEntry(dir);
    expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(outcome.result.reason).toContain("G6: cannot read Stryker temp directory");
    expect(existsSync(tempDir)).toBe(true);
  } finally {
    chmodSync(tempDir, 0o755);
  }
});

test("executeStageG6 isolates an unreadable backup subdirectory while restoring readable files", async () => {
  const dir = setupRepo();
  writeFile(dir, ".stryker-tmp/backup-1/blocked/aux.test.ts", AUX_ORIGINAL);
  writeFile(dir, ".stryker-tmp/backup-1/test/good.test.ts", "export const good = 1;\n");
  const blockedDir = join(dir, ".stryker-tmp/backup-1/blocked");
  chmodSync(blockedDir, 0o000);
  try {
    const outcome = await sweepAtEntry(dir);
    expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(outcome.result.reason).toContain("G6: cannot read Stryker backup directory");
    expect(readFileSync(join(dir, "test/good.test.ts"), "utf8")).toBe("export const good = 1;\n");
    expect(existsSync(join(dir, ".stryker-tmp"))).toBe(true);
  } finally {
    chmodSync(blockedDir, 0o755);
  }
});

test("executeStageG6 retains the Stryker temp directory and fails closed when it cannot be removed", async () => {
  const dir = setupRepo();
  mkdirSync(join(dir, ".stryker-tmp/backup-empty"), { recursive: true });
  chmodSync(dir, 0o555);
  try {
    const outcome = await sweepAtEntry(dir);
    expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(outcome.result.reason).toContain("G6: cannot remove Stryker temp entry");
    expect(existsSync(join(dir, ".stryker-tmp"))).toBe(true);
  } finally {
    chmodSync(dir, 0o755);
  }
});

test("executeStageG6 does not follow a symlinked .stryker-tmp during entry sweep", async () => {
  const dir = setupRepo();
  const outsideDir = makeDir("superman-g6-residue-outside-");
  writeFile(outsideDir, "backup-1/test/aux.test.ts", AUX_ORIGINAL);
  writeFile(dir, "test/aux.test.ts", "tampered\n");
  symlinkSync(outsideDir, join(dir, ".stryker-tmp"));
  writeFile(dir, "stryker-setup-0.js", "export {};\n");
  const outcome = await sweepAtEntry(dir);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(readFileSync(join(dir, "test/aux.test.ts"), "utf8")).toBe("tampered\n");
  expect(existsSync(join(outsideDir, "backup-1/test/aux.test.ts"))).toBe(true);
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(false);
  expect(existsSync(join(dir, "stryker-setup-0.js"))).toBe(false);
});

test("executeStageG6 removes a symlinked .stryker-tmp after a run without following it", async () => {
  const dir = setupRepo();
  const outsideDir = makeDir("superman-g6-residue-outside-");
  writeFile(outsideDir, "backup-1/test/aux.test.ts", AUX_ORIGINAL);
  writeFile(dir, "test/aux.test.ts", "tampered\n");
  const host = makeHost(dir, {
    onRun: () => {
      symlinkSync(outsideDir, join(dir, ".stryker-tmp"));
      return { status: 1, stderr: "stryker killed" };
    },
  });
  const outcome = await executeStageG6(makeCtx(dir, host.host));
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expect(readFileSync(join(dir, "test/aux.test.ts"), "utf8")).toBe("tampered\n");
  expect(existsSync(join(outsideDir, "backup-1/test/aux.test.ts"))).toBe(true);
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(false);
});

test("executeStageG6 entry sweep removes only new regular setup files and preserves non-regular entries", async () => {
  const dir = setupRepo();
  const outsideDir = makeDir("superman-g6-residue-outside-");
  const outsideSentinel = join(outsideDir, "sentinel.txt");
  writeFileSync(outsideSentinel, "untouched\n", "utf8");
  writeFile(dir, ".stryker-tmp/backup-1/test/aux.test.ts", AUX_ORIGINAL);
  writeFile(dir, "test/aux.test.ts", "tampered\n");
  writeFile(dir, "stryker-setup-0.js", "export {};\n");
  mkdirSync(join(dir, "stryker-setup-empty.js"));
  writeFile(dir, "stryker-setup-dir.js/nested.txt", "keep\n");
  symlinkSync(outsideSentinel, join(dir, "stryker-setup-link.js"));
  writeFile(dir, "stryker-setup-keep.txt", "keep\n");
  const outcome = await sweepAtEntry(dir);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(readFileSync(join(dir, "test/aux.test.ts"), "utf8")).toBe(AUX_ORIGINAL);
  expect(existsSync(join(dir, "stryker-setup-0.js"))).toBe(false);
  expect(lstatSync(join(dir, "stryker-setup-empty.js")).isDirectory()).toBe(true);
  expect(existsSync(join(dir, "stryker-setup-dir.js/nested.txt"))).toBe(true);
  expect(lstatSync(join(dir, "stryker-setup-link.js")).isSymbolicLink()).toBe(true);
  expect(readFileSync(outsideSentinel, "utf8")).toBe("untouched\n");
  expect(existsSync(join(dir, "stryker-setup-keep.txt"))).toBe(true);
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(false);
});

test("executeStageG6 entry sweep leaves a pre-existing setup file untouched when .stryker-tmp is absent", async () => {
  const dir = setupRepo();
  writeFile(dir, "stryker-setup-existing.js", "preexisting\n");
  const outcome = await sweepAtEntry(dir);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(readFileSync(join(dir, "stryker-setup-existing.js"), "utf8")).toBe("preexisting\n");
});

test("executeStageG6 surfaces cleanup failure and retains .stryker-tmp after a Stryker run", async () => {
  const dir = setupRepo();
  const lockedDir = join(dir, "locked");
  writeFile(dir, "locked/.keep", "keep\n");
  chmodSync(lockedDir, 0o555);
  const host = makeHost(dir, {
    onRun: () => {
      writeFile(dir, ".stryker-tmp/backup-1/locked/aux.test.ts", AUX_ORIGINAL);
      writeFile(dir, "stryker-setup-0.js", "export {};\n");
      return { status: 1, stderr: "stryker killed" };
    },
  });
  try {
    const outcome = await executeStageG6(makeCtx(dir, host.host));
    expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(outcome.result.reason).toContain("G6: cannot restore");
    expect(existsSync(join(dir, ".stryker-tmp"))).toBe(true);
    expect(existsSync(join(dir, "stryker-setup-0.js"))).toBe(false);
  } finally {
    chmodSync(lockedDir, 0o755);
  }
});

test("executeStageG6 surfaces cleanup failure and retains .stryker-tmp after a dry run", async () => {
  const dir = setupRepo();
  const lockedDir = join(dir, "locked");
  writeFile(dir, "locked/.keep", "keep\n");
  chmodSync(lockedDir, 0o555);
  const host = makeHost(dir, {
    onDryRun: () => {
      writeFile(dir, ".stryker-tmp/backup-1/locked/aux.test.ts", AUX_ORIGINAL);
      return { status: 1, stderr: "dry run killed" };
    },
  });
  try {
    const outcome = await executeStageG6(makeCtx(dir, host.host));
    expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(outcome.result.reason).toContain("G6: cannot restore");
    expect(existsSync(join(dir, ".stryker-tmp"))).toBe(true);
  } finally {
    chmodSync(lockedDir, 0o755);
  }
});

const FULL_STAGE_BIOME = JSON.stringify({
  linter: {
    enabled: true,
    rules: {
      suspicious: { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" },
      complexity: {
        noExcessiveCognitiveComplexity: { level: "info", options: { maxAllowedComplexity: 15 } },
        noExcessiveLinesPerFunction: {
          level: "info",
          options: { maxLines: 50, skipBlankLines: false, skipIifes: false },
        },
        useMaxParams: { level: "info", options: { max: 4 } },
      },
    },
  },
});

function setupFullStageRepo(): { root: string; baseSha: string } {
  const root = makeDir("superman-g6-full-stage-");
  writeFile(root, "src/a.ts", SRC_A);
  writeFile(root, "test/aux.test.ts", AUX_ORIGINAL);
  writeFile(root, "biome.json", FULL_STAGE_BIOME);
  writeFile(
    root,
    ".superman/ci/tool-assets.json",
    JSON.stringify({
      deno: {
        version: "2.9.8",
        "linux-x64": {
          url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
          sha256: "a".repeat(64),
          binarySha256: "b".repeat(64),
          status: "accepted",
          approval: "gate1-preparation.md#64",
        },
      },
    }),
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "tester",
        GIT_AUTHOR_EMAIL: "tester@example.com",
        GIT_COMMITTER_NAME: "tester",
        GIT_COMMITTER_EMAIL: "tester@example.com",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    }).trim();
  git("init", "-b", "main");
  git("add", "-A");
  git("commit", "-m", "base");
  return { root, baseSha: git("rev-parse", "HEAD") };
}

function fullStageHost(root: string): NonNullable<StageMutationContext["host"]> {
  const rows: Row[] = [
    [
      ({ program }) => program === "git",
      ({ args, cwd }) => {
        try {
          return {
            status: 0,
            stdout: execFileSync("git", args, {
              cwd: cwd ?? root,
              encoding: "utf8",
              stdio: ["ignore", "pipe", "pipe"],
              env: {
                ...process.env,
                GIT_CONFIG_GLOBAL: "/dev/null",
                GIT_CONFIG_SYSTEM: "/dev/null",
                GIT_CONFIG_NOSYSTEM: "1",
              },
            }),
            stderr: "",
          };
        } catch (error) {
          const failure = error as { status?: number; stderr?: Buffer | string };
          return { status: failure.status ?? 1, stdout: "", stderr: String(failure.stderr ?? "") };
        }
      },
    ],
    [({ args }) => args.includes("biome") && args.includes("--version"), { stdout: "Version: 2.6.11\n" }],
    [({ args }) => args.includes("biome") && args.includes("ci"), { stdout: JSON.stringify({ diagnostics: [] }) }],
  ];
  return responderHost(rows, root).host;
}

test("evaluateFullStageQuality sweeps Stryker residue before the pre-run status snapshot", async () => {
  const { root, baseSha } = setupFullStageRepo();
  writeFile(root, "test/aux.test.ts", `// @ts-nocheck\n${AUX_ORIGINAL}`);
  writeFile(root, ".stryker-tmp/backup-1/test/aux.test.ts", AUX_ORIGINAL);
  writeFile(root, "stryker-setup-0.js", "export {};\n");
  const outcome = await evaluateFullStageQuality({
    root,
    stage: "ci",
    baseSha,
    evaluatedSha: baseSha,
    branch: "main",
    leg: "linux-x64",
    gate: "G10",
    host: fullStageHost(root),
    env: {},
    now: () => new Date(FIXED_TIME),
  });
  expect(outcome.code, outcome.stderr).toBe(0);
  expect(outcome.inputIntegrity).toMatchObject({ status: "pass", scope: "whole-tree" });
  expect(readFileSync(join(root, "test/aux.test.ts"), "utf8")).toBe(AUX_ORIGINAL);
  expect(existsSync(join(root, ".stryker-tmp"))).toBe(false);
  expect(existsSync(join(root, "stryker-setup-0.js"))).toBe(false);
});

test("evaluateFullStageQuality fails closed and retains .stryker-tmp when Stryker residue recovery is incomplete", async () => {
  const { root, baseSha } = setupFullStageRepo();
  const lockedDir = join(root, "locked");
  writeFile(root, "locked/.keep", "keep\n");
  chmodSync(lockedDir, 0o555);
  writeFile(root, ".stryker-tmp/backup-1/locked/aux.test.ts", AUX_ORIGINAL);
  try {
    const outcome = await evaluateFullStageQuality({
      root,
      stage: "ci",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      leg: "linux-x64",
      gate: "G10",
      host: fullStageHost(root),
      env: {},
      now: () => new Date(FIXED_TIME),
    });
    expect(outcome.code).toBe(1);
    expect(outcome.results[0]).toMatchObject({ gate: "G10", status: "fail", kind: "incomplete-report" });
    expect(outcome.inputIntegrity).toMatchObject({ status: "fail", scope: "whole-tree" });
    expect(outcome.stderr).toContain("G6: cannot restore");
    expect(existsSync(join(root, ".stryker-tmp"))).toBe(true);
  } finally {
    chmodSync(lockedDir, 0o755);
  }
});

test("executeStageG6 retains .stryker-tmp and fails closed when a mutation-scope original cannot be restored", async () => {
  const dir = setupRepo();
  const aPath = join(dir, "src/a.ts");
  const host = makeHost(dir, {
    onRun: () => {
      writeFile(dir, "src/a.ts", "// tampered original\n");
      chmodSync(aPath, 0o444);
      mkdirSync(join(dir, ".stryker-tmp"), { recursive: true });
      writeFile(dir, "stryker-setup-0.js", "export {};\n");
      return { status: 1, stderr: "stryker killed" };
    },
  });
  try {
    const outcome = await executeStageG6(makeCtx(dir, host.host));
    expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(outcome.result.reason).toContain("G6: cannot restore");
    expect(outcome.result.reason).toContain("src/a.ts");
    expect(existsSync(join(dir, ".stryker-tmp"))).toBe(true);
    expect(existsSync(join(dir, "stryker-setup-0.js"))).toBe(false);
  } finally {
    chmodSync(aPath, 0o644);
  }
});

test("executeStageG6 surfaces post-run temp-directory removal failure and retains .stryker-tmp", async () => {
  const dir = setupRepo();
  const host = makeHost(dir, {
    onRun: () => {
      mkdirSync(join(dir, ".stryker-tmp"), { recursive: true });
      chmodSync(dir, 0o555);
      return { status: 1, stderr: "stryker killed" };
    },
  });
  let outcome: Awaited<ReturnType<typeof executeStageG6>> | undefined;
  try {
    outcome = await executeStageG6(makeCtx(dir, host.host));
  } finally {
    chmodSync(dir, 0o755);
  }
  expect(outcome?.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(outcome?.result.reason).toContain("G6: cannot remove Stryker temp entry");
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(true);
});

test("executeStageG6 surfaces dry-run temp-directory removal failure and retains .stryker-tmp", async () => {
  const dir = setupRepo();
  const host = makeHost(dir, {
    onDryRun: () => {
      mkdirSync(join(dir, ".stryker-tmp"), { recursive: true });
      chmodSync(dir, 0o555);
      return { status: 0, stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" };
    },
  });
  let outcome: Awaited<ReturnType<typeof executeStageG6>> | undefined;
  let thrown: unknown;
  try {
    outcome = await executeStageG6(makeCtx(dir, host.host));
  } catch (error) {
    thrown = error;
  } finally {
    chmodSync(dir, 0o755);
  }
  expect(thrown).toBeUndefined();
  expect(outcome?.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(outcome?.result.reason).toContain("G6: cannot remove Stryker temp entry");
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(true);
});

test("executeStageG6 surfaces post-run setup-file removal failure and retains .stryker-tmp", async () => {
  const dir = setupRepo();
  const host = makeHost(dir, {
    onRun: () => {
      writeFile(dir, "stryker-setup-0.js", "export {};\n");
      mkdirSync(join(dir, ".stryker-tmp"), { recursive: true });
      chmodSync(dir, 0o555);
      return { status: 1, stderr: "stryker killed" };
    },
  });
  let outcome: Awaited<ReturnType<typeof executeStageG6>> | undefined;
  let thrown: unknown;
  try {
    outcome = await executeStageG6(makeCtx(dir, host.host));
  } catch (error) {
    thrown = error;
  } finally {
    chmodSync(dir, 0o755);
  }
  expect(thrown).toBeUndefined();
  expect(outcome?.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(outcome?.result.reason).toContain("G6: cannot remove Stryker setup file");
  expect(existsSync(join(dir, "stryker-setup-0.js"))).toBe(true);
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(true);
});

test("executeStageG6 surfaces post-run setup-file removal failure after a dry run and retains .stryker-tmp", async () => {
  const dir = setupRepo();
  const host = makeHost(dir, {
    onDryRun: () => {
      writeFile(dir, "stryker-setup-0.js", "export {};\n");
      mkdirSync(join(dir, ".stryker-tmp"), { recursive: true });
      chmodSync(dir, 0o555);
      return { status: 1, stderr: "dry run killed" };
    },
  });
  let outcome: Awaited<ReturnType<typeof executeStageG6>> | undefined;
  let thrown: unknown;
  try {
    outcome = await executeStageG6(makeCtx(dir, host.host));
  } catch (error) {
    thrown = error;
  } finally {
    chmodSync(dir, 0o755);
  }
  expect(thrown).toBeUndefined();
  expect(outcome?.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(outcome?.result.reason).toContain("G6: cannot remove Stryker setup file");
  expect(existsSync(join(dir, "stryker-setup-0.js"))).toBe(true);
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(true);
});

test("executeStageG6 post-run cleanup fails closed when root setup files cannot be listed", async () => {
  const dir = setupRepo();
  const host = makeHost(dir, {
    onRun: () => {
      chmodSync(dir, 0o111);
      return { status: 1, stderr: "stryker killed" };
    },
  });
  let outcome: Awaited<ReturnType<typeof executeStageG6>> | undefined;
  let thrown: unknown;
  try {
    outcome = await executeStageG6(makeCtx(dir, host.host));
  } catch (error) {
    thrown = error;
  } finally {
    chmodSync(dir, 0o755);
  }
  expect(thrown).toBeUndefined();
  expect(outcome?.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(outcome?.result.reason).toContain("G6: cannot list Stryker setup files");
});

test("executeStageG6 returns incomplete-report when cleanup fails on Stryker spawn errors", async () => {
  for (const failDryRun of [true, false]) {
    const dir = setupRepo();
    const host = interceptCommand(makeHost(dir).host as NonNullable<StageMutationContext["host"]>, (opts, delegate) => {
      if (!opts.args.includes("stryker") || opts.args.includes("--dryRunOnly") !== failDryRun) return delegate();
      mkdirSync(join(dir, ".stryker-tmp"), { recursive: true });
      chmodSync(dir, 0o555);
      throw new Error("spawn-cleanup-boom");
    });
    let outcome: Awaited<ReturnType<typeof executeStageG6>> | undefined;
    let thrown: unknown;
    try {
      outcome = await executeStageG6(makeCtx(dir, host));
    } catch (error) {
      thrown = error;
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(thrown).toBeUndefined();
    expect(outcome?.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(outcome?.result.reason).toContain("G6: cannot remove Stryker temp entry");
    expect(existsSync(join(dir, ".stryker-tmp"))).toBe(true);
  }
});

test("executeStageG6 entry sweep surfaces setup-file removal failure and retains .stryker-tmp", async () => {
  const dir = setupRepo();
  mkdirSync(join(dir, ".stryker-tmp/backup-empty"), { recursive: true });
  writeFile(dir, "stryker-setup-0.js", "export {};\n");
  chmodSync(dir, 0o555);
  let outcome: Awaited<ReturnType<typeof executeStageG6>> | undefined;
  try {
    outcome = await sweepAtEntry(dir);
  } finally {
    chmodSync(dir, 0o755);
  }
  expect(outcome?.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(outcome?.result.reason).toContain("G6: cannot remove Stryker setup file");
  expect(existsSync(join(dir, "stryker-setup-0.js"))).toBe(true);
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(true);
});

test("executeStageG6 entry sweep fails closed when the root setup listing cannot be read", async () => {
  const dir = setupRepo();
  writeFile(dir, ".stryker-tmp/backup-1/test/aux.test.ts", AUX_ORIGINAL);
  writeFile(dir, "test/aux.test.ts", "tampered\n");
  writeFile(dir, "stryker-setup-0.js", "export {};\n");
  chmodSync(dir, 0o311);
  let outcome: Awaited<ReturnType<typeof executeStageG6>> | undefined;
  try {
    outcome = await sweepAtEntry(dir);
  } finally {
    chmodSync(dir, 0o755);
  }
  expect(outcome?.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(outcome?.result.reason).toContain("G6: cannot list Stryker setup files");
  expect(existsSync(join(dir, "stryker-setup-0.js"))).toBe(true);
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(true);
});

test("executeStageG6 dry-run setup listing failure fails closed and preserves pre-existing setup files", async () => {
  const dir = setupRepo();
  writeFile(dir, "stryker-setup-existing.js", "preexisting\n");
  const host = makeHost(dir, {
    onDryRun: () => {
      chmodSync(dir, 0o755);
      return { status: 0, stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" };
    },
  });
  chmodSync(dir, 0o111);
  let outcome: Awaited<ReturnType<typeof executeStageG6>> | undefined;
  let thrown: unknown;
  try {
    outcome = await executeStageG6(makeCtx(dir, host.host));
  } catch (error) {
    thrown = error;
  } finally {
    chmodSync(dir, 0o755);
  }
  expect(thrown).toBeUndefined();
  expect(outcome?.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(outcome?.result.reason).toContain("G6: cannot list Stryker setup files");
  expect(readFileSync(join(dir, "stryker-setup-existing.js"), "utf8")).toBe("preexisting\n");
});

test("executeStageG6 entry sweep fails closed when the Stryker temp entry cannot be inspected", async () => {
  const dir = setupRepo();
  mkdirSync(join(dir, ".stryker-tmp"), { recursive: true });
  chmodSync(dir, 0o444);
  let outcome: Awaited<ReturnType<typeof executeStageG6>> | undefined;
  try {
    outcome = await sweepAtEntry(dir);
  } finally {
    chmodSync(dir, 0o755);
  }
  expect(outcome?.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(outcome?.result.reason).toContain("G6: cannot inspect Stryker temp entry");
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(true);
});

test("executeStageG6 post-run cleanup fails closed when the Stryker temp entry cannot be inspected", async () => {
  const dir = setupRepo();
  const host = makeHost(dir, {
    onRun: () => {
      mkdirSync(join(dir, ".stryker-tmp"), { recursive: true });
      chmodSync(dir, 0o444);
      return { status: 1, stderr: "stryker killed" };
    },
  });
  let outcome: Awaited<ReturnType<typeof executeStageG6>> | undefined;
  try {
    outcome = await executeStageG6(makeCtx(dir, host.host));
  } finally {
    chmodSync(dir, 0o755);
  }
  expect(outcome?.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(outcome?.result.reason).toContain("G6: cannot inspect Stryker temp entry");
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(true);
});

test("evaluateFullStageQuality reports the stage-named incomplete recovery on unscoped full-stage failure", async () => {
  const { root, baseSha } = setupFullStageRepo();
  const lockedDir = join(root, "locked");
  writeFile(root, "locked/.keep", "keep\n");
  chmodSync(lockedDir, 0o555);
  writeFile(root, ".stryker-tmp/backup-1/locked/aux.test.ts", AUX_ORIGINAL);
  let outcome: Awaited<ReturnType<typeof evaluateFullStageQuality>> | undefined;
  try {
    outcome = await evaluateFullStageQuality({
      root,
      stage: "ci",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      leg: "linux-x64",
      host: fullStageHost(root),
      env: {},
      now: () => new Date(FIXED_TIME),
    });
  } finally {
    chmodSync(lockedDir, 0o755);
  }
  expect(outcome?.code).toBe(1);
  expect(outcome?.results[0]).toMatchObject({ gate: "ci", status: "fail", kind: "incomplete-report" });
  expect(outcome?.inputIntegrity).toMatchObject({ status: "fail", scope: "whole-tree" });
  expect(outcome?.stderr).toContain("G6: cannot restore");
  expect(existsSync(join(root, ".stryker-tmp"))).toBe(true);
});

test("executeStageG6 preserves dryRun phases, fallback reason, and zero counts on normal-lane and pre-spawn dry-run failures", async () => {
  const dir = setupRepo();
  writeFile(dir, "test/crit.test.ts", "export const ok = true;\n");
  const esc = String.fromCharCode(27);
  let clockMs = Date.parse(FIXED_TIME);
  const lines12 = Array.from({ length: 12 }, (_, i) => `  ${esc}[32mstep-${i + 1}${esc}[0m  `);
  const dryStdout = `${lines12.slice(0, 6).join("\r")}\r\n\n${lines12.slice(6).join("\n")}\n`;
  const dryHost = makeHost(dir, {
    onDryRun: () => {
      clockMs += 400;
      return { status: 1, stdout: dryStdout, stderr: `  ${esc}[31mboom-err${esc}[0m  ` };
    },
  });
  const timedDryHost = interceptCommand(dryHost.host as NonNullable<StageMutationContext["host"]>, (opts, delegate) => {
    if (opts.args.includes("vitest")) clockMs += 150;
    return delegate();
  });
  const hunksDryFail = await executeStageG6(
    makeCtx(dir, timedDryHost, {
      stage: "ci",
      mutationPolicy: {
        scope: ["src/**/*.ts"],
        pullRequestSelection: "changed-hunks",
        budget: 40,
        critical: [{ id: "c1", module: "src/a.ts", case: "test/crit.test.ts", runner: "vitest" }],
      },
      now: () => new Date(clockMs),
      osProbe: { loadavg: () => [], cpus: () => [], readProcFile: () => undefined },
      readUnifiedDiff: async () => {
        clockMs += 250;
        return "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n";
      },
    }),
  );
  const expectedTenLines = [
    "step-4",
    "step-5",
    "step-6",
    "step-7",
    "step-8",
    "step-9",
    "step-10",
    "step-11",
    "step-12",
    "boom-err",
  ].join("\n");
  expect(hunksDryFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expect((hunksDryFail.result.evidence as Record<string, unknown> | undefined)?.strykerTail).toBe(expectedTenLines);
  expect((hunksDryFail.result.evidence as Record<string, unknown> | undefined)?.scope).toBeDefined();
  expect(hunksDryFail.quality).toEqual({
    lane: "normal",
    wallMs: 800,
    dryRunMs: 400,
    phases: { controls: 150, startup: 250, dryRun: 400 },
    failureTail: expectedTenLines,
    timedOut: false,
  });
  expect(Object.hasOwn(hunksDryFail.quality ?? {}, "dryRunMutants")).toBe(false);
});

test("executeStageG6 records exit-code fallback and zero counts on empty-output and pre-spawn dry-run failures", async () => {
  const dir = setupRepo();
  const emptyDryFail = await executeStageG6(
    makeCtx(dir, makeHost(dir, { dryRun: { status: 2, stdout: "  \r\n ", stderr: "   " } }).host),
  );
  expect(emptyDryFail.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "failed-command",
    reason: "G6: Stryker dry run failed: exit 2",
  });
  expect(Object.hasOwn((emptyDryFail.result.evidence as Record<string, unknown>) ?? {}, "strykerTail")).toBe(false);
  expect(Object.hasOwn(emptyDryFail.quality ?? {}, "failureTail")).toBe(false);

  const preSpawnDryFail = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, {
      baseFiles: ["src/missing-before-dry.ts"],
      candidateFiles: ["src/missing-before-dry.ts"],
      changedFiles: ["src/missing-before-dry.ts"],
      osProbe: { loadavg: () => [], cpus: () => [], readProcFile: () => undefined },
    }),
  );
  expect(preSpawnDryFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(Object.hasOwn(preSpawnDryFail.quality ?? {}, "normalizedLoad")).toBe(false);
  expect(preSpawnDryFail.quality).toEqual({
    lane: "normal",
    wallMs: 0,
    dryRunMs: 0,
    phases: { controls: 0, startup: 0, dryRun: 0 },
    timedOut: false,
  });
});

test("executeStageG6 strips OSC, CSI, and C0/DEL control characters, bounds the 64 KiB scan window, and preserves UTF-16 surrogate pairs in strykerTail", async () => {
  const dir = setupRepo();
  const esc = String.fromCharCode(27);
  const bel = String.fromCharCode(7);
  const nul = String.fromCharCode(0);
  const del = String.fromCharCode(127);

  const noisyStdout = `${esc}]0;window-title${bel}${esc}]8;;https://example.com${esc}\\ok-link${esc}]8;;${esc}\\ ${esc}[?25l${esc}[38:2::1:2:3m${esc}[0 qclean${nul}${bel}${del}${esc}end`;
  const noisyFail = await executeStageG6(
    makeCtx(dir, makeHost(dir, { dryRun: { status: 1, stdout: noisyStdout } }).host),
  );
  expect((noisyFail.result.evidence as Record<string, unknown> | undefined)?.strykerTail).toBe("ok-link cleanend");

  const windowFail = await executeStageG6(
    makeCtx(
      dir,
      makeHost(dir, {
        dryRun: {
          status: 1,
          stdout: `STALE_OUT\n${" ".repeat(70_000)}`,
          stderr: `STALE_ERR\n${" ".repeat(70_000)}`,
        },
      }).host,
    ),
  );
  expect(Object.hasOwn((windowFail.result.evidence as Record<string, unknown>) ?? {}, "strykerTail")).toBe(false);

  const runTail = async (stdout: string) => {
    const res = await executeStageG6(makeCtx(dir, makeHost(dir, { dryRun: { status: 1, stdout } }).host));
    return (res.result.evidence as Record<string, unknown> | undefined)?.strykerTail as string;
  };
  const lowMinTail = await runTail(`${String.fromCodePoint(0x1f400)}${"x".repeat(999)}`);
  expect(lowMinTail).toBe("x".repeat(999));
  const lowMaxTail = await runTail(`${String.fromCodePoint(0x1f7ff)}${"y".repeat(999)}`);
  expect(lowMaxTail).toBe("y".repeat(999));
  const bmpHighTail = await runTail(`A\uFFFD${"z".repeat(999)}`);
  expect(bmpHighTail).toBe(`\uFFFD${"z".repeat(999)}`);
});

test("executeStageG6 preserves quality phases, timings, and capped failureTail on nightly corpus and risk-affected failures", async () => {
  const dir = setupRepo();

  let broadClock = Date.parse(FIXED_TIME);
  const longLine = `${"A".repeat(300)}${"B".repeat(950)}END-MARKER`;
  const broadFailHost = makeHost(dir, {
    onDryRun: () => {
      broadClock += 3_000;
      return { stdout: "Instrumented 1 source file(s) with 7 mutant(s)\n" };
    },
    onRun: () => {
      broadClock += 12_000;
      return { status: 1, stdout: `Mutation testing 65%\n${longLine}\n`, stderr: "" };
    },
  });
  const nightlyFail = await executeStageG6(
    makeCtx(dir, broadFailHost.host, {
      stage: "nightly",
      branch: "main",
      broadAuditPolicy: { status: "deferred", until: "spec/superman-v0-broad-audit", reason: "deferred" },
      now: () => new Date(broadClock),
    }),
  );
  const cappedTail = (nightlyFail.result.evidence as Record<string, unknown> | undefined)?.strykerTail as string;
  expect(cappedTail).toHaveLength(1000);
  expect(cappedTail).toBe(`Mutation testing 65%\n${longLine}`.slice(-1000));
  expect(nightlyFail.quality).toMatchObject({
    lane: "broad",
    wallMs: 15_000,
    dryRunMs: 3_000,
    dryRunMutants: 7,
    failureTail: cappedTail,
  });
  expect(nightlyFail.quality?.phases).toMatchObject({ controls: 0, startup: 0, dryRun: 3_000, candidateRun: 12_000 });

  let riskClock = Date.parse(FIXED_TIME);
  const riskFailHost = makeHost(dir, {
    onDryRun: () => {
      riskClock += 500;
      return { stdout: "Instrumented 1 source file(s) with 3 mutant(s)\n" };
    },
    onRun: () => {
      riskClock += 2_000;
      return { status: 1, stdout: "progress 1/3 tested\n", stderr: "worker died" };
    },
  });
  const riskFail = await executeStageG6(makeCtx(dir, riskFailHost.host, { now: () => new Date(riskClock) }));
  expect(riskFail.quality).toMatchObject({
    lane: "normal",
    wallMs: 2_000,
    dryRunMs: 500,
    dryRunMutants: 3,
    failureTail: "progress 1/3 tested\nworker died",
  });
  expect(riskFail.quality?.phases).toMatchObject({ dryRun: 500, candidateRun: 2_000 });
});

test("executeStageG6 preserves quality on changed-hunks measurement failure and reuses one budget snapshot on post-run deadline exceedance", async () => {
  const dir = setupRepo();
  let hunksClock = Date.parse(FIXED_TIME);
  const hunksMeasFailHost = makeHost(dir, {
    onDryRun: () => {
      hunksClock += 700;
      return { stdout: "Instrumented 1 source file(s) with 4 mutant(s)\n" };
    },
    onRun: () => {
      hunksClock += 1_500;
      return { status: 1, stdout: "hunk progress 2/4\n", stderr: "timed out" };
    },
  });
  const hunksMeasFail = await executeStageG6(
    makeCtx(dir, hunksMeasFailHost.host, {
      mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
      now: () => new Date(hunksClock),
      readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
    }),
  );
  expect(hunksMeasFail.quality).toMatchObject({
    lane: "normal",
    wallMs: 1_500,
    dryRunMs: 1_400,
    dryRunMutants: 4,
    failureTail: "hunk progress 2/4\ntimed out",
  });

  let overClock = Date.parse(FIXED_TIME);
  let tickAfterRun = false;
  const overHost = makeHost(dir, {
    onDryRun: () => {
      overClock += 1_000;
      return { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" };
    },
    onRun: () => {
      overClock += 350_000;
      tickAfterRun = true;
      return {};
    },
  });
  const overRes = await executeStageG6(
    makeCtx(dir, overHost.host, {
      now: () => {
        const current = overClock;
        if (tickAfterRun) overClock += 1_000;
        return new Date(current);
      },
    }),
  );
  expect(overRes.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  const reasonMs = Number(/\((\d+) ms/u.exec(overRes.result.reason ?? "")?.[1]);
  expect(reasonMs).toBeGreaterThan(300_000);
  expect(overRes.quality).toMatchObject({ lane: "normal", wallMs: reasonMs, dryRunMs: 1_000, dryRunMutants: 1 });
});

function computeTestRatchetHash(overrides?: {
  pullRequestSelection?: "changed-files" | "changed-hunks";
  critical?: StageMutationContext["mutationPolicy"]["critical"];
  recipe?: 3 | 4;
}): string {
  const recipe = overrides?.recipe ?? 4;
  return createHash("sha256")
    .update(
      JSON.stringify({
        schema: recipe === 3 ? "superman.bootstrap-quality/3" : "superman.bootstrap-quality/4",
        tools: { stryker: "10.1.1", typescript: "5.9.3" },
        policies: [],
        scopes: {
          duplication: ["src/**/*.ts"],
          mutation: ["src/**/*.ts", "!**/*.test.ts"],
          pullRequest: ["src/**/*.ts", "!**/*.test.ts"],
          pullRequestSelection: overrides?.pullRequestSelection ?? "changed-files",
        },
        execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
        critical: overrides?.critical ?? [],
        ...(recipe === 3 ? { checker: "superman-cli", snapshotRunner: "superman-cli" } : {}),
      }),
    )
    .digest("hex");
}

function ratchetBlobReader(base: Record<string, unknown>, cand: Record<string, unknown>) {
  const baseJson = JSON.stringify(base);
  const candJson = JSON.stringify(cand);
  return async (sha: string, path: string) =>
    path === "superman.ratchet.json" ? (sha === BASE_SHA ? baseJson : candJson) : undefined;
}

test("executeStageG6 preserves quality on whole-scope critical survivor, empty-scope, and forged-baseline failures", async () => {
  const critDir = setupRepo();
  writeCampaign(critDir, "grp-a", "a.ts");
  const critFailHost = makeHost(critDir, {
    onRun: () => ({ mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Survived" })] } }),
  });
  const critFail = await executeStageG6(
    makeCtx(critDir, critFailHost.host, {
      stage: "nightly",
      branch: "main",
      broadAuditPolicy: { status: "deferred", until: "spec/superman-v0-broad-audit", reason: "deferred" },
    }),
  );
  expect(critFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "critical-survivor" });
  expect(critFail.quality).toMatchObject({ lane: "broad", dryRunMutants: 1 });
  expect(critFail.quality?.phases).toBeDefined();

  const dir = setupRepo();
  const hash = computeTestRatchetHash();
  const emptyTight = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, {
      branch: "ticket/demo-59",
      policyInputs: [],
      baseFiles: ["README.md", "superman.ratchet.json"],
      candidateFiles: ["README.md", "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      readGitBlob: ratchetBlobReader(
        { jscpdPct: 0, mutationScore: 80, qualityInputsHash: hash },
        { jscpdPct: 0, mutationScore: 100, qualityInputsHash: hash },
      ),
    }),
  );
  expect(emptyTight.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(emptyTight.quality).toMatchObject({ lane: "normal", dryRunMs: 0 });

  const aboveRecorded = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, {
      branch: "spec/demo-59",
      policyInputs: [],
      baseFiles: ["src/a.ts", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      readGitBlob: ratchetBlobReader(
        { jscpdPct: 0, mutationScore: 80, qualityInputsHash: "1".repeat(64) },
        { jscpdPct: 0, mutationScore: 99, qualityInputsHash: hash, decision: "gate1-preparation.md#66" },
      ),
    }),
  );
  expect(aboveRecorded.result.status, aboveRecorded.result.reason).toBe("pass");
  expect(aboveRecorded.quality).toMatchObject({
    lane: "normal",
    ratchetRefresh: { recorded: 99, approved: 80, measured: 100, gap: 1, Killed: 1, totalMutants: 1 },
  });
});

test("executeStageG6 preserves quality on below-ratchet-floor failures and passes at exact floor equality", async () => {
  const dir = setupRepo();
  const hash = computeTestRatchetHash();
  const hunksHash = computeTestRatchetHash({ pullRequestSelection: "changed-hunks" });
  const baseRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 80, qualityInputsHash: hash });
  const tightRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: hash });
  const lowScoreHost = makeHost(dir, {
    onRun: () => ({ mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Survived" })] } }),
  });
  const tightCtx = (host: StageMutationContext["host"], changedFiles: string[]) =>
    makeCtx(dir, host, {
      branch: "ticket/demo-59",
      policyInputs: [],
      baseFiles: ["src/a.ts", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "superman.ratchet.json"],
      changedFiles,
      mutationPolicy: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestSelection: "changed-hunks",
        budget: 300,
        critical: [],
      },
      readUnifiedDiff: async () => "",
      readGitBlob: async (sha, path) =>
        path === "superman.ratchet.json"
          ? JSON.stringify({ jscpdPct: 0, mutationScore: sha === BASE_SHA ? 80 : 100, qualityInputsHash: hunksHash })
          : undefined,
    });
  const belowProposed = await executeStageG6(tightCtx(lowScoreHost.host, ["superman.ratchet.json"]));
  expect(belowProposed.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(belowProposed.quality).toMatchObject({ lane: "normal", dryRunMutants: 1 });

  const exactWhole = await executeStageG6(tightCtx(makeHost(dir).host, ["superman.ratchet.json"]));
  expect(exactWhole.result.status, exactWhole.result.reason).toBe("pass");
  const exactRisk = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, {
      branch: "ticket/demo-59",
      policyInputs: [],
      baseFiles: ["src/a.ts", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "superman.ratchet.json"],
      changedFiles: ["src/a.ts", "superman.ratchet.json"],
      readGitBlob: async (sha, path) =>
        path === "superman.ratchet.json" ? (sha === BASE_SHA ? baseRatchet : tightRatchet) : undefined,
    }),
  );
  expect(exactRisk.result.status, exactRisk.result.reason).toBe("pass");
});

function killedMutants(total: number, killed: number): Record<string, unknown>[] {
  return Array.from({ length: total }, (_, index) =>
    makeMutant(index + 1, { status: index < killed ? "Killed" : "Survived" }),
  );
}

function makeRefreshCtx(
  dir: string,
  host: StageMutationContext["host"],
  opts: { baseScore?: number; recorded: number; decision?: string; extra?: Partial<StageMutationContext> },
): StageMutationContext {
  const hash = computeTestRatchetHash();
  const base =
    opts.baseScore === undefined
      ? undefined
      : JSON.stringify({ jscpdPct: 0, mutationScore: opts.baseScore, qualityInputsHash: "1".repeat(64) });
  const candidate = JSON.stringify({
    jscpdPct: 0,
    mutationScore: opts.recorded,
    qualityInputsHash: hash,
    ...(opts.decision === undefined ? {} : { decision: opts.decision }),
  });
  return makeCtx(dir, host, {
    branch: "spec/refresh-floor",
    policyInputs: [],
    baseFiles: opts.baseScore === undefined ? ["src/a.ts"] : ["src/a.ts", "superman.ratchet.json"],
    candidateFiles: ["src/a.ts", "superman.ratchet.json"],
    changedFiles: ["superman.ratchet.json"],
    mutationPolicy: { scope: ["src/**/*.ts", "!**/*.test.ts"], budget: 20_000, critical: [] },
    readGitBlob: async (sha, path) =>
      path === "superman.ratchet.json" ? (sha === BASE_SHA ? base : candidate) : undefined,
    ...(opts.extra ?? {}),
  });
}

function refreshHost(dir: string, total: number, killed: number): ReturnType<typeof makeHost>["host"] {
  return makeHost(dir, {
    dryRun: { stdout: `Instrumented 1 source file(s) with ${total} mutant(s)\n` },
    onRun: () => ({ mutantsByFile: { "src/a.ts": killedMutants(total, killed) } }),
  }).host;
}

function timeoutReplayCrashHost(dir: string): ReturnType<typeof makeHost>["host"] {
  let runs = 0;
  return makeHost(dir, {
    dryRun: { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" },
    onRun: () => {
      runs += 1;
      return runs === 1
        ? { mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out" })] } }
        : { status: 1, stderr: "replay crashed" };
    },
  }).host;
}

type BaselineRefreshSummaryForTest = {
  recorded: number;
  approved: number | null;
  measured: number;
  gap: number;
  Killed: number;
  totalMutants: number;
};

type BaselineRefreshJudgmentForTest = {
  ok: boolean;
  reason?: string;
  quality: { ratchetRefresh: BaselineRefreshSummaryForTest };
};

type EvaluateBaselineRefreshForTest = (input: {
  measured: number;
  recorded: number;
  approved?: number;
  decision?: string;
  killed: number;
  totalMutants: number;
}) => BaselineRefreshJudgmentForTest;

async function loadEvaluateBaselineRefresh(): Promise<EvaluateBaselineRefreshForTest> {
  const mod = await loadStageMutationModule();
  expect(typeof mod.evaluateBaselineRefresh).toBe("function");
  return mod.evaluateBaselineRefresh as EvaluateBaselineRefreshForTest;
}

test("ticket 108: evaluateBaselineRefresh enforces the D27 floor and millionths gap boundary", async () => {
  const evaluate = await loadEvaluateBaselineRefresh();
  const equal = evaluate({
    measured: 100,
    recorded: 100,
    approved: 80,
    decision: "gate1#1",
    killed: 1,
    totalMutants: 1,
  });
  expect(equal.ok).toBe(true);
  expect(equal.quality.ratchetRefresh).toEqual({
    recorded: 100,
    approved: 80,
    measured: 100,
    gap: 0,
    Killed: 1,
    totalMutants: 1,
  });

  const above = evaluate({
    measured: 100,
    recorded: 99,
    approved: 80,
    decision: "gate1#1",
    killed: 1,
    totalMutants: 1,
  });
  expect(above.ok).toBe(true);
  expect(above.quality.ratchetRefresh).toMatchObject({ recorded: 99, approved: 80, measured: 100, gap: 1 });

  const below = evaluate({
    measured: 99.03,
    recorded: 99.04,
    approved: 80,
    decision: "gate1#1",
    killed: 9903,
    totalMutants: 10000,
  });
  expect(below.ok).toBe(false);
  expect(below.reason).toContain("forged baseline metric");
  expect(below.quality.ratchetRefresh).toEqual({
    recorded: 99.04,
    approved: 80,
    measured: 99.03,
    gap: -0.01,
    Killed: 9903,
    totalMutants: 10000,
  });

  const raisedAboveApproved = evaluate({
    measured: 81,
    recorded: 80.5,
    approved: 80,
    decision: "gate1#1",
    killed: 81,
    totalMutants: 100,
  });
  expect(raisedAboveApproved.ok).toBe(true);
  expect(raisedAboveApproved.quality.ratchetRefresh.gap).toBe(0.5);

  const recordedEqualsApproved = evaluate({
    measured: 81,
    recorded: 80,
    approved: 80,
    decision: "gate1#1",
    killed: 81,
    totalMutants: 100,
  });
  expect(recordedEqualsApproved.ok).toBe(true);
  expect(recordedEqualsApproved.quality.ratchetRefresh).toMatchObject({
    recorded: 80,
    approved: 80,
    measured: 81,
    gap: 1,
  });

  const measuredEqualsApproved = evaluate({
    measured: 80,
    recorded: 79.5,
    approved: 80,
    decision: "gate1#1",
    killed: 80,
    totalMutants: 100,
  });
  expect(measuredEqualsApproved.ok).toBe(false);
  expect(measuredEqualsApproved.reason).toContain("forged baseline metric");

  const loweringOverApproved = evaluate({
    measured: 99.107,
    recorded: 99.007,
    approved: 99.033,
    decision: "gate1#1",
    killed: 99107,
    totalMutants: 100000,
  });
  expect(loweringOverApproved.ok).toBe(false);
  expect(loweringOverApproved.reason).toContain("forged baseline metric");
  expect(loweringOverApproved.quality.ratchetRefresh).toEqual({
    recorded: 99.007,
    approved: 99.033,
    measured: 99.107,
    gap: 0.1,
    Killed: 99107,
    totalMutants: 100000,
  });

  const lowering = evaluate({
    measured: 50,
    recorded: 49.95,
    approved: 60,
    decision: "gate1#1",
    killed: 1,
    totalMutants: 2,
  });
  expect(lowering.ok).toBe(true);
  expect(lowering.quality.ratchetRefresh).toEqual({
    recorded: 49.95,
    approved: 60,
    measured: 50,
    gap: 0.05,
    Killed: 1,
    totalMutants: 2,
  });

  const loweringNoDecision = evaluate({
    measured: 50,
    recorded: 49.95,
    approved: 60,
    killed: 1,
    totalMutants: 2,
  });
  expect(loweringNoDecision.ok).toBe(false);
  expect(loweringNoDecision.reason).toContain("decision");
  expect(loweringNoDecision.quality.ratchetRefresh).toEqual({
    recorded: 49.95,
    approved: 60,
    measured: 50,
    gap: 0.05,
    Killed: 1,
    totalMutants: 2,
  });

  const loweringGap = evaluate({
    measured: 50,
    recorded: 49.8,
    approved: 60,
    decision: "gate1#1",
    killed: 1,
    totalMutants: 2,
  });
  expect(loweringGap.ok).toBe(false);
  expect(loweringGap.reason).toContain("0.10 points");

  const firstBaseline = evaluate({ measured: 50, recorded: 49.95, killed: 1, totalMutants: 2 });
  expect(firstBaseline.ok).toBe(true);
  expect(firstBaseline.quality.ratchetRefresh).toMatchObject({
    recorded: 49.95,
    approved: null,
    measured: 50,
    gap: 0.05,
  });

  const firstBaselineGap = evaluate({ measured: 50, recorded: 49.8, killed: 1, totalMutants: 2 });
  expect(firstBaselineGap.ok).toBe(false);
  expect(firstBaselineGap.reason).toContain("0.10 points");

  const floatingWithin = evaluate({
    measured: 99.2,
    recorded: 99.1,
    approved: 99.3,
    decision: "gate1#1",
    killed: 9920,
    totalMutants: 10000,
  });
  expect(floatingWithin.ok).toBe(true);
  expect(floatingWithin.quality.ratchetRefresh.gap).toBe(0.1);

  const floatingAbove = evaluate({
    measured: 99.2,
    recorded: 99.099998,
    approved: 99.3,
    decision: "gate1#1",
    killed: 9920,
    totalMutants: 10000,
  });
  expect(floatingAbove.ok).toBe(false);
  expect(floatingAbove.reason).toContain("0.10 points");
  expect(floatingAbove.quality.ratchetRefresh.gap).toBe(0.100002);

  const zeroApproved = evaluate({
    measured: 0,
    recorded: 0,
    approved: 0,
    decision: "gate1#1",
    killed: 0,
    totalMutants: 1,
  });
  expect(zeroApproved.ok).toBe(true);
  expect(zeroApproved.quality.ratchetRefresh.approved).toBe(0);

  const firstFloatingWithin = evaluate({ measured: 99.2, recorded: 99.1, killed: 9920, totalMutants: 10000 });
  expect(firstFloatingWithin.ok).toBe(true);
  const firstFloatingAbove = evaluate({ measured: 99.2, recorded: 99.099998, killed: 9920, totalMutants: 10000 });
  expect(firstFloatingAbove.ok).toBe(false);

  const normalizedNegZero = evaluate({
    measured: 50,
    recorded: 50.0000001,
    approved: 50,
    decision: "gate1#1",
    killed: 1,
    totalMutants: 2,
  });
  expect(normalizedNegZero.ok).toBe(false);
  expect(Object.is(normalizedNegZero.quality.ratchetRefresh.gap, 0)).toBe(true);
});

test("ticket 108: executeStageG6 refresh floor passes above/equal recorded and refuses below recorded with receipt fields", async () => {
  const dir = setupRepo();
  const aboveHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" },
    onRun: () => ({ mutantsByFile: { "src/a.ts": killedMutants(1, 1) } }),
  });
  const above = await executeStageG6(
    makeRefreshCtx(dir, aboveHost.host, { baseScore: 80, recorded: 99, decision: "gate1#1" }),
  );
  expect(above.result.status, above.result.reason).toBe("pass");
  expect(aboveHost.calls.filter((c) => c.args.includes("stryker") && !c.args.includes("--dryRunOnly"))).toHaveLength(1);
  expect(above.quality).toMatchObject({
    score: 100,
    ratchetRefresh: { recorded: 99, approved: 80, measured: 100, gap: 1, Killed: 1, totalMutants: 1 },
  });

  const equal = await executeStageG6(
    makeRefreshCtx(dir, refreshHost(dir, 1, 1), { baseScore: 80, recorded: 100, decision: "gate1#1" }),
  );
  expect(equal.result.status, equal.result.reason).toBe("pass");
  expect(equal.quality).toMatchObject({
    ratchetRefresh: { recorded: 100, approved: 80, measured: 100, gap: 0, Killed: 1, totalMutants: 1 },
  });

  const below = await executeStageG6(
    makeRefreshCtx(dir, refreshHost(dir, 10000, 9903), { baseScore: 80, recorded: 99.04, decision: "gate1#1" }),
  );
  expect(below.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(below.result.reason).toContain("forged baseline metric");
  expect(below.quality).toMatchObject({
    ratchetRefresh: { recorded: 99.04, approved: 80, measured: 99.03, gap: -0.01, Killed: 9903, totalMutants: 10000 },
  });
});

test("ticket 108: executeStageG6 enforces lowering and first-baseline gap limits with receipt fields", async () => {
  const dir = setupRepo();
  const raisedAnyGap = await executeStageG6(
    makeRefreshCtx(dir, refreshHost(dir, 100, 81), { baseScore: 80, recorded: 80.5, decision: "gate1#1" }),
  );
  expect(raisedAnyGap.result.status, raisedAnyGap.result.reason).toBe("pass");
  expect(raisedAnyGap.quality).toMatchObject({
    ratchetRefresh: { recorded: 80.5, approved: 80, measured: 81, gap: 0.5, Killed: 81, totalMutants: 100 },
  });

  const loweringOverApproved = await executeStageG6(
    makeRefreshCtx(dir, refreshHost(dir, 2000, 1601), { baseScore: 80, recorded: 79.95, decision: "gate1#1" }),
  );
  expect(loweringOverApproved.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(loweringOverApproved.result.reason).toContain("forged baseline metric");
  expect(loweringOverApproved.quality).toMatchObject({
    ratchetRefresh: { recorded: 79.95, approved: 80, measured: 80.05, gap: 0.1, Killed: 1601, totalMutants: 2000 },
  });

  const lowered = await executeStageG6(
    makeRefreshCtx(dir, refreshHost(dir, 2, 1), { baseScore: 60, recorded: 49.95, decision: "gate1#1" }),
  );
  expect(lowered.result.status, lowered.result.reason).toBe("pass");
  expect(lowered.quality).toMatchObject({
    ratchetRefresh: { recorded: 49.95, approved: 60, measured: 50, gap: 0.05, Killed: 1, totalMutants: 2 },
  });

  const loweredTooFar = await executeStageG6(
    makeRefreshCtx(dir, refreshHost(dir, 2, 1), { baseScore: 60, recorded: 49.8, decision: "gate1#1" }),
  );
  expect(loweredTooFar.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(loweredTooFar.result.reason).toContain("0.10 points");
  expect(loweredTooFar.quality).toMatchObject({
    ratchetRefresh: { recorded: 49.8, approved: 60, measured: 50, gap: 0.2, Killed: 1, totalMutants: 2 },
  });

  const initialized = await executeStageG6(makeRefreshCtx(dir, refreshHost(dir, 2, 1), { recorded: 49.95 }));
  expect(initialized.result.status, initialized.result.reason).toBe("pass");
  expect(initialized.quality).toMatchObject({
    ratchetRefresh: { recorded: 49.95, approved: null, measured: 50, gap: 0.05, Killed: 1, totalMutants: 2 },
  });
  expect(initialized.quality).not.toHaveProperty("floor");

  const initializedTooFar = await executeStageG6(makeRefreshCtx(dir, refreshHost(dir, 2, 1), { recorded: 49.8 }));
  expect(initializedTooFar.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(initializedTooFar.result.reason).toContain("0.10 points");
  expect(initializedTooFar.quality).toMatchObject({
    ratchetRefresh: { recorded: 49.8, approved: null, measured: 50, gap: 0.2, Killed: 1, totalMutants: 2 },
  });
});

test("ticket 108: single-leg refresh timeout replay failure keeps parsed refresh summary and fails", async () => {
  const dir = setupRepo();
  const failed = await executeStageG6(
    makeRefreshCtx(dir, timeoutReplayCrashHost(dir), { baseScore: 80, recorded: 80, decision: "gate1#1" }),
  );
  expect(failed.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "failed-command",
    reason: "G6: Stryker run failed: replay crashed",
  });
  expect(failed.quality).toMatchObject({
    ratchetRefresh: { recorded: 80, approved: 80, measured: 0, gap: -80, Killed: 0, totalMutants: 1 },
  });

  const initFailed = await executeStageG6(makeRefreshCtx(dir, timeoutReplayCrashHost(dir), { recorded: 80 }));
  expect(initFailed.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "failed-command",
    reason: "G6: Stryker run failed: replay crashed",
  });
  expect(initFailed.quality).toMatchObject({
    ratchetRefresh: { recorded: 80, approved: null, measured: 0, gap: -80, Killed: 0, totalMutants: 1 },
  });
});

test("ticket 108: tightening timeout replay and refresh primary failure omit refresh summary", async () => {
  const dir = setupRepo();
  const hash = computeTestRatchetHash({ pullRequestSelection: "changed-hunks" });
  const tighteningFailed = await executeStageG6(
    makeCtx(dir, timeoutReplayCrashHost(dir), {
      branch: "ticket/demo-01",
      policyInputs: [],
      baseFiles: ["src/a.ts", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      mutationPolicy: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestSelection: "changed-hunks",
        budget: 100,
        critical: [],
      },
      readGitBlob: ratchetBlobReader(
        { jscpdPct: 0, mutationScore: 50, qualityInputsHash: hash },
        { jscpdPct: 0, mutationScore: 90, qualityInputsHash: hash },
      ),
    }),
  );
  expect(tighteningFailed.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "failed-command",
    reason: "G6: Stryker run failed: replay crashed",
  });
  expect(tighteningFailed.quality).not.toHaveProperty("ratchetRefresh");

  const primaryFailureHost = makeHost(dir, {
    onRun: () => ({ status: 1, stderr: "primary crashed" }),
  });
  const primaryFailed = await executeStageG6(
    makeRefreshCtx(dir, primaryFailureHost.host, { baseScore: 80, recorded: 99, decision: "gate1#1" }),
  );
  expect(primaryFailed.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expect(primaryFailed.result.reason).toContain("primary crashed");
  expect(primaryFailed.quality).not.toHaveProperty("ratchetRefresh");
});

function makeReplayFixture() {
  const dir = twoSourceRepo();
  const reportPath = join(dir, ".superman-ci", "mutation.json");
  const files = ["src/a.ts", "src/b.ts"];
  const twoFileCtx = (host: StageMutationContext["host"], overrides?: Partial<StageMutationContext>) =>
    makeCtx(dir, host, {
      baseFiles: files,
      candidateFiles: files,
      changedFiles: files,
      mutationPolicy: { scope: ["src/**/*.ts"], pullRequestSelection: "changed-hunks", budget: 40, critical: [] },
      readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
      ...overrides,
    });
  const expectPrimaryReportPreserved = () => {
    expect(existsSync(reportPath)).toBe(true);
    const saved = JSON.parse(readFileSync(reportPath, "utf8")) as {
      config: { mutate: string[] };
      files: Record<string, { mutants: { id: string }[] }>;
    };
    expect(saved.config.mutate).toEqual(["src/a.ts:2-2", "src/b.ts:2-2"]);
    expect(Object.keys(saved.files).sort()).toEqual(["src/a.ts", "src/b.ts"]);
  };
  return { dir, reportPath, twoFileCtx, expectPrimaryReportPreserved };
}

function isTimeoutReplay(call: Call): boolean {
  return call.args[call.args.indexOf("--concurrency") + 1] === "1";
}

test("executeStageG6 preserves primary .superman-ci/mutation.json across confirmed and multi-attempt timeout replays without rewriting non-timeout reports", async () => {
  const { dir, reportPath, twoFileCtx, expectPrimaryReportPreserved } = makeReplayFixture();

  const confirmedHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 2 source file(s) with 2 mutant(s)\n" },
    onRun: (call): RunHookResult =>
      isTimeoutReplay(call)
        ? {
            mutantsByFile: {
              "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Hit limit reached (500/500)" })],
            },
          }
        : { mutantsByFile: primaryTimeoutMutants() },
  });
  const confirmed = await executeStageG6(twoFileCtx(confirmedHost.host));
  expect(confirmed.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
  expectPrimaryReportPreserved();

  const multiAttemptHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 2 source file(s) with 2 mutant(s)\n" },
    onRun: (call): RunHookResult =>
      isTimeoutReplay(call)
        ? { mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out" })] } }
        : { mutantsByFile: primaryTimeoutMutants() },
  });
  const unconfirmed = await executeStageG6(twoFileCtx(multiAttemptHost.host));
  expect(unconfirmed.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expectPrimaryReportPreserved();

  const sentinelTime = new Date("2020-01-01T00:00:00.000Z");
  const noTimeoutHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 2 source file(s) with 2 mutant(s)\n" },
    onRun: (_call, parsed) => {
      writeStrykerReport(dir, { selectors: parsed.selectors, files: parsed.files });
      utimesSync(reportPath, sentinelTime, sentinelTime);
      return { skipReport: true };
    },
  });
  const noTimeout = await executeStageG6(twoFileCtx(noTimeoutHost.host));
  expect(noTimeout.result.status, noTimeout.result.reason).toBe("pass");
  expect(statSync(reportPath).mtimeMs).toBe(sentinelTime.getTime());
});

test("executeStageG6 preserves primary .superman-ci/mutation.json across failed, deleted-dir, and throwing timeout replays", async () => {
  const { dir, reportPath, twoFileCtx, expectPrimaryReportPreserved } = makeReplayFixture();

  const deletedDirHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 2 source file(s) with 2 mutant(s)\n" },
    onRun: (call) => {
      if (isTimeoutReplay(call)) {
        rmSync(dirname(reportPath), { recursive: true, force: true });
        return { status: 1, stderr: "replay crashed" };
      }
      return { mutantsByFile: primaryTimeoutMutants() };
    },
  });
  const failedReplay = await executeStageG6(twoFileCtx(deletedDirHost.host));
  expect(failedReplay.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expectPrimaryReportPreserved();

  const baseThrowHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 2 source file(s) with 2 mutant(s)\n" },
    onRun: () => ({ mutantsByFile: primaryTimeoutMutants() }),
  }).host as NonNullable<StageMutationContext["host"]>;
  const throwingReplayHost = interceptCommand(baseThrowHost, (opts, delegate) => {
    if (opts.args.includes("--concurrency") && opts.args.includes("1")) throw new Error("replay-throw-boom");
    return delegate();
  });
  const thrownReplay = await executeStageG6(twoFileCtx(throwingReplayHost));
  expect(thrownReplay.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expect(thrownReplay.result.reason).toContain("replay-throw-boom");
  expectPrimaryReportPreserved();
});

test("executeStageG6 returns incomplete-report when primary mutation.json is absent before timeout replay", async () => {
  const { dir, reportPath, twoFileCtx } = makeReplayFixture();
  let primaryTicks = 0;
  let primaryStarted = false;
  const missingPrimaryHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 2 source file(s) with 2 mutant(s)\n" },
    onRun: () => {
      primaryStarted = true;
      return { mutantsByFile: primaryTimeoutMutants() };
    },
  });
  const missingPrimary = await executeStageG6(
    twoFileCtx(missingPrimaryHost.host, {
      now: () => {
        if (primaryStarted) {
          primaryTicks += 1;
          if (primaryTicks === 2) rmSync(reportPath, { force: true });
        }
        return new Date(FIXED_TIME);
      },
    }),
  );
  expect(missingPrimary.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(missingPrimary.result.reason).toContain("failed to read primary Stryker report");
});

test("executeStageG6 reports restore I/O errors on passing replays without masking failing replays", async () => {
  const { dir, reportPath, twoFileCtx } = makeReplayFixture();
  let replayDone = false;
  let replayTicks = 0;
  const passThenDirHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 2 source file(s) with 2 mutant(s)\n" },
    onRun: (call): RunHookResult => {
      if (isTimeoutReplay(call)) {
        replayDone = true;
        return {
          mutantsByFile: {
            "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Hit limit reached (500/500)" })],
          },
        };
      }
      return { mutantsByFile: primaryTimeoutMutants() };
    },
  });
  const restoreFailOnPass = await executeStageG6(
    twoFileCtx(passThenDirHost.host, {
      now: () => {
        if (replayDone) {
          replayTicks += 1;
          if (replayTicks === 1) {
            rmSync(reportPath, { force: true });
            mkdirSync(reportPath, { recursive: true });
          }
        }
        return new Date(FIXED_TIME);
      },
    }),
  );
  rmSync(reportPath, { recursive: true, force: true });
  expect(restoreFailOnPass.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(restoreFailOnPass.result.reason).toContain("failed to restore primary Stryker report");

  const failAndDirHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 2 source file(s) with 2 mutant(s)\n" },
    onRun: (call) => {
      if (isTimeoutReplay(call)) {
        rmSync(reportPath, { recursive: true, force: true });
        mkdirSync(reportPath, { recursive: true });
        return { status: 1, stderr: "replay-oom" };
      }
      return { mutantsByFile: primaryTimeoutMutants() };
    },
  });
  const restoreFailOnFail = await executeStageG6(twoFileCtx(failAndDirHost.host));
  rmSync(reportPath, { recursive: true, force: true });
  expect(restoreFailOnFail.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "failed-command",
    reason: "G6: Stryker run failed: replay-oom",
  });
});

const FAULT_CASE_FILE = "test/critical/add.critical.test.ts";
const FAULT_TEST_FILES = {
  "test/a.test.ts": { tests: [{ id: "t1", name: "adds numbers" }] },
  [FAULT_CASE_FILE]: {
    tests: [
      { id: "own", name: "a wrong sum is refused" },
      { id: "sibling", name: "a healthy sum is accepted" },
    ],
  },
};

function writeFaultCampaign(dir: string, moduleFile = "a.ts"): void {
  writeFile(
    dir,
    ".superman/ci/critical-campaign.json",
    JSON.stringify({
      version: 1,
      root: "src",
      groups: [
        {
          id: "faultless-neighbour",
          case: "test/critical/neighbour.critical.test.ts",
          name: "a neighbour is safe",
          platform: "all",
          spans: [{ module: moduleFile, anchor: "export function add" }],
        },
        {
          id: "sum-safety",
          case: FAULT_CASE_FILE,
          name: "a wrong sum is refused",
          platform: "all",
          spans: [
            {
              module: moduleFile,
              anchor: "return a + b;",
              faults: [
                {
                  replaced: "a + b",
                  mutatorName: "ArithmeticOperator",
                  replacement: "a - b",
                  case: "a wrong sum is refused",
                },
              ],
            },
          ],
        },
      ],
    }),
  );
}

function strykerFlag(call: Call, flag: string): string {
  return call.args[call.args.indexOf(flag) + 1];
}

function isFaultReplay(call: Call): boolean {
  return call.args.includes("stryker") && call.args.includes("--disableBail");
}

function faultHost(
  dir: string,
  runs: { primary: MutantOverride; own?: MutantOverride | "not-regenerated" | "crash"; timeout?: MutantOverride },
) {
  return makeHost(dir, {
    onRun: (call, parsed) => {
      const file = parsed.files[0];
      if (isFaultReplay(call)) {
        if (runs.own === "crash") return { status: 1, stderr: "fault-run-crash" };
        const mutants = runs.own === "not-regenerated" ? [] : [makeMutant(1, runs.own)];
        return { testFiles: FAULT_TEST_FILES, mutantsByFile: { [file]: mutants } };
      }
      const isTimeoutReplay = strykerFlag(call, "--concurrency") === "1";
      return {
        testFiles: FAULT_TEST_FILES,
        mutantsByFile: { [file]: [makeMutant(1, isTimeoutReplay ? runs.timeout : runs.primary)] },
      };
    },
  });
}

test("G6 accepts a named fault that another test killed first when its own critical test alone kills it", async () => {
  const dir = setupRepo();
  writeFaultCampaign(dir);
  const { host, calls } = faultHost(dir, { primary: { killedBy: ["t1"] }, own: { killedBy: ["sibling", "own"] } });
  const outcome = await executeStageG6(makeCtx(dir, host));
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  const replays = calls.filter(isFaultReplay);
  expect(replays).toHaveLength(1);
  expect(strykerFlag(replays[0], "--testFiles")).toBe(FAULT_CASE_FILE);
  expect(strykerFlag(replays[0], "--mutate")).toBe("src/a.ts:2:9-2:14");
  expect(strykerFlag(replays[0], "--concurrency")).toBe("1");
  const report = JSON.parse(readFileSync(join(dir, ".superman-ci/mutation.json"), "utf8"));
  expect(report.config.mutate).toEqual(["src/a.ts"]);
});

test.each([
  { own: { status: "Survived" as const }, result: "survives its own critical test" },
  { own: { killedBy: ["sibling"] }, result: "is killed only by a sibling of its own critical test" },
  { own: { status: "Timeout" as const }, result: "times out under its own critical test" },
  { own: { status: "NoCoverage" as const }, result: "is not covered by its own critical test" },
  { own: "not-regenerated" as const, result: "is not generated again" },
])("G6 refuses a named fault that another test killed first when it $result", async ({ own }) => {
  const dir = setupRepo();
  writeFaultCampaign(dir);
  const { host, calls } = faultHost(dir, { primary: { killedBy: ["t1"] }, own });
  const outcome = await executeStageG6(makeCtx(dir, host));
  expect(calls.filter(isFaultReplay)).toHaveLength(1);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "critical-survivor" });
});

test("G6 refuses a named fault that another test killed first when its second run ends in a runtime error", async () => {
  const dir = setupRepo();
  writeFaultCampaign(dir);
  const { host } = faultHost(dir, { primary: { killedBy: ["t1"] }, own: { status: "RuntimeError" } });
  const outcome = await executeStageG6(makeCtx(dir, host));
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(outcome.result.reason).toContain("incomplete or error mutation outcomes");
});

test.each([
  {
    static: true,
    reason: 'G6: static fault cannot be measured again in src/a.ts: ArithmeticOperator of "a + b" to "a - b"',
  },
  { static: false, reason: undefined },
])("G6 refuses a second run by name exactly when Stryker marks the named fault static: $static", async (fault) => {
  const dir = setupRepo();
  writeFaultCampaign(dir);
  const { host, calls } = faultHost(dir, {
    primary: { killedBy: ["t1"], static: fault.static },
    own: { killedBy: ["own"] },
  });
  const outcome = await executeStageG6(makeCtx(dir, host));
  expect(outcome.result.reason).toBe(fault.reason);
  expect(outcome.result).toMatchObject(fault.static ? { status: "fail", kind: "policy-refusal" } : { status: "pass" });
  expect(calls.filter(isFaultReplay)).toHaveLength(fault.static ? 0 : 1);
});

test.each([
  {
    static: true,
    advice:
      "; static mutant: its code runs outside a test, usually while the module loads, where Stryker counts no hits; move the call out of the module's top level and let a test run into the loop",
  },
  { static: false, advice: "" },
  { static: undefined, advice: "" },
])(
  "G6 says what the author of an unconfirmed timeout can do exactly when Stryker marks the mutant static: $static",
  async (timeout) => {
    const dir = setupRepo();
    const { host } = makeHost(dir, {
      onRun: () => ({ mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Timeout", static: timeout.static })] } }),
    });
    const outcome = await executeStageG6(makeCtx(dir, host));
    expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
    expect(outcome.result.reason?.replace(/ArithmeticOperator:.*->a - b/u, "identity")).toBe(
      `G6: unexplained mutant timeout for src/a.ts (identity) after 2 replay(s)${timeout.advice}`,
    );
  },
);

test("G6 accepts a static named fault that its own critical test killed in the primary run", async () => {
  const dir = setupRepo();
  writeFaultCampaign(dir);
  const { host } = faultHost(dir, { primary: { killedBy: ["own"], static: true } });
  const outcome = await executeStageG6(makeCtx(dir, host));
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
});

test("G6 accepts a second run that generates only its own named fault when the file declares another one", async () => {
  const dir = setupRepo();
  const source =
    "export function add(a: number, b: number): number {\n  return a + b;\n}\nexport const product = (a: number, b: number) => a * b;\n";
  writeFile(dir, "src/a.ts", source);
  const span = (anchor: string, replaced: string, replacement: string) => ({
    module: "a.ts",
    anchor,
    faults: [{ replaced, mutatorName: "ArithmeticOperator", replacement, case: "a wrong sum is refused" }],
  });
  const group = { id: "sum-safety", case: FAULT_CASE_FILE, name: "a wrong sum is refused", platform: "all" };
  const spans = [span("return a + b;", "a + b", "a - b"), span("=> a * b;", "a * b", "a / b")];
  writeFile(
    dir,
    ".superman/ci/critical-campaign.json",
    JSON.stringify({ version: 1, root: "src", groups: [{ ...group, spans }] }),
  );
  const product = { start: { line: 4, column: 50 }, end: { line: 4, column: 55 } };
  const { host, calls } = makeHost(dir, {
    dryRun: { stdout: "Instrumented 1 source file(s) with 2 mutant(s)\n" },
    onRun: (call) => {
      const killedBy = [isFaultReplay(call) ? "own" : "t1"];
      const sum = makeMutant(1, { killedBy });
      const quotient = makeMutant(2, { killedBy, replacement: "a / b", location: product });
      if (!isFaultReplay(call)) return { testFiles: FAULT_TEST_FILES, mutantsByFile: { "src/a.ts": [sum, quotient] } };
      const own = strykerFlag(call, "--mutate").startsWith("src/a.ts:4") ? quotient : sum;
      return { testFiles: FAULT_TEST_FILES, mutantsByFile: { "src/a.ts": [own] } };
    },
  });
  const outcome = await executeStageG6(makeCtx(dir, host));
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(calls.filter(isFaultReplay)).toHaveLength(2);
});

test("G6 blocks only on the timed-out mutant when its replay does not generate the file's named fault", async () => {
  const dir = setupRepo();
  writeFaultCampaign(dir);
  const { host } = makeHost(dir, {
    dryRun: { stdout: "Instrumented 1 source file(s) with 2 mutant(s)\n" },
    onRun: (call) => {
      const isReplay = strykerFlag(call, "--concurrency") === "1";
      const statusReason = isReplay ? "Hit limit reached (500/500)" : "Timed out";
      const loop = makeMutant(2, { status: "Timeout", statusReason, replacement: "a * b" });
      const mutants = isReplay ? [loop] : [makeMutant(1, { killedBy: ["own"] }), loop];
      return { testFiles: FAULT_TEST_FILES, mutantsByFile: { "src/a.ts": mutants } };
    },
  });
  const outcome = await executeStageG6(makeCtx(dir, host));
  expect(outcome.result.kind, outcome.result.reason).toBe("critical-survivor");
  expect(outcome.result.reason).toMatch(
    /^G6: unresolved mandatory critical mutant\(s\): sum-safety:[^,]+:a \+ b->a \* b$/u,
  );
});

test("G6 refuses a named fault that survives its own critical test when that test kills another mutant at the same text", async () => {
  const dir = setupRepo();
  writeFaultCampaign(dir);
  const { host } = makeHost(dir, {
    onRun: (call) => ({
      testFiles: FAULT_TEST_FILES,
      mutantsByFile: {
        "src/a.ts": isFaultReplay(call)
          ? [makeMutant(1, { status: "Survived" }), makeMutant(2, { replacement: "a * b", killedBy: ["own"] })]
          : [makeMutant(1, { killedBy: ["t1"] })],
      },
    }),
  });
  const outcome = await executeStageG6(makeCtx(dir, host));
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "critical-survivor" });
});

test("G6 refuses a named fault that only another named fault's kill at a different place would excuse", async () => {
  const dir = setupRepo();
  writeFile(dir, "src/a.ts", "export function add(a: number, b: number): number {\n  return a + b + (a + b);\n}\n");
  writeFile(
    dir,
    ".superman/ci/critical-campaign.json",
    JSON.stringify({
      version: 1,
      root: "src",
      groups: [
        {
          id: "sum-safety",
          case: FAULT_CASE_FILE,
          name: "a wrong sum is refused",
          platform: "all",
          spans: [
            {
              module: "a.ts",
              anchor: "return a + b + (a + b);",
              faults: [
                {
                  replaced: "a + b",
                  mutatorName: "ArithmeticOperator",
                  replacement: "a - b",
                  case: "a wrong sum is refused",
                },
              ],
            },
          ],
        },
      ],
    }),
  );
  const second = { start: { line: 2, column: 19 }, end: { line: 2, column: 24 } };
  const { host } = makeHost(dir, {
    onRun: (call) => ({
      testFiles: FAULT_TEST_FILES,
      mutantsByFile: {
        "src/a.ts": isFaultReplay(call)
          ? [makeMutant(1, { status: "Survived" }), makeMutant(2, { location: second, killedBy: ["own"] })]
          : [makeMutant(1, { killedBy: ["t1"] }), makeMutant(2, { location: second, killedBy: ["own"] })],
      },
    }),
  });
  const outcome = await executeStageG6(makeCtx(dir, host));
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "critical-survivor" });
});

test("G6 stops before a named fault's own critical test when a timeout stays unexplained", async () => {
  const dir = setupRepo();
  writeFaultCampaign(dir);
  const unexplained = { status: "Timeout" as const, statusReason: "Timed out", coveredBy: ["t1"] };
  const { host, calls } = faultHost(dir, { primary: unexplained, timeout: unexplained, own: { killedBy: ["own"] } });
  const outcome = await executeStageG6(makeCtx(dir, host));
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(calls.filter(isFaultReplay)).toHaveLength(0);
});

test("G6 accepts a named fault that timed out among all tests when its own critical test alone kills it", async () => {
  const dir = setupRepo();
  writeFaultCampaign(dir);
  const { host, calls } = faultHost(dir, {
    primary: { status: "Timeout", statusReason: "Timed out", coveredBy: ["t1"] },
    timeout: { status: "Timeout", statusReason: "Hit limit reached (500/500)" },
    own: { killedBy: ["own"] },
  });
  const outcome = await executeStageG6(makeCtx(dir, host));
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(calls.filter(isFaultReplay)).toHaveLength(1);
  const report = JSON.parse(readFileSync(join(dir, ".superman-ci/mutation.json"), "utf8"));
  expect(report.config.mutate).toEqual(["src/a.ts"]);
});

test.each([
  { primary: { killedBy: ["own"] }, status: "pass", state: "its own critical test already killed it" },
  { primary: { status: "Survived" as const }, status: "fail", state: "it survived every test" },
  { primary: { status: "NoCoverage" as const }, status: "fail", state: "no test covers it" },
])("G6 judges a named fault without a second run when $state", async ({ primary, status }) => {
  const dir = setupRepo();
  writeFaultCampaign(dir);
  const { host, calls } = faultHost(dir, { primary, own: { killedBy: ["own"] } });
  const outcome = await executeStageG6(makeCtx(dir, host));
  expect(outcome.result.status, outcome.result.reason).toBe(status);
  expect(calls.filter(isFaultReplay)).toHaveLength(0);
});

test("G6 judges an anchored mutant that is no named fault by any test and without a second run", async () => {
  const dir = setupRepo();
  writeCampaign(dir, "sum-safety", "a.ts");
  const { host, calls } = faultHost(dir, { primary: { killedBy: ["t1"] } });
  const outcome = await executeStageG6(makeCtx(dir, host));
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(calls.filter(isFaultReplay)).toHaveLength(0);
});

test("G6 fails and restores the primary report when the run of a named fault's own critical test crashes", async () => {
  const dir = setupRepo();
  writeFaultCampaign(dir);
  const { host } = faultHost(dir, { primary: { killedBy: ["t1"] }, own: "crash" });
  const outcome = await executeStageG6(makeCtx(dir, host));
  expect(outcome.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "failed-command",
    reason: "G6: Stryker run failed: fault-run-crash",
  });
  const report = JSON.parse(readFileSync(join(dir, ".superman-ci/mutation.json"), "utf8"));
  expect(report.config.mutate).toEqual(["src/a.ts"]);
});

test("G6 names the run of a named fault's own critical test when that run throws", async () => {
  const dir = setupRepo();
  writeFaultCampaign(dir);
  const { host } = faultHost(dir, { primary: { killedBy: ["t1"] } });
  const throwing = interceptCommand(host as NonNullable<StageMutationContext["host"]>, (opts, delegate) => {
    if (opts.args.includes("--disableBail")) throw new Error("fault-run-boom");
    return delegate();
  });
  const outcome = await executeStageG6(makeCtx(dir, throwing));
  expect(outcome.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "failed-command",
    reason: "G6: the run of a named fault's own critical test failed: fault-run-boom",
  });
});

test("G6 names the run of a named fault's own critical test when the primary report is missing before it", async () => {
  const dir = setupRepo();
  writeFaultCampaign(dir);
  const reportPath = join(dir, ".superman-ci/mutation.json");
  const { host, calls } = faultHost(dir, { primary: { killedBy: ["t1"] } });
  let ticksAfterPrimary = 0;
  const now = () => {
    if (existsSync(reportPath) && ++ticksAfterPrimary === 2) rmSync(reportPath);
    return new Date(FIXED_TIME);
  };
  const outcome = await executeStageG6(makeCtx(dir, host, { now }));
  expect(calls.filter(isFaultReplay)).toHaveLength(0);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(outcome.result.reason).toContain(
    "G6: failed to read primary Stryker report before the run of a named fault's own critical test: ENOENT",
  );
});

test("G6 counts the run of a named fault's own critical test against the lane as replay time", async () => {
  const dir = setupRepo();
  writeFaultCampaign(dir);
  let clockMs = Date.parse(FIXED_TIME);
  const { host } = makeHost(dir, {
    onRun: (call) => {
      if (isFaultReplay(call)) clockMs += 7_000;
      return {
        testFiles: FAULT_TEST_FILES,
        mutantsByFile: { "src/a.ts": [makeMutant(1, { killedBy: [isFaultReplay(call) ? "own" : "t1"] })] },
      };
    },
  });
  const outcome = await executeStageG6(makeCtx(dir, host, { now: () => new Date(clockMs) }));
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(outcome.quality?.phases).toMatchObject({ replays: 7_000 });
});

test.each(["changed-line", "nightly shard"])(
  "G6 accepts a named fault that another test killed first in the %s lane when its own critical test kills it",
  async (lane) => {
    const shard = lane === "nightly shard" ? setupMultiFileShardRepo() : undefined;
    const dir = shard?.dir ?? setupRepo();
    writeFaultCampaign(dir, shard ? "f0.ts" : "a.ts");
    const { host, calls } = makeHost(dir, {
      onRun: (call, parsed) => ({
        testFiles: FAULT_TEST_FILES,
        mutantsByFile: Object.fromEntries(
          parsed.files.map((file, index) => [
            file,
            [makeMutant(index + 1, { killedBy: [isFaultReplay(call) ? "own" : "t1"] })],
          ]),
        ),
      }),
    });
    const outcome = await executeStageG6(
      shard
        ? {
            ...makeCtx(dir, host, {
              stage: "nightly",
              branch: "main",
              baseFiles: shard.files,
              candidateFiles: shard.files,
              changedFiles: [],
            }),
            ...withShard({ shardIndex: 0, shardCount: 1 }, async () => ({ ok: true, sizes: shard.sizes })),
          }
        : makeCtx(dir, host, {
            stage: "ci",
            branch: "ticket/demo-01",
            mutationPolicy: {
              scope: ["src/**/*.ts"],
              pullRequestSelection: "changed-hunks",
              budget: 300,
              critical: [],
            },
            readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
          }),
    );
    expect(outcome.result.status, outcome.result.reason).toBe("pass");
    expect(calls.filter(isFaultReplay)).toHaveLength(1);
  },
);

const omitFileFromReport = (parsed: { files: string[] }, omitted: string): RunHookResult => {
  parsed.files.splice(0, parsed.files.length, ...parsed.files.filter((file) => file !== omitted));
  return { testFiles: FAULT_TEST_FILES };
};

test.each([
  {
    source: 'import "./log.ts";\nexport const add = (a: number) => a;\n',
    change: "deletes its anchored guard",
    reason: "G6: campaign anchor missing/ambiguous in src/a.ts",
  },
  {
    source: `import "./log.ts";\n${SRC_A}${SRC_A.replace("add", "sum")}`,
    change: "repeats its anchored text",
    reason: "G6: campaign anchor missing/ambiguous in src/a.ts",
  },
  { source: `import "./log.ts";\n${SRC_A}`, change: "leaves its anchored text alone", reason: undefined },
])("G6 judges an anchored file by its anchors when a PR adds one line without a mutant and $change", async (change) => {
  const dir = setupRepo();
  writeFile(dir, "src/a.ts", change.source);
  writeFaultCampaign(dir);
  const { host } = changedLineHost(dir, { selected: 0, whole: 1 }, (parsed) => omitFileFromReport(parsed, "src/a.ts"));
  const readUnifiedDiff = async () => '@@ -0,0 +1,1 @@\n+import "./log.ts";\n';
  const outcome = await executeStageG6(changedLineCtx(dir, host, { readUnifiedDiff }));
  expect(outcome.result.reason).toBe(change.reason);
  expect(outcome.result).toMatchObject(change.reason ? { status: "fail", kind: "policy-refusal" } : { status: "pass" });
});

test.each([
  { file: "src/a.ts", baseFiles: ["src/a.ts"], scope: "only on changed lines", verdict: "accepts", status: "pass" },
  { file: "src/new.ts", baseFiles: [], scope: "whole because it is new", verdict: "refuses", status: "fail" },
])("G6 $verdict a declared fault without a mutant when the file is measured $scope", async (measured) => {
  const dir = setupRepo();
  writeFile(dir, measured.file, SRC_A);
  writeFaultCampaign(dir, measured.file.slice("src/".length));
  const { host } = changedLineHost(dir, { selected: 1, whole: 1 }, () => ({
    testFiles: FAULT_TEST_FILES,
    mutantsByFile: { [measured.file]: [makeMutant(1, { replacement: "a * b" })] },
  }));
  const outcome = await executeStageG6(
    changedLineCtx(dir, host, {
      baseFiles: measured.baseFiles,
      candidateFiles: [measured.file],
      changedFiles: [measured.file],
    }),
  );
  expect(outcome.result.status, outcome.result.reason).toBe(measured.status);
  if (measured.status === "fail") {
    expect(outcome.result.kind).toBe("policy-refusal");
    expect(outcome.result.reason).toContain("declares a fault that matches no mutant in src/new.ts");
  }
});

function ownedFilesOf({ quality }: Awaited<ReturnType<typeof executeStageG6>>): string[] {
  return (quality?.shard as { ownedFiles?: string[] } | undefined)?.ownedFiles ?? [];
}

function byOwnershipOfF0<Shard extends { ownedFiles: string[] }>(shards: Shard[]) {
  const owner = shards.find((shard) => shard.ownedFiles.includes("src/f0.ts"));
  const neighbour = shards.find((shard) => !shard.ownedFiles.includes("src/f0.ts"));
  expect(owner).toBeDefined();
  expect(neighbour).toBeDefined();
  return { owner: owner as Shard, neighbour: neighbour as Shard };
}

async function runTwoShards(
  repo: { dir: string; files: string[]; sizes: Map<string, number> },
  onRun: NonNullable<HostOptions["onRun"]>,
) {
  const shards = [];
  for (const shardIndex of [0, 1]) {
    const { host, calls } = makeHost(repo.dir, { onRun });
    const outcome = await executeStageG6({
      ...makeCtx(repo.dir, host, {
        stage: "nightly",
        branch: "main",
        baseFiles: repo.files,
        candidateFiles: repo.files,
        changedFiles: [],
      }),
      ...withShard({ shardIndex, shardCount: 2 }, async () => ({ ok: true, sizes: repo.sizes })),
    });
    shards.push({ outcome, ownedFiles: ownedFilesOf(outcome), faultReplays: calls.filter(isFaultReplay) });
  }
  return byOwnershipOfF0(shards);
}

function shardFaultRuns(ownTest: MutantOverride, primary: MutantOverride = {}): NonNullable<HostOptions["onRun"]> {
  return (call, parsed) => ({
    testFiles: FAULT_TEST_FILES,
    mutantsByFile: Object.fromEntries(
      parsed.files.map((file, index) => [
        file,
        [makeMutant(index + 1, isFaultReplay(call) ? ownTest : file === "src/f0.ts" ? primary : {})],
      ]),
    ),
  });
}

test("G6 on two shards judges a named fault by its own critical test only in the shard that owns its file", async () => {
  const repo = setupMultiFileShardRepo();
  writeFaultCampaign(repo.dir, "f0.ts");
  const { owner, neighbour } = await runTwoShards(repo, shardFaultRuns({ killedBy: ["own"] }));
  expect(owner.outcome.result.status, owner.outcome.result.reason).toBe("pass");
  expect(owner.faultReplays.map((call) => strykerFlag(call, "--mutate"))).toEqual(["src/f0.ts:2:9-2:14"]);
  expect(neighbour.outcome.result.status, neighbour.outcome.result.reason).toBe("pass");
  expect(neighbour.ownedFiles).not.toHaveLength(0);
  expect(neighbour.faultReplays).toEqual([]);
});

test.each([
  { own: { status: "Survived" as const }, result: "survives its own critical test" },
  { own: { status: "Timeout" as const }, result: "times out under its own critical test" },
  { own: { killedBy: ["sibling"] }, result: "is killed only by a sibling of its own critical test" },
])("G6 on two shards fails the owning shard as a critical survivor when a named fault $result", async ({ own }) => {
  const repo = setupMultiFileShardRepo();
  writeFaultCampaign(repo.dir, "f0.ts");
  const { owner, neighbour } = await runTwoShards(repo, shardFaultRuns(own));
  expect(owner.outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "critical-survivor" });
  expect(owner.outcome.result.survivors).toMatchObject([{ file: "src/f0.ts", line: 2 }]);
  expect(owner.outcome.quality?.shard).toMatchObject({ counts: { Killed: 3, totalMutants: 3 } });
  expect(neighbour.outcome.result.status, neighbour.outcome.result.reason).toBe("pass");
});

test("G6 on two shards refuses a declared fault without a mutant only in the shard that owns its file", async () => {
  const repo = setupMultiFileShardRepo();
  writeFaultCampaign(repo.dir, "f0.ts");
  const { owner, neighbour } = await runTwoShards(repo, shardFaultRuns({}, { replacement: "a * b" }));
  expect(owner.outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(owner.outcome.result.reason).toContain("declares a fault that matches no mutant in src/f0.ts");
  expect(neighbour.outcome.result.status, neighbour.outcome.result.reason).toBe("pass");
});

test("G6 on two shards refuses an anchored file that Stryker omits only in the shard that owns it", async () => {
  const repo = setupMultiFileShardRepo();
  writeFaultCampaign(repo.dir, "f0.ts");
  const { owner, neighbour } = await runTwoShards(repo, (_call, parsed) => omitFileFromReport(parsed, "src/f0.ts"));
  expect(owner.outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(owner.outcome.result.reason).toContain("critical campaign file src/f0.ts produced zero mutants");
  expect(neighbour.outcome.result.status, neighbour.outcome.result.reason).toBe("pass");
});

async function runTwoSlowShards(
  mode: "refresh" | "tightening",
  repo: { dir: string; files: string[]; sizes: Map<string, number> },
  onRun: NonNullable<HostOptions["onRun"]>,
) {
  const ratchet = mode === "refresh" ? proposedSlowRatchet() : tighteningSlowRatchet();
  const tracked = [...repo.files, "superman.ratchet.json"];
  const shards = [];
  for (const shardIndex of [0, 1]) {
    const { host, calls } = makeHost(repo.dir, { onRun });
    const outcome = await executeStageG6({
      ...makeCtx(repo.dir, host, {
        stage: "ci",
        mutationLane: "slow",
        branch: mode === "refresh" ? "spec/demo-102" : "ticket/demo-102",
        policyInputs: [],
        baseFiles: tracked,
        candidateFiles: tracked,
        changedFiles: mode === "refresh" ? ["superman.ratchet.json"] : ["src/f0.ts", "superman.ratchet.json"],
        readGitBlob: ratchetBlobReader(ratchet.base, ratchet.candidate),
        readTreeBlobSizes: async () => ({ ok: true, sizes: repo.sizes }),
        readUnifiedDiff: async (file: string) =>
          file === "src/f0.ts" ? "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n" : undefined,
      }),
      mutationShard: { shardIndex, shardCount: 2 },
      shardLegOrder: runtimeShardLegOrder(),
    });
    shards.push({ outcome, ownedFiles: ownedFilesOf(outcome), faultReplays: calls.filter(isFaultReplay) });
  }
  return byOwnershipOfF0(shards);
}

describe.each(["refresh", "tightening"] as const)("G6 on two slow shards in a %s", (mode) => {
  test("judges a named fault by its own critical test only in the owning shard", async () => {
    const repo = setupMultiFileShardRepo();
    writeFaultCampaign(repo.dir, "f0.ts");
    const { owner, neighbour } = await runTwoSlowShards(mode, repo, shardFaultRuns({ killedBy: ["own"] }));
    expect(owner.outcome.result.status, owner.outcome.result.reason).toBe("pass");
    expect(owner.faultReplays.map((call) => strykerFlag(call, "--mutate"))).toEqual(["src/f0.ts:2:9-2:14"]);
    expect(neighbour.outcome.result.status, neighbour.outcome.result.reason).toBe("pass");
    expect(neighbour.faultReplays).toEqual([]);
    if (mode === "tightening") {
      expect(owner.outcome.quality?.shard).toMatchObject({
        changedOwnedFiles: ["src/f0.ts"],
        changedLineBlockingSurvivors: 0,
      });
    }
  });
  test.each([
    { own: { status: "Survived" as const }, result: "survives its own critical test" },
    { own: { status: "Timeout" as const }, result: "times out under its own critical test" },
    { own: { killedBy: ["sibling"] }, result: "is killed only by a sibling of its own critical test" },
  ])("fails the owning shard as a critical survivor when the fault $result", async ({ own }) => {
    const repo = setupMultiFileShardRepo();
    writeFaultCampaign(repo.dir, "f0.ts");
    const { owner, neighbour } = await runTwoSlowShards(mode, repo, shardFaultRuns(own));
    expect(owner.outcome.result).toMatchObject({ status: "fail", kind: "critical-survivor" });
    expect(neighbour.outcome.result.status, neighbour.outcome.result.reason).toBe("pass");
  });
  test("refuses a declared fault without a mutant only in the owning shard", async () => {
    const repo = setupMultiFileShardRepo();
    writeFaultCampaign(repo.dir, "f0.ts");
    const { owner, neighbour } = await runTwoSlowShards(mode, repo, shardFaultRuns({}, { replacement: "a * b" }));
    expect(owner.outcome.result).toMatchObject({ status: "fail", kind: "policy-refusal" });
    expect(owner.outcome.result.reason).toContain("declares a fault that matches no mutant in src/f0.ts");
    expect(neighbour.outcome.result.status, neighbour.outcome.result.reason).toBe("pass");
  });
  test("refuses an omitted anchored file only in the owning shard", async () => {
    const repo = setupMultiFileShardRepo();
    writeFaultCampaign(repo.dir, "f0.ts");
    const { owner, neighbour } = await runTwoSlowShards(mode, repo, (_call, parsed) =>
      omitFileFromReport(parsed, "src/f0.ts"),
    );
    expect(owner.outcome.result).toMatchObject({ status: "fail", kind: "policy-refusal" });
    expect(owner.outcome.result.reason).toContain("critical campaign file src/f0.ts produced zero mutants");
    expect(neighbour.outcome.result.status, neighbour.outcome.result.reason).toBe("pass");
  });
});

test("executeStageG6 scopes timeout replay to covering test files from the primary report", async () => {
  const dir = setupRepo();
  const primaryTestFiles = {
    "test/a.test.ts": { tests: [{ id: "t1", name: "kills add" }] },
    "test/m.test.ts": { tests: [{ id: "t2", name: "shared case" }] },
    "test/z.test.ts": {
      tests: [
        { id: "t3", name: "timeout case" },
        { id: "t4", name: "timeout sibling" },
      ],
    },
  };
  const host = makeHost(dir, {
    onRun: (call) => {
      if (call.args[call.args.indexOf("--concurrency") + 1] === "1") {
        return {
          mutantsByFile: {
            "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Hit limit reached (500/500)" })],
          },
        };
      }
      return {
        testFiles: primaryTestFiles,
        mutantsByFile: {
          "src/a.ts": [
            makeMutant(1, {
              status: "Timeout",
              statusReason: "Timed out",
              coveredBy: ["t3", "t1", "t4"],
            }),
          ],
        },
      };
    },
  });
  const outcome = await executeStageG6(makeCtx(dir, host.host));
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  const replays = host.calls.filter(
    (call) => call.args.includes("stryker") && call.args[call.args.indexOf("--concurrency") + 1] === "1",
  );
  expect(replays).toHaveLength(1);
  const replay = replays[0];
  expect(replay.args[replay.args.indexOf("--testFiles") + 1]).toBe("test/a.test.ts,test/z.test.ts");
  expect(replay.args[replay.args.indexOf("--mutate") + 1]).toBe("src/a.ts:2:9-2:14");
  expect(replay.args[replay.args.indexOf("--concurrency") + 1]).toBe("1");
});

test("executeStageG6 leaves timeout replay unscoped when covering test files are unavailable", async () => {
  const dir = setupRepo();
  const multiTestFiles = {
    "test/a.test.ts": { tests: [{ id: "t1", name: "kills add" }] },
    "test/b.test.ts": { tests: [{ id: "t2", name: "other" }] },
  };
  const noCoverageHost = makeHost(dir, {
    onRun: (call) => {
      if (call.args[call.args.indexOf("--concurrency") + 1] === "1") {
        return {
          mutantsByFile: {
            "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Hit limit reached (500/500)" })],
          },
        };
      }
      return {
        testFiles: multiTestFiles,
        mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out" })] },
      };
    },
  });
  const noCoverage = await executeStageG6(makeCtx(dir, noCoverageHost.host));
  expect(noCoverage.result.status, noCoverage.result.reason).toBe("pass");
  const noCoverageReplay = noCoverageHost.calls.find(
    (call) => call.args.includes("stryker") && call.args[call.args.indexOf("--concurrency") + 1] === "1",
  );
  expect(noCoverageReplay?.args).not.toContain("--testFiles");

  const unusablePathHost = makeHost(dir, {
    onRun: (call) => {
      if (call.args[call.args.indexOf("--concurrency") + 1] === "1") {
        return {
          mutantsByFile: {
            "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Hit limit reached (500/500)" })],
          },
        };
      }
      return {
        testFiles: { "test/bad,case.test.ts": { tests: [{ id: "t1", name: "unusable" }] } },
        mutantsByFile: {
          "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out", coveredBy: ["t1"] })],
        },
      };
    },
  });
  const unusablePath = await executeStageG6(makeCtx(dir, unusablePathHost.host));
  expect(unusablePath.result.status, unusablePath.result.reason).toBe("pass");
  const unusablePathReplay = unusablePathHost.calls.find(
    (call) => call.args.includes("stryker") && call.args[call.args.indexOf("--concurrency") + 1] === "1",
  );
  expect(unusablePathReplay?.args).not.toContain("--testFiles");

  const reportPath = join(dir, ".superman-ci", "mutation.json");
  let primaryStarted = false;
  let primaryTicks = 0;
  const corruptReportHost = makeHost(dir, {
    onRun: (call) => {
      if (call.args[call.args.indexOf("--concurrency") + 1] === "1") {
        return {
          mutantsByFile: {
            "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Hit limit reached (500/500)" })],
          },
        };
      }
      primaryStarted = true;
      return {
        testFiles: multiTestFiles,
        mutantsByFile: {
          "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out", coveredBy: ["t1"] })],
        },
      };
    },
  });
  const corruptReport = await executeStageG6(
    makeCtx(dir, corruptReportHost.host, {
      now: () => {
        if (primaryStarted) {
          primaryTicks += 1;
          if (primaryTicks === 2) writeFileSync(reportPath, "{not-json", "utf8");
        }
        return new Date(FIXED_TIME);
      },
    }),
  );
  expect(corruptReport.result.status, corruptReport.result.reason).toBe("pass");
  const corruptReportReplay = corruptReportHost.calls.find(
    (call) => call.args.includes("stryker") && call.args[call.args.indexOf("--concurrency") + 1] === "1",
  );
  expect(corruptReportReplay?.args).not.toContain("--testFiles");
  expect(readFileSync(reportPath, "utf8")).toBe("{not-json");
});

test("executeStageG6 scoped timeout replay preserves the primary report and keeps the 120s replay cap", async () => {
  const { dir, twoFileCtx, expectPrimaryReportPreserved } = makeReplayFixture();
  await recordTimeoutDelays(async (delays) => {
    const host = makeHost(dir, {
      dryRun: { stdout: "Instrumented 2 source file(s) with 2 mutant(s)\n" },
      onRun: (call): RunHookResult => {
        if (isTimeoutReplay(call)) {
          return {
            mutantsByFile: {
              "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Hit limit reached (500/500)" })],
            },
          };
        }
        return {
          testFiles: {
            "test/a.test.ts": {
              tests: [
                { id: "t1", name: "kills b" },
                { id: "t-a", name: "times out a" },
              ],
            },
            "test/b.test.ts": { tests: [{ id: "t-b", name: "covers b" }] },
          },
          mutantsByFile: {
            "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out", coveredBy: ["t-a"] })],
            "src/b.ts": [makeMutant(2, { id: "m2", status: "Killed" })],
          },
        };
      },
    });
    const outcome = await executeStageG6(twoFileCtx(host.host));
    expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
    expectPrimaryReportPreserved();
    const replay = host.calls.find(
      (call) => call.args.includes("stryker") && call.args[call.args.indexOf("--concurrency") + 1] === "1",
    );
    expect(replay?.args[replay.args.indexOf("--testFiles") + 1]).toBe("test/a.test.ts");
    expect(delays).toContain(120_000);
  });
});

test("executeStageG6 falls back to unscoped timeout replay for an empty coveredBy test ID list", async () => {
  const dir = setupRepo();
  const testFiles = {
    "test/a.test.ts": { tests: [{ id: "t1", name: "kills add" }] },
    "test/z.test.ts": { tests: [{ id: "t2", name: "other" }] },
  };
  const host = makeHost(dir, {
    onRun: (call) => {
      if (call.args[call.args.indexOf("--concurrency") + 1] === "1") {
        return {
          mutantsByFile: {
            "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Hit limit reached (500/500)" })],
          },
        };
      }
      return {
        testFiles,
        mutantsByFile: {
          "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out", coveredBy: [] })],
        },
      };
    },
  });
  const outcome = await executeStageG6(makeCtx(dir, host.host));
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  const replay = host.calls.find(
    (call) => call.args.includes("stryker") && call.args[call.args.indexOf("--concurrency") + 1] === "1",
  );
  expect(replay?.args).not.toContain("--testFiles");
});

test("executeStageG6 scopes each of two timeout mutants to its own covering test files", async () => {
  const dir = setupRepo();
  const firstLocation = { start: { line: 2, column: 3 }, end: { line: 2, column: 6 } };
  const secondLocation = { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } };
  const testFiles = {
    "test/a.test.ts": { tests: [{ id: "t1", name: "first" }] },
    "test/z.test.ts": { tests: [{ id: "t2", name: "second" }] },
  };
  const firstMutant = (statusReason: string) =>
    makeMutant(1, {
      id: "m1",
      replacement: "a - b",
      location: firstLocation,
      status: "Timeout",
      statusReason,
    });
  const secondMutant = (statusReason: string) =>
    makeMutant(2, {
      id: "m2",
      replacement: "a * b",
      location: secondLocation,
      status: "Timeout",
      statusReason,
    });
  const host = makeHost(dir, {
    dryRun: { stdout: "Instrumented 1 source file(s) with 2 mutant(s)\n" },
    onRun: (call, parsed): RunHookResult => {
      if (call.args[call.args.indexOf("--concurrency") + 1] === "1") {
        const selector = parsed.selectors[0];
        return {
          mutantsByFile: {
            "src/a.ts": [
              selector === "src/a.ts:2:2-2:5"
                ? firstMutant("Hit limit reached (500/500)")
                : secondMutant("Hit limit reached (500/500)"),
            ],
          },
        };
      }
      return {
        testFiles,
        mutantsByFile: {
          "src/a.ts": [
            { ...firstMutant("Timed out"), coveredBy: ["t1"] },
            { ...secondMutant("Timed out"), coveredBy: ["t2"] },
          ],
        },
      };
    },
  });
  const outcome = await executeStageG6(makeCtx(dir, host.host));
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  const replays = host.calls.filter(
    (call) => call.args.includes("stryker") && call.args[call.args.indexOf("--concurrency") + 1] === "1",
  );
  expect(replays).toHaveLength(2);
  const scoped = replays.map((call) => call.args[call.args.indexOf("--testFiles") + 1]);
  expect(scoped.sort()).toEqual(["test/a.test.ts", "test/z.test.ts"]);
});

test("executeStageG6 parses primary report entries defensively and keeps the first duplicate test id", async () => {
  const dir = setupRepo();
  const reportPath = join(dir, ".superman-ci", "mutation.json");
  let primaryStarted = false;
  let primaryTicks = 0;
  const customReport = JSON.stringify({
    testFiles: {
      "test/null-entry.test.ts": null,
      "test/missing-tests.test.ts": {},
      "test/a.test.ts": { tests: [{ id: "t1", name: "first" }] },
      "test/z.test.ts": { tests: [{ id: "t1", name: "duplicate" }] },
    },
  });
  const host = makeHost(dir, {
    onRun: (call) => {
      if (call.args[call.args.indexOf("--concurrency") + 1] === "1") {
        return {
          mutantsByFile: {
            "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Hit limit reached (500/500)" })],
          },
        };
      }
      primaryStarted = true;
      return {
        mutantsByFile: {
          "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out", coveredBy: ["t1"] })],
        },
      };
    },
  });
  const outcome = await executeStageG6(
    makeCtx(dir, host.host, {
      now: () => {
        if (primaryStarted) {
          primaryTicks += 1;
          if (primaryTicks === 2) writeFileSync(reportPath, customReport, "utf8");
        }
        return new Date(FIXED_TIME);
      },
    }),
  );
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  const replays = host.calls.filter(
    (call) => call.args.includes("stryker") && call.args[call.args.indexOf("--concurrency") + 1] === "1",
  );
  expect(replays).toHaveLength(1);
  const replay = replays[0];
  expect(replay.args[replay.args.indexOf("--testFiles") + 1]).toBe("test/a.test.ts");
  expect(readFileSync(reportPath, "utf8")).toBe(customReport);
});

test("executeStageG6 falls back to unscoped timeout replay when the primary report testFiles is not an object", async () => {
  const dir = setupRepo();
  const reportPath = join(dir, ".superman-ci", "mutation.json");
  let primaryStarted = false;
  let primaryTicks = 0;
  const customReport = JSON.stringify({ testFiles: [] });
  const host = makeHost(dir, {
    onRun: (call) => {
      if (call.args[call.args.indexOf("--concurrency") + 1] === "1") {
        return {
          mutantsByFile: {
            "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Hit limit reached (500/500)" })],
          },
        };
      }
      primaryStarted = true;
      return {
        mutantsByFile: {
          "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out", coveredBy: ["t1"] })],
        },
      };
    },
  });
  const outcome = await executeStageG6(
    makeCtx(dir, host.host, {
      now: () => {
        if (primaryStarted) {
          primaryTicks += 1;
          if (primaryTicks === 2) writeFileSync(reportPath, customReport, "utf8");
        }
        return new Date(FIXED_TIME);
      },
    }),
  );
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  const replay = host.calls.find(
    (call) => call.args.includes("stryker") && call.args[call.args.indexOf("--concurrency") + 1] === "1",
  );
  expect(replay?.args).not.toContain("--testFiles");
  expect(readFileSync(reportPath, "utf8")).toBe(customReport);
});

test("executeStageG6 sorts covering test files for timeout replay regardless of coveredBy order", async () => {
  const dir = setupRepo();
  const primaryTestFiles = {
    "test/z.test.ts": { tests: [{ id: "t-z", name: "last" }] },
    "test/a.test.ts": { tests: [{ id: "t-a", name: "first" }] },
  };
  const host = makeHost(dir, {
    onRun: (call) => {
      if (call.args[call.args.indexOf("--concurrency") + 1] === "1") {
        return {
          mutantsByFile: {
            "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Hit limit reached (500/500)" })],
          },
        };
      }
      return {
        testFiles: primaryTestFiles,
        mutantsByFile: {
          "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out", coveredBy: ["t-z", "t-a"] })],
        },
      };
    },
  });
  const outcome = await executeStageG6(makeCtx(dir, host.host));
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  const replays = host.calls.filter(
    (call) => call.args.includes("stryker") && call.args[call.args.indexOf("--concurrency") + 1] === "1",
  );
  expect(replays).toHaveLength(1);
  const replay = replays[0];
  expect(replay.args[replay.args.indexOf("--testFiles") + 1]).toBe("test/a.test.ts,test/z.test.ts");
});

test("executeStageG6 falls back to unscoped timeout replay for mixed usable and unusable coveredBy ids", async () => {
  const dir = setupRepo();
  const primaryTestFiles = {
    "test/a.test.ts": { tests: [{ id: "t-ok", name: "usable" }] },
    "test/bad,case.test.ts": { tests: [{ id: "t-bad", name: "unusable" }] },
  };
  for (const coveredBy of [
    ["t-ok", "t-bad"],
    ["t-bad", "t-ok"],
  ]) {
    const host = makeHost(dir, {
      onRun: (call) => {
        if (call.args[call.args.indexOf("--concurrency") + 1] === "1") {
          return {
            mutantsByFile: {
              "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Hit limit reached (500/500)" })],
            },
          };
        }
        return {
          testFiles: primaryTestFiles,
          mutantsByFile: {
            "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out", coveredBy })],
          },
        };
      },
    });
    const outcome = await executeStageG6(makeCtx(dir, host.host));
    expect(outcome.result.status, outcome.result.reason).toBe("pass");
    const replay = host.calls.find(
      (call) => call.args.includes("stryker") && call.args[call.args.indexOf("--concurrency") + 1] === "1",
    );
    expect(replay?.args).not.toContain("--testFiles");
  }
});

test("executeStageG6 falls back to unscoped timeout replay when a coveredBy id maps to no test file", async () => {
  const dir = setupRepo();
  const reportPath = join(dir, ".superman-ci", "mutation.json");
  let primaryStarted = false;
  let primaryTicks = 0;
  const customReport = JSON.stringify({
    testFiles: { "test/b.test.ts": { tests: [{ id: "t2", name: "other" }] } },
  });
  const host = makeHost(dir, {
    onRun: (call) => {
      if (call.args[call.args.indexOf("--concurrency") + 1] === "1") {
        return {
          mutantsByFile: {
            "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Hit limit reached (500/500)" })],
          },
        };
      }
      primaryStarted = true;
      return {
        mutantsByFile: {
          "src/a.ts": [makeMutant(1, { status: "Timeout", statusReason: "Timed out", coveredBy: ["t1"] })],
        },
      };
    },
  });
  const outcome = await executeStageG6(
    makeCtx(dir, host.host, {
      now: () => {
        if (primaryStarted) {
          primaryTicks += 1;
          if (primaryTicks === 2) writeFileSync(reportPath, customReport, "utf8");
        }
        return new Date(FIXED_TIME);
      },
    }),
  );
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  const replay = host.calls.find(
    (call) => call.args.includes("stryker") && call.args[call.args.indexOf("--concurrency") + 1] === "1",
  );
  expect(replay?.args).not.toContain("--testFiles");
});

const CHANGED_LINE_POLICY: StageMutationContext["mutationPolicy"] = {
  scope: ["src/**/*.ts", "!**/*.test.ts"],
  pullRequestScope: ["src/**/*.ts", "!**/*.test.ts"],
  pullRequestSelection: "changed-hunks",
  budget: 300,
  critical: [],
};

function changedLineHost(
  dir: string,
  counts: { selected: number; whole: number },
  run: (parsed: { selectors: string[]; files: string[] }) => RunHookResult,
): { host: StageMutationContext["host"]; calls: Call[] } {
  return makeHost(dir, {
    onDryRun: (_call, parsed) => ({
      stdout: `Instrumented 1 source file(s) with ${
        parsed.selectors.some((selector) => selector.includes(":")) ? counts.selected : counts.whole
      } mutant(s)\n`,
    }),
    onRun: (_call, parsed) => run(parsed),
  });
}

function changedLineCtx(
  dir: string,
  host: StageMutationContext["host"],
  overrides: Partial<StageMutationContext> = {},
): StageMutationContext {
  return makeCtx(dir, host, {
    baseFiles: ["src/a.ts", "README.md"],
    candidateFiles: ["src/a.ts", "README.md"],
    changedFiles: ["src/a.ts"],
    mutationPolicy: CHANGED_LINE_POLICY,
    readUnifiedDiff: async () => "@@ -2,0 +2,1 @@\n+  return a + b;\n",
    ...overrides,
  });
}

const INSIDE_LINE_2 = { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } };
const SPANS_LINE_2 = { start: { line: 1, column: 1 }, end: { line: 3, column: 2 } };

test("executeStageG6 selects and blocks on a mutant wholly inside an added line while leaving a spanning node unmeasured", async () => {
  const dir = setupRepo();

  const selected = changedLineHost(dir, { selected: 1, whole: 2 }, () => ({
    mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Killed", location: INSIDE_LINE_2 })] },
  }));
  const passed = await executeStageG6(changedLineCtx(dir, selected.host));
  expect(passed.result.status, passed.result.reason).toBe("pass");
  expect(passed.result.metrics).toMatchObject({ mutants: 1, dryRunMutants: 1 });
  expect(passed.quality?.selection).toEqual({
    rule: "changed-line (D15)",
    files: [
      {
        path: "src/a.ts",
        mode: "changed-lines",
        ranges: [{ start: 2, end: 2 }],
        selectors: ["src/a.ts:2-2"],
      },
    ],
    selectedMutants: 1,
    unselectedMutants: 1,
  });
  const measurement = selected.calls.filter((call) => !call.args.includes("--dryRunOnly"));
  expect(measurement).toHaveLength(1);
  expect(measurement[0].args[measurement[0].args.indexOf("--mutate") + 1]).toBe("src/a.ts:2-2");

  const clocked = changedLineHost(dir, { selected: 1, whole: 2 }, () => ({
    mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Killed", location: INSIDE_LINE_2 })] },
  }));
  const timed = await executeStageG6(changedLineCtx(dir, clocked.host, { now: makeClock(250) }));
  expect(timed.result.status, timed.result.reason).toBe("pass");
  expect(timed.quality?.phases).toMatchObject({ dryRun: 500 });

  const surviving = changedLineHost(dir, { selected: 1, whole: 2 }, () => ({
    mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Survived", location: INSIDE_LINE_2 })] },
  }));
  const blocked = await executeStageG6(changedLineCtx(dir, surviving.host));
  expect(blocked.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
  expect(blocked.result.survivors).toHaveLength(1);
  expect(blocked.quality?.selection).toMatchObject({ selectedMutants: 1, unselectedMutants: 1 });

  const spanning = changedLineHost(dir, { selected: 1, whole: 2 }, () => ({
    mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Survived", location: SPANS_LINE_2 })] },
  }));
  const refused = await executeStageG6(changedLineCtx(dir, spanning.host));
  expect(refused.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(refused.result.reason).toContain("outside the changed-line selection");
});

test("executeStageG6 passes added-line --mutate selectors per changed file in both the fast lane and g6-slow", async () => {
  const dir = setupRepo();
  writeFile(
    dir,
    "src/a.ts",
    [
      "export function add(a: number, b: number): number {",
      "  const seed = a - b;",
      "  const x = a + b;",
      "  const scale = seed * 2;",
      "  if (seed > 0) {",
      "    return seed;",
      "  }",
      "  return x;",
      "}",
      "",
    ].join("\n"),
  );
  const diff = "@@ -2,0 +3,1 @@\n+  const x = a + b;\n@@ -4,0 +8,1 @@\n+  return x;\n";
  const run = () => ({
    mutantsByFile: {
      "src/a.ts": [
        makeMutant(1, { status: "Killed", location: { start: { line: 3, column: 13 }, end: { line: 3, column: 18 } } }),
        makeMutant(2, { status: "Killed", location: { start: { line: 8, column: 10 }, end: { line: 8, column: 11 } } }),
      ],
    },
  });

  const fast = changedLineHost(dir, { selected: 2, whole: 6 }, run);
  const fastOutcome = await executeStageG6(
    changedLineCtx(dir, fast.host, { stage: "ci", readUnifiedDiff: async () => diff }),
  );
  expect(fastOutcome.result.status, fastOutcome.result.reason).toBe("pass");
  const fastRuns = fast.calls.filter((call) => !call.args.includes("--dryRunOnly"));
  expect(fastRuns[0].args[fastRuns[0].args.indexOf("--mutate") + 1]).toBe("src/a.ts:3-3,src/a.ts:8-8");
  expect(fastOutcome.quality?.selection).toMatchObject({
    selectedMutants: 2,
    files: [
      {
        path: "src/a.ts",
        mode: "changed-lines",
        ranges: [
          { start: 3, end: 3 },
          { start: 8, end: 8 },
        ],
        selectors: ["src/a.ts:3-3", "src/a.ts:8-8"],
      },
    ],
  });

  const slow = changedLineHost(dir, { selected: 2, whole: 6 }, run);
  const slowOutcome = await executeStageG6(
    changedLineCtx(dir, slow.host, {
      stage: "ci",
      mutationLane: "slow",
      env: { SUPERMAN_SLOW_REASON: "the normal lane's aggregate deadline was exhausted" },
      readUnifiedDiff: async () => diff,
    }),
  );
  expect(slowOutcome.result.status, slowOutcome.result.reason).toBe("pass");
  expect(slowOutcome.quality?.mutationBudget).toMatchObject({ targetMs: 1_800_000, deadlineMs: 3_600_000 });
  const slowRuns = slow.calls.filter((call) => !call.args.includes("--dryRunOnly"));
  expect(slowRuns[0].args[slowRuns[0].args.indexOf("--mutate") + 1]).toBe("src/a.ts:3-3,src/a.ts:8-8");
});

test("executeStageG6 keeps a new source file whole-file and blocks on any surviving mutant in it", async () => {
  const dir = setupRepo();
  writeFile(dir, "src/b.ts", SRC_B);
  const files = ["src/a.ts", "src/b.ts", "README.md"];
  const { host, calls } = changedLineHost(
    dir,
    { selected: 2, whole: 4 },
    (parsed): RunHookResult => ({
      mutantsByFile:
        parsed.files.length === 2
          ? {
              "src/a.ts": [makeMutant(1, { status: "Killed", location: INSIDE_LINE_2 })],
              "src/b.ts": [
                makeMutant(2, {
                  status: "Survived",
                  location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
                }),
              ],
            }
          : {},
    }),
  );
  const outcome = await executeStageG6(
    changedLineCtx(dir, host, {
      baseFiles: ["src/a.ts", "README.md"],
      candidateFiles: files,
      changedFiles: ["src/a.ts", "src/b.ts"],
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
  expect(outcome.result.survivors?.map((entry) => entry.file)).toEqual(["src/b.ts"]);
  expect(outcome.quality?.selection).toMatchObject({
    files: [
      {
        path: "src/a.ts",
        mode: "changed-lines",
        ranges: [{ start: 2, end: 2 }],
        selectors: ["src/a.ts:2-2"],
      },
      { path: "src/b.ts", mode: "whole-file", ranges: [], selectors: ["src/b.ts"] },
    ],
    selectedMutants: 2,
    unselectedMutants: 2,
  });
  const measurement = calls.filter((call) => !call.args.includes("--dryRunOnly"));
  expect(measurement[0].args[measurement[0].args.indexOf("--mutate") + 1]).toBe("src/a.ts:2-2,src/b.ts");
});

test("executeStageG6 routes and measures using the changed-line mutant count rather than the whole-file count", async () => {
  const dir = setupRepo();
  const inBudget = changedLineHost(dir, { selected: 6, whole: 400 }, () => ({
    mutantsByFile: {
      "src/a.ts": [1, 2, 3, 4, 5, 6].map((index) =>
        makeMutant(index, { status: "Killed", location: INSIDE_LINE_2, replacement: `a - b${index}` }),
      ),
    },
  }));
  const passed = await executeStageG6(
    changedLineCtx(dir, inBudget.host, {
      stage: "ci",
      mutationPolicy: { ...CHANGED_LINE_POLICY, budget: 10 },
    }),
  );
  expect(passed.result.status, passed.result.reason).toBe("pass");
  const dryRuns = inBudget.calls.filter((call) => call.args.includes("--dryRunOnly"));
  expect(dryRuns[0].args[dryRuns[0].args.indexOf("--mutate") + 1]).toBe("src/a.ts:2-2");
  const measured = inBudget.calls.filter((call) => !call.args.includes("--dryRunOnly"));
  expect(measured[0].args[measured[0].args.indexOf("--mutate") + 1]).toBe("src/a.ts:2-2");

  const overBudget = changedLineHost(dir, { selected: 11, whole: 400 }, () => ({}));
  const deferred = await executeStageG6(
    changedLineCtx(dir, overBudget.host, {
      stage: "ci",
      mutationPolicy: { ...CHANGED_LINE_POLICY, budget: 10 },
    }),
  );
  expect(deferred.result).toMatchObject({ gate: "G6", status: "deferred", kind: "slow-lane-required" });
  expect(deferred.quality?.selection).toMatchObject({
    rule: "changed-line (D15)",
    selectedMutants: 11,
    files: [{ path: "src/a.ts", mode: "changed-lines", ranges: [{ start: 2, end: 2 }] }],
  });
  expect(overBudget.calls.filter((call) => !call.args.includes("--dryRunOnly"))).toHaveLength(0);
});

test("executeStageG6 skips the whole-file exclusion count for new-file-only selections and fails closed on a negative exclusion", async () => {
  const dir = setupRepo();
  writeFile(dir, "src/b.ts", SRC_B);
  const newOnly = changedLineHost(dir, { selected: 1, whole: 1 }, () => ({
    mutantsByFile: {
      "src/b.ts": [
        makeMutant(1, { status: "Killed", location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } } }),
      ],
    },
  }));
  const outcome = await executeStageG6(
    changedLineCtx(dir, newOnly.host, {
      baseFiles: ["src/a.ts"],
      candidateFiles: ["src/a.ts", "src/b.ts"],
      changedFiles: ["src/b.ts"],
    }),
  );
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(outcome.quality?.selection).toEqual({
    rule: "changed-line (D15)",
    files: [{ path: "src/b.ts", mode: "whole-file", ranges: [], selectors: ["src/b.ts"] }],
    selectedMutants: 1,
    unselectedMutants: 0,
  });
  expect(newOnly.calls.filter((call) => call.args.includes("--dryRunOnly"))).toHaveLength(1);
  expect(outcome.result.evidence).toMatchObject({ scope: { files: ["src/b.ts"] } });

  const drifted = changedLineHost(dir, { selected: 3, whole: 2 }, () => ({
    mutantsByFile: {
      "src/a.ts": [1, 2, 3].map((index) =>
        makeMutant(index, { status: "Killed", location: INSIDE_LINE_2, replacement: `a - b${index}` }),
      ),
    },
  }));
  const refused = await executeStageG6(changedLineCtx(dir, drifted.host));
  expect(refused.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(refused.result.reason).toContain("more than the 2 the whole file(s) hold");
});

test("executeStageG6 fails closed when a changed in-scope file's unified diff cannot be read", async () => {
  const dir = setupRepo();
  const { host } = changedLineHost(dir, { selected: 1, whole: 2 }, () => ({ mutantsByFile: {} }));
  const outcome = await executeStageG6(changedLineCtx(dir, host, { readUnifiedDiff: async () => undefined }));
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(outcome.result.reason).toContain("cannot read the unified diff of changed file src/a.ts");
});

test("executeStageG6 excludes a deletion-only changed file from the changed-line selection even alongside an added-line file", async () => {
  const dir = setupRepo();
  writeFile(dir, "src/b.ts", SRC_B);
  const host = changedLineHost(dir, { selected: 1, whole: 2 }, () => ({
    mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Killed", location: INSIDE_LINE_2 })] },
  }));
  const outcome = await executeStageG6(
    changedLineCtx(dir, host.host, {
      baseFiles: ["src/a.ts", "src/b.ts"],
      candidateFiles: ["src/a.ts", "src/b.ts"],
      changedFiles: ["src/a.ts", "src/b.ts"],
      readUnifiedDiff: async (file) =>
        file === "src/a.ts" ? "@@ -2,0 +2,1 @@\n+  return a + b;\n" : "@@ -2,1 +1,0 @@\n-  return a * b;\n",
    }),
  );
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(outcome.quality?.selection).toMatchObject({
    files: [{ path: "src/a.ts", mode: "changed-lines", ranges: [{ start: 2, end: 2 }], selectors: ["src/a.ts:2-2"] }],
    selectedMutants: 1,
  });
  const run = host.calls.find((call) => !call.args.includes("--dryRunOnly"));
  expect(run?.args[run.args.indexOf("--mutate") + 1]).toBe("src/a.ts:2-2");
});

test("executeStageG6 fails closed on a failing whole-file exclusion count and selects nothing for a deletion-only change", async () => {
  const dir = setupRepo();
  let dryRuns = 0;
  const { host, calls } = makeHost(dir, {
    onDryRun: () => {
      dryRuns += 1;
      return dryRuns === 1
        ? { stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" }
        : { status: 1, stderr: "whole dry failed" };
    },
    onRun: () => ({ mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Killed", location: INSIDE_LINE_2 })] } }),
  });
  const failed = await executeStageG6(changedLineCtx(dir, host));
  expect(failed.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expect(failed.result.reason).toContain("Stryker dry run failed: whole dry failed");
  expect(calls.filter((call) => !call.args.includes("--dryRunOnly"))).toHaveLength(0);

  const deletionOnly = changedLineHost(dir, { selected: 0, whole: 2 }, () => ({}));
  const outcome = await executeStageG6(
    changedLineCtx(dir, deletionOnly.host, {
      readUnifiedDiff: async () => "@@ -2,1 +1,0 @@\n-  return a + b;\n",
    }),
  );
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a", reason: "no changed product mutation scope" });
  expect(deletionOnly.calls).toHaveLength(0);
});

test("executeStageG6 allows a changed file that instruments zero mutants to be omitted from the broad-lane report", async () => {
  const dir = setupRepo();
  writeFile(dir, "src/b.ts", "export type OnlyType = { id: string };\n");
  const { host } = makeHost(dir, {
    dryRun: { stdout: "Instrumented 2 source file(s) with 1 mutant(s)\n" },
    onRun: (call, parsed) => {
      const entry = (file: string, mutants: Record<string, unknown>[]) => ({
        language: "typescript",
        source: readFileSync(join(call.cwd ?? dir, file), "utf8"),
        mutants,
      });
      writeFile(
        call.cwd ?? dir,
        ".superman-ci/mutation.json",
        JSON.stringify({
          schemaVersion: "1.0",
          framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
          projectRoot: realpathSync(call.cwd ?? dir),
          thresholds: { high: 80, low: 60, break: null },
          config: {
            inPlace: true,
            force: true,
            incremental: false,
            dryRunOnly: false,
            testRunner: "vitest",
            mutate: parsed.selectors,
            mutator: { excludedMutations: ["StringLiteral"] },
          },
          testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "adds numbers" }] } },
          files: { "src/a.ts": entry("src/a.ts", [makeMutant(1)]) },
        }),
      );
      return { skipReport: true };
    },
  });
  const outcome = await executeStageG6(
    makeCtx(dir, host, {
      stage: "ci",
      broadAudit: true,
      baseFiles: ["src/a.ts", "src/b.ts"],
      candidateFiles: ["src/a.ts", "src/b.ts"],
      changedFiles: ["README.md"],
    }),
  );
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(outcome.quality?.lane).toBe("broad");
  expect(outcome.quality?.existingFiles).toEqual(["src/a.ts", "src/b.ts"]);
});

test("executeStageG6 records the 30 s provisional deadline while bounding the changed-line run with the lane's aggregate deadline", async () => {
  const dir = setupRepo();
  let clock = Date.parse(FIXED_TIME);
  const { host } = changedLineHost(dir, { selected: 1, whole: 2 }, () => {
    clock += 31_000;
    return { mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Killed", location: INSIDE_LINE_2 })] } };
  });
  const outcome = await executeStageG6(changedLineCtx(dir, host, { now: () => new Date(clock) }));
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(outcome.quality?.performanceDebt).toMatchObject({ targetMs: 15_000, actualMs: 31_000 });
  expect(outcome.quality?.mutationBudget).toMatchObject({
    targetMs: 15_000,
    deadlineMs: 300_000,
    elapsedMs: 31_000,
  });
});

test("executeStageG6 fails a changed-line measurement past the enforced aggregate deadline as incomplete-report", async () => {
  const dir = setupRepo();
  let clock = Date.parse(FIXED_TIME);
  const { host } = changedLineHost(dir, { selected: 1, whole: 2 }, () => {
    clock += 301_000;
    return { mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Killed", location: INSIDE_LINE_2 })] } };
  });
  const outcome = await executeStageG6(changedLineCtx(dir, host, { now: () => new Date(clock) }));
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(outcome.result.reason).toContain("exceeded aggregate mutation deadline");
});

test("executeStageG6 passes a changed-line measurement between the 15 s p95 target and the deadline with performanceDebt", async () => {
  const dir = setupRepo();
  let clock = Date.parse(FIXED_TIME);
  const { host } = changedLineHost(dir, { selected: 1, whole: 2 }, () => {
    clock += 20_000;
    return { mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Killed", location: INSIDE_LINE_2 })] } };
  });
  const outcome = await executeStageG6(changedLineCtx(dir, host, { now: () => new Date(clock) }));
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(outcome.quality?.performanceDebt).toMatchObject({ targetMs: 15_000, actualMs: 20_000, exceededByMs: 5_000 });
  expect(outcome.quality?.mutationBudget).toMatchObject({
    targetMs: 15_000,
    elapsedMs: 20_000,
  });
});

test("executeStageG6 records no performanceDebt for a changed-line measurement under the 15 s p95 target", async () => {
  const dir = setupRepo();
  let clock = Date.parse(FIXED_TIME);
  const { host } = changedLineHost(dir, { selected: 1, whole: 2 }, () => {
    clock += 10_000;
    return { mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Killed", location: INSIDE_LINE_2 })] } };
  });
  const outcome = await executeStageG6(changedLineCtx(dir, host, { now: () => new Date(clock) }));
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(outcome.quality?.performanceDebt).toBeUndefined();
  expect(outcome.quality?.mutationBudget).toMatchObject({
    targetMs: 15_000,
    elapsedMs: 10_000,
  });
});

test("executeStageG6 records performanceDebt for a slow-lane measurement over the 30 min p95 target", async () => {
  const dir = setupRepo();
  let clock = Date.parse(FIXED_TIME);
  const { host } = changedLineHost(dir, { selected: 1, whole: 1 }, () => {
    clock += 1_900_000;
    return { mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Killed", location: INSIDE_LINE_2 })] } };
  });
  const outcome = await executeStageG6(
    changedLineCtx(dir, host, {
      stage: "ci",
      mutationLane: "slow",
      env: { SUPERMAN_SLOW_REASON: "the normal lane's aggregate deadline was exhausted" },
      now: () => new Date(clock),
    }),
  );
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(outcome.quality?.performanceDebt).toMatchObject({
    targetMs: 1_800_000,
    actualMs: 1_900_000,
    exceededByMs: 100_000,
  });
  expect(outcome.quality?.mutationBudget).toMatchObject({ targetMs: 1_800_000, deadlineMs: 3_600_000 });
});

test("executeStageG6 records no performanceDebt for a slow-lane measurement under the 30 min p95 target", async () => {
  const dir = setupRepo();
  let clock = Date.parse(FIXED_TIME);
  const { host } = changedLineHost(dir, { selected: 1, whole: 1 }, () => {
    clock += 1_000_000;
    return { mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Killed", location: INSIDE_LINE_2 })] } };
  });
  const outcome = await executeStageG6(
    changedLineCtx(dir, host, {
      stage: "ci",
      mutationLane: "slow",
      env: { SUPERMAN_SLOW_REASON: "the normal lane's aggregate deadline was exhausted" },
      now: () => new Date(clock),
    }),
  );
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(outcome.quality?.performanceDebt).toBeUndefined();
  expect(outcome.quality?.mutationBudget).toMatchObject({
    targetMs: 1_800_000,
    deadlineMs: 3_600_000,
    elapsedMs: 1_000_000,
  });
});

test("executeStageG6 passes --incremental to Stryker on local changed-line runs and refuses --incremental on the ci stage", async () => {
  const dir = setupRepo();
  const { host, calls } = changedLineHost(dir, { selected: 1, whole: 1 }, () => ({
    mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Killed", location: INSIDE_LINE_2 })] },
  }));
  const local = await executeStageG6(changedLineCtx(dir, host, { stage: "pre-pr", incremental: true }));
  expect(local.result.status, local.result.reason).toBe("pass");
  const measured = calls.filter((call) => !call.args.includes("--dryRunOnly"));
  expect(measured[0].args).toContain("--incremental");
  expect(measured[0].args[measured[0].args.indexOf("--incrementalFile") + 1]).toBe(".stryker-tmp/incremental.json");
  const dryRuns = calls.filter((call) => call.args.includes("--dryRunOnly"));
  for (const call of dryRuns) expect(call.args).not.toContain("--incremental");

  const refused = await executeStageG6(changedLineCtx(dir, host, { stage: "ci", incremental: true }));
  expect(refused.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(refused.result.reason).toContain("ci and nightly stages refuse");
  const refusedNightly = await executeStageG6(
    changedLineCtx(dir, host, {
      stage: "nightly",
      branch: "main",
      broadAuditPolicy: { status: "deferred", until: "spec/superman-v0-broad-audit", reason: "deferred" },
      incremental: true,
    }),
  );
  expect(refusedNightly.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });

  const plain = changedLineHost(dir, { selected: 1, whole: 1 }, () => ({
    mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Killed", location: INSIDE_LINE_2 })] },
  }));
  const plainOutcome = await executeStageG6(changedLineCtx(dir, plain.host, { stage: "pre-pr" }));
  expect(plainOutcome.result.status, plainOutcome.result.reason).toBe("pass");
  const plainMeasured = plain.calls.filter((call) => !call.args.includes("--dryRunOnly"));
  expect(plainMeasured[0].args).not.toContain("--incremental");
});

test("executeStageG6 preserves the DryRunExecutor stdout failure summary in reason and strykerTail when stderr throws a 12-line ConfigError stack trace", async () => {
  const dir = setupRepo();
  const esc = String.fromCharCode(27);
  const dryStdout = [
    ...Array.from({ length: 10 }, (_, i) => `12:00:00 (10) INFO DryRunExecutor warmup-${i + 1}`),
    "12:00:01 (10) ERROR DryRunExecutor stale earlier failure",
    `${esc}[91m12:00:05 (42) ERROR DryRunExecutor${esc}[39m One or more tests failed in the initial test run:`,
    "\ttest/wiki.check.unit.test.ts > passes and sorts freshness warnings",
    "\t\tAssertionError: G12: wiki/log.md [unverified-pr-identity]: no open forge PR",
    "\t\t\tat test/wiki.check.unit.test.ts:1392:34",
    "\t\t\tdetail-line-5",
    "\t\t\tdetail-line-6",
    "\t\t\tdetail-line-7",
  ].join("\n");
  const dryStderr = [
    `${esc}[31mConfigError: There were failed tests in the initial test run.${esc}[0m`,
    ...Array.from({ length: 11 }, (_, i) => `    at frame${i + 1} (file:///stryker.js:${i + 1}:1)`),
  ].join("\n");

  const outcome = await executeStageG6(
    makeCtx(dir, makeHost(dir, { dryRun: { status: 1, stdout: dryStdout, stderr: dryStderr } }).host),
  );
  const expectedTail = [
    "12:00:05 (42) ERROR DryRunExecutor One or more tests failed in the initial test run:",
    "test/wiki.check.unit.test.ts > passes and sorts freshness warnings",
    "AssertionError: G12: wiki/log.md [unverified-pr-identity]: no open forge PR",
    "at test/wiki.check.unit.test.ts:1392:34",
    "detail-line-5",
    "detail-line-6",
    "at frame8 (file:///stryker.js:8:1)",
    "at frame9 (file:///stryker.js:9:1)",
    "at frame10 (file:///stryker.js:10:1)",
    "at frame11 (file:///stryker.js:11:1)",
  ].join("\n");
  expect(outcome.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "failed-command",
    reason:
      "G6: Stryker dry run failed: ConfigError: There were failed tests in the initial test run.; 12:00:05 (42) ERROR DryRunExecutor One or more tests failed in the initial test run: | test/wiki.check.unit.test.ts > passes and sorts freshness warnings | AssertionError: G12: wiki/log.md [unverified-pr-identity]: no open forge PR | at test/wiki.check.unit.test.ts:1392:34",
  });
  expect((outcome.result.evidence as Record<string, unknown> | undefined)?.strykerTail).toBe(expectedTail);
  expect(outcome.quality?.failureTail).toBe(expectedTail);
});

async function runDryFailure(dir: string, stdout: string, stderr: string) {
  const outcome = await executeStageG6(makeCtx(dir, makeHost(dir, { dryRun: { status: 1, stdout, stderr } }).host));
  const tail = (outcome.result.evidence as Record<string, unknown> | undefined)?.strykerTail as string | undefined;
  return { outcome, tail };
}

test("executeStageG6 enforces two-stream line budgets across DryRunExecutor and plain failure tails", async () => {
  const dir = setupRepo();
  const dryAtZero = await runDryFailure(
    dir,
    ["ERROR DryRunExecutor failed at line 0", "d1", "d2", "d3", "d4", "d5", "d6"].join("\n"),
    Array.from({ length: 10 }, (_, i) => `e${i + 1}`).join("\n"),
  );
  expect(dryAtZero.tail).toBe(
    ["ERROR DryRunExecutor failed at line 0", "d1", "d2", "d3", "d4", "d5", "e7", "e8", "e9", "e10"].join("\n"),
  );

  const dryAfterPrefix = await runDryFailure(
    dir,
    [
      ...Array.from({ length: 8 }, (_, i) => `INFO p-${i + 1}`),
      "ERROR DryRunExecutor late",
      "test/b.test.ts > late",
    ].join("\n"),
    Array.from({ length: 10 }, (_, i) => `e${i + 1}`).join("\n"),
  );
  expect(dryAfterPrefix.tail).toBe(
    ["ERROR DryRunExecutor late", "test/b.test.ts > late", "e3", "e4", "e5", "e6", "e7", "e8", "e9", "e10"].join("\n"),
  );

  const bothLong = await runDryFailure(
    dir,
    Array.from({ length: 12 }, (_, i) => `out-${i + 1}`).join("\n"),
    Array.from({ length: 12 }, (_, i) => `err-${i + 1}`).join("\n"),
  );
  expect(bothLong.outcome.result.reason).toBe("G6: Stryker dry run failed: err-1");
  expect(bothLong.tail).toBe(
    ["out-7", "out-8", "out-9", "out-10", "out-11", "out-12", "err-9", "err-10", "err-11", "err-12"].join("\n"),
  );
});

test("executeStageG6 enforces single-stream line budgets and two-stream character budgets in strykerTail", async () => {
  const dir = setupRepo();
  const stderrOnly = await runDryFailure(
    dir,
    "",
    `${"E".repeat(500)}\n${Array.from({ length: 11 }, (_, i) => `s${i + 1}`).join("\n")}`,
  );
  expect(stderrOnly.outcome.result.reason).toBe(`G6: Stryker dry run failed: ${"E".repeat(400)}`);
  expect(stderrOnly.tail).toBe(Array.from({ length: 10 }, (_, i) => `s${i + 2}`).join("\n"));

  const stdoutOnlyPlain = await runDryFailure(dir, Array.from({ length: 12 }, (_, i) => `p-${i + 1}`).join("\n"), "");
  expect(stdoutOnlyPlain.outcome.result.reason).toBe("G6: Stryker dry run failed: exit 1");
  expect(stdoutOnlyPlain.tail).toBe(Array.from({ length: 10 }, (_, i) => `p-${i + 3}`).join("\n"));

  const stdoutOnlyDryLines = await runDryFailure(
    dir,
    ["INFO boot", "ERROR DryRunExecutor boom", ...Array.from({ length: 11 }, (_, i) => `f-${i + 1}`)].join("\n"),
    "",
  );
  expect(stdoutOnlyDryLines.outcome.result.reason).toBe(
    "G6: Stryker dry run failed: exit 1; ERROR DryRunExecutor boom | f-1 | f-2 | f-3",
  );
  expect(stdoutOnlyDryLines.tail).toBe(
    ["ERROR DryRunExecutor boom", ...Array.from({ length: 9 }, (_, i) => `f-${i + 1}`)].join("\n"),
  );

  const stdoutOnlyDry = await runDryFailure(dir, `ERROR DryRunExecutor head-first ${"x".repeat(1050)}\ntrailing`, "");
  expect(stdoutOnlyDry.outcome.result.reason).toBe(
    `G6: Stryker dry run failed: exit 1; ${`ERROR DryRunExecutor head-first ${"x".repeat(1050)}`.slice(0, 400)}`,
  );
  expect(stdoutOnlyDry.tail).toBe(`ERROR DryRunExecutor head-first ${"x".repeat(1050)}`.slice(0, 1000));

  expect((await runDryFailure(dir, `S${"a".repeat(699)}`, `E${"b".repeat(699)}`)).tail).toBe(
    `${"a".repeat(600)}\n${"b".repeat(399)}`,
  );
  expect((await runDryFailure(dir, "o".repeat(100), `H${"e".repeat(999)}`)).tail).toBe(
    `${"o".repeat(100)}\n${"e".repeat(899)}`,
  );
  expect((await runDryFailure(dir, "o".repeat(900), "e".repeat(50))).tail).toBe(
    `${"o".repeat(900)}\n${"e".repeat(50)}`,
  );
});

test("executeStageG6 combines spawn ETIMEDOUT with the DryRunExecutor stdout failure summary", async () => {
  const dir = setupRepo();
  const baseHost = makeHost(dir).host as NonNullable<StageMutationContext["host"]>;
  const timedOutHost = interceptCommand(baseHost, (opts, delegate) => {
    if (!opts.args.includes("stryker") || opts.args.includes("--dryRunOnly")) return delegate();
    let resolveStatus!: (val: { code: number; signal: string | null }) => void;
    const status = new Promise<{ code: number; signal: string | null }>((resolve) => {
      resolveStatus = resolve;
    });
    const enc = new TextEncoder();
    return {
      pid: 4243,
      stdout: new ReadableStream({
        start(c) {
          c.enqueue(enc.encode("12:00:00 (1) ERROR DryRunExecutor Initial test run timed out!\n\tstill running\n"));
          c.close();
        },
      }),
      stderr: new ReadableStream({
        start(c) {
          c.enqueue(enc.encode("ignored stderr headline\n"));
          c.close();
        },
      }),
      status,
      kill(signal: string) {
        resolveStatus({ code: 143, signal });
      },
    };
  });
  const timedOut = await executeStageG6(makeCtx(dir, timedOutHost, { timeoutMs: 30 }));
  expect(timedOut.result.reason).toBe(
    "G6: Stryker run failed: spawn pnpm ETIMEDOUT (ETIMEDOUT); 12:00:00 (1) ERROR DryRunExecutor Initial test run timed out! | still running",
  );
  expect((timedOut.result.evidence as Record<string, unknown> | undefined)?.strykerTail).toBe(
    "12:00:00 (1) ERROR DryRunExecutor Initial test run timed out!\nstill running\nignored stderr headline",
  );
});

test("executeStageG6 preserves UTF-16 surrogate pairs at head-cap, two-stream join, and 64 KiB scan boundaries", async () => {
  const dir = setupRepo();
  const prefix399 = `ERROR DryRunExecutor ${"k".repeat(378)}`;
  const highMin = await runDryFailure(dir, `${prefix399}${String.fromCodePoint(0x10000)}`, "err");
  expect(highMin.outcome.result.reason).toBe(`G6: Stryker dry run failed: err; ${prefix399}`);
  const highMax = await runDryFailure(dir, `${prefix399}${String.fromCodePoint(0x10ffff)}`, "err");
  expect(highMax.outcome.result.reason).toBe(`G6: Stryker dry run failed: err; ${prefix399}`);
  const pairEnd = await runDryFailure(dir, `${prefix399.slice(0, 398)}${String.fromCodePoint(0x10000)}Z`, "err");
  expect(pairEnd.outcome.result.reason).toBe(
    `G6: Stryker dry run failed: err; ${prefix399.slice(0, 398)}${String.fromCodePoint(0x10000)}`,
  );
  const bmpEdge = await runDryFailure(dir, `${prefix399}\uD7FFZ`, "err");
  expect(bmpEdge.outcome.result.reason).toBe(`G6: Stryker dry run failed: err; ${prefix399}\uD7FF`);

  const errSurrogateSplit = await runDryFailure(
    dir,
    `S${"a".repeat(699)}`,
    `${"z".repeat(300)}${String.fromCodePoint(0x1f400)}${"b".repeat(398)}`,
  );
  expect(errSurrogateSplit.tail).toBe(`${"a".repeat(601)}\n${"b".repeat(398)}`);

  const stderrScanSplit = await runDryFailure(
    dir,
    "",
    `${"A".repeat(4463)}${String.fromCodePoint(0x1f400)}ConfigError: boom\n${"x".repeat(65_517)}`,
  );
  expect(stderrScanSplit.outcome.result.reason).toBe("G6: Stryker dry run failed: ConfigError: boom");

  const stdoutScanSplit = await runDryFailure(
    dir,
    `${"A".repeat(4463)}${String.fromCodePoint(0x1f400)}ERROR DryRunExecutor fail\n${"x".repeat(65_509)}`,
    "",
  );
  expect(stdoutScanSplit.outcome.result.reason).toBe(
    `G6: Stryker dry run failed: exit 1; ERROR DryRunExecutor fail | ${"x".repeat(372)}`,
  );
  const expectedScanTail = `ERROR DryRunExecutor fail\n${"x".repeat(974)}`;
  expect(stdoutScanSplit.tail).toBe(expectedScanTail);
  expect(stdoutScanSplit.outcome.quality?.failureTail).toBe(expectedScanTail);
});

function writeZeroMutantStrykerReport(
  cwd: string,
  selectors: string[],
  files: Record<string, unknown> = {},
): RunHookResult {
  writeFile(
    cwd,
    ".superman-ci/mutation.json",
    JSON.stringify({
      schemaVersion: "1.0",
      framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
      projectRoot: realpathSync(cwd),
      thresholds: { high: 80, low: 60, break: null },
      config: {
        inPlace: true,
        force: true,
        incremental: false,
        dryRunOnly: false,
        testRunner: "vitest",
        mutate: selectors,
        mutator: { excludedMutations: ["StringLiteral"] },
      },
      testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "adds numbers" }] } },
      files,
    }),
  );
  return { skipReport: true };
}

test("executeStageG6 passes bounded fault controls in the changed-line lane when selected lines hold 0 mutants but whole-file dry run discovers mutants", async () => {
  const dir = setupRepo();
  writeFile(
    dir,
    "src/a.ts",
    [
      "export function run(fn: () => number): number {",
      "  try {",
      "    return fn();",
      "  } catch {}",
      "  return 0;",
      "}",
      "",
    ].join("\n"),
  );
  writeFile(dir, "src/b.ts", SRC_A);
  writeCampaign(dir, "grp-b", "b.ts");
  const catchDiff = "@@ -4,3 +4,1 @@\n-  } catch {\n-    // ignore\n-  }\n+  } catch {}\n";
  const makeZeroSelectedHost = () =>
    changedLineHost(dir, { selected: 0, whole: 400 }, (parsed) => writeZeroMutantStrykerReport(dir, parsed.selectors));

  const prePrHost = makeZeroSelectedHost();
  const prePr = await executeStageG6(
    changedLineCtx(dir, prePrHost.host, {
      stage: "pre-pr",
      baseFiles: ["src/a.ts", "src/b.ts", "README.md"],
      candidateFiles: ["src/a.ts", "src/b.ts", "README.md"],
      changedFiles: ["src/a.ts"],
      mutationPolicy: { ...CHANGED_LINE_POLICY, budget: 10 },
      readUnifiedDiff: async () => catchDiff,
    }),
  );
  expect(prePr.result.status, prePr.result.reason).toBe("pass");
  expect(prePr.result.score).toBe(100);
  expect(prePr.result.metrics).toMatchObject({ mutants: 0, dryRunMutants: 0 });
  expect(prePr.quality).toMatchObject({
    lane: "normal",
    faultControlsTriggered: true,
    controls: { discoveryPassed: true, activationPassed: true, attributionPassed: true },
  });
  expect(prePr.quality?.selection).toEqual({
    rule: "changed-line (D15)",
    files: [
      {
        path: "src/a.ts",
        mode: "changed-lines",
        ranges: [{ start: 4, end: 4 }],
        selectors: ["src/a.ts:4-4"],
      },
    ],
    selectedMutants: 0,
    unselectedMutants: 400,
  });
  expect(prePrHost.calls.filter((call) => !call.args.includes("--dryRunOnly"))).toHaveLength(1);

  const ciHost = makeZeroSelectedHost();
  const ci = await executeStageG6(
    changedLineCtx(dir, ciHost.host, {
      stage: "ci",
      baseFiles: ["src/a.ts", "src/b.ts", "README.md"],
      candidateFiles: ["src/a.ts", "src/b.ts", "README.md"],
      changedFiles: ["src/a.ts"],
      mutationPolicy: { ...CHANGED_LINE_POLICY, budget: 10 },
      readUnifiedDiff: async () => catchDiff,
    }),
  );
  expect(ci.result.status, ci.result.reason).toBe("pass");
  expect(ci.result.metrics).toMatchObject({ mutants: 0, dryRunMutants: 0 });
  expect(ci.quality).toMatchObject({
    lane: "normal",
    controls: { discoveryPassed: true, activationPassed: true, attributionPassed: true },
  });
});

test("executeStageG6 fails closed in the changed-line lane when both changed-line and whole-file dry runs instrument 0 mutants", async () => {
  const dir = setupRepo();
  writeFile(dir, "src/b.ts", SRC_A);
  writeCampaign(dir, "grp-b", "b.ts");
  const zeroBoth = changedLineHost(dir, { selected: 0, whole: 0 }, (parsed) =>
    writeZeroMutantStrykerReport(dir, parsed.selectors),
  );
  const failed = await executeStageG6(
    changedLineCtx(dir, zeroBoth.host, {
      baseFiles: ["src/a.ts", "src/b.ts", "README.md"],
      candidateFiles: ["src/a.ts", "src/b.ts", "README.md"],
      changedFiles: ["src/a.ts"],
    }),
  );
  expect(failed.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "incomplete-report",
    reason: "G6: bounded fault controls failed: dry run instrumented 0 mutants",
  });
  expect(failed.quality).toMatchObject({ lane: "normal", dryRunMutants: 0 });
  expect(zeroBoth.calls.filter((call) => !call.args.includes("--dryRunOnly"))).toHaveLength(0);
});

test("executeStageG6 counts full-scope dry-run mutants for discovery and routing during changed-line ratchet tightening when the changed file holds 0 mutants", async () => {
  const dir = setupRepo();
  writeFile(dir, "src/a.ts", "export type Marker = { id: string };\n");
  writeFile(dir, "src/b.ts", SRC_A);
  writeCampaign(dir, "grp-b", "b.ts");
  const hunksHash = computeTestRatchetHash({ pullRequestSelection: "changed-hunks" });
  const { host } = makeHost(dir, {
    onDryRun: (_call, parsed) => ({
      stdout: `Instrumented ${parsed.files.length} source file(s) with ${parsed.files.includes("src/b.ts") ? 2 : 0} mutant(s)\n`,
    }),
    onRun: (_call, parsed) =>
      parsed.files.includes("src/b.ts")
        ? writeZeroMutantStrykerReport(dir, parsed.selectors, {
            "src/b.ts": {
              language: "typescript",
              source: readFileSync(join(dir, "src/b.ts"), "utf8"),
              mutants: [
                makeMutant(1, { status: "Killed", replacement: "a - b" }),
                makeMutant(2, { status: "Killed", replacement: "a * b" }),
              ],
            },
          })
        : writeZeroMutantStrykerReport(dir, parsed.selectors),
  });
  const outcome = await executeStageG6(
    changedLineCtx(dir, host, {
      branch: "ticket/superman-v0-90",
      policyInputs: [],
      baseFiles: ["src/a.ts", "src/b.ts", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "src/b.ts", "superman.ratchet.json"],
      changedFiles: ["src/a.ts", "superman.ratchet.json"],
      readUnifiedDiff: async () => "@@ -1,0 +1,1 @@\n+export type Marker = { id: string };\n",
      readGitBlob: ratchetBlobReader(
        { jscpdPct: 0, mutationScore: 80, qualityInputsHash: hunksHash },
        { jscpdPct: 0, mutationScore: 100, qualityInputsHash: hunksHash },
      ),
    }),
  );
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(outcome.result.metrics).toMatchObject({ mutants: 0, dryRunMutants: 2 });
  expect(outcome.quality).toMatchObject({
    lane: "normal",
    controls: { discoveryPassed: true, activationPassed: true, attributionPassed: true },
    selection: { selectedMutants: 0, unselectedMutants: 0 },
    ratchetTightening: { mutationScore: 100, totalMutants: 2 },
  });
});

test("executeStageG6 passes bounded fault controls for a new-file-only changed-line selection when wholeCount is 0", async () => {
  const dir = setupRepo();
  writeFile(dir, "src/b.ts", SRC_A);
  writeFile(dir, "src/c.ts", SRC_B);
  writeCampaign(dir, "grp-b", "b.ts");
  const newOnly = changedLineHost(dir, { selected: 1, whole: 1 }, () => ({
    mutantsByFile: {
      "src/c.ts": [makeMutant(1, { status: "Killed", location: INSIDE_LINE_2 })],
    },
  }));
  const outcome = await executeStageG6(
    changedLineCtx(dir, newOnly.host, {
      baseFiles: ["src/a.ts", "src/b.ts"],
      candidateFiles: ["src/a.ts", "src/b.ts", "src/c.ts"],
      changedFiles: ["src/c.ts"],
    }),
  );
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(outcome.result.metrics).toMatchObject({ mutants: 1, dryRunMutants: 1 });
  expect(outcome.quality).toMatchObject({
    lane: "normal",
    controls: { discoveryPassed: true, activationPassed: true, attributionPassed: true },
    selection: { selectedMutants: 1, unselectedMutants: 0 },
  });
});

test("executeStageG6 names the killing signal in the reason of a signal-killed Stryker run", async () => {
  const dir = setupRepo();
  const baseHost = makeHost(dir).host as NonNullable<StageMutationContext["host"]>;
  const killedHost = interceptCommand(baseHost, (opts, delegate) => {
    if (!opts.args.includes("stryker") || opts.args.includes("--dryRunOnly")) return delegate();
    return {
      pid: 4244,
      stdout: new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
      stderr: new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
      status: Promise.resolve({ code: 0, signal: "SIGKILL" }),
      kill() {},
    };
  });

  const killed = await executeStageG6(makeCtx(dir, killedHost));
  expect(killed.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expect(killed.result.reason).toBe("G6: Stryker run failed: exit signal SIGKILL");
});

function makeHangingStrykerHost(
  baseHost: NonNullable<StageMutationContext["host"]>,
  match: (args: readonly string[]) => boolean,
): NonNullable<StageMutationContext["host"]> {
  return interceptCommand(baseHost, (opts, delegate) => {
    if (!match(opts.args)) return delegate();
    let resolveStatus!: (val: { code: number; signal: string | null }) => void;
    const status = new Promise<{ code: number; signal: string | null }>((resolve) => {
      resolveStatus = resolve;
    });
    return {
      pid: 4250,
      stdout: new ReadableStream({ start: (c) => c.close() }),
      stderr: new ReadableStream({ start: (c) => c.close() }),
      status,
      kill(signal: string) {
        resolveStatus({ code: 143, signal });
      },
    };
  });
}

test("executeStageG6 names the error code in the reason of an errored Stryker run", async () => {
  const dir = setupRepo();
  const baseHost = makeHost(dir).host as NonNullable<StageMutationContext["host"]>;
  const timedOutHost = makeHangingStrykerHost(
    baseHost,
    (args) => args.includes("stryker") && !args.includes("--dryRunOnly"),
  );

  const timedOut = await executeStageG6(makeCtx(dir, timedOutHost, { timeoutMs: 30 }));
  expect(timedOut.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expect(timedOut.result.reason).toBe("G6: Stryker run failed: spawn pnpm ETIMEDOUT (ETIMEDOUT)");
});

function withShard(
  shard: { shardIndex: number; shardCount: number },
  readTreeBlobSizes?: (
    sha: string,
  ) => Promise<{ ok: true; sizes: ReadonlyMap<string, number> } | { ok: false; reason: string }>,
) {
  return readTreeBlobSizes === undefined ? { mutationShard: shard } : { mutationShard: shard, readTreeBlobSizes };
}

function makeEightCriticalCases(): StageMutationContext["mutationPolicy"]["critical"] {
  return [
    { id: "policy-selection", module: "src/a.ts", case: "test/c1.test.ts", runner: "vitest" },
    { id: "hbm-identity", module: "src/a.ts", case: "test/c2.test.ts", runner: "vitest" },
    { id: "policy-preflight", module: "src/a.ts", case: "test/c3.test.ts", runner: "vitest" },
    { id: "coverage-floor", module: "src/a.ts", case: "test/c4.test.ts", runner: "vitest" },
    { id: "duplication-mutation", module: "src/a.ts", case: "test/c5.test.ts", runner: "vitest" },
    { id: "protected-paths", module: "src/a.ts", case: "test/c6.test.ts", runner: "vitest" },
    { id: "approval-credentials", module: "src/a.ts", case: "test/c7.test.ts", runner: "vitest" },
    { id: "path-process-safety", module: "src/a.ts", case: "test/c8.test.ts", runner: "vitest" },
  ];
}

function setupMultiFileShardRepo(): { dir: string; files: string[]; sizes: Map<string, number> } {
  const dir = setupRepo();
  const sources: Record<string, string> = {
    "src/f0.ts": `${SRC_A}${"export const k0 = 1;\n".repeat(12)}`,
    "src/f1.ts": `${SRC_A}${"export const k1 = 1;\n".repeat(10)}`,
    "src/f2.ts": `${SRC_A}${"export const k2 = 1;\n".repeat(8)}`,
    "src/f3.ts": `${SRC_A}${"export const k3 = 1;\n".repeat(6)}`,
    "src/f4.ts": `${SRC_A}${"export const k4 = 1;\n".repeat(4)}`,
    "src/f5.ts": `${SRC_A}${"export const k5 = 1;\n".repeat(2)}`,
  };
  rmSync(join(dir, "src/a.ts"), { force: true });
  const sizes = new Map<string, number>();
  for (const [rel, body] of Object.entries(sources)) {
    writeFile(dir, rel, body);
    sizes.set(rel, Buffer.byteLength(body));
  }
  return { dir, files: Object.keys(sources).sort(), sizes };
}

test("executeStageG6 nightly shard runs Stryker only on ownedFiles, records notMeasured, skips --dryRunOnly, and partitions disjointly with consistent partitionDigest", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  const allOwned: string[] = [];
  const digests = new Set<string>();
  const legsAndWaves: Array<{ id: number; leg: unknown; wave: unknown }> = [];

  for (let shardIndex = 0; shardIndex < 6; shardIndex += 1) {
    const { host, calls } = makeHost(dir);
    const out = await executeStageG6({
      ...makeCtx(dir, host, {
        stage: "nightly",
        branch: "main",
        baseFiles: files,
        candidateFiles: files,
        changedFiles: [],
      }),
      ...withShard({ shardIndex, shardCount: 6 }, async () => ({ ok: true, sizes })),
    });
    expect(out.result.status, out.result.reason).toBe("pass");
    const dryRuns = calls.filter((c) => c.args.includes("stryker") && c.args.includes("--dryRunOnly"));
    const measuredRuns = calls.filter((c) => c.args.includes("stryker") && !c.args.includes("--dryRunOnly"));
    expect(dryRuns).toHaveLength(0);
    expect(measuredRuns).toHaveLength(1);

    const shard = out.quality?.shard as Record<string, unknown> | undefined;
    expect(shard).toMatchObject({
      algorithm: "lpt-blob-bytes/1",
      shardIndex,
      shardCount: 6,
      dryRunSkipped: true,
    });
    const ownedFiles = (shard?.ownedFiles as string[] | undefined) ?? [];
    const notMeasured = (shard?.notMeasured as string[] | undefined) ?? [];
    expect(ownedFiles).toEqual([...ownedFiles].sort());
    expect(notMeasured).toEqual([...notMeasured].sort());
    expect([...ownedFiles, ...notMeasured].sort()).toEqual(files);
    expect(out.result.notMeasured).toEqual(notMeasured);
    expect(parseSelectors(measuredRuns[0].args).files).toEqual(ownedFiles);
    expect(out.quality?.phases).toMatchObject({ dryRun: 0 });
    expect(shard?.counts).toMatchObject({
      Killed: ownedFiles.length,
      Survived: 0,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      excluded: 0,
      totalMutants: ownedFiles.length,
    });
    expect(out.result.rawCounts).toEqual(shard?.counts);
    expect(out.quality).toMatchObject({
      broadened: false,
      broadenedReasons: [],
      controls: { discoveryPassed: true, activationPassed: true, attributionPassed: true },
    });
    expect(out.result.evidence).toEqual({
      scope: {
        mode: "full",
        cache: "never",
        reason: "the corpus lane: deterministic nightly corpus shard (lpt-blob-bytes/1)",
        files: ownedFiles,
      },
    });
    digests.add(String(shard?.partitionDigest ?? ""));
    allOwned.push(...ownedFiles);
    legsAndWaves.push({ id: shardIndex, leg: shard?.leg, wave: shard?.wave });
  }

  expect(digests.size).toBe(1);
  expect([...digests][0]).toMatch(/^[a-f0-9]{64}$/u);
  expect(new Set(allOwned).size).toBe(files.length);
  expect([...allOwned].sort()).toEqual(files);
  expect(legsAndWaves).toEqual([
    { id: 0, leg: "darwin-arm64", wave: 0 },
    { id: 1, leg: "linux-x64", wave: 0 },
    { id: 2, leg: "linux-arm64", wave: 0 },
    { id: 3, leg: "darwin-arm64", wave: 1 },
    { id: 4, leg: "linux-x64", wave: 1 },
    { id: 5, leg: "linux-arm64", wave: 1 },
  ]);
});

test("executeStageG6 nightly shard verifies discovery directly from the measured Stryker report and fails closed on 0 discovered mutants", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  const { host, calls } = makeHost(dir, {
    onRun: (_call, parsed) => writeZeroMutantStrykerReport(dir, parsed.selectors),
  });
  const out = await executeStageG6({
    ...makeCtx(dir, host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: [],
    }),
    ...withShard({ shardIndex: 0, shardCount: 3 }, async () => ({ ok: true, sizes })),
  });
  expect(calls.filter((c) => c.args.includes("--dryRunOnly"))).toHaveLength(0);
  expect(out.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(out.result.reason).toContain("0 mutants");
  expect(out.quality?.shard).toMatchObject({
    shardIndex: 0,
    shardCount: 3,
    dryRunSkipped: true,
    counts: { Killed: 0, Survived: 0, Timeout: 0, totalMutants: 0, excluded: 0 },
  });
});

test("executeStageG6 nightly shard enforces the internal shard deadline strictly below 60 minutes and flushes receipt metadata on breach", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  const fastHost = makeHost(dir);
  const fast = await executeStageG6({
    ...makeCtx(dir, fastHost.host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: [],
    }),
    ...withShard({ shardIndex: 0, shardCount: 3 }, async () => ({ ok: true, sizes })),
  });
  expect(fast.result.status, fast.result.reason).toBe("pass");
  const fastShard = fast.quality?.shard as { deadlineMs?: number; jobCapMs?: number } | undefined;
  const fastBudget = fast.quality?.mutationBudget as { deadlineMs?: number } | undefined;
  expect(fastShard?.deadlineMs).toBeGreaterThan(0);
  expect(fastShard?.deadlineMs).toBeLessThan(60 * 60_000);
  expect(fastShard?.jobCapMs).toBe(60 * 60_000);
  expect(fastBudget?.deadlineMs).toBe(fastShard?.deadlineMs);

  let clock = Date.parse(FIXED_TIME);
  const overDeadlineHost = makeHost(dir, {
    onRun: () => {
      clock += 55 * 60_000;
      return {};
    },
  });
  const exceeded = await executeStageG6({
    ...makeCtx(dir, overDeadlineHost.host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: [],
      now: () => new Date(clock),
    }),
    ...withShard({ shardIndex: 1, shardCount: 3 }, async () => ({ ok: true, sizes })),
  });
  expect(exceeded.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(exceeded.result.reason).toContain("exceeded aggregate mutation deadline");
  expect(exceeded.quality?.shard).toMatchObject({ shardIndex: 1, shardCount: 3 });
  expect(exceeded.result.notMeasured).toBeDefined();

  let preSpawnClock = Date.parse(FIXED_TIME);
  const critCase = [{ id: "slow-crit", module: "src/f0.ts", case: "test/c1.test.ts", runner: "vitest" as const }];
  const slowCritHost = responderHost(
    [
      [
        ({ args }) => args.includes("vitest"),
        () => {
          preSpawnClock += 51 * 60_000;
          return {
            status: 0,
            stdout: JSON.stringify({
              success: true,
              numTotalTests: 1,
              numPassedTests: 1,
              numFailedTests: 0,
              numPendingTests: 0,
            }),
          };
        },
      ],
    ],
    dir,
  );
  const preSpawnExceeded = await executeStageG6({
    ...makeCtx(dir, slowCritHost.host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: [],
      mutationPolicy: { scope: ["src/**/*.ts", "!**/*.test.ts"], budget: 40, critical: critCase },
      now: () => new Date(preSpawnClock),
    }),
    ...withShard({ shardIndex: 0, shardCount: 3 }, async () => ({ ok: true, sizes })),
  });
  expect(preSpawnExceeded.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(preSpawnExceeded.result.reason).toContain("exceeded aggregate mutation deadline before spawn");
  expect(preSpawnExceeded.quality?.shard).toMatchObject({ shardIndex: 0, shardCount: 3 });
  expect(slowCritHost.calls.some((c) => c.args.includes("stryker"))).toBe(false);
});

test("executeStageG6 nightly shard replays confirmTimeouts inside the shard budget and flushes quality.shard on deadline breach", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  let clock = Date.parse(FIXED_TIME);
  const host = makeHost(dir, {
    onRun: (call, parsed): RunHookResult => {
      const mutantsByFile = Object.fromEntries(
        parsed.files.map((file) => [
          file,
          [
            makeMutant(1, {
              id: `m-${file}`,
              status: "Timeout",
              statusReason: isTimeoutReplay(call) ? "Hit limit reached (500/500)" : "Timed out",
            }),
          ],
        ]),
      );
      if (isTimeoutReplay(call)) clock += 51 * 60_000;
      return { mutantsByFile };
    },
  });
  const res = await executeStageG6({
    ...makeCtx(dir, host.host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: [],
      now: () => new Date(clock),
    }),
    ...withShard({ shardIndex: 0, shardCount: 6 }, async () => ({ ok: true, sizes })),
  });
  expect(host.calls.filter(isTimeoutReplay)).toHaveLength(1);
  expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(res.result.reason).toContain("exceeded aggregate mutation deadline");
  const shard = res.quality?.shard as { counts?: { Timeout?: number; totalMutants?: number } } | undefined;
  expect(res.quality?.shard).toMatchObject({ shardIndex: 0, shardCount: 6 });
  expect(shard?.counts?.Timeout).toBeGreaterThan(0);
  expect(shard?.counts?.totalMutants).toBe(shard?.counts?.Timeout);
  expect(res.result.notMeasured).toBeDefined();
});

test("executeStageG6 nightly shard runs all 8 fresh critical acceptance cases natively and fails closed on any critical-case failure", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  const eightCases = makeEightCriticalCases();
  const { host, calls } = makeHost(dir);
  const passed = await executeStageG6({
    ...makeCtx(dir, host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: [],
      mutationPolicy: { scope: ["src/**/*.ts", "!**/*.test.ts"], budget: 40, critical: eightCases },
    }),
    ...withShard({ shardIndex: 2, shardCount: 6 }, async () => ({ ok: true, sizes })),
  });
  expect(passed.result.status, passed.result.reason).toBe("pass");
  const vitestCalls = calls.filter((c) => c.args.includes("vitest"));
  expect(vitestCalls).toHaveLength(8);
  for (const spec of eightCases) {
    expect(vitestCalls.some((c) => c.args.includes(spec.case))).toBe(true);
  }
  const shardCrit = (passed.quality?.shard as { criticalCases?: Array<{ id: string; status: string }> } | undefined)
    ?.criticalCases;
  expect(shardCrit).toHaveLength(8);
  expect(shardCrit?.map((c) => c.id)).toEqual(eightCases.map((c) => c.id));

  const failingFifth = responderHost(
    [
      [
        ({ args }) => args.includes("vitest") && args.includes("test/c5.test.ts"),
        { status: 1, stdout: "", stderr: "critical case 5 failed\n" },
      ],
      [
        ({ args }) => args.includes("vitest"),
        {
          status: 0,
          stdout: JSON.stringify({
            success: true,
            numTotalTests: 1,
            numPassedTests: 1,
            numFailedTests: 0,
            numPendingTests: 0,
          }),
        },
      ],
    ],
    dir,
  );
  const failed = await executeStageG6({
    ...makeCtx(dir, failingFifth.host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: [],
      mutationPolicy: { scope: ["src/**/*.ts", "!**/*.test.ts"], budget: 40, critical: eightCases },
      now: makeClock(1000),
    }),
    ...withShard({ shardIndex: 2, shardCount: 6 }, async () => ({ ok: true, sizes })),
  });
  expect(failed.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expect(failed.quality?.phases).toMatchObject({ controls: 1000, startup: 1000, dryRun: 0 });
  expect(failed.result.reason).toContain("duplication-mutation");
  expect(failingFifth.calls.some((c) => c.args.includes("stryker"))).toBe(false);
  const failedShard = failed.quality?.shard as
    | {
        shardIndex?: number;
        shardCount?: number;
        partitionDigest?: string;
        ownedFiles?: string[];
        counts?: Record<string, number>;
      }
    | undefined;
  expect(failedShard).toMatchObject({ shardIndex: 2, shardCount: 6, counts: { Killed: 0, totalMutants: 0 } });
  expect(failedShard?.partitionDigest).toMatch(/^[a-f0-9]{64}$/u);
  expect(failedShard?.ownedFiles?.length).toBeGreaterThan(0);
  expect(failed.result.notMeasured).toEqual([...files].filter((file) => !failedShard?.ownedFiles?.includes(file)));
});

test("evaluateFullStageQuality partial shard skips whole-repo superman.ratchet.json floor comparison and marks satisfiesFullBar false", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  const hash = computeTestRatchetHash();
  const ratchetJson = JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: hash });
  const lowScoreHost = makeHost(dir, {
    onRun: (_call, parsed) => ({
      mutantsByFile: Object.fromEntries(
        parsed.files.map((file, idx) => [
          file,
          [
            makeMutant(idx * 2 + 1, { status: "Killed", replacement: "a - b" }),
            makeMutant(idx * 2 + 2, { status: "Survived", replacement: "a * b" }),
          ],
        ]),
      ),
    }),
  });
  const shardRes = await executeStageG6({
    ...makeCtx(dir, lowScoreHost.host, {
      stage: "nightly",
      branch: "main",
      policyInputs: [],
      baseFiles: [...files, "superman.ratchet.json"],
      candidateFiles: [...files, "superman.ratchet.json"],
      changedFiles: [],
      readGitBlob: async (_sha, path) => (path === "superman.ratchet.json" ? ratchetJson : undefined),
    }),
    ...withShard({ shardIndex: 0, shardCount: 3 }, async () => ({ ok: true, sizes })),
  });
  expect(shardRes.result.status, shardRes.result.reason).toBe("pass");
  expect(shardRes.result.score).toBe(50);
  expect(shardRes.quality?.shard).toMatchObject({
    shardIndex: 0,
    shardCount: 3,
    mutationScore: 50,
    counts: { Killed: 2, Survived: 2, totalMutants: 4 },
  });

  writeFile(
    dir,
    ".superman/ci/tool-assets.json",
    JSON.stringify({
      deno: {
        version: "2.9.9",
        status: "accepted",
        approval: "gate1#1",
        "linux-x64": {
          url: "https://github.com/denoland/deno/releases/download/v2.9.9/deno.zip",
          sha256: "a".repeat(64),
        },
      },
    }),
  );
  writeFile(
    dir,
    ".superman/ci/bootstrap.json",
    JSON.stringify({
      version: 1,
      tools: { stryker: "10.1.1", typescript: "5.9.3" },
      policyInputs: ["stryker.config.json"],
      stages: {
        "pre-commit": { feedback: "partial", scope: "staged", gates: ["G6"] },
        "pre-pr": { feedback: "partial", scope: "staged", gates: ["G6"] },
        ci: { feedback: "partial", scope: "staged", gates: ["G6"] },
        nightly: { feedback: "partial", scope: "staged", gates: ["G6"] },
      },
      quality: { mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: [] } },
    }),
  );
  const lsTreeLong = [...sizes.entries()]
    .map(([file, bytes]) => `100644 blob ${MERGE_SHA} ${String(bytes).padStart(7, " ")}\t${file}`)
    .concat("")
    .join("\0");
  const stageHost = responderHost(
    [
      [
        ({ program, args }) => program === "git" && args[0] === "ls-tree" && args.includes("-l"),
        { stdout: lsTreeLong },
      ],
      [
        ({ program, args }) => program === "git" && args[0] === "ls-tree" && args.includes("--name-only"),
        { stdout: [...files, "stryker.config.json"].join("\0") + "\0" },
      ],
      [({ program, args }) => program === "git" && args[0] === "diff", { stdout: "" }],
      [({ program, args }) => program === "git" && args[0] === "status", { stdout: "" }],
      [({ program, args }) => program === "git" && args[0] === "show", { status: 128, stderr: "missing" }],
      [
        ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
        (call) => {
          const parsed = parseSelectors(call.args);
          writeStrykerReport(dir, { selectors: parsed.selectors, files: parsed.files });
          return { status: 0, stdout: "", stderr: "" };
        },
      ],
    ],
    dir,
  );
  const fullStage = await evaluateFullStageQuality({
    root: dir,
    stage: "nightly",
    baseSha: BASE_SHA,
    evaluatedSha: MERGE_SHA,
    branch: "main",
    leg: "linux-x64",
    ...withShard({ shardIndex: 0, shardCount: 3 }),
    host: stageHost.host,
    env: {},
    now: () => new Date(FIXED_TIME),
  });
  expect(fullStage.code, fullStage.stderr).toBe(0);
  expect(fullStage.verdict).toBe("pass");
  expect(fullStage.satisfiesFullBar).toBe(false);
  expect(fullStage.quality?.shard).toMatchObject({ shardIndex: 0, shardCount: 3, dryRunSkipped: true });
});

test("executeStageG6 nightly shard spreads temporal dispositions, handles sparse K > |S|, and fails closed on critical survivor, blob lookup failure, or invalid shard args", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  const f4Id = mutantIdentity(
    {
      mutatorName: "ArithmeticOperator",
      replacement: "a - b",
      location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
    },
    sourceShape(readFileSync(join(dir, "src/f4.ts"), "utf8")),
  ).identity;
  const f5Id = mutantIdentity(
    {
      mutatorName: "ArithmeticOperator",
      replacement: "a - b",
      location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
    },
    sourceShape(readFileSync(join(dir, "src/f5.ts"), "utf8")),
  ).identity;
  writeFile(
    dir,
    ".superman/ci/mutation-dispositions.json",
    JSON.stringify({
      version: 1,
      dispositions: [
        {
          identity: "non-temporal-f0-equiv",
          file: "src/f0.ts",
          kind: "equivalent",
          status: "Survived",
          behaviour: "unchanged",
          domain: "d",
          argument: "a",
          evidence: "e",
          approved: "2026-12-19",
          assumptions: [{ path: "src/f0.ts", sha256: sha256(readFileSync(join(dir, "src/f0.ts"), "utf8")) }],
        },
        {
          identity: f4Id,
          file: "src/f4.ts",
          kind: "temporal",
          status: "Timeout",
          behaviour: "loop",
          domain: "d",
          argument: "a",
          evidence: "e",
          approved: "2026-12-20",
          assumptions: [],
        },
        {
          identity: f5Id,
          file: "src/f5.ts",
          kind: "temporal",
          status: "Timeout",
          behaviour: "loop",
          domain: "d",
          argument: "a",
          evidence: "e",
          approved: "2026-12-20",
          assumptions: [],
        },
      ],
    }),
  );

  const shard0 = await executeStageG6({
    ...makeCtx(dir, makeHost(dir).host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: [],
    }),
    ...withShard({ shardIndex: 0, shardCount: 2 }, async () => ({ ok: true, sizes })),
  });
  const shard1 = await executeStageG6({
    ...makeCtx(dir, makeHost(dir).host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: [],
    }),
    ...withShard({ shardIndex: 1, shardCount: 2 }, async () => ({ ok: true, sizes })),
  });
  expect(shard0.result.status, shard0.result.reason).toBe("pass");
  expect(shard1.result.status, shard1.result.reason).toBe("pass");
  expect((shard0.quality?.shard as { ownedFiles?: string[] } | undefined)?.ownedFiles).toEqual([
    "src/f1.ts",
    "src/f2.ts",
    "src/f4.ts",
  ]);
  expect((shard1.quality?.shard as { ownedFiles?: string[] } | undefined)?.ownedFiles).toEqual([
    "src/f0.ts",
    "src/f3.ts",
    "src/f5.ts",
  ]);

  const sparseHost = makeHost(dir);
  const sparseEmpty = await executeStageG6({
    ...makeCtx(dir, sparseHost.host, {
      stage: "nightly",
      branch: "main",
      baseFiles: ["src/f0.ts"],
      candidateFiles: ["src/f0.ts"],
      changedFiles: [],
    }),
    ...withShard({ shardIndex: 1, shardCount: 2 }, async () => ({ ok: true, sizes })),
  });
  expect(sparseEmpty.result.status, sparseEmpty.result.reason).toBe("pass");
  expect(sparseHost.calls.some((c) => c.args.includes("stryker"))).toBe(false);
  expect(sparseEmpty.result.notMeasured).toEqual(["src/f0.ts"]);
  expect(sparseEmpty.quality).toMatchObject({
    controls: { discoveryPassed: true, activationPassed: true, attributionPassed: true },
  });
  expect(sparseEmpty.quality?.shard).toMatchObject({
    shardIndex: 1,
    shardCount: 2,
    ownedFiles: [],
    notMeasured: ["src/f0.ts"],
    counts: { Killed: 0, Survived: 0, totalMutants: 0, excluded: 0 },
  });

  writeCampaign(dir, "grp-f0", "f0.ts");
  const critSurvHost = makeHost(dir, {
    onRun: (_call, parsed) => ({
      mutantsByFile: Object.fromEntries(
        parsed.files.map((file, idx) => [
          file,
          [makeMutant(idx + 1, { status: file === "src/f0.ts" ? "Survived" : "Killed" })],
        ]),
      ),
    }),
  });
  const critSurv = await executeStageG6({
    ...makeCtx(dir, critSurvHost.host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: [],
    }),
    ...withShard({ shardIndex: 1, shardCount: 2 }, async () => ({ ok: true, sizes })),
  });
  expect(critSurv.result).toMatchObject({ gate: "G6", status: "fail", kind: "critical-survivor" });
  expect(critSurv.result.survivors).toHaveLength(1);
  expect(critSurv.result.survivors?.[0]).toMatchObject({
    file: "src/f0.ts",
    mutatorName: "ArithmeticOperator",
    status: "Survived",
    line: 2,
  });
  expect(critSurv.quality?.shard).toMatchObject({ shardIndex: 1, shardCount: 2 });

  const blobFail = await executeStageG6({
    ...makeCtx(dir, makeHost(dir).host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: [],
    }),
    ...withShard({ shardIndex: 0, shardCount: 2 }, async () => ({ ok: false, reason: "G6: blob lookup failed" })),
  });
  expect(blobFail.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "incomplete-report",
    reason: "G6: blob lookup failed",
  });

  const nonNightly = await executeStageG6({
    ...makeCtx(dir, makeHost(dir).host, { stage: "ci" }),
    ...withShard({ shardIndex: 0, shardCount: 2 }),
  });
  expect(nonNightly.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });

  const badBounds = await executeStageG6({
    ...makeCtx(dir, makeHost(dir).host, { stage: "nightly", branch: "main" }),
    ...withShard({ shardIndex: 2, shardCount: 2 }),
  });
  expect(badBounds.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });

  const withBroad = await executeStageG6({
    ...makeCtx(dir, makeHost(dir).host, { stage: "nightly", branch: "main", broadAudit: true }),
    ...withShard({ shardIndex: 0, shardCount: 2 }),
  });
  expect(withBroad.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });

  const withRelease = await executeStageG6({
    ...makeCtx(dir, makeHost(dir).host, { stage: "nightly", branch: "main", releaseRevision: MERGE_SHA }),
    ...withShard({ shardIndex: 0, shardCount: 2 }),
  });
  expect(withRelease.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });

  const missingSize = await executeStageG6({
    ...makeCtx(dir, makeHost(dir).host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: [],
    }),
    ...withShard({ shardIndex: 0, shardCount: 2 }, async () => ({ ok: true, sizes: new Map() })),
  });
  expect(missingSize.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });

  const excludedAndKilledHost = makeHost(dir, {
    onRun: (_call, parsed) => ({
      mutantsByFile: Object.fromEntries(
        parsed.files.map((file, idx) => [
          file,
          [
            makeMutant(idx * 2 + 1, { status: "Killed" }),
            {
              id: `ex-${idx}`,
              mutatorName: "StringLiteral",
              replacement: '""',
              location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
              status: "Ignored",
              statusReason: 'Ignored because of excluded mutation "StringLiteral"',
            },
          ],
        ]),
      ),
    }),
  });
  const withExcluded = await executeStageG6({
    ...makeCtx(dir, excludedAndKilledHost.host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: [],
    }),
    ...withShard({ shardIndex: 0, shardCount: 2 }, async () => ({ ok: true, sizes })),
  });
  expect(withExcluded.result.status, withExcluded.result.reason).toBe("pass");
  expect(withExcluded.quality?.shard).toMatchObject({
    counts: { Killed: 3, excluded: 3, totalMutants: 3 },
  });

  const timeoutFailHost = makeHost(dir, {
    onRun: (_call, parsed) => ({
      mutantsByFile: Object.fromEntries(
        parsed.files.map((file, idx) => [file, [makeMutant(idx + 1, { status: idx === 0 ? "Timeout" : "Killed" })]]),
      ),
    }),
  });
  const unconfirmedTimeout = await executeStageG6({
    ...makeCtx(dir, timeoutFailHost.host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: [],
    }),
    ...withShard({ shardIndex: 0, shardCount: 2 }, async () => ({ ok: true, sizes })),
  });
  expect(unconfirmedTimeout.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(unconfirmedTimeout.result.reason).toContain("unexplained mutant timeout");
  expect(unconfirmedTimeout.quality?.shard).toMatchObject({
    shardIndex: 0,
    shardCount: 2,
    counts: { Timeout: 1, Killed: 2, totalMutants: 3 },
  });

  writeCampaign(dir, "grp-missing", "missing.ts");
  const missingCampaignRes = await executeStageG6({
    ...makeCtx(dir, makeHost(dir).host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: ["src/f0.ts"],
    }),
    ...withShard({ shardIndex: 0, shardCount: 2 }, async () => ({ ok: true, sizes })),
  });
  expect(missingCampaignRes.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(missingCampaignRes.result.reason).toContain("missing campaign file");
  expect(missingCampaignRes.quality?.shard).toMatchObject({ shardIndex: 0, shardCount: 2 });

  const emptyScope = await executeStageG6({
    ...makeCtx(dir, makeHost(dir).host, {
      stage: "nightly",
      branch: "main",
      baseFiles: ["README.md"],
      candidateFiles: ["README.md"],
      changedFiles: [],
    }),
    ...withShard({ shardIndex: 0, shardCount: 2 }),
  });
  expect(emptyScope.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
});

test("executeStageG6 nightly shard records critical and activation control phases and tolerates triggered fault controls with no missing campaign files", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  const { host, calls } = makeHost(dir);
  const out = await executeStageG6({
    ...makeCtx(dir, host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: ["src/f0.ts"],
      now: makeClock(1000),
    }),
    ...withShard({ shardIndex: 0, shardCount: 3 }, async () => ({ ok: true, sizes })),
  });
  expect(out.result.status, out.result.reason).toBe("pass");
  expect(out.quality?.phases).toMatchObject({ controls: 2000, startup: 1000, dryRun: 0 });
  expect(out.quality).toMatchObject({ faultControlsTriggered: true });
  expect(calls.some((c) => c.args.includes("--dryRunOnly"))).toBe(false);
});

test("executeStageG6 nightly shard bounded fault controls report sorted missing campaign files and fail on missing candidate or disk spans", async () => {
  const sortedRepo = setupMultiFileShardRepo();
  writeFile(
    sortedRepo.dir,
    ".superman/ci/critical-campaign.json",
    JSON.stringify({
      version: 1,
      root: "src",
      groups: [
        {
          id: "grp-z",
          case: "test/a.test.ts",
          name: "add",
          platform: "all",
          spans: [{ module: "missing-z.ts", anchor: "x" }],
        },
        {
          id: "grp-a",
          case: "test/a.test.ts",
          name: "add",
          platform: "all",
          spans: [{ module: "missing-a.ts", anchor: "x" }],
        },
      ],
    }),
  );
  const sorted = await executeStageG6({
    ...makeCtx(sortedRepo.dir, makeHost(sortedRepo.dir).host, {
      stage: "nightly",
      branch: "main",
      baseFiles: sortedRepo.files,
      candidateFiles: sortedRepo.files,
      changedFiles: ["src/f0.ts"],
    }),
    ...withShard({ shardIndex: 0, shardCount: 3 }, async () => ({ ok: true, sizes: sortedRepo.sizes })),
  });
  expect(sorted.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "incomplete-report",
    reason: "G6: bounded fault controls failed: missing campaign file(s): src/missing-a.ts, src/missing-z.ts",
  });
  expect(sorted.quality?.shard).toMatchObject({ shardIndex: 0, shardCount: 3 });

  const missingDisk = setupMultiFileShardRepo();
  rmSync(join(missingDisk.dir, "src/f0.ts"));
  writeCampaign(missingDisk.dir, "grp-f0", "f0.ts");
  const missingDiskRes = await executeStageG6({
    ...makeCtx(missingDisk.dir, makeHost(missingDisk.dir).host, {
      stage: "nightly",
      branch: "main",
      baseFiles: missingDisk.files,
      candidateFiles: missingDisk.files,
      changedFiles: ["src/f0.ts"],
    }),
    ...withShard({ shardIndex: 0, shardCount: 3 }, async () => ({ ok: true, sizes: missingDisk.sizes })),
  });
  expect(missingDiskRes.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "incomplete-report",
    reason: "G6: bounded fault controls failed: missing campaign file(s): src/f0.ts",
  });

  const notCandidate = setupMultiFileShardRepo();
  writeCampaign(notCandidate.dir, "grp-f0", "f0.ts");
  const notCandidateRes = await executeStageG6({
    ...makeCtx(notCandidate.dir, makeHost(notCandidate.dir).host, {
      stage: "nightly",
      branch: "main",
      baseFiles: notCandidate.files,
      candidateFiles: notCandidate.files.filter((file) => file !== "src/f0.ts"),
      changedFiles: ["src/f0.ts"],
    }),
    ...withShard({ shardIndex: 0, shardCount: 3 }, async () => ({ ok: true, sizes: notCandidate.sizes })),
  });
  expect(notCandidateRes.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "incomplete-report",
    reason: "G6: bounded fault controls failed: missing campaign file(s): src/f0.ts",
  });

  const notTriggered = setupMultiFileShardRepo();
  writeCampaign(notTriggered.dir, "grp-missing", "missing.ts");
  const notTriggeredRes = await executeStageG6({
    ...makeCtx(notTriggered.dir, makeHost(notTriggered.dir).host, {
      stage: "nightly",
      branch: "main",
      baseFiles: notTriggered.files,
      candidateFiles: notTriggered.files,
      changedFiles: [],
    }),
    ...withShard({ shardIndex: 0, shardCount: 3 }, async () => ({ ok: true, sizes: notTriggered.sizes })),
  });
  expect(notTriggeredRes.result.status, notTriggeredRes.result.reason).toBe("pass");
  expect(notTriggeredRes.quality).toMatchObject({
    controls: { discoveryPassed: true, activationPassed: false, attributionPassed: false },
  });
});

test("executeStageG6 nightly shard critical failure without readable Stryker policy omits shard metadata", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  const eightCases = makeEightCriticalCases();
  rmSync(join(dir, "stryker.config.json"));
  const { host } = responderHost(
    [[({ args }) => args.includes("vitest"), { status: 1, stdout: "", stderr: "critical case failed\n" }]],
    dir,
  );
  const out = await executeStageG6({
    ...makeCtx(dir, host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: [],
      mutationPolicy: { scope: ["src/**/*.ts", "!**/*.test.ts"], budget: 40, critical: eightCases },
    }),
    ...withShard({ shardIndex: 0, shardCount: 3 }, async () => ({ ok: true, sizes })),
  });
  expect(out.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expect(out.result.reason).toContain("policy-selection");
  expect(out.quality).toBeUndefined();
});

test("executeStageG6 nightly shard fails closed when the measured Stryker run fails", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  const { host } = makeHost(dir, { onRun: () => ({ status: 1, stderr: "shard crashed\n" }) });
  const out = await executeStageG6({
    ...makeCtx(dir, host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: [],
    }),
    ...withShard({ shardIndex: 0, shardCount: 3 }, async () => ({ ok: true, sizes })),
  });
  expect(out.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "failed-command",
    reason: "G6: Stryker run failed: shard crashed",
  });
  expect(out.quality?.shard).toMatchObject({ shardIndex: 0, shardCount: 3 });
  expect(out.quality?.shard).not.toHaveProperty("counts");
});

test("executeStageG6 nightly shard caps the critical survivor summary at 20", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  writeCampaign(dir, "grp-f0", "f0.ts");
  const { host } = makeHost(dir, {
    onRun: (_call, parsed) => ({
      mutantsByFile: Object.fromEntries(
        parsed.files.map((file, fileIdx) => [
          file,
          file === "src/f0.ts"
            ? Array.from({ length: 21 }, (_, idx) =>
                makeMutant(idx + 1, {
                  id: `crit-${idx}`,
                  status: "Survived",
                  replacement: `a - b${idx}`,
                }),
              )
            : [makeMutant(100 + fileIdx, { status: "Killed" })],
        ]),
      ),
    }),
  });
  const out = await executeStageG6({
    ...makeCtx(dir, host, {
      stage: "nightly",
      branch: "main",
      baseFiles: files,
      candidateFiles: files,
      changedFiles: [],
    }),
    ...withShard({ shardIndex: 0, shardCount: 1 }, async () => ({ ok: true, sizes })),
  });
  expect(out.result.status, out.result.reason).toBe("fail");
  expect(out.result.kind, out.result.reason).toBe("critical-survivor");
  expect(out.result.reason).toContain("21 unresolved critical");
  expect(out.result.survivors).toHaveLength(20);
  expect(out.result.survivors?.[0]).toMatchObject({
    id: "crit-0",
    file: "src/f0.ts",
    status: "Survived",
    line: 2,
  });
});

const RUNTIME_SHARD_LEG = `${process.platform}-${process.arch}`;

function runtimeShardLegOrder(): readonly string[] {
  if (
    RUNTIME_SHARD_LEG === "darwin-arm64" ||
    RUNTIME_SHARD_LEG === "linux-x64" ||
    RUNTIME_SHARD_LEG === "linux-arm64"
  ) {
    return [RUNTIME_SHARD_LEG];
  }
  return ["linux-x64"];
}

function wrongCanonicalLeg(): "darwin-arm64" | "linux-x64" | "linux-arm64" {
  return RUNTIME_SHARD_LEG === "linux-x64" ? "darwin-arm64" : "linux-x64";
}

function proposedSlowRatchet(critical: StageMutationContext["mutationPolicy"]["critical"] = []) {
  const hash = computeTestRatchetHash({ critical });
  return {
    hash,
    base: { jscpdPct: 0, mutationScore: 50, qualityInputsHash: "1".repeat(64) },
    candidate: { jscpdPct: 0, mutationScore: 99, qualityInputsHash: hash, decision: "gate1#1" },
  };
}

function tighteningSlowRatchet() {
  const hash = computeTestRatchetHash();
  return {
    hash,
    base: { jscpdPct: 0, mutationScore: 50, qualityInputsHash: hash },
    candidate: { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hash },
  };
}

test("executeStageG6 sharded g6-slow whole-scope refresh runs only ownedFiles, skips dryRun, records full quality.shard, runs 8 critical cases, and ignores SUPERMAN_LEG", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  const eightCases = makeEightCriticalCases();
  const ratchet = proposedSlowRatchet(eightCases);
  const { host, calls } = makeHost(dir);
  const shardSpec = { shardIndex: 0, shardCount: 3 };
  const shardWeights = [2, 1, 1];
  const outcome = await executeStageG6({
    ...makeCtx(dir, host, {
      stage: "ci",
      mutationLane: "slow",
      branch: "spec/demo-102",
      policyInputs: [],
      baseFiles: [...files, "superman.ratchet.json"],
      candidateFiles: [...files, "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      mutationPolicy: { scope: ["src/**/*.ts", "!**/*.test.ts"], budget: 1, critical: eightCases },
      readGitBlob: ratchetBlobReader(ratchet.base, ratchet.candidate),
      readTreeBlobSizes: async () => ({ ok: true, sizes }),
      env: { SUPERMAN_LEG: "linux-x64" },
    }),
    mutationShard: shardSpec,
    shardLegOrder: runtimeShardLegOrder(),
    shardWeights,
  } as unknown as StageMutationContext);
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  const dryRuns = calls.filter((call) => call.args.includes("stryker") && call.args.includes("--dryRunOnly"));
  const measuredRuns = calls.filter((call) => call.args.includes("stryker") && !call.args.includes("--dryRunOnly"));
  expect(dryRuns).toHaveLength(0);
  expect(measuredRuns).toHaveLength(1);
  const shard = outcome.quality?.shard as Record<string, unknown> | undefined;
  const ownedFiles = (shard?.ownedFiles as string[] | undefined) ?? [];
  const notMeasured = (shard?.notMeasured as string[] | undefined) ?? [];
  expect(ownedFiles).toEqual([...ownedFiles].sort());
  expect(notMeasured).toEqual([...notMeasured].sort());
  expect([...ownedFiles, ...notMeasured].sort()).toEqual(files);
  expect(parseSelectors(measuredRuns[0].args).files).toEqual(ownedFiles);
  expect(outcome.result.notMeasured).toEqual(notMeasured);
  expect(outcome.quality).toMatchObject({
    lane: "slow",
    controls: { discoveryPassed: true, activationPassed: true, attributionPassed: true },
  });
  expect(shard).toMatchObject({
    algorithm: "lpt-blob-bytes/1",
    shardIndex: 0,
    shardCount: 3,
    leg: RUNTIME_SHARD_LEG,
    shardWeights,
    qualityInputsHash: ratchet.hash,
    deadlineMs: 7_200_000,
    jobCapMs: 8_100_000,
    dryRunSkipped: true,
    notMeasured,
  });
  expect(String(shard?.partitionDigest)).toMatch(/^[a-f0-9]{64}$/u);
  expect(shard?.counts).toEqual({
    Killed: ownedFiles.length,
    Survived: 0,
    NoCoverage: 0,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 0,
    totalMutants: ownedFiles.length,
  });
  expect(outcome.result.rawCounts).toEqual(shard?.counts);
  expect(shard?.criticalCaseIds).toEqual(eightCases.map((entry) => entry.id));
  const vitestCalls = calls.filter((call) => call.args.includes("vitest"));
  expect(vitestCalls).toHaveLength(8);
  for (const spec of eightCases) {
    expect(vitestCalls.some((call) => call.args.includes(spec.case))).toBe(true);
  }
  expect(outcome.result.status).not.toBe("n/a");
});

test("executeStageG6 sharded g6-slow derives discovery and healthy controls from the measured report so NoCoverage and confirmed Timeout shards pass controls", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  const ratchet = proposedSlowRatchet();
  const noCoverageHost = makeHost(dir, {
    onRun: (_call, parsed) => ({
      mutantsByFile: Object.fromEntries(
        parsed.files.map((file, index) => [file, [makeMutant(index + 1, { status: "NoCoverage" })]]),
      ),
    }),
  });
  const noCoverage = await executeStageG6({
    ...makeCtx(dir, noCoverageHost.host, {
      stage: "ci",
      mutationLane: "slow",
      branch: "spec/demo-102",
      policyInputs: [],
      baseFiles: [...files, "superman.ratchet.json"],
      candidateFiles: [...files, "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      readGitBlob: ratchetBlobReader(ratchet.base, ratchet.candidate),
      readTreeBlobSizes: async () => ({ ok: true, sizes }),
    }),
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: runtimeShardLegOrder(),
  } as unknown as StageMutationContext);
  expect(noCoverage.result.status, noCoverage.result.reason).toBe("pass");
  expect(noCoverage.quality?.controls).toEqual({
    discoveryPassed: true,
    activationPassed: true,
    attributionPassed: true,
  });
  expect(
    (noCoverage.quality?.shard as { counts?: { NoCoverage?: number } } | undefined)?.counts?.NoCoverage,
  ).toBeGreaterThan(0);

  const timeoutHost = makeHost(dir, {
    onRun: (call, parsed): RunHookResult => ({
      mutantsByFile: Object.fromEntries(
        parsed.files.map((file, index) => [
          file,
          [
            makeMutant(index + 1, {
              status: "Timeout",
              statusReason: isTimeoutReplay(call) ? "Hit limit reached (500/500)" : "Timed out",
            }),
          ],
        ]),
      ),
    }),
  });
  const timeout = await executeStageG6({
    ...makeCtx(dir, timeoutHost.host, {
      stage: "ci",
      mutationLane: "slow",
      branch: "spec/demo-102",
      policyInputs: [],
      baseFiles: [...files, "superman.ratchet.json"],
      candidateFiles: [...files, "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      readGitBlob: ratchetBlobReader(ratchet.base, ratchet.candidate),
      readTreeBlobSizes: async () => ({ ok: true, sizes }),
    }),
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: runtimeShardLegOrder(),
  } as unknown as StageMutationContext);
  expect(timeout.result.status, timeout.result.reason).toBe("pass");
  expect(timeoutHost.calls.filter(isTimeoutReplay).length).toBeGreaterThan(0);
  expect(timeout.quality?.controls).toEqual({
    discoveryPassed: true,
    activationPassed: true,
    attributionPassed: true,
  });
  expect((timeout.quality?.shard as { counts?: { Timeout?: number } } | undefined)?.counts?.Timeout).toBeGreaterThan(0);
});

test("executeStageG6 sharded g6-slow enforces the 120m deadline and replays inside the shard budget, flushing quality.shard and failing closed", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  const ratchet = proposedSlowRatchet();
  let clock = Date.parse(FIXED_TIME);
  const overDeadlineHost = makeHost(dir, {
    onRun: () => {
      clock += 130 * 60_000;
      return {};
    },
  });
  const exceeded = await executeStageG6({
    ...makeCtx(dir, overDeadlineHost.host, {
      stage: "ci",
      mutationLane: "slow",
      branch: "spec/demo-102",
      policyInputs: [],
      baseFiles: [...files, "superman.ratchet.json"],
      candidateFiles: [...files, "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      readGitBlob: ratchetBlobReader(ratchet.base, ratchet.candidate),
      readTreeBlobSizes: async () => ({ ok: true, sizes }),
      now: () => new Date(clock),
    }),
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: runtimeShardLegOrder(),
  } as unknown as StageMutationContext);
  expect(exceeded.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(exceeded.result.reason).toContain("exceeded aggregate mutation deadline");
  expect(exceeded.quality?.shard).toMatchObject({
    shardIndex: 0,
    shardCount: 2,
    leg: RUNTIME_SHARD_LEG,
    shardWeights: [1, 1],
    qualityInputsHash: ratchet.hash,
    deadlineMs: 7_200_000,
    jobCapMs: 8_100_000,
    dryRunSkipped: true,
  });
  expect(exceeded.result.notMeasured).toBeDefined();

  clock = Date.parse(FIXED_TIME);
  const replayHost = makeHost(dir, {
    onRun: (call, parsed): RunHookResult => {
      if (isTimeoutReplay(call)) clock += 130 * 60_000;
      return {
        mutantsByFile: Object.fromEntries(
          parsed.files.map((file, index) => [
            file,
            [
              makeMutant(index + 1, {
                status: "Timeout",
                statusReason: isTimeoutReplay(call) ? "Hit limit reached (500/500)" : "Timed out",
              }),
            ],
          ]),
        ),
      };
    },
  });
  const replayExceeded = await executeStageG6({
    ...makeCtx(dir, replayHost.host, {
      stage: "ci",
      mutationLane: "slow",
      branch: "spec/demo-102",
      policyInputs: [],
      baseFiles: [...files, "superman.ratchet.json"],
      candidateFiles: [...files, "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      readGitBlob: ratchetBlobReader(ratchet.base, ratchet.candidate),
      readTreeBlobSizes: async () => ({ ok: true, sizes }),
      now: () => new Date(clock),
    }),
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: runtimeShardLegOrder(),
  } as unknown as StageMutationContext);
  expect(replayHost.calls.filter(isTimeoutReplay)).toHaveLength(1);
  expect(replayExceeded.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(replayExceeded.result.reason).toContain("exceeded aggregate mutation deadline");
  expect(replayExceeded.quality?.shard).toMatchObject({
    shardIndex: 0,
    shardCount: 2,
    deadlineMs: 7_200_000,
    jobCapMs: 8_100_000,
  });
  expect(
    (replayExceeded.quality?.shard as { counts?: { Timeout?: number } } | undefined)?.counts?.Timeout,
  ).toBeGreaterThan(0);
});

test("executeStageG6 sharded g6-slow tightening enforces changed-line and new-file blocking kills on owned files and records provenance", async () => {
  const dir = setupRepo();
  writeFile(
    dir,
    "src/a.ts",
    [
      "export function add(a: number, b: number): number {",
      "  const a = 1;",
      "  const b = 2;",
      "  return a + b;",
      "}",
      "",
    ].join("\n"),
  );
  writeFile(dir, "src/b.ts", SRC_B);
  writeFile(dir, "src/delete.ts", "export const d = 1;\n");
  writeFile(dir, "src/other.ts", "export const o = 1;\n");
  writeFile(dir, "src/new.ts", "export const n = 1;\n");
  const sources: Record<string, string> = {
    "src/a.ts": readFileSync(join(dir, "src/a.ts"), "utf8"),
    "src/b.ts": readFileSync(join(dir, "src/b.ts"), "utf8"),
    "src/delete.ts": readFileSync(join(dir, "src/delete.ts"), "utf8"),
    "src/other.ts": readFileSync(join(dir, "src/other.ts"), "utf8"),
    "src/new.ts": readFileSync(join(dir, "src/new.ts"), "utf8"),
  };
  const sizes = new Map(Object.entries(sources).map(([file, content]) => [file, Buffer.byteLength(content)]));
  const ratchet = tighteningSlowRatchet();
  const baseFiles = ["src/a.ts", "src/b.ts", "src/delete.ts", "src/other.ts", "superman.ratchet.json"];
  const candidateFiles = [...baseFiles, "src/new.ts"];
  const changedFiles = ["src/a.ts", "src/b.ts", "src/delete.ts", "src/new.ts", "superman.ratchet.json"];
  const readUnifiedDiff = async (file: string) => {
    if (file === "src/a.ts") return "@@ -1,0 +2,1 @@\n+  const a = 1;\n";
    if (file === "src/b.ts" || file === "src/delete.ts") return "@@ -1,1 +0,0 @@\n-export const d = 1;\n";
    return undefined;
  };
  const baseOverrides: Partial<StageMutationContext> = {
    stage: "ci",
    mutationLane: "slow",
    branch: "ticket/demo-102",
    policyInputs: [],
    baseFiles,
    candidateFiles,
    changedFiles,
    readGitBlob: ratchetBlobReader(ratchet.base, ratchet.candidate),
    readTreeBlobSizes: async () => ({ ok: true, sizes }),
    readUnifiedDiff,
  };
  const passHost = makeHost(dir, {
    onRun: (_call, parsed) => ({
      mutantsByFile: Object.fromEntries(
        parsed.files.map((file, index) => [
          file,
          [
            makeMutant(index + 1, {
              status: "Killed",
              location: { start: { line: 1, column: 1 }, end: { line: 1, column: 10 } },
            }),
          ],
        ]),
      ),
    }),
  });
  const passed = await executeStageG6({
    ...makeCtx(dir, passHost.host, baseOverrides),
    mutationShard: { shardIndex: 0, shardCount: 1 },
    shardLegOrder: runtimeShardLegOrder(),
  } as unknown as StageMutationContext);
  expect(passed.result.status, passed.result.reason).toBe("pass");
  expect(passed.quality?.shard).toMatchObject({
    shardIndex: 0,
    shardCount: 1,
    changedLineChecked: true,
    changedOwnedFiles: ["src/a.ts"],
    newOwnedFiles: ["src/new.ts"],
    changedLineBlockingSurvivors: 0,
  });

  const nonBlockingHost = makeHost(dir, {
    onRun: (_call, parsed): RunHookResult => ({
      mutantsByFile: Object.fromEntries(
        parsed.files.map((file, index) => [
          file,
          [
            makeMutant(index + 1, {
              status: file === "src/a.ts" || file === "src/b.ts" || file === "src/delete.ts" ? "Survived" : "Killed",
              location:
                file === "src/a.ts"
                  ? { start: { line: 4, column: 3 }, end: { line: 4, column: 10 } }
                  : { start: { line: 1, column: 1 }, end: { line: 1, column: 10 } },
            }),
          ],
        ]),
      ),
    }),
  });
  const nonBlocking = await executeStageG6({
    ...makeCtx(dir, nonBlockingHost.host, baseOverrides),
    mutationShard: { shardIndex: 0, shardCount: 1 },
    shardLegOrder: runtimeShardLegOrder(),
  } as unknown as StageMutationContext);
  expect(nonBlocking.result.status, nonBlocking.result.reason).toBe("pass");
  expect(nonBlocking.quality?.shard).toMatchObject({
    changedLineChecked: true,
    changedOwnedFiles: ["src/a.ts"],
    newOwnedFiles: ["src/new.ts"],
    changedLineBlockingSurvivors: 0,
  });

  const changedLineBlockHost = makeHost(dir, {
    onRun: (_call, parsed): RunHookResult => ({
      mutantsByFile: Object.fromEntries(
        parsed.files.map((file, index) => [
          file,
          [
            makeMutant(index + 1, {
              status: file === "src/a.ts" ? "Survived" : "Killed",
              location:
                file === "src/a.ts"
                  ? { start: { line: 2, column: 3 }, end: { line: 2, column: 8 } }
                  : { start: { line: 1, column: 1 }, end: { line: 1, column: 10 } },
            }),
          ],
        ]),
      ),
    }),
  });
  const changedLineBlocked = await executeStageG6({
    ...makeCtx(dir, changedLineBlockHost.host, baseOverrides),
    mutationShard: { shardIndex: 0, shardCount: 1 },
    shardLegOrder: runtimeShardLegOrder(),
  } as unknown as StageMutationContext);
  expect(changedLineBlocked.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
  expect(changedLineBlocked.result.reason).toContain("changed-line/new-file");
  expect(changedLineBlocked.quality?.shard).toMatchObject({
    changedLineChecked: true,
    changedOwnedFiles: ["src/a.ts"],
    newOwnedFiles: ["src/new.ts"],
    changedLineBlockingSurvivors: 1,
  });

  const newFileBlockHost = makeHost(dir, {
    onRun: (_call, parsed): RunHookResult => ({
      mutantsByFile: Object.fromEntries(
        parsed.files.map((file, index) => [
          file,
          [
            makeMutant(index + 1, {
              status: file === "src/new.ts" ? "Survived" : "Killed",
              location:
                file === "src/new.ts"
                  ? { start: { line: 1, column: 1 }, end: { line: 1, column: 10 } }
                  : { start: { line: 1, column: 1 }, end: { line: 1, column: 10 } },
            }),
          ],
        ]),
      ),
    }),
  });
  const newFileBlocked = await executeStageG6({
    ...makeCtx(dir, newFileBlockHost.host, baseOverrides),
    mutationShard: { shardIndex: 0, shardCount: 1 },
    shardLegOrder: runtimeShardLegOrder(),
  } as unknown as StageMutationContext);
  expect(newFileBlocked.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
  expect(newFileBlocked.quality?.shard).toMatchObject({
    changedLineChecked: true,
    newOwnedFiles: ["src/new.ts"],
    changedLineBlockingSurvivors: 1,
  });
});

test("executeStageG6 sharded g6-slow verifies the assigned canonical leg strictly against runtime and never env.SUPERMAN_LEG", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  const ratchet = proposedSlowRatchet();
  const host = makeHost(dir);
  const wrongLeg = wrongCanonicalLeg();
  const outcome = await executeStageG6({
    ...makeCtx(dir, host.host, {
      stage: "ci",
      mutationLane: "slow",
      branch: "spec/demo-102",
      policyInputs: [],
      baseFiles: [...files, "superman.ratchet.json"],
      candidateFiles: [...files, "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      readGitBlob: ratchetBlobReader(ratchet.base, ratchet.candidate),
      readTreeBlobSizes: async () => ({ ok: true, sizes }),
      env: { SUPERMAN_LEG: RUNTIME_SHARD_LEG },
    }),
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: [wrongLeg],
  } as unknown as StageMutationContext);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(outcome.result.reason).toContain(wrongLeg);
  expect(outcome.result.reason).toContain(RUNTIME_SHARD_LEG);
  expect(outcome.quality?.shard).toMatchObject({ leg: wrongLeg, shardIndex: 0, shardCount: 2, dryRunSkipped: true });
  expect(host.calls.some((call) => call.args.includes("stryker"))).toBe(false);
});

test("executeStageG6 sharded g6-slow refuses non-Stryker engines and ordinary changed-line PRs in stage execution", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  const ratchet = proposedSlowRatchet();
  const baseOverrides: Partial<StageMutationContext> = {
    stage: "ci",
    mutationLane: "slow",
    branch: "spec/demo-102",
    policyInputs: [],
    baseFiles: [...files, "superman.ratchet.json"],
    candidateFiles: [...files, "superman.ratchet.json"],
    changedFiles: ["superman.ratchet.json"],
    readGitBlob: ratchetBlobReader(ratchet.base, ratchet.candidate),
    readTreeBlobSizes: async () => ({ ok: true, sizes }),
  };
  const nonStryker = await executeStageG6({
    ...makeCtx(dir, makeHost(dir).host, { ...baseOverrides, mutationEngine: "muex" }),
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: runtimeShardLegOrder(),
  } as unknown as StageMutationContext);
  expect(nonStryker.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(nonStryker.result.reason).toContain("Stryker");

  const envEngine = await executeStageG6({
    ...makeCtx(dir, makeHost(dir).host, { ...baseOverrides, env: { SUPERMAN_MUTATION_ENGINE: "cargo-mutants" } }),
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: runtimeShardLegOrder(),
  } as unknown as StageMutationContext);
  expect(envEngine.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(envEngine.result.reason).toContain("Stryker");

  const configuredEngine = await executeStageG6({
    ...makeCtx(dir, makeHost(dir).host, {
      ...baseOverrides,
      mutationEngines: [{ language: "ts", tool: "muex", scope: ["src/**/*.ts"], options: [] }],
    }),
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: runtimeShardLegOrder(),
  } as unknown as StageMutationContext);
  expect(configuredEngine.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(configuredEngine.result.reason).toContain("muex");

  const changedLineHash = computeTestRatchetHash();
  const changedLine = await executeStageG6({
    ...makeCtx(dir, makeHost(dir).host, {
      ...baseOverrides,
      readGitBlob: ratchetBlobReader(
        { jscpdPct: 0, mutationScore: 50, qualityInputsHash: changedLineHash },
        { jscpdPct: 0, mutationScore: 50, qualityInputsHash: changedLineHash },
      ),
    }),
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: runtimeShardLegOrder(),
  } as unknown as StageMutationContext);
  expect(changedLine.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(changedLine.result.reason).toContain("whole-scope");
  expect(makeHost(dir).calls.some((call) => call.args.includes("stryker"))).toBe(false);
});

test("evaluateFullStageQuality binds sharded g6-slow meta and executionIdentity leg to runtime and emits partial-feedback or fail", async () => {
  const dir = makeDir("superman-g6-slow-stage-");
  writeFile(
    dir,
    "superman.config.json",
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "g6-slow", app: "github-actions" }],
    }),
  );
  const srcA = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
  const srcB = "export function mul(a: number, b: number): number {\n  return a * b;\n}\n";
  const strykerCfg = JSON.stringify({
    testRunner: "vitest",
    incremental: false,
    mutator: { excludedMutations: ["StringLiteral"] },
  });
  const bootstrap = JSON.stringify({
    version: 1,
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    policyInputs: [],
    quality: { mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: [] } },
  });
  const toolAssets = JSON.stringify({
    deno: {
      version: "2.9.9",
      status: "accepted",
      approval: "gate1#1",
      "linux-x64": {
        url: "https://github.com/denoland/deno/releases/download/v2.9.9/deno.zip",
        sha256: "a".repeat(64),
      },
      "linux-arm64": {
        url: "https://github.com/denoland/deno/releases/download/v2.9.9/deno.zip",
        sha256: "a".repeat(64),
      },
      "darwin-arm64": {
        url: "https://github.com/denoland/deno/releases/download/v2.9.9/deno.zip",
        sha256: "a".repeat(64),
      },
    },
  });
  writeFile(dir, ".superman/ci/tool-assets.json", toolAssets);
  writeFile(dir, ".superman/ci/bootstrap.json", bootstrap);
  writeFile(dir, "stryker.config.json", strykerCfg);
  writeFile(dir, "src/a.ts", srcA);
  writeFile(dir, "src/b.ts", srcB);
  const hash = computeTestRatchetHash();
  const baseRatchet = JSON.stringify({ jscpdPct: 0, mutationScore: 50, qualityInputsHash: "1".repeat(64) });
  const candRatchet = JSON.stringify({
    jscpdPct: 0,
    mutationScore: 50,
    qualityInputsHash: hash,
    decision: "gate1#1",
  });
  writeFile(dir, "superman.ratchet.json", candRatchet);
  const lsTreeLong = [
    `100644 blob ${MERGE_SHA} ${String(Buffer.byteLength(srcA)).padStart(7, " ")}\tsrc/a.ts`,
    `100644 blob ${MERGE_SHA} ${String(Buffer.byteLength(srcB)).padStart(7, " ")}\tsrc/b.ts`,
    `100644 blob ${MERGE_SHA} ${String(Buffer.byteLength(candRatchet)).padStart(7, " ")}\tsuperman.ratchet.json`,
    "",
  ].join("\0");
  const rows: Row[] = [
    [
      ({ program, args }) =>
        program === "git" && args[0] === "ls-tree" && args.includes("--name-only") && args.at(-1) === BASE_SHA,
      { stdout: "src/a.ts\0src/b.ts\0superman.ratchet.json\0" },
    ],
    [
      ({ program, args }) =>
        program === "git" && args[0] === "ls-tree" && args.includes("--name-only") && args.at(-1) === MERGE_SHA,
      { stdout: "src/a.ts\0src/b.ts\0superman.ratchet.json\0" },
    ],
    [({ program, args }) => program === "git" && args[0] === "ls-tree" && args.includes("-l"), { stdout: lsTreeLong }],
    [
      ({ program, args }) => program === "git" && args[0] === "diff" && args.includes("--name-only"),
      { stdout: "superman.ratchet.json\0" },
    ],
    [({ program, args }) => program === "git" && args[0] === "status", { stdout: "" }],
    [
      ({ program, args }) => program === "git" && args[0] === "show",
      ({ args }) => {
        const spec = String(args[1] ?? "");
        if (spec === `${BASE_SHA}:superman.ratchet.json`) return { stdout: baseRatchet };
        if (spec === `${MERGE_SHA}:superman.ratchet.json`) return { stdout: candRatchet };
        return { status: 128, stderr: "missing" };
      },
    ],
    [
      ({ args }) => args.includes("stryker") && !args.includes("--dryRunOnly"),
      (call) => {
        const idx = call.args.indexOf("--mutate");
        const selectors = idx >= 0 ? call.args[idx + 1].split(",") : [];
        const filesMap: Record<string, unknown> = {};
        for (const file of selectors) {
          filesMap[file] = {
            language: "typescript",
            source: readFileSync(join(dir, file), "utf8"),
            mutants: [makeMutant(1, { status: "Killed", id: `m-${file}` })],
          };
        }
        writeFile(
          dir,
          ".superman-ci/mutation.json",
          JSON.stringify({
            schemaVersion: "1.0",
            framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "5.9.3" } },
            projectRoot: realpathSync(dir),
            thresholds: { high: 80, low: 60, break: null },
            config: {
              inPlace: true,
              force: true,
              incremental: false,
              dryRunOnly: false,
              testRunner: "vitest",
              mutate: selectors,
              mutator: { excludedMutations: ["StringLiteral"] },
            },
            testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "works" }] } },
            files: filesMap,
          }),
        );
        return { status: 0, stdout: "", stderr: "" };
      },
    ],
  ];
  const spoofLeg = wrongCanonicalLeg();
  const { host } = responderHost(rows, dir);
  const success = await evaluateFullStageQuality({
    root: dir,
    stage: "ci",
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    testedMergeSha: MERGE_SHA,
    evaluatedSha: MERGE_SHA,
    branch: "spec/demo-102",
    gate: "G6",
    mutationLane: "slow",
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: runtimeShardLegOrder(),
    host,
    env: { SUPERMAN_LEG: spoofLeg },
    now: () => new Date(FIXED_TIME),
  } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
  expect(success.code, success.stderr).toBe(0);
  expect(success.verdict).toBe("partial-feedback");
  expect(success.satisfiesFullBar).toBe(false);
  expect(success.executionIdentity.leg).toBe(RUNTIME_SHARD_LEG);
  expect(success.quality?.lane).toBe("slow");
  expect(success.quality?.shard).toMatchObject({
    shardIndex: 0,
    shardCount: 2,
    leg: RUNTIME_SHARD_LEG,
    shardWeights: [1, 1],
    qualityInputsHash: hash,
    deadlineMs: 7_200_000,
    jobCapMs: 8_100_000,
  });

  const { host: mismatchHost } = responderHost(rows, dir);
  const mismatch = await evaluateFullStageQuality({
    root: dir,
    stage: "ci",
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    testedMergeSha: MERGE_SHA,
    evaluatedSha: MERGE_SHA,
    branch: "spec/demo-102",
    gate: "G6",
    mutationLane: "slow",
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: [spoofLeg],
    host: mismatchHost,
    env: { SUPERMAN_LEG: RUNTIME_SHARD_LEG },
    now: () => new Date(FIXED_TIME),
  } as unknown as Parameters<typeof evaluateFullStageQuality>[0]);
  expect(mismatch.code).toBe(1);
  expect(mismatch.verdict).toBe("fail");
  expect(mismatch.satisfiesFullBar).toBe(false);
  expect(mismatch.executionIdentity.leg).toBe(RUNTIME_SHARD_LEG);
  expect(mismatch.results[0]).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(mismatch.quality?.shard).toMatchObject({ leg: spoofLeg, shardIndex: 0, shardCount: 2 });
});

test("inspectStrykerSlowLane reads the ratchet and scope from the evaluated Git tree despite a corrupt ratchet on disk and refuses a symlink in the mutation scope", async () => {
  const dir = makeDir("superman-slow-inspect-");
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
    execFileSync("git", args, { cwd: dir, encoding: "utf8", env: gitEnv, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const bootstrap = JSON.stringify({
    version: 1,
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    policyInputs: [],
    quality: { mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: [] } },
  });
  const strykerCfg = JSON.stringify({
    testRunner: "vitest",
    incremental: false,
    mutator: { excludedMutations: ["StringLiteral"] },
  });
  const baseFiles = {
    "superman.config.json": "{}",
    ".superman/ci/bootstrap.json": bootstrap,
    "stryker.config.json": strykerCfg,
    "superman.ratchet.json": JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: "0".repeat(64) }),
    "src/a.ts": SRC_A,
  };
  for (const [rel, content] of Object.entries(baseFiles)) writeFile(dir, rel, content);
  git("init", "-b", "main");
  git("add", ".");
  git("commit", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");
  const identity = (path: string, text: string): [string, string] => {
    const bytes = Buffer.from(text, "utf8");
    const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    return [path, `100644 blob ${oid}\t${path}\0`];
  };
  const hash = createHash("sha256")
    .update(
      JSON.stringify({
        schema: "superman.bootstrap-quality/4",
        tools: { stryker: "10.1.1", typescript: "5.9.3" },
        policies: [identity(".superman/ci/bootstrap.json", bootstrap), identity("stryker.config.json", strykerCfg)],
        scopes: {
          duplication: ["src/**/*.ts"],
          mutation: ["src/**/*.ts", "!**/*.test.ts"],
          pullRequest: ["src/**/*.ts", "!**/*.test.ts"],
          pullRequestSelection: "changed-files",
        },
        execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
        critical: [],
      }),
    )
    .digest("hex");
  writeFile(
    dir,
    "superman.ratchet.json",
    JSON.stringify({
      jscpdPct: 0,
      mutationScore: 90,
      qualityInputsHash: hash,
      decision: "gate1#1",
    }),
  );
  git("add", "superman.ratchet.json");
  git("commit", "-m", "refresh");
  const evaluatedSha = git("rev-parse", "HEAD");
  writeFile(dir, "superman.ratchet.json", "{corrupt disk ratchet");
  const inspection = await inspectStrykerSlowLane({
    root: dir,
    baseSha,
    evaluatedSha,
    branch: "spec/demo-102",
    host: nodeHost(),
    env: { PATH: process.env.PATH ?? "" },
  });
  expect(inspection.ok, inspection.ok ? "" : inspection.reason).toBe(true);
  if (inspection.ok) {
    expect(inspection.scope).toEqual(["src/a.ts"]);
    expect(inspection.ratchet.proposed).toBeDefined();
  }
  symlinkSync("a.ts", join(dir, "src", "link.ts"));
  git("add", "src/link.ts");
  git("commit", "-m", "symlink");
  const symlinkSha = git("rev-parse", "HEAD");
  const symlinkInspection = await inspectStrykerSlowLane({
    root: dir,
    baseSha,
    evaluatedSha: symlinkSha,
    branch: "spec/demo-102",
    host: nodeHost(),
    env: { PATH: process.env.PATH ?? "" },
  });
  expect(symlinkInspection.ok).toBe(false);
  if (!symlinkInspection.ok) {
    expect(symlinkInspection.kind).toBe("policy-refusal");
    expect(symlinkInspection.reason).toContain("symlink");
  }
});

test("executeStageG6 sharded whole-scope selection excludes negated test paths from ownedFiles and notMeasured", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  const extra = "src/ignored.test.ts";
  const sized = new Map(sizes);
  sized.set(extra, 64);
  const candidates = [...files, extra, "superman.ratchet.json"];
  const eightCases = makeEightCriticalCases();
  const ratchet = proposedSlowRatchet(eightCases);
  const { host, calls } = makeHost(dir);
  const outcome = await executeStageG6({
    ...makeCtx(dir, host, {
      stage: "ci",
      mutationLane: "slow",
      branch: "spec/demo-102",
      policyInputs: [],
      baseFiles: candidates,
      candidateFiles: candidates,
      changedFiles: ["superman.ratchet.json"],
      mutationPolicy: { scope: ["src/**/*.ts", "!**/*.test.ts"], budget: 1, critical: eightCases },
      readGitBlob: ratchetBlobReader(ratchet.base, ratchet.candidate),
      readTreeBlobSizes: async () => ({ ok: true, sizes: sized }),
      env: {},
    }),
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: runtimeShardLegOrder(),
  } as unknown as StageMutationContext);
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  const shard = outcome.quality?.shard as Record<string, unknown>;
  const ownedFiles = shard.ownedFiles as string[];
  const notMeasured = shard.notMeasured as string[];
  expect([...ownedFiles, ...notMeasured].sort()).toEqual(files);
  expect(ownedFiles).not.toContain(extra);
  expect(notMeasured).not.toContain(extra);
  const measuredRuns = calls.filter((call) => call.args.includes("stryker") && !call.args.includes("--dryRunOnly"));
  expect(parseSelectors(measuredRuns[0].args).files).toEqual(ownedFiles);
});

type SlowGitEntry = { mode?: string; content?: string; size?: number; type?: string; oid?: string };
type SlowGitTree = Record<string, SlowGitEntry>;
type SlowReply = { stdout?: string; stderr?: string; status?: number; throwNotFound?: boolean };

function slowGitRecord(path: string, entry: SlowGitEntry, long: boolean): string {
  const mode = entry.mode ?? "100644";
  const type = entry.type ?? "blob";
  const oid = entry.oid ?? "a".repeat(40);
  if (!long) return `${mode} ${type} ${oid}\t${path}`;
  const regular = (mode === "100644" || mode === "100755") && type === "blob";
  const size =
    entry.size !== undefined
      ? String(entry.size)
      : regular && entry.content !== undefined
        ? String(Buffer.byteLength(entry.content))
        : "-";
  return `${mode} ${type} ${oid} ${size}\t${path}`;
}

function slowGitTreeOutput(tree: SlowGitTree, long: boolean): string {
  return Object.entries(tree)
    .map(([path, entry]) => slowGitRecord(path, entry, long))
    .join("\0");
}

function makeSlowLaneHost(opts: {
  base: SlowGitTree;
  candidate: SlowGitTree;
  baseSha?: string;
  evaluatedSha?: string;
  baseTreeReply?: SlowReply;
  candidateTreeReply?: SlowReply;
  sizesReply?: SlowReply;
  show?: (sha: string, path: string, index: number) => SlowReply | undefined;
}) {
  const baseSha = opts.baseSha ?? BASE_SHA;
  const evaluatedSha = opts.evaluatedSha ?? MERGE_SHA;
  const trees: Record<string, SlowGitTree> = { [baseSha]: opts.base, [evaluatedSha]: opts.candidate };
  let showIndex = 0;
  const { host, calls } = responderHost(
    [
      [
        ({ program, args }) => program === "git" && args[0] === "ls-tree" && args.includes("-l"),
        (call) => {
          if (opts.sizesReply) return opts.sizesReply;
          const sha = call.args[call.args.length - 1] ?? "";
          const tree = trees[sha];
          return tree ? { stdout: slowGitTreeOutput(tree, true) } : { status: 128, stderr: "missing" };
        },
      ],
      [
        ({ program, args }) => program === "git" && args[0] === "ls-tree" && !args.includes("-l"),
        (call) => {
          const sha = call.args[call.args.length - 1] ?? "";
          const isBase = sha === baseSha && sha !== evaluatedSha;
          const override = isBase ? opts.baseTreeReply : opts.candidateTreeReply;
          if (override) return override;
          const tree = isBase ? opts.base : opts.candidate;
          return { stdout: slowGitTreeOutput(tree, false) };
        },
      ],
      [
        ({ program, args }) => program === "git" && args[0] === "show",
        (call) => {
          const spec = call.args[1] ?? "";
          const sep = spec.indexOf(":");
          const sha = spec.slice(0, sep);
          const path = spec.slice(sep + 1);
          const index = showIndex++;
          const override = opts.show?.(sha, path, index);
          if (override) return override;
          const entry = trees[sha]?.[path];
          if (!entry || entry.content === undefined) return { status: 128, stderr: "missing" };
          return { stdout: entry.content };
        },
      ],
    ],
    "",
  );
  return { host, calls };
}

function slowBlobIdentity(path: string, text: string, mode = "100644"): string {
  const bytes = Buffer.from(text, "utf8");
  const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  return `${mode} blob ${oid}\t${path}\0`;
}

function slowLaneHash(opts: {
  tools?: Record<string, string>;
  policies?: Record<string, string>;
  policyModes?: Record<string, string>;
  duplicationCorpus?: string;
  mutationScope?: string[];
  pullRequestScope?: string[];
  pullRequestSelection?: "changed-hunks" | "risk-affected";
  critical?: unknown[];
  checker?: string;
  snapshotRunner?: string;
  recipe?: 3 | 4;
}): string {
  const recipe = opts.recipe ?? (opts.checker !== undefined || opts.snapshotRunner !== undefined ? 3 : 4);
  const policies = Object.keys(opts.policies ?? {})
    .sort()
    .map((path) => [path, slowBlobIdentity(path, (opts.policies ?? {})[path], opts.policyModes?.[path] ?? "100644")]);
  const scope = opts.mutationScope ?? ["src/**/*.ts", "!**/*.test.ts"];
  return createHash("sha256")
    .update(
      JSON.stringify({
        schema: recipe === 3 ? "superman.bootstrap-quality/3" : "superman.bootstrap-quality/4",
        tools: opts.tools ?? {},
        policies,
        scopes: {
          duplication: [opts.duplicationCorpus ?? "src/**/*.ts"],
          mutation: scope,
          pullRequest: opts.pullRequestScope ?? scope,
          pullRequestSelection: opts.pullRequestSelection ?? "changed-files",
        },
        execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
        critical: opts.critical ?? [],
        ...(recipe === 3
          ? { checker: opts.checker ?? "superman-cli", snapshotRunner: opts.snapshotRunner ?? "superman-cli" }
          : {}),
      }),
    )
    .digest("hex");
}

function slowBootstrapJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    policyInputs: [],
    quality: { mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: [] } },
    ...overrides,
  });
}

function slowRatchetJson(hash: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ jscpdPct: 0, mutationScore: 90, qualityInputsHash: hash, ...extra });
}

function slowFixedPolicyTexts(): Record<string, string> {
  return {
    ".superman/ci/bootstrap.json": slowBootstrapJson(),
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    ".npmrc": "registry=https://registry.npmjs.org/\n",
    ".jscpd.json": '{"minTokens":50}',
    "stryker.config.json": '{"testRunner":"vitest"}',
    "vitest.config.ts": "export default {};\n",
    "tsconfig.json": '{"compilerOptions":{}}',
  };
}

function slowValidCase(
  opts: {
    bootstrap?: string;
    bootstrapEntry?: SlowGitEntry;
    sourceFiles?: string[];
    baseExtra?: SlowGitTree;
    candidateExtra?: SlowGitTree;
    hashPolicies?: Record<string, string>;
    hashPolicyModes?: Record<string, string>;
    hashTools?: Record<string, string>;
    hashMutationScope?: string[];
    hashCritical?: unknown[];
    hashDuplicationCorpus?: string;
    hashOverride?: string;
    omitRatchet?: boolean;
    ratchetMode?: string;
    ratchetHash?: string;
  } = {},
) {
  const bootstrap = opts.bootstrap ?? slowBootstrapJson();
  const policies = { ".superman/ci/bootstrap.json": bootstrap, ...(opts.hashPolicies ?? {}) };
  const hash =
    opts.hashOverride ??
    opts.ratchetHash ??
    slowLaneHash({
      tools: opts.hashTools ?? { stryker: "10.1.1", typescript: "5.9.3" },
      policies,
      policyModes: opts.hashPolicyModes,
      mutationScope: opts.hashMutationScope,
      critical: opts.hashCritical,
      duplicationCorpus: opts.hashDuplicationCorpus,
    });
  const candidate: SlowGitTree = {
    ".superman/ci/bootstrap.json": opts.bootstrapEntry ?? { content: bootstrap },
  };
  for (const file of opts.sourceFiles ?? ["src/a.ts"]) candidate[file] = { content: SRC_A };
  if (!opts.omitRatchet) {
    candidate["superman.ratchet.json"] =
      opts.ratchetMode === undefined
        ? { content: slowRatchetJson(hash) }
        : { mode: opts.ratchetMode, content: slowRatchetJson(hash) };
  }
  Object.assign(candidate, opts.candidateExtra ?? {});
  return { base: { ...(opts.baseExtra ?? {}) }, candidate, bootstrap, hash };
}

async function inspectSlow(opts: {
  base?: SlowGitTree;
  candidate: SlowGitTree;
  baseSha?: string;
  evaluatedSha?: string;
  branch?: string;
  root?: string;
  allowDiskBootstrapFallback?: boolean;
  baseTreeReply?: SlowReply;
  candidateTreeReply?: SlowReply;
  sizesReply?: SlowReply;
  show?: (sha: string, path: string, index: number) => SlowReply | undefined;
}) {
  const baseSha = opts.baseSha ?? BASE_SHA;
  const evaluatedSha = opts.evaluatedSha ?? MERGE_SHA;
  const root = opts.root ?? makeDir("superman-slow-inspect-");
  const { host, calls } = makeSlowLaneHost({
    base: opts.base ?? {},
    candidate: opts.candidate,
    baseSha,
    evaluatedSha,
    baseTreeReply: opts.baseTreeReply,
    candidateTreeReply: opts.candidateTreeReply,
    sizesReply: opts.sizesReply,
    show: opts.show,
  });
  const inspection = await inspectStrykerSlowLane({
    root,
    baseSha,
    evaluatedSha,
    branch: opts.branch ?? "spec/demo-102",
    host,
    env: {},
    ...(opts.allowDiskBootstrapFallback !== undefined
      ? { allowDiskBootstrapFallback: opts.allowDiskBootstrapFallback }
      : {}),
  });
  return { inspection, calls, root };
}

test("G6 slow-lane inspection rejects malformed bootstrap, non-object bootstrap, and invalid mutation policy", async () => {
  const candidate = {
    ".superman/ci/bootstrap.json": { content: "{bad" },
    "src/a.ts": { content: SRC_A },
  };
  const malformed = await inspectSlow({ candidate });
  expect(malformed.inspection).toEqual({
    ok: false,
    kind: "policy-refusal",
    reason: "G6: malformed .superman/ci/bootstrap.json",
  });

  const nonObject = await inspectSlow({
    candidate: { ...candidate, ".superman/ci/bootstrap.json": { content: "[]" } },
  });
  expect(nonObject.inspection).toEqual({
    ok: false,
    kind: "policy-refusal",
    reason: "G6: malformed .superman/ci/bootstrap.json",
  });

  const badMutation = await inspectSlow({
    candidate: {
      ...candidate,
      ".superman/ci/bootstrap.json": {
        content: slowBootstrapJson({
          quality: { mutation: { scope: ["src/**/*.ts"], critical: "not-an-array" } },
        }),
      },
    },
  });
  expect(badMutation.inspection).toEqual({
    ok: false,
    kind: "policy-refusal",
    reason: "policy-refusal: quality.mutation.critical must be an array",
  });
});

test("G6 slow-lane inspection handles missing and disk-fallback bootstrap files", async () => {
  const sourceTree: SlowGitTree = { "src/a.ts": { content: SRC_A } };
  const missing = await inspectSlow({ candidate: sourceTree });
  expect(missing.inspection).toEqual({
    ok: false,
    kind: "policy-refusal",
    reason: `G6: missing .superman/ci/bootstrap.json at ${MERGE_SHA}`,
  });

  const diskBootstrap = slowBootstrapJson();
  const disabledRoot = makeDir("superman-slow-fallback-");
  writeFile(disabledRoot, ".superman/ci/bootstrap.json", diskBootstrap);
  const disabled = await inspectSlow({ candidate: sourceTree, root: disabledRoot });
  expect(disabled.inspection).toEqual({
    ok: false,
    kind: "policy-refusal",
    reason: `G6: missing .superman/ci/bootstrap.json at ${MERGE_SHA}`,
  });

  const enabledRoot = makeDir("superman-slow-fallback-");
  writeFile(enabledRoot, ".superman/ci/bootstrap.json", diskBootstrap);
  const diskHash = slowLaneHash({
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    policies: {},
  });
  const enabled = await inspectSlow({
    candidate: {
      "src/a.ts": { content: SRC_A },
      "superman.ratchet.json": { content: slowRatchetJson(diskHash) },
    },
    root: enabledRoot,
    allowDiskBootstrapFallback: true,
  });
  expect(enabled.inspection.ok, enabled.inspection.ok ? "" : enabled.inspection.reason).toBe(true);
  if (enabled.inspection.ok) {
    expect(enabled.inspection.scope).toEqual(["src/a.ts"]);
    expect(enabled.inspection.ratchet.proposed).toBeDefined();
  }

  const invalidRoot = makeDir("superman-slow-fallback-");
  writeFile(invalidRoot, ".superman/ci/bootstrap.json", "{broken");
  const invalid = await inspectSlow({
    candidate: sourceTree,
    root: invalidRoot,
    allowDiskBootstrapFallback: true,
  });
  expect(invalid.inspection).toEqual({
    ok: false,
    kind: "policy-refusal",
    reason: "G6: malformed .superman/ci/bootstrap.json",
  });

  const absentRoot = makeDir("superman-slow-fallback-");
  const absent = await inspectSlow({
    candidate: sourceTree,
    root: absentRoot,
    allowDiskBootstrapFallback: true,
  });
  expect(absent.inspection).toEqual({
    ok: false,
    kind: "policy-refusal",
    reason: `G6: missing .superman/ci/bootstrap.json at ${MERGE_SHA}`,
  });
});

test("G6 slow-lane inspection reports Git tree errors and validates bootstrap and ratchet entry modes", async () => {
  const valid = slowValidCase();
  const baseError = await inspectSlow({
    base: {},
    candidate: valid.candidate,
    baseTreeReply: { status: 128, stderr: "fatal" },
  });
  expect(baseError.inspection).toEqual({
    ok: false,
    kind: "tool-error",
    reason: `G6: failed to read Git tree at ${BASE_SHA}`,
  });

  const candidateError = await inspectSlow({
    base: {},
    candidate: valid.candidate,
    candidateTreeReply: { status: 128, stderr: "fatal" },
  });
  expect(candidateError.inspection).toEqual({
    ok: false,
    kind: "tool-error",
    reason: `G6: failed to read Git tree at ${MERGE_SHA}`,
  });

  const bootstrapSymlink = await inspectSlow({
    candidate: {
      ".superman/ci/bootstrap.json": { mode: "120000" },
      "src/a.ts": { content: SRC_A },
    },
  });
  expect(bootstrapSymlink.inspection).toEqual({
    ok: false,
    kind: "policy-refusal",
    reason: "G6: .superman/ci/bootstrap.json must be a regular file, not a symlink",
  });

  const bootstrapNonRegular = await inspectSlow({
    candidate: {
      ".superman/ci/bootstrap.json": { mode: "100600", content: slowBootstrapJson() },
      "src/a.ts": { content: SRC_A },
    },
  });
  expect(bootstrapNonRegular.inspection).toEqual({
    ok: false,
    kind: "policy-refusal",
    reason: "G6: .superman/ci/bootstrap.json must be a regular file (mode 100600)",
  });

  const bootstrapReadFailure = await inspectSlow({
    base: {},
    candidate: slowValidCase().candidate,
    show: (sha, path) =>
      sha === MERGE_SHA && path === ".superman/ci/bootstrap.json" ? { status: 128, stderr: "missing" } : undefined,
  });
  expect(bootstrapReadFailure.inspection).toEqual({
    ok: false,
    kind: "tool-error",
    reason: `G6: failed to read .superman/ci/bootstrap.json at ${MERGE_SHA}`,
  });

  const baseRatchetSymlink = await inspectSlow({
    base: { "superman.ratchet.json": { mode: "120000" } },
    candidate: slowValidCase().candidate,
  });
  expect(baseRatchetSymlink.inspection).toEqual({
    ok: false,
    kind: "policy-refusal",
    reason: `G6: base superman.ratchet.json must be a regular file, not a symlink: ${BASE_SHA}`,
  });

  const candidateRatchetSymlink = await inspectSlow({
    base: {},
    candidate: {
      ".superman/ci/bootstrap.json": { content: slowBootstrapJson() },
      "src/a.ts": { content: SRC_A },
      "superman.ratchet.json": { mode: "120000" },
    },
  });
  expect(candidateRatchetSymlink.inspection).toEqual({
    ok: false,
    kind: "policy-refusal",
    reason: `G6: candidate superman.ratchet.json must be a regular file, not a symlink: ${MERGE_SHA}`,
  });

  const candidateRatchetNonRegular = await inspectSlow({
    base: {},
    candidate: {
      ".superman/ci/bootstrap.json": { content: slowBootstrapJson() },
      "src/a.ts": { content: SRC_A },
      "superman.ratchet.json": { mode: "100600", content: slowRatchetJson("0".repeat(64)) },
    },
  });
  expect(candidateRatchetNonRegular.inspection).toEqual({
    ok: false,
    kind: "policy-refusal",
    reason: `G6: candidate superman.ratchet.json must be a regular file: ${MERGE_SHA} (mode 100600)`,
  });

  const missingRatchet = await inspectSlow({
    base: {},
    candidate: {
      ".superman/ci/bootstrap.json": { content: slowBootstrapJson() },
      "src/a.ts": { content: SRC_A },
    },
  });
  expect(missingRatchet.inspection.ok).toBe(true);
  if (missingRatchet.inspection.ok) {
    expect(missingRatchet.inspection.ratchet.tightening).toBe(false);
    expect(missingRatchet.inspection.ratchet.proposed).toBeUndefined();
  }
});

test("G6 slow-lane inspection detects policy input trees, modes, and Git blob read failures", async () => {
  const source = slowValidCase();
  const missingPolicy = await inspectSlow({
    base: { ".npmrc": { content: "registry=https://example.invalid\n" } },
    candidate: {
      ...slowValidCase({ hashPolicies: {} }).candidate,
      "superman.ratchet.json": {
        content: slowRatchetJson(slowValidCase({ hashPolicies: {} }).hash),
      },
    },
  });
  expect(missingPolicy.inspection).toEqual({
    ok: false,
    kind: "policy-refusal",
    reason: `G6: quality policy input is missing from the candidate: .npmrc; Gate 1 baseline refresh required`,
  });

  const candidateOnlyPolicy = slowValidCase({
    candidateExtra: { ".npmrc": { content: "registry=https://example.invalid\n" } },
    hashPolicies: { ".npmrc": "registry=https://example.invalid\n" },
  });
  const candidateOnly = await inspectSlow({
    base: {},
    candidate: candidateOnlyPolicy.candidate,
  });
  expect(candidateOnly.inspection.ok, candidateOnly.inspection.ok ? "" : candidateOnly.inspection.reason).toBe(true);

  const executablePolicy = slowValidCase({
    candidateExtra: { "stryker.config.json": { mode: "100755", content: '{"testRunner":"vitest"}' } },
    hashPolicies: { "stryker.config.json": '{"testRunner":"vitest"}' },
    hashPolicyModes: { "stryker.config.json": "100755" },
  });
  const executable = await inspectSlow({
    base: {},
    candidate: executablePolicy.candidate,
  });
  expect(executable.inspection.ok, executable.inspection.ok ? "" : executable.inspection.reason).toBe(true);

  const symlinkPolicy = await inspectSlow({
    base: {},
    candidate: {
      ".superman/ci/bootstrap.json": { content: slowBootstrapJson() },
      ".npmrc": { mode: "120000" },
      "src/a.ts": { content: SRC_A },
      "superman.ratchet.json": { content: slowRatchetJson("0".repeat(64)) },
    },
  });
  expect(symlinkPolicy.inspection).toEqual({
    ok: false,
    kind: "policy-refusal",
    reason: "G6: quality policy input must be a regular file, not a symlink: .npmrc",
  });

  const nonRegularPolicy = await inspectSlow({
    base: {},
    candidate: {
      ".superman/ci/bootstrap.json": { content: slowBootstrapJson() },
      ".npmrc": { mode: "100600" },
      "src/a.ts": { content: SRC_A },
      "superman.ratchet.json": { content: slowRatchetJson("0".repeat(64)) },
    },
  });
  expect(nonRegularPolicy.inspection).toEqual({
    ok: false,
    kind: "policy-refusal",
    reason: "G6: quality policy input must be a regular file: .npmrc (mode 100600)",
  });

  const readFailure = await inspectSlow({
    base: {},
    candidate: slowValidCase({
      candidateExtra: { "stryker.config.json": { content: '{"testRunner":"vitest"}' } },
    }).candidate,
    show: (sha, path) =>
      sha === MERGE_SHA && path === "stryker.config.json" ? { status: 128, stderr: "missing" } : undefined,
  });
  expect(readFailure.inspection).toEqual({
    ok: false,
    kind: "tool-error",
    reason: `G6: failed to read Git blob ${MERGE_SHA}:stryker.config.json`,
  });

  const baseRatchetFailure = await inspectSlow({
    base: {
      "superman.ratchet.json": {
        content: slowRatchetJson("a".repeat(64)),
      },
    },
    candidate: {
      ".superman/ci/bootstrap.json": { content: slowBootstrapJson() },
      "src/a.ts": { content: SRC_A },
    },
    show: (sha, path) =>
      sha === BASE_SHA && path === "superman.ratchet.json" ? { status: 128, stderr: "missing" } : undefined,
  });
  expect(baseRatchetFailure.inspection).toEqual({
    ok: false,
    kind: "tool-error",
    reason: `G6: failed to read Git blob ${BASE_SHA}:superman.ratchet.json`,
  });

  const deletedRatchet = await inspectSlow({
    base: { "superman.ratchet.json": { content: slowRatchetJson("a".repeat(64)) } },
    candidate: {
      ".superman/ci/bootstrap.json": { content: slowBootstrapJson() },
      "src/a.ts": { content: SRC_A },
    },
  });
  expect(deletedRatchet.inspection).toEqual({
    ok: false,
    kind: "policy-refusal",
    reason: "G6: superman.ratchet.json cannot be deleted once recorded",
  });
  expect(source.hash).toMatch(/^[a-f0-9]{64}$/u);
});

test("G6 slow-lane inspection caches repeated blobs and stays Git-tree-only over disk bootstrap files", async () => {
  const bootstrap = slowBootstrapJson({
    policyInputs: [".superman/deno-bootstrap/quality.ts"],
  });
  const qualityText = "export const qualityChecker = true;\n";
  const cachedCase = slowValidCase({
    bootstrap,
    candidateExtra: { ".superman/deno-bootstrap/quality.ts": { content: qualityText } },
    hashPolicies: {
      ".superman/deno-bootstrap/quality.ts": qualityText,
    },
  });
  let qualityShows = 0;
  const cached = await inspectSlow({
    base: {},
    candidate: cachedCase.candidate,
    show: (sha, path) => {
      if (sha === MERGE_SHA && path === ".superman/deno-bootstrap/quality.ts") {
        qualityShows += 1;
        return qualityShows === 1 ? { stdout: qualityText } : { status: 128, stderr: "missing" };
      }
      return undefined;
    },
  });
  expect(cached.inspection.ok, cached.inspection.ok ? "" : cached.inspection.reason).toBe(true);
  expect(qualityShows).toBe(1);

  const diskRoot = makeDir("superman-slow-git-only-");
  writeFile(diskRoot, ".superman/deno-bootstrap/quality.ts", "disk quality checker\n");
  writeFile(diskRoot, ".superman/deno-bootstrap/replay.ts", "disk replay runner\n");
  const gitOnlyCase = slowValidCase();
  const gitOnly = await inspectSlow({
    base: {},
    candidate: gitOnlyCase.candidate,
    root: diskRoot,
  });
  expect(gitOnly.inspection.ok, gitOnly.inspection.ok ? "" : gitOnly.inspection.reason).toBe(true);

  const direct = await inspectQualityRatchet("G6", {
    root: diskRoot,
    scanRoot: diskRoot,
    evaluatedSha: MERGE_SHA,
    baseSha: BASE_SHA,
    branch: "spec/demo-102",
    baseFiles: ["superman.ratchet.json"],
    candidateFiles: ["superman.ratchet.json"],
    policyInputs: [],
    tools: {},
    mutationPolicy: { scope: ["src/**/*.ts"], critical: [] },
    readGitBlob: async (_sha: string, path: string) =>
      path === "superman.ratchet.json"
        ? slowRatchetJson(slowLaneHash({ tools: {}, policies: {}, mutationScope: ["src/**/*.ts"] }))
        : undefined,
    gitOnly: true,
  } as unknown as Parameters<typeof inspectQualityRatchet>[1]);
  expect(direct.ok, direct.ok ? "" : direct.result.reason).toBe(true);
});

test("G6 slow-lane inspection extracts tools/policy inputs and defaults quality policy", async () => {
  const missingToolsBootstrap = JSON.stringify({
    version: 1,
    policyInputs: [],
    quality: { mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: [] } },
  });
  const missingToolsCase = slowValidCase({
    bootstrap: missingToolsBootstrap,
    hashTools: {},
  });
  const missingTools = await inspectSlow({
    base: {},
    candidate: missingToolsCase.candidate,
  });
  expect(missingTools.inspection.ok, missingTools.inspection.ok ? "" : missingTools.inspection.reason).toBe(true);

  const mixedToolsBootstrap = slowBootstrapJson({
    tools: { stryker: "10.1.1", typescript: 5 },
  });
  const mixedToolsCase = slowValidCase({
    bootstrap: mixedToolsBootstrap,
    hashTools: { stryker: "10.1.1" },
  });
  const mixedTools = await inspectSlow({
    base: {},
    candidate: mixedToolsCase.candidate,
  });
  expect(mixedTools.inspection.ok, mixedTools.inspection.ok ? "" : mixedTools.inspection.reason).toBe(true);

  const customPolicyText = '{"custom":true}';
  const filteredBootstrap = slowBootstrapJson({
    policyInputs: ["custom-policy.json", 7, null, true],
  });
  const filteredCase = slowValidCase({
    bootstrap: filteredBootstrap,
    candidateExtra: { "custom-policy.json": { content: customPolicyText } },
    hashPolicies: { "custom-policy.json": customPolicyText },
  });
  const filtered = await inspectSlow({
    base: {},
    candidate: filteredCase.candidate,
  });
  expect(filtered.inspection.ok, filtered.inspection.ok ? "" : filtered.inspection.reason).toBe(true);

  const defaultPolicyBootstrap = slowBootstrapJson({ policyInputs: undefined });
  const defaultPolicyCase = slowValidCase({
    bootstrap: defaultPolicyBootstrap,
    candidateExtra: { "stryker.config.json": { content: '{"testRunner":"vitest"}' } },
    hashPolicies: { "stryker.config.json": '{"testRunner":"vitest"}' },
  });
  const defaultPolicy = await inspectSlow({
    base: {},
    candidate: defaultPolicyCase.candidate,
  });
  expect(defaultPolicy.inspection.ok, defaultPolicy.inspection.ok ? "" : defaultPolicy.inspection.reason).toBe(true);

  const noQualityBootstrap = slowBootstrapJson({ quality: undefined });
  const noQualityCase = slowValidCase({
    bootstrap: noQualityBootstrap,
    sourceFiles: ["src/a.ts", "src/a.test.ts"],
  });
  const noQuality = await inspectSlow({
    base: {},
    candidate: noQualityCase.candidate,
  });
  expect(noQuality.inspection.ok, noQuality.inspection.ok ? "" : noQuality.inspection.reason).toBe(true);
  if (noQuality.inspection.ok) expect(noQuality.inspection.scope).toEqual(["src/a.ts"]);

  const customCorpus = slowBootstrapJson({
    quality: {
      duplication: { corpus: "lib/**/*.ts" },
      mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: [] },
    },
  });
  const customCorpusCase = slowValidCase({
    bootstrap: customCorpus,
    hashDuplicationCorpus: "lib/**/*.ts",
  });
  const corpus = await inspectSlow({
    base: {},
    candidate: customCorpusCase.candidate,
  });
  expect(corpus.inspection.ok, corpus.inspection.ok ? "" : corpus.inspection.reason).toBe(true);

  const badCorpus = slowBootstrapJson({
    quality: {
      duplication: { corpus: 42 },
      mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: [] },
    },
  });
  const badCorpusCase = slowValidCase({ bootstrap: badCorpus });
  const badCorpusResult = await inspectSlow({
    base: {},
    candidate: badCorpusCase.candidate,
  });
  expect(badCorpusResult.inspection.ok, badCorpusResult.inspection.ok ? "" : badCorpusResult.inspection.reason).toBe(
    true,
  );
});

test("G6 slow-lane inspection implements declared scope matching and rejects non-regular scope entries", async () => {
  const runScope = async (patterns: string[], paths: string[]) => {
    const bootstrap = slowBootstrapJson({
      quality: { mutation: { scope: patterns, critical: [] } },
    });
    const hash = slowLaneHash({
      tools: { stryker: "10.1.1", typescript: "5.9.3" },
      policies: { ".superman/ci/bootstrap.json": bootstrap },
      mutationScope: patterns,
    });
    const candidate: SlowGitTree = {
      ".superman/ci/bootstrap.json": { content: bootstrap },
      "superman.ratchet.json": { content: slowRatchetJson(hash) },
    };
    for (const path of paths) candidate[path] = { content: "export const x = 1;\n" };
    const result = await inspectSlow({ base: {}, candidate });
    expect(result.inspection.ok, result.inspection.ok ? "" : result.inspection.reason).toBe(true);
    return result.inspection.ok ? result.inspection.scope : [];
  };

  expect(await runScope(["src/**/*.ts"], ["src/z.ts", "src/a.ts", "src/m.ts", "src/c.js", "lib/d.ts"])).toEqual([
    "src/a.ts",
    "src/m.ts",
    "src/z.ts",
  ]);
  expect(
    await runScope(
      ["src/**/*.ts", "!**/*.test.ts"],
      ["src/a.ts", "src/b.test.ts", "src/deep/c.test.ts", "src/deep/d.ts"],
    ),
  ).toEqual(["src/a.ts", "src/deep/d.ts"]);
  expect(
    await runScope(
      ["src/**/*.ts", "lib/**/*.ts", "!**/*.test.ts"],
      ["src/a.ts", "lib/b.ts", "src/c.test.ts", "lib/d.test.ts", "other/e.ts"],
    ),
  ).toEqual(["lib/b.ts", "src/a.ts"]);
  expect(await runScope(["!src/a.ts"], ["src/a.ts", "src/b.ts"])).toEqual([]);
  expect(await runScope(["src/weird.ts!"], ["src/weird.ts!"])).toEqual(["src/weird.ts!"]);

  const nonRegularScope = await inspectSlow({
    base: {},
    candidate: {
      ".superman/ci/bootstrap.json": { content: slowBootstrapJson() },
      "src/a.ts": { mode: "100600", content: SRC_A },
    },
  });
  expect(nonRegularScope.inspection).toEqual({
    ok: false,
    kind: "policy-refusal",
    reason: "G6: declared mutation scope entry must be a regular file: src/a.ts (mode 100600)",
  });
});

test("G6 slow-lane inspection enforces blob size failures and missing scope sizes", async () => {
  const valid = slowValidCase();
  const sizeFailure = await inspectSlow({
    base: {},
    candidate: valid.candidate,
    sizesReply: { status: 128, stderr: "boom" },
  });
  expect(sizeFailure.inspection).toEqual({
    ok: false,
    kind: "tool-error",
    reason: `G6: failed to read Git blob sizes at ${MERGE_SHA}: boom`,
  });

  const malformedSizes = await inspectSlow({
    base: {},
    candidate: valid.candidate,
    sizesReply: { stdout: "not-a-tree-record" },
  });
  expect(malformedSizes.inspection).toEqual({
    ok: false,
    kind: "tool-error",
    reason: `G6: malformed git ls-tree output for ${MERGE_SHA}`,
  });

  const missingSizeTree: SlowGitTree = {
    ".superman/ci/bootstrap.json": { content: slowBootstrapJson() },
  };
  const missingScopeSize = await inspectSlow({
    base: {},
    candidate: {
      ...valid.candidate,
      "src/a.ts": { content: SRC_A, size: 0 },
    },
    sizesReply: { stdout: slowGitTreeOutput(missingSizeTree, true) },
  });
  expect(missingScopeSize.inspection).toEqual({
    ok: false,
    kind: "tool-error",
    reason: "G6: missing or invalid Git blob size for src/a.ts",
  });
});

function slowRefreshCtx(
  dir: string,
  host: StageMutationContext["host"],
  ratchet: { base: Record<string, unknown>; candidate: Record<string, unknown> },
  files: string[],
  sizes: ReadonlyMap<string, number>,
  overrides: Partial<StageMutationContext> = {},
): StageMutationContext {
  return makeCtx(dir, host, {
    stage: "ci",
    mutationLane: "slow",
    branch: "spec/demo-102",
    policyInputs: [],
    baseFiles: [...files, "superman.ratchet.json"],
    candidateFiles: [...files, "superman.ratchet.json"],
    changedFiles: ["superman.ratchet.json"],
    mutationPolicy: { scope: ["src/**/*.ts", "!**/*.test.ts"], budget: 1, critical: [] },
    readGitBlob: ratchetBlobReader(ratchet.base, ratchet.candidate),
    readTreeBlobSizes: async () => ({ ok: true, sizes }),
    ...overrides,
  });
}

function slowShardRun(
  ctx: StageMutationContext,
  controls: {
    mutationShard: { shardIndex: number; shardCount: number };
    shardLegOrder: readonly string[];
  },
) {
  return executeStageG6({ ...ctx, ...controls });
}

test("G6 slow-lane tightening fails closed on unreadable diffs and filters changed/new files to owned shards", async () => {
  const failedDir = setupRepo();
  const failedRatchet = tighteningSlowRatchet();
  const { host: failedHost, calls: failedCalls } = makeHost(failedDir);
  const failed = await slowShardRun(
    {
      ...slowRefreshCtx(failedDir, failedHost, failedRatchet, ["src/a.ts"], new Map([["src/a.ts", 100]]), {
        changedFiles: ["src/a.ts"],
        readUnifiedDiff: async () => undefined,
      }),
    },
    {
      mutationShard: { shardIndex: 0, shardCount: 1 },
      shardLegOrder: runtimeShardLegOrder(),
    },
  );
  expect(failed.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "incomplete-report",
    reason: "G6: cannot read the unified diff of changed file src/a.ts",
  });
  expect(failed.quality?.shard).toMatchObject({
    shardIndex: 0,
    shardCount: 1,
    changedLineChecked: true,
    changedOwnedFiles: [],
    newOwnedFiles: [],
    changedLineBlockingSurvivors: 0,
  });
  expect(failedCalls.some((call) => call.args.includes("stryker"))).toBe(false);

  const dir = setupRepo();
  writeFile(dir, "src/b.ts", SRC_B);
  writeFile(dir, "src/new.ts", "export const generated = 1;\n");
  const ratchet = tighteningSlowRatchet();
  const { host } = makeHost(dir);
  const sizes = new Map([
    ["src/a.ts", 100],
    ["src/b.ts", 1],
    ["src/new.ts", 10],
  ]);
  const filtered = await slowShardRun(
    slowRefreshCtx(dir, host, ratchet, ["src/a.ts", "src/b.ts", "src/new.ts"], sizes, {
      baseFiles: ["src/a.ts", "src/b.ts", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "src/b.ts", "src/new.ts", "superman.ratchet.json"],
      changedFiles: ["src/a.ts", "src/b.ts", "src/new.ts"],
      readUnifiedDiff: async (file) =>
        file === "src/a.ts" || file === "src/b.ts" ? "@@ -1,0 +2,1 @@\n+  const added = 1;\n" : undefined,
    }),
    {
      mutationShard: { shardIndex: 0, shardCount: 2 },
      shardLegOrder: runtimeShardLegOrder(),
    },
  );
  expect(filtered.result.status, filtered.result.reason).toBe("pass");
  expect(filtered.quality?.shard).toMatchObject({
    shardIndex: 0,
    shardCount: 2,
    changedLineChecked: true,
    changedOwnedFiles: ["src/a.ts"],
    newOwnedFiles: [],
    changedLineBlockingSurvivors: 0,
  });
});

test("G6 slow-lane tightening treats named-fault mutants according to intendedKill", async () => {
  const campaign = (faultCase: string) =>
    JSON.stringify({
      version: 1,
      root: "src",
      groups: [
        {
          id: "grp-a",
          case: "test/a.test.ts",
          name: "add",
          platform: "all",
          spans: [
            {
              module: "a.ts",
              anchor: "return a + b;",
              faults: [
                {
                  replaced: "a + b",
                  mutatorName: "ArithmeticOperator",
                  replacement: "a - b",
                  case: faultCase,
                },
              ],
            },
          ],
        },
      ],
    });
  const run = async (faultCase: string) => {
    const dir = setupRepo();
    writeFile(dir, ".superman/ci/critical-campaign.json", campaign(faultCase));
    const ratchet = tighteningSlowRatchet();
    const { host } = makeHost(dir);
    return slowShardRun(
      slowRefreshCtx(dir, host, ratchet, ["src/a.ts"], new Map([["src/a.ts", 100]]), {
        changedFiles: ["src/a.ts"],
        readUnifiedDiff: async () => "@@ -1,0 +2,1 @@\n+  const added = 1;\n",
      }),
      {
        mutationShard: { shardIndex: 0, shardCount: 1 },
        shardLegOrder: runtimeShardLegOrder(),
      },
    );
  };

  const intended = await run("adds numbers");
  expect(intended.result.status, intended.result.reason).toBe("pass");
  expect(intended.quality?.shard).toMatchObject({ changedLineBlockingSurvivors: 0 });

  const unintended = await run("other case");
  expect(unintended.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "critical-survivor",
    reason: "G6: 1 unresolved critical or named-fault mutant(s) during slow shard verification",
  });
  expect(unintended.quality?.shard).toMatchObject({ changedLineBlockingSurvivors: 1 });
});

test("G6 slow-lane tightening caps blocking survivor summaries at 20", async () => {
  const dir = setupRepo();
  writeFile(dir, "src/new.ts", "export const generatedValue = 1;\n");
  const ratchet = tighteningSlowRatchet();
  const { host } = makeHost(dir, {
    onRun: (_call, parsed): RunHookResult => ({
      mutantsByFile: Object.fromEntries(
        parsed.files.map((file) =>
          file === "src/new.ts"
            ? [
                file,
                Array.from({ length: 22 }, (_, index) =>
                  makeMutant(index + 1, {
                    id: `survivor-${index}`,
                    replacement: `a - b${index}`,
                    status: "Survived",
                    location: { start: { line: 1, column: 1 }, end: { line: 1, column: 10 } },
                  }),
                ),
              ]
            : [file, [makeMutant(100, { status: "Killed" })]],
        ),
      ),
    }),
  });
  const outcome = await slowShardRun(
    slowRefreshCtx(
      dir,
      host,
      ratchet,
      ["src/a.ts", "src/new.ts"],
      new Map([
        ["src/a.ts", 10],
        ["src/new.ts", 100],
      ]),
      {
        baseFiles: ["src/a.ts", "superman.ratchet.json"],
        candidateFiles: ["src/a.ts", "src/new.ts", "superman.ratchet.json"],
        changedFiles: ["src/new.ts"],
      },
    ),
    {
      mutationShard: { shardIndex: 0, shardCount: 1 },
      shardLegOrder: runtimeShardLegOrder(),
    },
  );
  expect(outcome.result.status, outcome.result.reason).toBe("fail");
  expect(outcome.result.kind, outcome.result.reason).toBe("mutation-survivor");
  expect(outcome.result.reason).toBe("G6: 22 unresolved changed-line/new-file mutation survivor(s) in slow shard");
  expect(outcome.result.survivors).toHaveLength(20);
  expect(outcome.quality?.shard).toMatchObject({ changedLineBlockingSurvivors: 22 });
});

test("G6 slow-lane shard handles zero, excluded-only, activation-false, and measurement-failure cases", async () => {
  const zeroSetup = setupMultiFileShardRepo();
  const zeroRatchet = proposedSlowRatchet();
  const zeroHost = makeHost(zeroSetup.dir, {
    onRun: (_call, parsed) => ({
      mutantsByFile: Object.fromEntries(parsed.files.map((file) => [file, []])),
    }),
  });
  const zero = await slowShardRun(
    slowRefreshCtx(zeroSetup.dir, zeroHost.host, zeroRatchet, zeroSetup.files, zeroSetup.sizes),
    {
      mutationShard: { shardIndex: 0, shardCount: 2 },
      shardLegOrder: runtimeShardLegOrder(),
    },
  );
  expect(zero.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "incomplete-report",
    reason: "G6: slow shard measured report discovered 0 mutants for owned files",
  });
  expect(zero.quality?.shard).toMatchObject({
    counts: { Killed: 0, Survived: 0, Timeout: 0, totalMutants: 0, excluded: 0 },
    mutationScore: 100,
  });

  const excludedSetup = setupMultiFileShardRepo();
  const excludedRatchet = proposedSlowRatchet();
  const excludedHost = makeHost(excludedSetup.dir, {
    onRun: (_call, parsed): RunHookResult => ({
      mutantsByFile: Object.fromEntries(
        parsed.files.map((file) => [
          file,
          [
            {
              id: `excluded-${file}`,
              mutatorName: "StringLiteral",
              replacement: '""',
              location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
              status: "Ignored",
              statusReason: 'Ignored because of excluded mutation "StringLiteral"',
            },
          ],
        ]),
      ),
    }),
  });
  const excluded = await slowShardRun(
    slowRefreshCtx(excludedSetup.dir, excludedHost.host, excludedRatchet, excludedSetup.files, excludedSetup.sizes),
    {
      mutationShard: { shardIndex: 0, shardCount: 2 },
      shardLegOrder: runtimeShardLegOrder(),
    },
  );
  expect(excluded.result.status, excluded.result.reason).toBe("pass");
  expect(excluded.quality?.shard).toMatchObject({
    counts: { Killed: 0, Survived: 0, Timeout: 0, totalMutants: 0, excluded: expect.any(Number) },
    mutationScore: 100,
  });
  expect(excluded.quality?.controls).toEqual({
    discoveryPassed: true,
    activationPassed: true,
    attributionPassed: true,
  });
  expect(excluded.result.rawCounts).toMatchObject({ excluded: expect.any(Number), totalMutants: 0 });

  const activationSetup = setupMultiFileShardRepo();
  writeCampaign(activationSetup.dir, "grp-missing", "missing.ts");
  const activationRatchet = proposedSlowRatchet();
  const activationHost = makeHost(activationSetup.dir);
  const activation = await slowShardRun(
    slowRefreshCtx(
      activationSetup.dir,
      activationHost.host,
      activationRatchet,
      activationSetup.files,
      activationSetup.sizes,
    ),
    {
      mutationShard: { shardIndex: 0, shardCount: 2 },
      shardLegOrder: runtimeShardLegOrder(),
    },
  );
  expect(activation.result.status, activation.result.reason).toBe("pass");
  expect(activation.quality?.controls).toEqual({
    discoveryPassed: true,
    activationPassed: false,
    attributionPassed: false,
  });

  const failureSetup = setupMultiFileShardRepo();
  const failureRatchet = proposedSlowRatchet();
  const failureHost = makeHost(failureSetup.dir, {
    onRun: () => ({ status: 1, stderr: "slow shard crashed\n" }),
  });
  const failure = await slowShardRun(
    slowRefreshCtx(failureSetup.dir, failureHost.host, failureRatchet, failureSetup.files, failureSetup.sizes),
    {
      mutationShard: { shardIndex: 0, shardCount: 2 },
      shardLegOrder: runtimeShardLegOrder(),
    },
  );
  expect(failure.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "failed-command",
    reason: "G6: Stryker run failed: slow shard crashed",
  });
  expect(failure.quality?.shard).toMatchObject({ shardIndex: 0, shardCount: 2 });
});

test("G6 slow-lane shard handles unconfirmed timeout replay, critical survivors, and empty owned shards", async () => {
  const timeoutSetup = setupMultiFileShardRepo();
  const timeoutRatchet = proposedSlowRatchet();
  const timeoutHost = makeHost(timeoutSetup.dir, {
    onRun: (_call, parsed): RunHookResult => ({
      mutantsByFile: Object.fromEntries(
        parsed.files.map((file, index) => [
          file,
          [
            makeMutant(index + 1, {
              id: `timeout-${file}`,
              status: "Timeout",
              statusReason: "Timed out",
            }),
          ],
        ]),
      ),
    }),
  });
  const timeout = await slowShardRun(
    slowRefreshCtx(timeoutSetup.dir, timeoutHost.host, timeoutRatchet, timeoutSetup.files, timeoutSetup.sizes),
    {
      mutationShard: { shardIndex: 0, shardCount: 2 },
      shardLegOrder: runtimeShardLegOrder(),
    },
  );
  expect(timeout.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "incomplete-report",
  });
  expect(timeout.result.reason).toContain("unexplained mutant timeout");
  expect(timeout.quality?.shard).toMatchObject({ shardIndex: 0, shardCount: 2 });
  expect((timeout.quality?.shard as { counts?: { Timeout?: number } } | undefined)?.counts?.Timeout).toBeGreaterThan(0);

  const critSetup = setupMultiFileShardRepo();
  writeCampaign(critSetup.dir, "grp-f0", "f0.ts");
  const critRatchet = proposedSlowRatchet();
  const critHost = makeHost(critSetup.dir, {
    onRun: (_call, parsed) => ({
      mutantsByFile: Object.fromEntries(
        parsed.files.map((file, index) => [
          file,
          [makeMutant(index + 1, { status: file === "src/f0.ts" ? "Survived" : "Killed" })],
        ]),
      ),
    }),
  });
  const crit = await slowShardRun(
    slowRefreshCtx(critSetup.dir, critHost.host, critRatchet, critSetup.files, critSetup.sizes),
    {
      mutationShard: { shardIndex: 0, shardCount: 1 },
      shardLegOrder: runtimeShardLegOrder(),
    },
  );
  expect(crit.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "critical-survivor",
    reason: "G6: 1 unresolved critical or named-fault mutant(s) during slow shard verification",
  });
  expect(crit.quality?.shard).toMatchObject({ shardIndex: 0, shardCount: 1 });

  const emptySetup = setupMultiFileShardRepo();
  const emptyRatchet = proposedSlowRatchet();
  const emptyHost = makeHost(emptySetup.dir);
  const zeroSizes = new Map(emptySetup.files.map((file) => [file, 0]));
  const empty = await slowShardRun(
    slowRefreshCtx(emptySetup.dir, emptyHost.host, emptyRatchet, emptySetup.files, zeroSizes),
    {
      mutationShard: { shardIndex: 1, shardCount: 2 },
      shardLegOrder: runtimeShardLegOrder(),
    },
  );
  expect(empty.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "policy-refusal",
    reason: "G6: slow shard ownedFiles cannot be empty",
  });
  expect(empty.quality?.shard).toMatchObject({ shardIndex: 1, shardCount: 2, ownedFiles: [] });
});

test("G6 slow-lane refresh without tightening omits changed-line provenance fields", async () => {
  const setup = setupMultiFileShardRepo();
  const ratchet = proposedSlowRatchet();
  const host = makeHost(setup.dir);
  const outcome = await slowShardRun(slowRefreshCtx(setup.dir, host.host, ratchet, setup.files, setup.sizes), {
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: runtimeShardLegOrder(),
  });
  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  const shard = outcome.quality?.shard as Record<string, unknown> | undefined;
  expect(shard).not.toHaveProperty("changedLineChecked");
  expect(shard).not.toHaveProperty("changedOwnedFiles");
  expect(shard).not.toHaveProperty("newOwnedFiles");
  expect(shard).not.toHaveProperty("changedLineBlockingSurvivors");
});

test("G6 shard arguments require mutation-shard, reject nightly parameters, and gate ci to the slow lane", async () => {
  const dir = setupRepo();
  const rejected = [
    { shardLegOrder: ["linux-x64"] },
    { shardLeg: ["linux-x64"] },
    { legOrder: ["linux-x64"] },
    { shardWeights: [1] },
  ] as unknown as Partial<StageMutationContext>[];
  for (const params of rejected) {
    const outcome = await executeStageG6(makeCtx(dir, makeHost(dir).host, params));
    expect(outcome.result).toEqual({
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      reason: "G6: --shard-leg and --shard-weights require --mutation-shard",
    });
  }

  const nightlyParams = await slowShardRun(
    makeCtx(dir, makeHost(dir).host, {
      stage: "nightly",
      branch: "main",
      shardWeights: [1, 1],
    } as unknown as Partial<StageMutationContext>),
    { mutationShard: { shardIndex: 0, shardCount: 2 }, shardLegOrder: runtimeShardLegOrder() },
  );
  expect(nightlyParams.result).toEqual({
    gate: "G6",
    status: "fail",
    kind: "policy-refusal",
    reason: "G6: --shard-leg and --shard-weights are not permitted on gate nightly",
  });

  const ciFast = await slowShardRun(makeCtx(dir, makeHost(dir).host, { stage: "ci", mutationLane: "fast" }), {
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: runtimeShardLegOrder(),
  });
  expect(ciFast.result).toEqual({
    gate: "G6",
    status: "fail",
    kind: "policy-refusal",
    reason: "G6: --mutation-shard on gate ci requires --mutation-lane slow",
  });

  const prePr = await slowShardRun(makeCtx(dir, makeHost(dir).host, { stage: "pre-pr", mutationLane: "slow" }), {
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: runtimeShardLegOrder(),
  });
  expect(prePr.result).toEqual({
    gate: "G6",
    status: "fail",
    kind: "policy-refusal",
    reason: "G6: --mutation-shard is only permitted on the nightly stage or gate ci --gate G6 --mutation-lane slow",
  });

  const invalidSpec = await slowShardRun(makeCtx(dir, makeHost(dir).host, { stage: "ci", mutationLane: "slow" }), {
    mutationShard: { shardIndex: 2, shardCount: 2 },
    shardLegOrder: runtimeShardLegOrder(),
  });
  expect(invalidSpec.result).toEqual({
    gate: "G6",
    status: "fail",
    kind: "policy-refusal",
    reason: "G6: invalid --mutation-shard specification",
  });
});

test("G6 slow-lane engine validation accepts Stryker declarations and refuses missing or non-Stryker engines", async () => {
  const runSlow = async (overrides: Partial<StageMutationContext>, expectPass: boolean) => {
    const setup = setupMultiFileShardRepo();
    const ratchet = proposedSlowRatchet();
    const { host } = makeHost(setup.dir);
    return slowShardRun(slowRefreshCtx(setup.dir, host, ratchet, setup.files, setup.sizes, overrides), {
      mutationShard: { shardIndex: 0, shardCount: 2 },
      shardLegOrder: runtimeShardLegOrder(),
    }).then((outcome) => {
      if (expectPass) expect(outcome.result.status, outcome.result.reason).toBe("pass");
      return outcome;
    });
  };

  await runSlow({ mutationEngine: "stryker", env: { SUPERMAN_MUTATION_ENGINE: "stryker" } }, true);
  await runSlow(
    {
      mutationEngine: "stryker",
      mutationEngines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }],
    },
    true,
  );
  await runSlow(
    {
      mutationEngines: [
        { language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] },
        { language: "rust", tool: "muex", scope: ["src/**/*.rs"], options: [] },
      ],
    },
    true,
  );

  const declarationRefusal = await runSlow(
    {
      mutationEngine: "stryker",
      mutationEngines: [{ language: "ts", tool: "muex", scope: ["src/**/*.ts"], options: [] }],
    },
    false,
  );
  expect(declarationRefusal.result).toEqual({
    gate: "G6",
    status: "fail",
    kind: "policy-refusal",
    reason: "G6: --mutation-shard requires a Stryker declaration in gates.mutation.engines",
  });

  const missingEngine = await runSlow(
    { mutationEngines: [{ language: "ts", status: "n/a", reason: "deferred" }] },
    false,
  );
  expect(missingEngine.result).toEqual({
    gate: "G6",
    status: "fail",
    kind: "policy-refusal",
    reason: "G6: --mutation-shard requires an effective Stryker mutation engine",
  });

  const multipleNonStryker = await runSlow(
    {
      mutationEngines: [
        { language: "ts", tool: "muex", scope: ["src/**/*.ts"], options: [] },
        { language: "rust", tool: "cargo-mutants", scope: ["src/**/*.rs"], options: [] },
      ],
    },
    false,
  );
  expect(multipleNonStryker.result).toEqual({
    gate: "G6",
    status: "fail",
    kind: "policy-refusal",
    reason: "G6: --mutation-shard requires an effective Stryker mutation engine",
  });

  const invalidWeightsSetup = setupMultiFileShardRepo();
  const invalidWeightsRatchet = proposedSlowRatchet();
  const invalidWeightsHost = makeHost(invalidWeightsSetup.dir);
  const invalidWeights = await executeStageG6({
    ...slowRefreshCtx(
      invalidWeightsSetup.dir,
      invalidWeightsHost.host,
      invalidWeightsRatchet,
      invalidWeightsSetup.files,
      invalidWeightsSetup.sizes,
    ),
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: runtimeShardLegOrder(),
    shardWeights: [1],
  } as unknown as StageMutationContext);
  expect(invalidWeights.result).toMatchObject({
    gate: "G6",
    status: "fail",
    kind: "policy-refusal",
    reason: "G6: mutation shard weight count 1 does not match shard count 2",
  });
});

test("G6 nightly shard keeps the nightly deadline and routes mutation engines through the seam", async () => {
  const setup = setupMultiFileShardRepo();
  const { host } = makeHost(setup.dir);
  const nightly = await executeStageG6({
    ...makeCtx(setup.dir, host, {
      stage: "nightly",
      branch: "main",
      baseFiles: setup.files,
      candidateFiles: setup.files,
      changedFiles: [],
      readTreeBlobSizes: async () => ({ ok: true, sizes: setup.sizes }),
    }),
    mutationShard: { shardIndex: 0, shardCount: 3 },
  });
  expect(nightly.result.status, nightly.result.reason).toBe("pass");
  expect(nightly.quality?.shard).toMatchObject({
    deadlineMs: 3_000_000,
    jobCapMs: 3_600_000,
    dryRunSkipped: true,
  });

  const seamDir = setupRepo();
  const seamHost = makeHost(seamDir);
  const seam = await executeStageG6({
    ...makeCtx(seamDir, seamHost.host, {
      stage: "nightly",
      branch: "main",
      detectedLanguages: ["ts"],
      mutationEngines: [{ language: "ts", status: "n/a", reason: "deferred" }],
    }),
    mutationShard: { shardIndex: 0, shardCount: 2 },
  });
  expect(seam.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(seam.result.reason).toContain("deferred");
});

test("evaluateFullStageQuality uses an explicit leg when a sharded stage is not gate ci", async () => {
  const dir = makeDir("superman-g6s-stage-quality-");
  const runtimeLeg = `${process.platform}-${process.arch}`;
  const explicitLeg = runtimeLeg === "linux-x64" ? "darwin-arm64" : "linux-x64";
  const outcome = await evaluateFullStageQuality({
    root: dir,
    stage: "nightly",
    baseSha: BASE_SHA,
    evaluatedSha: MERGE_SHA,
    branch: "feature",
    leg: explicitLeg,
    mutationShard: { shardIndex: 0, shardCount: 2 },
    env: {},
    now: () => new Date(FIXED_TIME),
  });
  expect(outcome.code).toBe(1);
  expect(outcome.executionIdentity.leg).toBe(explicitLeg);
});

test("G6 parseBootstrapMutationPolicy validates critical entries, selection, concurrency, and budget", async () => {
  const critical = [
    { id: "c1", module: "src/a.ts", case: "test/a.test.ts", runner: "vitest" },
    { id: "c2", module: "src/b.ts", case: "test/b.test.ts", runner: "node-test" },
  ];
  const valid = await parseBootstrapMutationPolicy({
    critical,
    pullRequestScope: ["src/**/*.ts"],
    pullRequestSelection: "changed-hunks",
    concurrency: 4,
    budget: 300,
  });
  expect(valid.ok).toBe(true);
  if (valid.ok) {
    expect(valid.policy).toMatchObject({
      scope: ["src/**/*.ts", "!**/*.test.ts"],
      pullRequestScope: ["src/**/*.ts"],
      pullRequestSelection: "changed-hunks",
      concurrency: 4,
      budget: 300,
      critical,
    });
  }

  const malformedEntries: unknown[] = [
    null,
    {},
    { id: "", module: "src/a.ts", case: "test/a.test.ts", runner: "vitest" },
    { id: "c1", module: "", case: "test/a.test.ts", runner: "vitest" },
    { id: "c1", module: "src/a.ts", case: "", runner: "vitest" },
    { id: "c1", module: "src/a.ts", case: "test/a.test.ts", runner: "other" },
  ];
  for (const entry of malformedEntries) {
    expect(await parseBootstrapMutationPolicy({ critical: [entry] })).toEqual({
      ok: false,
      reason: "policy-refusal: malformed quality.mutation.critical entry",
    });
  }

  const selectionOf = async (value: unknown) => {
    const result = await parseBootstrapMutationPolicy({ pullRequestSelection: value });
    return result.ok ? result.policy.pullRequestSelection : "unexpected-failure";
  };
  expect(await selectionOf("changed-hunks")).toBe("changed-hunks");
  expect(await selectionOf("risk-affected")).toBe("risk-affected");
  expect(await selectionOf("changed-files")).toBeUndefined();
  expect(await selectionOf("bogus")).toBeUndefined();
  expect(await selectionOf(undefined)).toBeUndefined();

  const concurrencyOf = async (value: unknown) => {
    const result = await parseBootstrapMutationPolicy({ concurrency: value });
    return result.ok ? result.policy.concurrency : "unexpected-failure";
  };
  expect(await concurrencyOf(4)).toBe(4);
  expect(await concurrencyOf(0)).toBeUndefined();
  expect(await concurrencyOf(-1)).toBeUndefined();
  expect(await concurrencyOf(1.5)).toBeUndefined();
  expect(await concurrencyOf("4")).toBeUndefined();

  const budgetOf = async (value: unknown) => {
    const result = await parseBootstrapMutationPolicy({ budget: value });
    return result.ok ? result.policy.budget : "unexpected-failure";
  };
  expect(await budgetOf(300)).toBe(300);
  expect(await budgetOf("300")).toBeUndefined();
  expect(await budgetOf(undefined)).toBeUndefined();
});

test("G6 inspectQualityRatchet reads policy inputs from disk when not git-only and rejects symlinks", async () => {
  const inspectDisk = async (dir: string, ratchetJson: string, candidateFiles: string[]) =>
    inspectQualityRatchet("G6", {
      root: dir,
      scanRoot: dir,
      evaluatedSha: MERGE_SHA,
      baseSha: BASE_SHA,
      branch: "spec/demo-102",
      baseFiles: candidateFiles,
      candidateFiles,
      policyInputs: [],
      tools: { stryker: "10.1.1", typescript: "5.9.3" },
      mutationPolicy: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: [] },
      readGitBlob: async (_sha, path) => (path === "superman.ratchet.json" ? ratchetJson : undefined),
    });

  const regularDir = makeDir("superman-ratchet-disk-");
  const policyText = '{"minTokens":50}';
  writeFile(regularDir, ".jscpd.json", policyText);
  const regularHash = slowLaneHash({
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    policies: { ".jscpd.json": policyText },
    policyModes: { ".jscpd.json": "100644" },
  });
  const regularFiles = [".jscpd.json", "superman.ratchet.json"];
  const regular = await inspectDisk(regularDir, slowRatchetJson(regularHash), regularFiles);
  expect(regular.ok, regular.ok ? "" : regular.result.reason).toBe(true);

  const executableDir = makeDir("superman-ratchet-disk-");
  writeFile(executableDir, ".jscpd.json", policyText);
  chmodSync(join(executableDir, ".jscpd.json"), 0o755);
  const executableHash = slowLaneHash({
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    policies: { ".jscpd.json": policyText },
    policyModes: { ".jscpd.json": "100755" },
  });
  const executable = await inspectDisk(executableDir, slowRatchetJson(executableHash), regularFiles);
  expect(executable.ok, executable.ok ? "" : executable.result.reason).toBe(true);

  const symlinkDir = makeDir("superman-ratchet-disk-");
  writeFile(symlinkDir, ".jscpd-target.json", policyText);
  symlinkSync(".jscpd-target.json", join(symlinkDir, ".jscpd.json"));
  const symlink = await inspectDisk(symlinkDir, slowRatchetJson("0".repeat(64)), regularFiles);
  expect(symlink).toEqual({
    ok: false,
    result: {
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      reason: "G6: quality policy input must be a regular file, not a symlink: .jscpd.json",
    },
  });

  const missingDir = makeDir("superman-ratchet-disk-");
  const missing = await inspectDisk(missingDir, slowRatchetJson("0".repeat(64)), regularFiles);
  expect(missing).toMatchObject({
    ok: false,
    result: {
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      reason: "G6: quality policy input is missing from the candidate: .jscpd.json; Gate 1 baseline refresh required",
    },
  });

  const checkerDir = makeDir("superman-ratchet-disk-");
  const checkerText = "export const checker = 1;\n";
  const replayText = "export const replay = 1;\n";
  const fixedTexts = slowFixedPolicyTexts();
  writeFile(checkerDir, ".superman/deno-bootstrap/quality.ts", checkerText);
  writeFile(checkerDir, ".superman/deno-bootstrap/replay.ts", replayText);
  for (const [path, text] of Object.entries(fixedTexts)) writeFile(checkerDir, path, text);
  const checkerHex = createHash("sha256").update(checkerText).digest("hex");
  const replayHex = createHash("sha256").update(replayText).digest("hex");
  const checkerHash = slowLaneHash({
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    policies: fixedTexts,
    checker: checkerHex,
    snapshotRunner: replayHex,
  });
  const checker = await inspectDisk(checkerDir, slowRatchetJson(checkerHash), ["superman.ratchet.json"]);
  expect(checker.ok, checker.ok ? "" : checker.result.reason).toBe(true);
});

test("G6 inspectQualityRatchet reads Git-only checker blobs, handles missing readGitBlobInfo, and falls back to disk ratchet", async () => {
  const dir = makeDir("superman-ratchet-git-");
  const qualityText = "export const qualityChecker = 1;\n";
  const replayText = "export const replayRunner = 1;\n";
  const fixedTexts = slowFixedPolicyTexts();
  const checkerHex = createHash("sha256").update(qualityText).digest("hex");
  const replayHex = createHash("sha256").update(replayText).digest("hex");
  const gitHash = slowLaneHash({
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    policies: fixedTexts,
    checker: checkerHex,
    snapshotRunner: replayHex,
  });
  const gitRatchet = slowRatchetJson(gitHash);
  const gitOnly = await inspectQualityRatchet("G6", {
    root: dir,
    scanRoot: dir,
    evaluatedSha: MERGE_SHA,
    baseSha: BASE_SHA,
    branch: "spec/demo-102",
    baseFiles: ["superman.ratchet.json"],
    candidateFiles: ["superman.ratchet.json"],
    policyInputs: [],
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    mutationPolicy: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: [] },
    readGitBlob: async (_sha: string, path: string) => (path === "superman.ratchet.json" ? gitRatchet : undefined),
    readGitBlobInfo: async (_sha: string, path: string) => {
      if (path === ".superman/deno-bootstrap/quality.ts") return { content: qualityText, mode: "100644" };
      if (path === ".superman/deno-bootstrap/replay.ts") return { content: replayText, mode: "100644" };
      if (Object.hasOwn(fixedTexts, path)) return { content: fixedTexts[path], mode: "100644" };
      return undefined;
    },
    gitOnly: true,
  } as unknown as Parameters<typeof inspectQualityRatchet>[1]);
  expect(gitOnly.ok, gitOnly.ok ? "" : gitOnly.result.reason).toBe(true);

  const policyMissing = await inspectQualityRatchet("G6", {
    root: dir,
    scanRoot: dir,
    evaluatedSha: MERGE_SHA,
    baseSha: BASE_SHA,
    branch: "spec/demo-102",
    baseFiles: ["stryker.config.json", "superman.ratchet.json"],
    candidateFiles: ["stryker.config.json", "superman.ratchet.json"],
    policyInputs: [],
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    mutationPolicy: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: [] },
    readGitBlob: async (_sha: string, path: string) =>
      path === "superman.ratchet.json" ? slowRatchetJson("0".repeat(64)) : '{"testRunner":"vitest"}',
    gitOnly: true,
  } as unknown as Parameters<typeof inspectQualityRatchet>[1]);
  expect(policyMissing).toMatchObject({
    ok: false,
    result: {
      gate: "G6",
      status: "fail",
      kind: "policy-refusal",
      reason:
        "G6: quality policy input is missing from the candidate: stryker.config.json; Gate 1 baseline refresh required",
    },
  });

  const diskHash = slowLaneHash({
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    policies: {},
  });
  const diskDir = makeDir("superman-ratchet-disk-fallback-");
  writeFile(diskDir, "superman.ratchet.json", slowRatchetJson(diskHash));
  const diskFallback = await inspectQualityRatchet("G6", {
    root: diskDir,
    scanRoot: diskDir,
    evaluatedSha: MERGE_SHA,
    baseSha: BASE_SHA,
    branch: "spec/demo-102",
    baseFiles: ["superman.ratchet.json"],
    candidateFiles: ["superman.ratchet.json"],
    policyInputs: [],
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    mutationPolicy: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: [] },
    readGitBlob: async () => undefined,
  });
  expect(diskFallback.ok, diskFallback.ok ? "" : diskFallback.result.reason).toBe(true);
  expect(diskFallback.ok ? diskFallback.ratchet.proposed : undefined).toBeDefined();

  const notCandidate = await inspectQualityRatchet("G6", {
    root: diskDir,
    scanRoot: diskDir,
    evaluatedSha: MERGE_SHA,
    baseSha: BASE_SHA,
    branch: "spec/demo-102",
    baseFiles: ["src/a.ts"],
    candidateFiles: ["src/a.ts"],
    policyInputs: [],
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    mutationPolicy: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: [] },
    readGitBlob: async () => undefined,
  });
  expect(notCandidate.ok).toBe(true);
  expect(notCandidate.ok ? notCandidate.ratchet.proposed : "unexpected").toBeUndefined();
});

test("G6 slow-lane tightened files are sorted and whole-scope selection sorts candidate files", async () => {
  const dir = setupRepo();
  writeFile(dir, "src/b.ts", SRC_B);
  const ratchet = tighteningSlowRatchet();
  const { host } = makeHost(dir);
  const sortedTightening = await slowShardRun(
    slowRefreshCtx(
      dir,
      host,
      ratchet,
      ["src/a.ts", "src/b.ts"],
      new Map([
        ["src/a.ts", 1],
        ["src/b.ts", 2],
      ]),
      {
        baseFiles: ["src/b.ts", "src/a.ts", "superman.ratchet.json"],
        candidateFiles: ["src/b.ts", "src/a.ts", "superman.ratchet.json"],
        changedFiles: ["src/b.ts", "src/a.ts"],
        readUnifiedDiff: async (file) =>
          file === "src/a.ts" || file === "src/b.ts" ? "@@ -1,0 +2,1 @@\n+  const added = 1;\n" : undefined,
      },
    ),
    { mutationShard: { shardIndex: 0, shardCount: 1 }, shardLegOrder: runtimeShardLegOrder() },
  );
  expect(sortedTightening.result.status, sortedTightening.result.reason).toBe("pass");
  expect(sortedTightening.quality?.shard).toMatchObject({
    changedOwnedFiles: ["src/a.ts", "src/b.ts"],
    newOwnedFiles: [],
  });

  const hash = computeTestRatchetHash();
  const proposed = {
    base: { jscpdPct: 0, mutationScore: 50, qualityInputsHash: "1".repeat(64) },
    candidate: { jscpdPct: 0, mutationScore: 100, qualityInputsHash: hash, decision: "gate1#1" },
  };
  const { host: proposedHost, calls } = makeHost(dir);
  const wholeScope = await executeStageG6(
    makeCtx(dir, proposedHost, {
      branch: "spec/demo-102",
      policyInputs: [],
      baseFiles: ["src/b.ts", "src/a.ts", "superman.ratchet.json"],
      candidateFiles: ["src/b.ts", "src/a.ts", "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      readGitBlob: ratchetBlobReader(proposed.base, proposed.candidate),
    }),
  );
  expect(wholeScope.result.status, wholeScope.result.reason).toBe("pass");
  expect(wholeScope.quality).toMatchObject({
    existingFiles: ["src/a.ts", "src/b.ts"],
    existingSelectors: ["src/a.ts", "src/b.ts"],
  });
  expect(
    parseSelectors(
      calls.find((call) => call.args.includes("stryker") && !call.args.includes("--dryRunOnly"))?.args ?? [],
    ).files,
  ).toEqual(["src/a.ts", "src/b.ts"]);
});

test("G6 ci seam routing applies when no mutation shard is requested", async () => {
  const dir = setupRepo();
  const { host } = makeHost(dir);
  const seam = await executeStageG6(
    makeCtx(dir, host, {
      stage: "ci",
      branch: "main",
      detectedLanguages: ["ts"],
      mutationEngines: [{ language: "ts", status: "n/a", reason: "deferred" }],
    }),
  );
  expect(seam.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(seam.result.reason).toContain("deferred");
});

test("evaluateFullStageQuality rejects malformed bootstrap mutation policy in preflight", async () => {
  const dir = makeDir("superman-g6s-invalid-policy-");
  const toolAssets = JSON.stringify({
    deno: {
      version: "2.9.9",
      status: "accepted",
      approval: "gate1#1",
      "linux-x64": {
        url: "https://github.com/denoland/deno/releases/download/v2.9.9/deno.zip",
        sha256: "a".repeat(64),
      },
      "linux-arm64": {
        url: "https://github.com/denoland/deno/releases/download/v2.9.9/deno.zip",
        sha256: "a".repeat(64),
      },
      "darwin-arm64": {
        url: "https://github.com/denoland/deno/releases/download/v2.9.9/deno.zip",
        sha256: "a".repeat(64),
      },
    },
  });
  writeFile(
    dir,
    ".superman/ci/bootstrap.json",
    JSON.stringify({
      version: 1,
      tools: { stryker: "10.1.1", typescript: "5.9.3" },
      quality: { mutation: { legacyInputs: [], critical: "not-an-array" } },
    }),
  );
  writeFile(dir, ".superman/ci/tool-assets.json", toolAssets);
  const { host } = responderHost(
    [
      [
        ({ program, args }) => program === "git" && args[0] === "ls-tree" && args.includes("--name-only"),
        { stdout: ".superman/ci/bootstrap.json\0.superman/ci/tool-assets.json\0" },
      ],
      [({ program, args }) => program === "git" && args[0] === "diff" && args.includes("--name-only"), { stdout: "" }],
    ],
    dir,
  );
  const outcome = await evaluateFullStageQuality({
    root: dir,
    stage: "ci",
    baseSha: BASE_SHA,
    evaluatedSha: MERGE_SHA,
    branch: "spec/demo-102",
    leg: "linux-x64",
    host,
    env: {},
    now: () => new Date(FIXED_TIME),
  });
  expect(outcome.code).toBe(1);
  expect(outcome.results[0]).toMatchObject({
    gate: "ci",
    status: "fail",
    kind: "policy-refusal",
    reason: "policy-refusal: quality.mutation.critical must be an array",
  });
});

test("ticket 109: re-key passes G6 without Stryker, names both hashes in receipt, and refuses invalid re-keys or /3 refreshes", async () => {
  const dir = setupRepo();
  const hashV3 = computeTestRatchetHash({ pullRequestSelection: "changed-hunks", recipe: 3 });
  const hashV4 = computeTestRatchetHash({ pullRequestSelection: "changed-hunks", recipe: 4 });
  let strykerCalls = 0;
  const host = makeHost(dir, {
    onDryRun: () => {
      strykerCalls += 1;
      return {};
    },
    onRun: () => {
      strykerCalls += 1;
      return { mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Killed" })] } };
    },
  }).host;

  const rekeyHunks = await executeStageG6(
    makeCtx(dir, host, {
      branch: "spec/superman-v0-quality-identity-rekey",
      policyInputs: [],
      baseFiles: ["src/a.ts", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      mutationPolicy: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestScope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestSelection: "changed-hunks",
        budget: 40,
        critical: [],
      },
      readGitBlob: ratchetBlobReader(
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV3 },
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV4, decision: "spec#28" },
      ),
    }),
  );
  expect(strykerCalls).toBe(0);
  expect(rekeyHunks.result.status, rekeyHunks.result.reason).toBe("pass");
  expect(rekeyHunks.result.reason).toContain(hashV3);
  expect(rekeyHunks.result.reason).toContain(hashV4);
  expect(rekeyHunks.quality).toMatchObject({
    qualityInputsHash: hashV4,
    ratchetRekey: {
      fromSchema: "superman.bootstrap-quality/3",
      toSchema: "superman.bootstrap-quality/4",
      fromHash: hashV3,
      toHash: hashV4,
      decision: "spec#28",
    },
  });

  const riskHashV3 = computeTestRatchetHash({ recipe: 3 });
  const riskHashV4 = computeTestRatchetHash({ recipe: 4 });
  const rekeyRisk = await executeStageG6(
    makeCtx(dir, host, {
      branch: "spec/superman-v0-quality-identity-rekey",
      policyInputs: [],
      baseFiles: ["src/a.ts", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      readGitBlob: ratchetBlobReader(
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: riskHashV3 },
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: riskHashV4, decision: "spec#28" },
      ),
    }),
  );
  expect(strykerCalls).toBe(0);
  expect(rekeyRisk.result.status, rekeyRisk.result.reason).toBe("pass");
  expect(rekeyRisk.quality).toMatchObject({
    qualityInputsHash: riskHashV4,
    ratchetRekey: { fromHash: riskHashV3, toHash: riskHashV4, decision: "spec#28" },
  });

  const rekeyTicket = await executeStageG6(
    makeCtx(dir, host, {
      branch: "ticket/demo-109",
      policyInputs: [],
      baseFiles: ["src/a.ts", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      readGitBlob: ratchetBlobReader(
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: riskHashV3 },
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: riskHashV4, decision: "spec#28" },
      ),
    }),
  );
  expect(rekeyTicket.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(strykerCalls).toBe(0);

  const rekeyNoDecision = await executeStageG6(
    makeCtx(dir, host, {
      branch: "spec/superman-v0-quality-identity-rekey",
      policyInputs: [],
      baseFiles: ["src/a.ts", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      readGitBlob: ratchetBlobReader(
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: riskHashV3 },
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: riskHashV4 },
      ),
    }),
  );
  expect(rekeyNoDecision.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(strykerCalls).toBe(0);

  const refreshWithV3 = await executeStageG6(
    makeCtx(dir, host, {
      branch: "spec/superman-v0-refresh-v3",
      policyInputs: [],
      baseFiles: ["src/a.ts", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      readGitBlob: ratchetBlobReader(
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: "0".repeat(64) },
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: riskHashV3, decision: "spec#28" },
      ),
    }),
  );
  expect(refreshWithV3.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(refreshWithV3.result.reason).toContain(riskHashV4);
  expect(strykerCalls).toBe(0);

  const firstBaselineWithV3 = await executeStageG6(
    makeCtx(dir, host, {
      branch: "spec/superman-v0-init-v3",
      policyInputs: [],
      baseFiles: ["src/a.ts"],
      candidateFiles: ["src/a.ts", "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      readGitBlob: async (sha: string, path: string) =>
        path === "superman.ratchet.json" && sha !== BASE_SHA
          ? JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: riskHashV3 })
          : undefined,
    }),
  );
  expect(firstBaselineWithV3.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(firstBaselineWithV3.result.reason).toContain(riskHashV4);
  expect(strykerCalls).toBe(0);

  const rekeyScoreMoved = await executeStageG6(
    makeCtx(dir, host, {
      branch: "spec/superman-v0-quality-identity-rekey",
      policyInputs: [],
      baseFiles: ["src/a.ts", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "superman.ratchet.json"],
      changedFiles: ["superman.ratchet.json"],
      readGitBlob: ratchetBlobReader(
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: riskHashV3 },
        { jscpdPct: 0, mutationScore: 96, qualityInputsHash: riskHashV4, decision: "spec#28" },
      ),
    }),
  );
  expect(strykerCalls).toBeGreaterThan(0);
  expect(rekeyScoreMoved.result.status, rekeyScoreMoved.result.reason).toBe("pass");
  expect(rekeyScoreMoved.quality).toMatchObject({
    qualityInputsHash: riskHashV4,
    baseline: { mutationScore: 96, qualityInputsHash: riskHashV4 },
  });
  expect(rekeyScoreMoved.quality?.ratchetRekey).toBeUndefined();
});

test("ticket 109: receipts and nightly broad audit use the record's recipe (/4 or /3) and /4 without a record", async () => {
  const dir = setupRepo();
  const knipV1 = JSON.stringify({ entry: ["src/a.ts"] });
  const knipV2 = JSON.stringify({ entry: ["src/b.ts"] });
  const policies = ["knip.json"];
  const hashV3 = slowLaneHash({
    tools: { stryker: "10.1.1", typescript: "5.9.3", knip: "6.56.0" },
    policies: { "knip.json": knipV1 },
    recipe: 3,
  });
  const hashV4 = slowLaneHash({
    tools: { stryker: "10.1.1", typescript: "5.9.3" },
    policies: {},
    recipe: 4,
  });

  writeFile(
    dir,
    ".superman/ci/broad-audit-state.json",
    JSON.stringify({
      lastAccepted: { sha: BASE_SHA, completedAt: "2026-12-05T00:00:00.000Z", qualityInputsHash: hashV4 },
    }),
  );
  const { host } = makeHost(dir);
  const v4AuditAfterKnipBump = await executeStageG6(
    makeCtx(dir, host, {
      stage: "nightly",
      policyInputs: policies,
      tools: { stryker: "10.1.1", typescript: "5.9.3", knip: "6.57.0" },
      baseFiles: ["src/a.ts", "knip.json", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "knip.json", "superman.ratchet.json"],
      gateDeclarations: [{ gate: "G6", stage: "nightly", leg: "linux-x64", status: "n/a", reason: "daily" }],
      readGitBlob: async (_sha: string, path: string) => {
        if (path === "knip.json") return knipV2;
        if (path === "superman.ratchet.json") {
          return JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV4 });
        }
        return undefined;
      },
    }),
  );
  expect(v4AuditAfterKnipBump.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(v4AuditAfterKnipBump.broadAudit).toMatchObject({
    applicability: { required: false, requiredQualityInputsHash: hashV4 },
  });

  writeFile(
    dir,
    ".superman/ci/broad-audit-state.json",
    JSON.stringify({
      lastAccepted: { sha: BASE_SHA, completedAt: "2026-12-05T00:00:00.000Z", qualityInputsHash: hashV3 },
    }),
  );
  const v3Audit = await executeStageG6(
    makeCtx(dir, host, {
      stage: "nightly",
      policyInputs: policies,
      tools: { stryker: "10.1.1", typescript: "5.9.3", knip: "6.56.0" },
      baseFiles: ["src/a.ts", "knip.json", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "knip.json", "superman.ratchet.json"],
      gateDeclarations: [{ gate: "G6", stage: "nightly", leg: "linux-x64", status: "n/a", reason: "daily" }],
      readGitBlob: async (_sha: string, path: string) => {
        if (path === "knip.json") return knipV1;
        if (path === "superman.ratchet.json") {
          return JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV3 });
        }
        return undefined;
      },
    }),
  );
  expect(v3Audit.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(v3Audit.broadAudit).toMatchObject({
    applicability: { required: false, requiredQualityInputsHash: hashV3 },
  });

  const v3Measured = await executeStageG6(
    makeCtx(dir, host, {
      stage: "ci",
      policyInputs: policies,
      tools: { stryker: "10.1.1", typescript: "5.9.3", knip: "6.56.0" },
      baseFiles: ["src/a.ts", "knip.json", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "knip.json", "superman.ratchet.json"],
      changedFiles: ["src/a.ts"],
      readGitBlob: async (_sha: string, path: string) => {
        if (path === "knip.json") return knipV1;
        if (path === "superman.ratchet.json") {
          return JSON.stringify({ jscpdPct: 0, mutationScore: 95, qualityInputsHash: hashV3 });
        }
        return undefined;
      },
    }),
  );
  expect(v3Measured.result.status, v3Measured.result.reason).toBe("pass");
  expect(v3Measured.quality?.qualityInputsHash).toBe(hashV3);

  writeFile(
    dir,
    ".superman/ci/broad-audit-state.json",
    JSON.stringify({
      lastAccepted: { sha: BASE_SHA, completedAt: "2026-12-05T00:00:00.000Z", qualityInputsHash: hashV4 },
    }),
  );
  const noRecordAudit = await executeStageG6(
    makeCtx(dir, host, {
      stage: "nightly",
      policyInputs: policies,
      tools: { stryker: "10.1.1", typescript: "5.9.3", knip: "6.56.0" },
      baseFiles: ["src/a.ts", "knip.json"],
      candidateFiles: ["src/a.ts", "knip.json"],
      gateDeclarations: [{ gate: "G6", stage: "nightly", leg: "linux-x64", status: "n/a", reason: "daily" }],
      readGitBlob: async (_sha: string, path: string) => (path === "knip.json" ? knipV1 : undefined),
    }),
  );
  expect(noRecordAudit.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(noRecordAudit.broadAudit).toMatchObject({
    applicability: { required: false, requiredQualityInputsHash: hashV4 },
  });

  const noRecordMissingPolicy = await executeStageG6(
    makeCtx(dir, host, {
      stage: "nightly",
      policyInputs: ["missing-policy.json"],
      tools: { stryker: "10.1.1", typescript: "5.9.3" },
      baseFiles: ["src/a.ts"],
      candidateFiles: ["src/a.ts"],
      readGitBlob: async () => undefined,
    }),
  );
  expect(noRecordMissingPolicy.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(noRecordMissingPolicy.result.reason).toContain("missing from the candidate: missing-policy.json");
});

test("ticket 109: re-key with changed src runs changed-line lane with receipt metadata and handles zero-hunk or deleted-file selectors", async () => {
  const dir = setupRepo();
  const hunksV3 = computeTestRatchetHash({ pullRequestSelection: "changed-hunks", recipe: 3 });
  const hunksV4 = computeTestRatchetHash({ pullRequestSelection: "changed-hunks", recipe: 4 });
  let dryCalls = 0;
  let runCalls = 0;
  const host = makeHost(dir, {
    onDryRun: () => {
      dryCalls += 1;
      return {};
    },
    onRun: () => {
      runCalls += 1;
      return { mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Killed" })] } };
    },
  }).host;

  const mixedRekey = await executeStageG6(
    makeCtx(dir, host, {
      branch: "spec/rekey-with-src-edit",
      policyInputs: [],
      baseFiles: ["src/a.ts", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "superman.ratchet.json"],
      changedFiles: ["src/a.ts", "superman.ratchet.json"],
      mutationPolicy: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestSelection: "changed-hunks",
        budget: 40,
        critical: [],
      },
      readGitBlob: ratchetBlobReader(
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hunksV3 },
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hunksV4, decision: "spec#28" },
      ),
      readUnifiedDiff: async () => "@@ -2,1 +2,1 @@\n-  return a;\n+  return a + b;\n",
    }),
  );
  expect(mixedRekey.result.status, mixedRekey.result.reason).toBe("pass");
  expect(mixedRekey.result.selectionRule).toBe("changed-line (D15)");
  expect(dryCalls).toBeGreaterThan(0);
  expect(runCalls).toBe(1);
  expect(mixedRekey.quality).toMatchObject({
    qualityInputsHash: hunksV4,
    ratchetRekey: { fromHash: hunksV3, toHash: hunksV4, decision: "spec#28" },
  });

  dryCalls = 0;
  runCalls = 0;
  const zeroHunkRekey = await executeStageG6(
    makeCtx(dir, host, {
      branch: "spec/rekey-zero-hunk",
      policyInputs: [],
      baseFiles: ["src/a.ts", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "superman.ratchet.json"],
      changedFiles: ["src/a.ts", "superman.ratchet.json"],
      mutationPolicy: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        pullRequestSelection: "changed-hunks",
        budget: 40,
        critical: [],
      },
      readGitBlob: ratchetBlobReader(
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hunksV3 },
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: hunksV4, decision: "spec#28" },
      ),
      readUnifiedDiff: async () => "@@ -1,1 +0,0 @@\n-export const removed = 1;\n",
    }),
  );
  expect(zeroHunkRekey.result.status, zeroHunkRekey.result.reason).toBe("pass");
  expect(dryCalls).toBe(0);
  expect(runCalls).toBe(0);
  expect(zeroHunkRekey.quality).toMatchObject({
    qualityInputsHash: hunksV4,
    ratchetRekey: { fromHash: hunksV3, toHash: hunksV4, decision: "spec#28" },
  });

  const riskV3 = computeTestRatchetHash({ recipe: 3 });
  const riskV4 = computeTestRatchetHash({ recipe: 4 });
  const deletedOnlyRiskRekey = await executeStageG6(
    makeCtx(dir, host, {
      branch: "spec/rekey-deleted-risk",
      policyInputs: [],
      baseFiles: ["src/deleted.ts", "superman.ratchet.json"],
      candidateFiles: ["superman.ratchet.json"],
      changedFiles: ["src/deleted.ts", "superman.ratchet.json"],
      readGitBlob: ratchetBlobReader(
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: riskV3 },
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: riskV4, decision: "spec#28" },
      ),
    }),
  );
  expect(deletedOnlyRiskRekey.result.status, deletedOnlyRiskRekey.result.reason).toBe("pass");
  expect(dryCalls).toBe(0);
  expect(runCalls).toBe(0);
  expect(deletedOnlyRiskRekey.quality).toMatchObject({
    qualityInputsHash: riskV4,
    ratchetRekey: { fromHash: riskV3, toHash: riskV4, decision: "spec#28" },
  });

  const negatedTestFileRekey = await executeStageG6(
    makeCtx(dir, host, {
      branch: "spec/rekey-negated-test",
      policyInputs: [],
      baseFiles: ["src/a.ts", "src/a.test.ts", "superman.ratchet.json"],
      candidateFiles: ["src/a.ts", "src/a.test.ts", "superman.ratchet.json"],
      changedFiles: ["src/a.test.ts", "superman.ratchet.json"],
      readGitBlob: ratchetBlobReader(
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: riskV3 },
        { jscpdPct: 0, mutationScore: 95, qualityInputsHash: riskV4, decision: "spec#28" },
      ),
    }),
  );
  expect(negatedTestFileRekey.result.status, negatedTestFileRekey.result.reason).toBe("pass");
  expect(dryCalls).toBe(0);
  expect(runCalls).toBe(0);
  expect(negatedTestFileRekey.quality).toMatchObject({
    qualityInputsHash: riskV4,
    ratchetRekey: { fromHash: riskV3, toHash: riskV4, decision: "spec#28" },
  });
});

test("ticket 153: unmeasured initialization and unmeasured-to-measured activation transition require a spec-kind branch with a decision citation", async () => {
  const unmeasuredCfg = JSON.stringify({
    gates: { mutation: { enabled: false, engines: [{ language: "python", status: "n/a", reason: "unmeasured" }] } },
  });
  const measuredCfg = JSON.stringify({
    gates: {
      mutation: { enabled: true, engines: [{ language: "ts", tool: "stryker", scope: ["src/**/*.ts"], options: [] }] },
    },
  });
  const citedBootstrap = JSON.stringify({
    declarations: [
      { gate: "G5", stage: "ci", leg: "linux-x64", status: "n/a", reason: "declared unmeasured (gate1.md#1)" },
      { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "declared unmeasured (gate1.md#1)" },
    ],
  });
  const uncitedBootstrap = JSON.stringify({
    declarations: [
      { gate: "G5", stage: "ci", leg: "linux-x64", status: "n/a", reason: "declared unmeasured" },
      { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "declared unmeasured" },
    ],
  });
  const dir = setupRepo();

  const makeTransitionParams = (
    branch: string,
    baseCfg: string | undefined,
    candCfg: string,
    candBootstrap: string,
    baseBootstrap?: string,
  ) => ({
    root: dir,
    scanRoot: dir,
    baseSha: BASE_SHA,
    evaluatedSha: MERGE_SHA,
    branch,
    baseFiles: baseCfg ? ["superman.config.json"] : [],
    candidateFiles: ["superman.config.json", ".superman/ci/bootstrap.json"],
    policyInputs: [],
    hasDeclaredPolicyInputs: true,
    tools: { jscpd: "5.4.3", stryker: "10.1.1" },
    mutationPolicy: { scope: ["src/**/*.ts"], critical: [] },
    readGitBlob: async (sha: string, path: string) => {
      if (path === "superman.config.json") return sha === BASE_SHA ? baseCfg : candCfg;
      if (path === ".superman/ci/bootstrap.json") {
        return sha === BASE_SHA ? (baseBootstrap ?? candBootstrap) : candBootstrap;
      }
      return undefined;
    },
  });

  const ticketInit = await inspectQualityRatchet(
    "G5",
    makeTransitionParams("ticket/sample-01", undefined, unmeasuredCfg, citedBootstrap),
  );
  expect(ticketInit.ok).toBe(false);
  if (!ticketInit.ok) expect(ticketInit.result.reason).toContain("spec-kind PR");

  const uncitedSpecInit = await inspectQualityRatchet(
    "G5",
    makeTransitionParams("spec/adopt-unmeasured", undefined, unmeasuredCfg, uncitedBootstrap),
  );
  expect(uncitedSpecInit.ok).toBe(false);
  if (!uncitedSpecInit.ok) expect(uncitedSpecInit.result.reason).toContain("cited G5 and G6");

  const citedWithUncitedG4 = JSON.stringify({
    declarations: [
      { gate: "G4", stage: "ci", leg: "linux-x64", status: "n/a", reason: "unrelated uncited" },
      { gate: "G5", stage: "ci", leg: "linux-x64", status: "n/a", reason: "declared unmeasured (gate1.md#1)" },
      { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "declared unmeasured (gate1.md#1)" },
    ],
  });
  const citedSpecInit = await inspectQualityRatchet(
    "G5",
    makeTransitionParams("spec/adopt-unmeasured", undefined, unmeasuredCfg, citedWithUncitedG4),
  );
  expect(citedSpecInit.ok).toBe(true);

  const ticketActivate = await inspectQualityRatchet(
    "G6",
    makeTransitionParams("ticket/sample-02", unmeasuredCfg, measuredCfg, citedBootstrap),
  );
  expect(ticketActivate.ok).toBe(false);
  if (!ticketActivate.ok) expect(ticketActivate.result.reason).toContain("spec-kind PR");

  const uncitedSpecActivate = await inspectQualityRatchet(
    "G6",
    makeTransitionParams("spec/activate-mutation", unmeasuredCfg, measuredCfg, uncitedBootstrap),
  );
  expect(uncitedSpecActivate.ok).toBe(false);
  if (!uncitedSpecActivate.ok) expect(uncitedSpecActivate.result.reason).toContain("decision citation");

  const leftoverInitCitedActivate = await inspectQualityRatchet(
    "G6",
    makeTransitionParams("spec/activate-leftover", unmeasuredCfg, measuredCfg, citedBootstrap, citedBootstrap),
  );
  expect(leftoverInitCitedActivate.ok).toBe(false);
  if (!leftoverInitCitedActivate.ok) expect(leftoverInitCitedActivate.result.reason).toContain("decision citation");

  const unchangedTopDecisionBoot = JSON.stringify({ decision: "gate1.md#1", declarations: [] });
  const unchangedTopActivate = await inspectQualityRatchet(
    "G6",
    makeTransitionParams(
      "spec/activate-unchanged-top",
      unmeasuredCfg,
      measuredCfg,
      unchangedTopDecisionBoot,
      unchangedTopDecisionBoot,
    ),
  );
  expect(unchangedTopActivate.ok).toBe(false);

  const changedTopDecisionBoot = JSON.stringify({ decision: "gate1.md#2", declarations: [] });
  const changedTopActivate = await inspectQualityRatchet(
    "G6",
    makeTransitionParams(
      "spec/activate-changed-top",
      unmeasuredCfg,
      measuredCfg,
      changedTopDecisionBoot,
      unchangedTopDecisionBoot,
    ),
  );
  expect(changedTopActivate.ok).toBe(true);

  const absentBaseTopActivate = await inspectQualityRatchet("G6", {
    ...makeTransitionParams("spec/activate-absent-base-top", unmeasuredCfg, measuredCfg, changedTopDecisionBoot),
    readGitBlob: async (sha: string, path: string) => {
      if (path === "superman.config.json") return sha === BASE_SHA ? unmeasuredCfg : measuredCfg;
      if (path === ".superman/ci/bootstrap.json") return sha === BASE_SHA ? undefined : changedTopDecisionBoot;
      return undefined;
    },
  });
  expect(absentBaseTopActivate.ok).toBe(true);

  const looseTopDecisionBoot = JSON.stringify({ decision: "see gate1.md#2", declarations: [] });
  const looseTopActivate = await inspectQualityRatchet(
    "G6",
    makeTransitionParams(
      "spec/activate-loose-top",
      unmeasuredCfg,
      measuredCfg,
      looseTopDecisionBoot,
      unchangedTopDecisionBoot,
    ),
  );
  expect(looseTopActivate.ok).toBe(false);

  const trailingTopDecisionBoot = JSON.stringify({ decision: "gate1.md#2 extra", declarations: [] });
  const trailingTopActivate = await inspectQualityRatchet(
    "G6",
    makeTransitionParams(
      "spec/activate-trailing-top",
      unmeasuredCfg,
      measuredCfg,
      trailingTopDecisionBoot,
      unchangedTopDecisionBoot,
    ),
  );
  expect(trailingTopActivate.ok).toBe(false);

  const mapBootstrap = JSON.stringify({
    declarations: {
      G5: { ci: { status: "n/a", reason: "unmeasured", decision: "gate1.md#12" } },
      G6: { ci: null, nightly: { status: "n/a", reason: "unmeasured (gate1.md#12)" } },
    },
  });
  expect(
    (await inspectQualityRatchet("G5", makeTransitionParams("spec/adopt-map", undefined, unmeasuredCfg, mapBootstrap)))
      .ok,
  ).toBe(true);

  const mapPartialUncited = JSON.stringify({
    declarations: {
      G5: { ci: { status: "n/a", reason: "unmeasured", decision: "gate1.md#12" } },
      G6: { ci: { status: "n/a", reason: "unmeasured" } },
    },
  });
  expect(
    (
      await inspectQualityRatchet(
        "G5",
        makeTransitionParams("spec/adopt-map-partial", undefined, unmeasuredCfg, mapPartialUncited),
      )
    ).ok,
  ).toBe(false);

  const topDecisionEmptyDecls = JSON.stringify({ decision: "gate1.md#99", declarations: [] });
  expect(
    (
      await inspectQualityRatchet(
        "G5",
        makeTransitionParams("spec/adopt-top-empty", undefined, unmeasuredCfg, topDecisionEmptyDecls),
      )
    ).ok,
  ).toBe(false);

  const otherGateBootstrap = JSON.stringify({
    declarations: [{ gate: "G4", stage: "ci", leg: "linux-x64", status: "n/a", reason: "cited (gate1.md#1)" }],
  });
  expect(
    (
      await inspectQualityRatchet(
        "G5",
        makeTransitionParams("spec/adopt-other-gate", undefined, unmeasuredCfg, otherGateBootstrap),
      )
    ).ok,
  ).toBe(false);

  const nonNaStatusBootstrap = JSON.stringify({
    declarations: [
      { gate: "G5", stage: "ci", leg: "linux-x64", status: "unarmed", reason: "cited (gate1.md#1)" },
      { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "cited (gate1.md#1)" },
    ],
  });
  expect(
    (
      await inspectQualityRatchet(
        "G5",
        makeTransitionParams("spec/adopt-non-na", undefined, unmeasuredCfg, nonNaStatusBootstrap),
      )
    ).ok,
  ).toBe(false);

  const nonStringReasonBootstrap = JSON.stringify({
    declarations: [
      { gate: "G5", stage: "ci", leg: "linux-x64", status: "n/a", reason: "cited (gate1.md#1)" },
      { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: ["gate1.md#1"] },
    ],
  });
  expect(
    (
      await inspectQualityRatchet(
        "G5",
        makeTransitionParams("spec/adopt-non-string-reason", undefined, unmeasuredCfg, nonStringReasonBootstrap),
      )
    ).ok,
  ).toBe(false);

  const badCitationBootstrap = JSON.stringify({
    declarations: [
      null,
      { gate: "G4", stage: "ci", leg: "linux-x64", status: "n/a", reason: "cited (gate1.md#1)" },
      { gate: "G5", stage: "ci", leg: "linux-x64", status: "n/a", reason: "bad !#1 and ref#abc" },
      { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: ["gate1.md#1"] },
    ],
  });
  expect(
    (
      await inspectQualityRatchet(
        "G5",
        makeTransitionParams("spec/adopt-bad-cite", undefined, unmeasuredCfg, badCitationBootstrap),
      )
    ).ok,
  ).toBe(false);

  const badDecisionFieldBootstrap = JSON.stringify({
    declarations: [
      {
        gate: "G5",
        stage: "ci",
        leg: "linux-x64",
        status: "n/a",
        decision: "see gate1.md#1",
        reason: "inline (gate1.md#1)",
      },
      { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "ref#2" },
    ],
  });
  expect(
    (
      await inspectQualityRatchet(
        "G5",
        makeTransitionParams("spec/adopt-bad-dec", undefined, unmeasuredCfg, badDecisionFieldBootstrap),
      )
    ).ok,
  ).toBe(false);

  const partialG6CitedBootstrap = JSON.stringify({
    declarations: [
      { gate: "G5", stage: "ci", leg: "linux-x64", status: "n/a", reason: "plain" },
      { gate: "G6", stage: "ci", leg: "linux-x64", status: "n/a", reason: "ref#2" },
    ],
  });
  expect(
    (
      await inspectQualityRatchet(
        "G5",
        makeTransitionParams("spec/adopt-g6-cite", undefined, unmeasuredCfg, partialG6CitedBootstrap),
      )
    ).ok,
  ).toBe(false);

  const g5OnlyCitationBootstrap = JSON.stringify({
    declarations: [{ gate: "G5", stage: "ci", leg: "linux-x64", status: "n/a", reason: "ref#3" }],
  });
  expect(
    (
      await inspectQualityRatchet(
        "G5",
        makeTransitionParams("spec/adopt-g5-cite", undefined, unmeasuredCfg, g5OnlyCitationBootstrap),
      )
    ).ok,
  ).toBe(false);

  const nullDeclsBootstrap = JSON.stringify({ declarations: null });
  expect(
    (
      await inspectQualityRatchet(
        "G5",
        makeTransitionParams("spec/adopt-null-decls", undefined, unmeasuredCfg, nullDeclsBootstrap),
      )
    ).ok,
  ).toBe(false);

  const sparseMapBootstrap = JSON.stringify({
    declarations: { G5: null, G6: { ci: null, nightly: { status: "n/a", reason: "ok (adr#4)" } } },
  });
  expect(
    (
      await inspectQualityRatchet(
        "G5",
        makeTransitionParams("spec/adopt-sparse-map", undefined, unmeasuredCfg, sparseMapBootstrap),
      )
    ).ok,
  ).toBe(false);

  const nonNaMapBootstrap = JSON.stringify({
    declarations: {
      G5: { ci: { status: "n/a", reason: "ok (adr#4)" } },
      G6: { ci: { status: "unarmed", reason: "ok (adr#4)" } },
    },
  });
  expect(
    (
      await inspectQualityRatchet(
        "G5",
        makeTransitionParams("spec/adopt-non-na-map", undefined, unmeasuredCfg, nonNaMapBootstrap),
      )
    ).ok,
  ).toBe(false);

  const absentBootstrap = await inspectQualityRatchet("G5", {
    ...makeTransitionParams("spec/adopt-absent-boot", undefined, unmeasuredCfg, ""),
    readGitBlob: async (sha: string, path: string) =>
      path === "superman.config.json" && sha === MERGE_SHA ? unmeasuredCfg : undefined,
  });
  expect(absentBootstrap.ok).toBe(false);

  const diskDir = setupRepo();
  writeFile(diskDir, "superman.config.json", unmeasuredCfg);
  writeFile(diskDir, ".superman/ci/bootstrap.json", citedBootstrap);
  const diskFallback = await inspectQualityRatchet("G5", {
    root: diskDir,
    scanRoot: diskDir,
    baseSha: BASE_SHA,
    evaluatedSha: MERGE_SHA,
    branch: "ticket/sample-disk",
    baseFiles: [],
    candidateFiles: ["superman.config.json", ".superman/ci/bootstrap.json"],
    policyInputs: [],
    hasDeclaredPolicyInputs: true,
    tools: { jscpd: "5.4.3", stryker: "10.1.1" },
    mutationPolicy: { scope: ["src/**/*.ts"], critical: [] },
    readGitBlob: async () => undefined,
  });
  expect(diskFallback.ok).toBe(false);

  const gitOnlyIgnoresDisk = await inspectQualityRatchet("G5", {
    root: diskDir,
    scanRoot: diskDir,
    baseSha: BASE_SHA,
    evaluatedSha: MERGE_SHA,
    branch: "ticket/sample-disk",
    baseFiles: [],
    candidateFiles: ["superman.config.json"],
    gitOnly: true,
    policyInputs: [],
    hasDeclaredPolicyInputs: true,
    tools: { jscpd: "5.4.3", stryker: "10.1.1" },
    mutationPolicy: { scope: ["src/**/*.ts"], critical: [] },
    readGitBlob: async () => undefined,
  });
  expect(gitOnlyIgnoresDisk.ok).toBe(true);

  const missingOnDisk = await inspectQualityRatchet("G5", {
    root: diskDir,
    scanRoot: diskDir,
    baseSha: BASE_SHA,
    evaluatedSha: MERGE_SHA,
    branch: "ticket/sample-missing",
    baseFiles: [],
    candidateFiles: ["superman.config.json"],
    policyInputs: [],
    hasDeclaredPolicyInputs: true,
    tools: { jscpd: "5.4.3", stryker: "10.1.1" },
    mutationPolicy: { scope: ["src/**/*.ts"], critical: [] },
    readGitBlob: async () => undefined,
  });
  expect(missingOnDisk.ok).toBe(false);
  rmSync(join(diskDir, "superman.config.json"), { force: true });
  const deletedFromDisk = await inspectQualityRatchet("G5", {
    root: diskDir,
    scanRoot: diskDir,
    baseSha: BASE_SHA,
    evaluatedSha: MERGE_SHA,
    branch: "ticket/sample-missing",
    baseFiles: [],
    candidateFiles: ["superman.config.json"],
    policyInputs: [],
    hasDeclaredPolicyInputs: true,
    tools: { jscpd: "5.4.3", stryker: "10.1.1" },
    mutationPolicy: { scope: ["src/**/*.ts"], critical: [] },
    readGitBlob: async () => undefined,
  });
  expect(deletedFromDisk.ok).toBe(true);

  const makeRatchetProfile = (engine: string, decision?: string) => ({
    profile: "product",
    engine,
    scope: "lib/**/*.ex",
    lane: "corpus",
    qualityInputsHash: "a".repeat(64),
    sourceDigest: "b".repeat(64),
    files: { "lib/a.ex": "c".repeat(64) },
    mutationScore: 100,
    counts: {
      Killed: 1,
      Survived: 0,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      totalMutants: 1,
    },
    receiptRef: {
      receiptDigest: "d".repeat(64),
      verdict: "pass",
      inputIntegrityStatus: "pass",
      gateStatus: "pass",
      reportPresent: true,
    },
    dispositions: [],
    ...(decision ? { decision } : {}),
  });

  const topDecisionRatchetActivate = await inspectQualityRatchet("G6", {
    ...makeTransitionParams("spec/activate-top-ratchet", unmeasuredCfg, measuredCfg, "{bad"),
    readGitBlob: async (sha: string, path: string) => {
      if (path === "superman.config.json") return sha === BASE_SHA ? unmeasuredCfg : measuredCfg;
      if (path === "superman.ratchet.json" && sha === MERGE_SHA) {
        return JSON.stringify({
          version: 1,
          decision: "gate1.md#55",
          profiles: { "product:eng-a": makeRatchetProfile("eng-a") },
        });
      }
      return undefined;
    },
  });
  expect(topDecisionRatchetActivate.ok).toBe(true);

  const noProfilesRatchetActivate = await inspectQualityRatchet("G6", {
    ...makeTransitionParams("spec/activate-no-profiles", unmeasuredCfg, measuredCfg, "{bad"),
    readGitBlob: async (sha: string, path: string) => {
      if (path === "superman.config.json") return sha === BASE_SHA ? unmeasuredCfg : measuredCfg;
      if (path === "superman.ratchet.json" && sha === MERGE_SHA) {
        return JSON.stringify({ version: 1, decision: ["gate1.md#55"] });
      }
      return undefined;
    },
  });
  expect(noProfilesRatchetActivate.ok).toBe(false);
  if (!noProfilesRatchetActivate.ok) {
    expect(noProfilesRatchetActivate.result.reason).toContain("requires a decision citation");
  }

  const ratchetCitedActivate = await inspectQualityRatchet("G6", {
    ...makeTransitionParams("spec/activate-ratchet", unmeasuredCfg, measuredCfg, "{bad"),
    readGitBlob: async (sha: string, path: string) => {
      if (path === "superman.config.json") return sha === BASE_SHA ? unmeasuredCfg : measuredCfg;
      if (path === ".superman/ci/bootstrap.json") return "{bad";
      if (path === "superman.ratchet.json" && sha === MERGE_SHA) {
        return JSON.stringify({
          version: 1,
          profiles: {
            "product:other": null,
            "product:eng-b": makeRatchetProfile("eng-b"),
            "product:eng-a": makeRatchetProfile("eng-a", "gate1.md#42"),
          },
        });
      }
      return undefined;
    },
  });
  expect(ratchetCitedActivate.ok).toBe(false);
  if (!ratchetCitedActivate.ok)
    expect(ratchetCitedActivate.result.reason).toContain("malformed candidate superman.ratchet.json");

  const validMultiProfileRatchet = await inspectQualityRatchet("G6", {
    ...makeTransitionParams("spec/activate-ratchet-multi", unmeasuredCfg, measuredCfg, "{bad"),
    readGitBlob: async (sha: string, path: string) => {
      if (path === "superman.config.json") return sha === BASE_SHA ? unmeasuredCfg : measuredCfg;
      if (path === ".superman/ci/bootstrap.json") return "{bad";
      if (path === "superman.ratchet.json" && sha === MERGE_SHA) {
        return JSON.stringify({
          version: 1,
          profiles: {
            "product:eng-b": makeRatchetProfile("eng-b"),
            "product:eng-a": makeRatchetProfile("eng-a", "gate1.md#42"),
          },
        });
      }
      return undefined;
    },
  });
  expect(validMultiProfileRatchet.ok).toBe(true);

  const changedUnmeasuredCfg = JSON.stringify({
    gates: {
      mutation: {
        enabled: false,
        engines: [
          { language: "python", status: "n/a", reason: "unmeasured" },
          { language: "ts", status: "n/a", reason: "unmeasured" },
        ],
      },
    },
  });
  const ticketEditEngines = await inspectQualityRatchet(
    "G6",
    makeTransitionParams("ticket/sample-03", unmeasuredCfg, changedUnmeasuredCfg, citedBootstrap),
  );
  expect(ticketEditEngines.ok).toBe(false);
  if (!ticketEditEngines.ok) expect(ticketEditEngines.result.reason).toContain("mutation engines");

  const emptyEnginesCfg = JSON.stringify({ gates: { mutation: { enabled: false, engines: [] } } });
  const emptyEnginesRes = await inspectQualityRatchet(
    "G5",
    makeTransitionParams("spec/empty", undefined, emptyEnginesCfg, citedBootstrap),
  );
  expect(emptyEnginesRes.ok).toBe(false);
  if (!emptyEnginesRes.ok) expect(emptyEnginesRes.result.reason).toContain("at least one N/A engine entry");

  const unmeasuredWithRatchet = await inspectQualityRatchet("G5", {
    ...makeTransitionParams("ticket/sample-04", unmeasuredCfg, unmeasuredCfg, citedBootstrap),
    readGitBlob: async (sha: string, path: string) => {
      if (path === "superman.config.json") return unmeasuredCfg;
      if (path === "superman.ratchet.json" && sha === MERGE_SHA) return "{}";
      return undefined;
    },
  });
  expect(unmeasuredWithRatchet.ok).toBe(false);
  if (!unmeasuredWithRatchet.ok) expect(unmeasuredWithRatchet.result.reason).toContain("forbids superman.ratchet.json");

  const { host: g6Host } = makeHost(dir);
  const disabledNoEngines = await executeStageG6(
    makeCtx(dir, g6Host, { mutationEnabled: false, mutationEngines: undefined }),
  );
  expect(disabledNoEngines.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(disabledNoEngines.result.reason).toContain("at least one N/A engine entry");
});

test("ticket 153: unverifiedG6Na call sites perform zero inline aggregate evaluations inside executeStageG6", async () => {
  const dir = setupRepo();
  const { host } = makeHost(dir);
  const decls = [
    { gate: "G6", stage: "ci" as const, leg: "linux-x64", status: "n/a" as const, reason: "no changed scope" },
  ];
  let evalCount = 0;
  const origFind = decls.find.bind(decls);
  decls.find = ((...args: Parameters<typeof origFind>) => {
    evalCount += 1;
    return origFind(...args);
  }) as typeof decls.find;

  const res = await executeStageG6(
    makeCtx(dir, host, { stage: "ci", leg: "linux-x64", changedFiles: ["README.md"], gateDeclarations: decls }),
  );
  expect(res.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(evalCount).toBe(0);
});

test("ticket 153: pre-pr G6 accepts a missing .superman/ci/mutation-dispositions.json as empty", async () => {
  const dir = setupRepo();
  rmSync(join(dir, ".superman/ci/mutation-dispositions.json"), { force: true });
  const { host } = makeHost(dir);
  const res = await executeStageG6(
    makeCtx(dir, host, { stage: "pre-pr", leg: "linux-x64", changedFiles: ["src/a.ts"] }),
  );
  expect(res.result.status, res.result.reason).toBe("pass");
});

test("executeStageG6 samples normalizedLoad at attempt start, tolerates unavailable OS load data without altering wallMs, and sets timedOut only on timeout outcomes", async () => {
  const dir = setupRepo();
  const events: string[] = [];
  let currentLoad = 3;
  let clockMs = Date.parse(FIXED_TIME);

  const runWithLoadProbe = async (
    osProbe: StageMutationContext["osProbe"],
    options?: { runFail?: boolean; dryTimeout?: boolean; overDeadline?: boolean; overBudget?: boolean },
  ) => {
    clockMs = Date.parse(FIXED_TIME);
    let tickAfterRun = false;
    const host = makeHost(dir, {
      onDryRun: () => {
        events.push("dryRun");
        currentLoad = 12;
        clockMs += 1_000;
        return {
          stdout: `Instrumented 1 source file(s) with ${options?.overBudget ? 400 : 1} mutant(s)\n`,
        };
      },
      onRun: () => {
        events.push("run");
        currentLoad = 16;
        clockMs += options?.overDeadline ? 350_000 : 5_000;
        tickAfterRun = Boolean(options?.overDeadline);
        return options?.runFail ? { status: 1, stderr: "exit fail" } : {};
      },
    });
    const baseHost = host.host as NonNullable<StageMutationContext["host"]>;
    const wrappedHost = options?.dryTimeout
      ? makeHangingStrykerHost(baseHost, (args) => args.includes("--dryRunOnly"))
      : baseHost;
    return executeStageG6(
      makeCtx(dir, wrappedHost, {
        osProbe,
        timeoutMs: options?.dryTimeout ? 30 : undefined,
        now: () => {
          const cur = clockMs;
          if (tickAfterRun) clockMs += 1_000;
          return new Date(cur);
        },
      }),
    );
  };

  const sampled = await runWithLoadProbe({
    loadavg: () => {
      events.push("loadavg");
      return [currentLoad, 1, 0.5];
    },
    cpus: () => {
      events.push("cpus");
      return [{}, {}];
    },
  });
  expect(sampled.result.status).toBe("pass");
  expect(sampled.quality?.normalizedLoad).toBe(1.5);
  expect(sampled.quality?.timedOut).toBe(false);
  expect(sampled.quality?.wallMs).toBe(5_000);
  expect(events.slice(0, 2)).toEqual(["loadavg", "cpus"]);
  expect(events.indexOf("loadavg")).toBeLessThan(events.indexOf("dryRun"));

  const liveOsProbeRes = await runWithLoadProbe(undefined);
  expect(liveOsProbeRes.result.status).toBe("pass");
  expect(liveOsProbeRes.quality?.normalizedLoad).toBeGreaterThanOrEqual(0);

  const zeroLoad = await runWithLoadProbe({ loadavg: () => [-0, 0, 0], cpus: () => [{}] });
  expect(zeroLoad.result.status).toBe("pass");
  expect(Object.is(zeroLoad.quality?.normalizedLoad, 0)).toBe(true);
  expect(zeroLoad.quality?.timedOut).toBe(false);

  const unavailableProbes: StageMutationContext["osProbe"][] = [
    {
      loadavg: () => {
        throw new Error("loadavg unavailable");
      },
      cpus: () => [{}, {}],
      readProcFile: () => undefined,
    },
    { loadavg: () => [2, 1, 1], cpus: () => [], readProcFile: () => undefined },
    { loadavg: () => [], cpus: () => [{}], readProcFile: () => undefined },
    { loadavg: () => [-0.5, 0, 0], cpus: () => [{}], readProcFile: () => undefined },
    { loadavg: () => [Number.NaN, 0, 0], cpus: () => [{}], readProcFile: () => undefined },
    {
      loadavg: () => [2, 1, 1],
      cpus: () => {
        throw new Error("cpus unavailable");
      },
      readProcFile: () => undefined,
    },
    {
      loadavg: () => {
        throw new Error("NotCapable");
      },
      cpus: () => {
        throw new Error("NotCapable");
      },
      readProcFile: (path) => (path === "/proc/loadavg" ? "  \n" : "processor : 0\n"),
    },
    {
      loadavg: () => {
        throw new Error("NotCapable");
      },
      cpus: () => {
        throw new Error("NotCapable");
      },
      readProcFile: (path) => (path === "/proc/loadavg" ? "-0.5 0.1 0.1\n" : "processor : 0\n"),
    },
    {
      loadavg: () => {
        throw new Error("NotCapable");
      },
      cpus: () => {
        throw new Error("NotCapable");
      },
      readProcFile: (path) => (path === "/proc/loadavg" ? "NaN 0.1 0.1\n" : "processor : 0\n"),
    },
    {
      loadavg: () => {
        throw new Error("NotCapable");
      },
      cpus: () => {
        throw new Error("NotCapable");
      },
      readProcFile: (path) => (path === "/proc/loadavg" ? "2.00 1.00 0.50\n" : "model name : cpu0\n"),
    },
    {
      loadavg: () => {
        throw new Error("NotCapable");
      },
      cpus: () => {
        throw new Error("NotCapable");
      },
      readProcFile: (path) => (path === "/proc/loadavg" ? "2.00 1.00 0.50\n" : ""),
    },
    {
      loadavg: () => {
        throw new Error("NotCapable");
      },
      cpus: () => {
        throw new Error("NotCapable");
      },
      loadavgPath: join(dir, "missing-proc-loadavg"),
      cpuinfoPath: join(dir, "missing-proc-cpuinfo"),
    },
  ];
  for (const probe of unavailableProbes) {
    const res = await runWithLoadProbe(probe);
    expect(res.result.status).toBe("pass");
    expect(Object.hasOwn(res.quality ?? {}, "normalizedLoad")).toBe(false);
    expect(res.quality?.timedOut).toBe(false);
    expect(res.quality?.wallMs).toBe(sampled.quality?.wallMs);
  }

  writeFile(dir, "proc-loadavg", "  3.50 1.50 1.00 2/100 123\n");
  writeFile(dir, "proc-cpuinfo", "processor: 0\nmodel name\t: processor: fake\nprocessor\t: 1\n");
  const procfsFallback = await runWithLoadProbe({
    loadavg: () => {
      throw new Error("NotCapable: Requires sys access");
    },
    cpus: () => {
      throw new Error("NotCapable: Requires sys access");
    },
    loadavgPath: join(dir, "proc-loadavg"),
    cpuinfoPath: join(dir, "proc-cpuinfo"),
  });
  expect(procfsFallback.result.status).toBe("pass");
  expect(procfsFallback.quality?.normalizedLoad).toBe(1.75);
  expect(procfsFallback.quality?.timedOut).toBe(false);
  expect(procfsFallback.quality?.wallMs).toBe(sampled.quality?.wallMs);

  const procfsZeroLoad = await runWithLoadProbe({
    loadavg: () => [],
    cpus: () => [],
    readProcFile: (path) => (path === "/proc/loadavg" ? "0.00 0.00 0.00 1/100 1\n" : "processor : 0\nprocessor : 1\n"),
  });
  expect(procfsZeroLoad.result.status).toBe("pass");
  expect(Object.is(procfsZeroLoad.quality?.normalizedLoad, 0)).toBe(true);

  const nonTimeoutFail = await runWithLoadProbe({ loadavg: () => [2, 1, 1], cpus: () => [{}, {}] }, { runFail: true });
  expect(nonTimeoutFail.result.status).toBe("fail");
  expect(nonTimeoutFail.quality?.normalizedLoad).toBe(1);
  expect(nonTimeoutFail.quality?.timedOut).toBe(false);

  const routedSlow = await runWithLoadProbe({ loadavg: () => [2, 1, 1], cpus: () => [{}, {}] }, { overBudget: true });
  expect(routedSlow.result).toMatchObject({ gate: "G6", status: "fail", kind: "slow-lane-required" });
  expect(routedSlow.quality?.normalizedLoad).toBe(1);
  expect(routedSlow.quality?.timedOut).toBe(false);

  const routedSlowNoLoad = await runWithLoadProbe(
    { loadavg: () => [], cpus: () => [], readProcFile: () => undefined },
    { overBudget: true },
  );
  expect(routedSlowNoLoad.result).toMatchObject({ gate: "G6", status: "fail", kind: "slow-lane-required" });
  expect(Object.hasOwn(routedSlowNoLoad.quality ?? {}, "normalizedLoad")).toBe(false);
  expect(routedSlowNoLoad.quality?.timedOut).toBe(false);

  const deadlineExceeded = await runWithLoadProbe(
    { loadavg: () => [4, 2, 1], cpus: () => [{}, {}] },
    { overDeadline: true },
  );
  expect(deadlineExceeded.result.status).toBe("fail");
  expect(deadlineExceeded.quality?.timedOut).toBe(true);
  expect(deadlineExceeded.quality?.normalizedLoad).toBe(2);
  expect(deadlineExceeded.quality?.wallMs).toBeGreaterThan(300_000);

  const dryTimedOut = await runWithLoadProbe({ loadavg: () => [2, 1, 1], cpus: () => [{}] }, { dryTimeout: true });
  expect(dryTimedOut.result.status).toBe("fail");
  expect(dryTimedOut.quality?.timedOut).toBe(true);
  expect(dryTimedOut.quality?.normalizedLoad).toBe(2);
});

test("executeStageG6 sets timedOut on Stryker run ETIMEDOUT, shard ETIMEDOUT, and pre-spawn deadline exhaustion", async () => {
  const dir = setupRepo();
  const baseHost = makeHost(dir).host as NonNullable<StageMutationContext["host"]>;
  const timedOutHost = makeHangingStrykerHost(
    baseHost,
    (args) => args.includes("stryker") && !args.includes("--dryRunOnly"),
  );
  const etimedoutOutcome = await executeStageG6(
    makeCtx(dir, timedOutHost, {
      timeoutMs: 30,
      osProbe: { loadavg: () => [3, 1, 1], cpus: () => [{}, {}] },
    }),
  );
  expect(etimedoutOutcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expect(etimedoutOutcome.quality?.timedOut).toBe(true);
  expect(etimedoutOutcome.quality?.normalizedLoad).toBe(1.5);

  const shardTimedOut = await executeStageG6(
    makeCtx(dir, timedOutHost, {
      stage: "nightly",
      branch: "main",
      timeoutMs: 30,
      mutationShard: { shardIndex: 0, shardCount: 1 },
      readTreeBlobSizes: async () => ({ ok: true, sizes: new Map([["src/a.ts", 100]]) }),
      osProbe: { loadavg: () => [2, 1, 1], cpus: () => [{}] },
    }),
  );
  expect(shardTimedOut.result).toMatchObject({ gate: "G6", status: "fail", kind: "failed-command" });
  expect(shardTimedOut.quality?.timedOut).toBe(true);
  expect(shardTimedOut.quality?.normalizedLoad).toBe(2);

  const shardNonTimeoutFail = await executeStageG6(
    makeCtx(dir, makeHost(dir, { onRun: () => ({ status: 1, stderr: "shard err" }) }).host, {
      stage: "nightly",
      branch: "main",
      mutationShard: { shardIndex: 0, shardCount: 1 },
      readTreeBlobSizes: async () => ({ ok: true, sizes: new Map([["src/a.ts", 100]]) }),
      osProbe: { loadavg: () => [], cpus: () => [], readProcFile: () => undefined },
    }),
  );
  expect(shardNonTimeoutFail.result.status).toBe("fail");
  expect(shardNonTimeoutFail.quality?.timedOut).toBe(false);
  expect(Object.hasOwn(shardNonTimeoutFail.quality ?? {}, "normalizedLoad")).toBe(false);

  let preDryStep = 0;
  const preDryTimes = [0, 0, 0, 3_600_000, 3_600_000, 3_600_000];
  const preDryHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 1 source file(s) with 400 mutant(s)\n" },
  });
  const preDryTimeout = await executeStageG6(
    makeCtx(dir, preDryHost.host, {
      stage: "ci",
      mutationLane: "slow",
      osProbe: { loadavg: () => [1, 1, 1], cpus: () => [{}] },
      now: () => new Date(preDryTimes[Math.min(preDryStep++, preDryTimes.length - 1)]),
    }),
  );
  expect(preDryTimeout.result.status).toBe("fail");
  expect(preDryTimeout.result.reason).toContain("exceeded aggregate mutation deadline before spawn");
  expect(preDryTimeout.quality?.timedOut).toBe(true);
  expect(preDryTimeout.quality?.normalizedLoad).toBe(1);
});
