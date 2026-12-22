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
import { dirname, join } from "node:path";
import { afterAll, expect, test, vi } from "vitest";
import { mutantIdentity, sourceShape } from "../src/gates/mutationScope.ts";
import type { GateStatusDeclaration } from "../src/gates/qualityPolicy.ts";
import { computeSourceDigest, type QualityProfileRecord, sha256Hex } from "../src/gates/qualityRecord.ts";
import { executeStageG6, inspectStrykerSlowLane, type StageMutationContext } from "../src/gates/stageMutation.ts";
import { evaluateFullStageQuality } from "../src/gates/stageQuality.ts";
import { configTemplate } from "../src/templates/config.ts";
import { type Call, nodeHost, type Row, responderHost } from "./support/execHost.ts";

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
  status?: "Killed" | "Survived" | "NoCoverage" | "Timeout";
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

test("G6 nightly falls back to lastAccepted.completedAt, hashes sorted+missing policyInputs, checks declared n/a, and blocks on clock.blocked or releaseRevision mismatch", async () => {
  const dir = setupRepo();
  const { host } = makeHost(dir);

  const badRel = await executeStageG6(
    makeCtx(dir, host, { stage: "nightly", releaseRevision: BASE_SHA, evaluatedSha: MERGE_SHA }),
  );
  expect(badRel.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(badRel.result.reason).toContain("releaseRevision");

  // Missing policy input fails closed with policy-refusal!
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

  const blobLine = (path: string, text: string): [string, string] => {
    const bytes = Buffer.from(text, "utf8");
    const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    return [path, `100644 blob ${oid}\t${path}\0`];
  };
  const expectedHash = sha256(
    JSON.stringify({
      schema: "superman.bootstrap-quality/3",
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
      checker: "superman-cli",
      snapshotRunner: "superman-cli",
    }),
  );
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
    reason: "declared nightly daily-skip",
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

  // Even when !app.required, clock.blocked === true must FAIL CLOSED with policy-refusal!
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

test("G6 nightly refuses undeclared n/a and preserves broadAudit on downstream policy error", async () => {
  const dir = setupRepo({ omitStrykerConfig: true });
  const { host } = makeHost(dir);
  writeFile(dir, ".superman/ci/broad-audit-state.json", JSON.stringify({ activatedAt: "2026-12-05T00:00:00.000Z" }));

  const undeclared = await executeStageG6(makeCtx(dir, host, { stage: "nightly", gateDeclarations: [] }));
  expect(undeclared.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(undeclared.result.reason).toContain("undeclared n/a");
  expect(undeclared.broadAudit).toBeDefined();

  const missingCfg = await executeStageG6(makeCtx(dir, host, { stage: "nightly", broadAudit: true }));
  expect(missingCfg.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(missingCfg.broadAudit).toBeDefined();
});

test("G6 nightly handles broadAudit firstAudit, releaseRevision, compareBaseSha override, default approver, and attempts/activatedAt priority", async () => {
  const dir = setupRepo();
  const baseDir = setupRepo();
  const { host } = makeHost(dir);

  const first = await executeStageG6(makeCtx(dir, host, { stage: "nightly", broadAudit: true }));
  expect(first.result.status).toBe("pass");
  expect(first.quality).toMatchObject({ lane: "broad" });
  expect((first.broadAudit as { applicability: { mode: string } }).applicability.mode).toBe("first-audit");

  const rel = await executeStageG6(makeCtx(dir, host, { stage: "nightly", releaseRevision: MERGE_SHA }));
  expect(rel.result.status).toBe("pass");
  expect(rel.quality).toMatchObject({ lane: "broad" });
  expect((rel.broadAudit as { applicability: { mode: string } }).applicability.mode).toBe("release");

  // Weekly audit (8.5 days old, <14d stop window): runs and compares against app.compareBaseSha!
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

  // Overdue (>14 days) broad audit clock is blocked and fails closed even when lastAccepted is non-object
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
  expect(naOk.result).toMatchObject({ gate: "G6", status: "n/a", reason: "declared pre-pr n/a" });

  const naFail = await executeStageG6(makeCtx(dir, host, { changedFiles: ["README.md"], gateDeclarations: [] }));
  expect(naFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });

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

test("G6 slow lane handles in-budget n/a, dry-run exceedance auto-justification, H/B/M env validation, and prior failures", async () => {
  const dir = setupRepo();
  const { host } = makeHost(dir, {
    dryRun: { stdout: "Instrumented 1 source file(s) with 42 mutant(s)\n" },
    onRun: () => ({
      mutantsByFile: { "src/a.ts": Array.from({ length: 42 }, (_, idx) => makeMutant(idx + 1)) },
    }),
  });

  // In-budget slow-lane selection without SUPERMAN_SLOW_REASON returns declared n/a (42 <= 300, and exact 42 <= 42)
  const inBudget = await executeStageG6(makeCtx(dir, host, { stage: "ci", mutationLane: "slow", env: {} }));
  expect(inBudget.result).toMatchObject({ gate: "G6", status: "n/a", reason: "declared ci n/a" });

  const exactInBudget = await executeStageG6(
    makeCtx(dir, host, {
      stage: "ci",
      mutationLane: "slow",
      mutationPolicy: { scope: ["src/**/*.ts"], budget: 42, critical: [] },
      env: {},
    }),
  );
  expect(exactInBudget.result).toMatchObject({ gate: "G6", status: "n/a", reason: "declared ci n/a" });

  // Exact in-budget WITH explicit SUPERMAN_SLOW_REASON enters slow lane via normal-budget-exhausted
  const exactWithReason = await executeStageG6(
    makeCtx(dir, host, {
      stage: "ci",
      mutationLane: "slow",
      mutationPolicy: { scope: ["src/**/*.ts"], budget: 42, critical: [] },
      env: { SUPERMAN_SLOW_REASON: "normal wall-clock exhausted" },
    }),
  );
  expect(exactWithReason.result.status).toBe("pass");

  // Unbounded without SUPERMAN_SLOW_REASON fails closed (missing justification)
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

  // Dry-run budget exceedance (42 > 10) auto-justifies slow lane WITHOUT SUPERMAN_SLOW_REASON!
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

  // Originating H/B/M env mismatch fails closed for HEAD, BASE, and MERGE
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

  // Originating H/B/M matching env passes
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

test("G6 compares base snapshot: skips on same SHA, fails closed on missing snapshot/base error/base timeout/regression, and matches file populations", async () => {
  const dir = setupRepo();
  const baseDir = setupRepo();

  // Same SHA skips base comparison and measures the enclosing file on the candidate (no narrowing proof)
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

  // Missing base snapshot when baseSha !== evaluatedSha FAILS CLOSED (never skips!)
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

  // Base measurement runs confirmMeasurementTimeouts too (unconfirmed base timeout fails closed!)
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

  // Base confirmed timeout succeeds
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

  const regHost = makeHost(dir, {
    onRun: (call) =>
      call.cwd === dir
        ? { mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Survived" })] } }
        : { mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Killed" })] } },
  });
  const reg = await executeStageG6(makeCtx(dir, regHost.host, { materializeBaseSnapshot: async () => baseDir }));
  expect(reg.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal", toolVersion: "10.1.1" });
  expect(reg.result.reason).toContain("same-scope mutation regression");

  // Candidate & base run on strictly equivalent file population (existingFiles) when baseSha !== evaluatedSha,
  // and receipt.quality records the enclosing-file selectors (no narrowing proof)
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

test("G6 measures new-only and mixed files, enforces requireAllKilled on new files, and combines counts/scores", async () => {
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

  // Non-critical survivor in a new file FAILS CLOSED (requireAllKilled: true)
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

  // Mixed existing + new combines counts and scores (existing 1/2 Killed + new 1/1 Killed -> 2/3 = 66.67%, totalMutants = 3)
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

  // Mixed existing + new with 0 mutants in both still computes 100% cleanly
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

test("G6 evaluates bounded fault controls and derives real control flags and healthyControls", async () => {
  const dir = setupRepo();
  writeCampaign(dir, "grp-a", "a.ts");

  // Triggered fault controls with 0 dry-run mutants fails closed
  const zeroDryHost = makeHost(dir, {
    dryRun: { stdout: "Instrumented 1 source file(s) with 0 mutant(s)\n" },
    onRun: () => ({ mutantsByFile: { "src/a.ts": [] } }),
  });
  const zeroDryFail = await executeStageG6(makeCtx(dir, zeroDryHost.host));
  expect(zeroDryFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(zeroDryFail.result.reason).toContain("dry run instrumented 0 mutants");

  // Triggered fault controls with campaign file absent from candidateFiles fails closed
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

  // Triggered fault controls with campaign file in candidateFiles but missing on disk fails closed
  const missingOnDisk = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, {
      baseFiles: ["src/a.ts", "src/ghost.ts"],
      candidateFiles: ["src/a.ts", "src/ghost.ts"],
      changedFiles: ["src/a.ts"],
    }),
  );
  // First write campaign pointing to src/ghost.ts (in candidateFiles, not on disk)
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

  // Unsorted multiple missing campaign files are reported in sorted deterministic order (kills L538 .sort())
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

  // Restore single-file ghost campaign for broadMissingCamp check
  writeCampaign(dir, "grp-ghost", "ghost.ts");

  // When faultControlsTriggered is false (broad audit on docs change):
  // missing campaign file sets activationPassed=false, attributionPassed=false (does not hard-fail Killed)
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

  // Remove campaign; 0 dry-run mutants with faultControlsTriggered=true and empty campaign still passes Killed (kills L524)
  rmSync(join(dir, ".superman/ci/critical-campaign.json"));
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

test("G6 confirms timeout replays, rejects unconfirmed timeouts, and fails closed on unexpected replay exceptions", async () => {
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

  // Unexpected non-replayFailure throws inside replayMutant (both Error and non-Error) MUST fail closed (never undefined!)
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
  // Advance clock so candidate finishes inside budget, replay spawns inside budget, and replay pushes elapsed > 300s
  let step = 0;
  const times = [
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 350_000,
  ];
  const clock = () => new Date(times[Math.min(step++, times.length - 1)]);
  const res = await executeStageG6(makeCtx(dir, slowReplayHost.host, { now: clock }));
  expect(runCount).toBe(2);
  expect(res.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(res.result.reason).toContain("exceeded aggregate mutation deadline");
});

test("G6 passes remaining lane budget, fails closed BEFORE spawn when exhausted, and emits wallMs and §13 phases", async () => {
  const dir = setupRepo();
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
    // Decision 66: normal-lane --dryRunOnly runs under decoupled 660s timeout; post-routing measurement gets fresh 300s cap.
    expect(delays).toContain(660_000);
    expect(delays).toContain(300_000);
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
  } finally {
    spy.mockRestore();
  }

  // Slow lane budget exhausted BEFORE dry-run: fails closed WITHOUT spawning Stryker!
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

  // Slow lane budget exhausted BEFORE candidate run (exact 3_600_000 ms spent in dry-run): fails closed WITHOUT spawning candidate Stryker!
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

  // Normal lane budget exhausted AFTER routing before candidate spawn: fails closed WITHOUT spawning candidate Stryker!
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

test("G6 enforces broad floor with real base readGitBlob and fresh candidate source digests", async () => {
  const dir = setupRepo();
  const profile100 = makeBroadProfile(dir, ["src/a.ts"], 1, 0);
  const DEP_SRC = "export const dep = 1;\n";
  const readBaseA = async (sha: string, path: string) => {
    if (sha === BASE_SHA && path === "src/a.ts") return SRC_A;
    if (sha === BASE_SHA && path === "src/dep.ts") return DEP_SRC;
    return path === "stryker.config.json" ? '{"testRunner":"vitest"}' : undefined;
  };

  const survHost = makeHost(dir, {
    onRun: () => ({ mutantsByFile: { "src/a.ts": [makeMutant(1, { status: "Survived" })] } }),
  });
  const normalSkipFloor = await executeStageG6(
    makeCtx(dir, survHost.host, { baseBroadProfile: profile100, readGitBlob: readBaseA }),
  );
  expect(normalSkipFloor.result.status).toBe("pass");

  // Candidate modifies src/a.ts vs base: base read-back uses readGitBlob(BASE_SHA), candidate read-back hashes scanRoot!
  const modifiedA = "export function add(a: number, b: number): number {\n  return a + b + 0;\n}\n";
  writeFile(dir, "src/a.ts", modifiedA);
  const profileWithDisp: QualityProfileRecord = {
    ...profile100,
    counts: { ...profile100.counts, Killed: 1, Survived: 1, totalMutants: 2 },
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
          { path: "src/dep.ts", sha256: sha256(DEP_SRC) },
        ],
      },
    ],
  };
  const broadPass = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, {
      stage: "ci",
      broadAudit: true,
      baseBroadProfile: profileWithDisp,
      readGitBlob: readBaseA,
    }),
  );
  expect(broadPass.result.status).toBe("pass");

  // Tampered base bytes fail [approved-base] source bytes mismatch
  const tamperedBase = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, {
      stage: "ci",
      broadAudit: true,
      baseBroadProfile: profile100,
      readGitBlob: async (_sha: string, path: string) => (path === "src/a.ts" ? "// tampered base\n" : undefined),
    }),
  );
  expect(tamperedBase.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(tamperedBase.result.reason).toContain("source bytes mismatch");

  const broadReg = await executeStageG6(
    makeCtx(dir, survHost.host, {
      stage: "ci",
      broadAudit: true,
      baseBroadProfile: profile100,
      readGitBlob: readBaseA,
    }),
  );
  expect(broadReg.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(broadReg.result.reason).toContain("broad floor regression");

  const missingFiles = { "src/deleted.ts": "3".repeat(64) };
  const missingProfile: QualityProfileRecord = {
    ...profile100,
    files: missingFiles,
    sourceDigest: computeSourceDigest(missingFiles),
  };
  const broadMissing = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, {
      stage: "ci",
      broadAudit: true,
      baseBroadProfile: missingProfile,
      readGitBlob: readBaseA,
    }),
  );
  expect(broadMissing.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(broadMissing.result.reason).toContain("missing bound source file");
});

test("G6 records performanceDebt above target and fails closed when aggregate deadline is exceeded after run", async () => {
  const dir = setupRepo();

  const debtRes = await executeStageG6(makeCtx(dir, makeHost(dir).host, { now: makeClock(15_000) }));
  expect(debtRes.result.status).toBe("pass");
  expect(debtRes.quality?.performanceDebt).toMatchObject({ targetMs: 120_000 });

  // Candidate starts inside budget (200_000 < 300_000), finishes past aggregate deadline (350_000 > 300_000)
  let overStep = 0;
  const overTimes = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 350_000, 350_000, 350_000, 350_000];
  const overRes = await executeStageG6(
    makeCtx(dir, makeHost(dir).host, { now: () => new Date(overTimes[Math.min(overStep++, overTimes.length - 1)]) }),
  );
  expect(overRes.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(overRes.result.reason).toContain("exceeded aggregate mutation deadline");
});

test("ticket 48: G6 timeout replay honors SINGLE_REPLAY_CAP_MS (120s) and caps at Math.min(replayTimeoutMs, remainingMs)", async () => {
  const dir = setupRepo();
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
    // 1. Slow lane with 3_600_000 ms remaining: main measurement uses 3_600_000, isolated replay MUST cap at 120_000 (SINGLE_REPLAY_CAP_MS)!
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
    // Dry-run=660_000, main run=3_600_000, isolated replay=120_000 (NOT 3_600_000!)
    expect(delays).toContain(120_000);
    expect(delays.filter((d) => d === 3_600_000)).toHaveLength(1);

    // 2. When remainingMs shrinks below replayTimeoutMs (e.g., 45_000 < 120_000), replay caps at remainingMs!
    delays.length = 0;
    let tightRuns = 0;
    let tightClock = 0;
    const tightHost = makeHost(dir, {
      onRun: () => {
        tightRuns += 1;
        if (tightRuns === 1) tightClock += 255_000; // normal cap 300_000 -> 45_000 remaining!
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

    // 3. If clock ticks between confirmTimeouts computing replayTimeoutMs (80_000) and runSingleStrykerMeasurement checking budget (65_000), uses Math.min(80_000, 65_000) = 65_000!
    delays.length = 0;
    let shrinkRuns = 0;
    let shrinkClock = 0;
    let inReplaySetup = false;
    const shrinkHost = makeHost(dir, {
      onRun: () => {
        shrinkRuns += 1;
        if (shrinkRuns === 1) {
          shrinkClock = 220_000; // 80_000 remaining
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
    let replayTicks = 0;
    const shrinkRes = await executeStageG6(
      makeCtx(dir, shrinkHost.host, {
        now: () => {
          if (inReplaySetup) {
            replayTicks += 1;
            // After candidate end + confirmTimeouts remainingMs() + began(), advance 15_000 before runSingleStrykerMeasurement requireRemainingBudget()
            if (replayTicks === 4) shrinkClock += 15_000;
          }
          return new Date(shrinkClock);
        },
      }),
    );
    expect(shrinkRes.result.status, shrinkRes.result.reason).toBe("pass");
    expect(delays).toContain(65_000);
    expect(delays).not.toContain(80_000);
  } finally {
    spy.mockRestore();
  }
});

const TWO_SOURCES = ["src/a.ts", "src/b.ts", "README.md"];

/** The `--mutate` value of every Stryker invocation, in call order. */
function mutateValues(calls: readonly Call[]): string[] {
  return calls
    .filter((call) => call.args.includes("stryker"))
    .map((call) => call.args[call.args.indexOf("--mutate") + 1]);
}

function twoSourceRepo(): string {
  const dir = setupRepo();
  writeFile(dir, "src/b.ts", SRC_B);
  return dir;
}

test("AC 3 (ticket 13): the risk-affected lane mutates whole enclosing files unless function narrowing is proved", async () => {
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
  expect(new Set(mutateValues(calls))).toEqual(new Set(["src/a.ts"]));
});

/**
 * The change model's force-full record for the stage context. A spread, not a literal property, so the
 * replay on base (whose context lacks the field) runs and fails by assertion rather than by an
 * excess-property type error.
 */
function forcedFull(reason: string, group: "unknown-ownership" | "unclaimed" = "unknown-ownership") {
  return { affectedForceFull: { group, reason, triggers: [{ group, reason }] } };
}

test("AC 3 (ticket 13): a change-model force-full trigger broadens the risk-affected lane to every existing file", async () => {
  const dir = twoSourceRepo();
  const { host, calls } = makeHost(dir);

  const outcome = await executeStageG6(
    makeCtx(dir, host, {
      baseFiles: TWO_SOURCES,
      candidateFiles: TWO_SOURCES,
      ...forcedFull("README.md has no owner"),
    }),
  );

  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(new Set(mutateValues(calls))).toEqual(new Set(["src/a.ts,src/b.ts"]));
});

test("AC 3 (ticket 13): a change no provider claims is unknown impact, so its force-full trigger broadens the risk-affected lane like unknown ownership", async () => {
  const dir = twoSourceRepo();
  const { host, calls } = makeHost(dir);

  const outcome = await executeStageG6(
    makeCtx(dir, host, {
      baseFiles: TWO_SOURCES,
      candidateFiles: TWO_SOURCES,
      ...forcedFull("src/a.ts is claimed by no provider", "unclaimed"),
    }),
  );

  expect(outcome.result.status, outcome.result.reason).toBe("pass");
  expect(new Set(mutateValues(calls))).toEqual(new Set(["src/a.ts,src/b.ts"]));
});

test("AC 3 (ticket 13): a test-only change selects its mapped unchanged source, or broadens when unmapped, and never yields n/a", async () => {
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
  expect(new Set(mutateValues(mapped.calls))).toEqual(new Set(["src/b.ts"]));

  const unmapped = makeHost(dir);
  const unmappedOutcome = await executeStageG6(
    makeCtx(dir, unmapped.host, {
      baseFiles: TWO_SOURCES,
      candidateFiles: TWO_SOURCES,
      changedFiles: ["test/fixtures/input.json"],
    }),
  );

  expect(unmappedOutcome.result.status, unmappedOutcome.result.reason).toBe("pass");
  expect(new Set(mutateValues(unmapped.calls))).toEqual(new Set(["src/a.ts,src/b.ts"]));
});

test("AC 4 (ticket 13): G6 records the scope of the lane that ran, never a blanket plan label", async () => {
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

  const forced = await run({ changedFiles: ["src/a.ts"], ...forcedFull("x") });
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

test("ticket 59: restores modified and deleted originals without churning clean files and cleans .stryker-tmp across dryRun and measurement failures", async () => {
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

test("ticket 59: keeps exit-0 unrestored-file failure closed before cleaning originals and .stryker-tmp", async () => {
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

test("ticket 59: restores originals and cleans .stryker-tmp when Stryker spawn throws", async () => {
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

test("ticket 59: detects symlinked original on exit-0 and replaces it with a regular file", async () => {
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

test("ticket 59: replaces symlink or directory safely without following symlink, preserves mode, and isolates restore errors", async () => {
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

test("ticket 59: handles real ETIMEDOUT with partial stdout, preserving strykerTail, failureTail, quality, and restoring originals", async () => {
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

test("ticket 95: removes leftover stryker-setup-<worker>.js files after Stryker run or dry-run failure while preserving pre-existing and unrelated entries", async () => {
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

test("ticket 97: restores non-scope in-place residue from the Stryker backup and removes root setup files after a hard-killed run", async () => {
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

test("ticket 97: sweeps in-place residue at gate entry so a previously hard-killed run cannot poison the next gate run", async () => {
  const dir = setupRepo();
  plantInPlaceResidue(dir);

  const outcome = await executeStageG6(makeCtx(dir, makeHost(dir).host, { changedFiles: ["README.md"] }));
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a" });
  expectResidueSwept(dir);
});

function sweepAtEntry(dir: string) {
  return executeStageG6(makeCtx(dir, makeHost(dir).host, { changedFiles: ["README.md"] }));
}

test("ticket 97: restores newest backups first so the oldest original wins", async () => {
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

test("ticket 97: leaves content-equal targets untouched and restores regular targets in place", async () => {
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

test("ticket 97: restores missing targets and nested backup paths", async () => {
  const dir = setupRepo();
  writeFile(dir, ".stryker-tmp/backup-1/test/nested/deep/aux.test.ts", AUX_ORIGINAL);
  const outcome = await sweepAtEntry(dir);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(existsSync(join(dir, "test/nested/deep/aux.test.ts"))).toBe(true);
  expect(readFileSync(join(dir, "test/nested/deep/aux.test.ts"), "utf8")).toBe(AUX_ORIGINAL);
  expect(existsSync(join(dir, ".stryker-tmp"))).toBe(false);
});

test("ticket 97: replaces symlink and directory targets without following symlinks and skips non-file backup entries", async () => {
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

test("ticket 97: ignores non-backup entries inside the Stryker temp directory", async () => {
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

test("ticket 97: isolates a target restore failure while restoring readable files and retaining backups", async () => {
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

test("ticket 97: isolates an unreadable backup file while restoring readable files and retaining backups", async () => {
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

test("ticket 97: retains backups and fails when backup metadata is unreadable", async () => {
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

test("ticket 97: retains backups and fails when the Stryker temp directory is unreadable", async () => {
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

test("ticket 97: isolates an unreadable backup subdirectory while restoring readable files", async () => {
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

test("ticket 97: retains the temp directory and fails when it cannot be removed", async () => {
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

test("ticket 97: does not follow a symlinked .stryker-tmp during entry sweep", async () => {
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

test("ticket 97: removes a symlinked .stryker-tmp after a run without following it", async () => {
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

test("ticket 97: entry sweep removes only new regular setup files and preserves non-regular ones", async () => {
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

test("ticket 97: entry sweep leaves a pre-existing setup file untouched when .stryker-tmp is absent", async () => {
  const dir = setupRepo();
  writeFile(dir, "stryker-setup-existing.js", "preexisting\n");
  const outcome = await sweepAtEntry(dir);
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a" });
  expect(readFileSync(join(dir, "stryker-setup-existing.js"), "utf8")).toBe("preexisting\n");
});

test("ticket 97: surfaces cleanup failure and retains .stryker-tmp after a Stryker run", async () => {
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

test("ticket 97: surfaces cleanup failure and retains .stryker-tmp after a dry run", async () => {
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

test("ticket 97: full stage run sweeps residue before the pre-run status snapshot", async () => {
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

test("ticket 97: full stage run fails closed and retains .stryker-tmp when residue recovery is incomplete", async () => {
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

test("ticket 97: retains .stryker-tmp and fails closed when a mutation-scope original cannot be restored", async () => {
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

test("ticket 97: surfaces post-run temp-directory removal failure and retains .stryker-tmp", async () => {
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

test("ticket 97: surfaces dry-run temp-directory removal failure and retains .stryker-tmp", async () => {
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

test("ticket 97: surfaces post-run setup-file removal failure and retains .stryker-tmp", async () => {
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

test("ticket 97: surfaces post-run setup-file removal failure after a dry run and retains .stryker-tmp", async () => {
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

test("ticket 97: post-run cleanup fails closed when root setup files cannot be listed", async () => {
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

test("ticket 97: returns incomplete-report when cleanup fails on Stryker spawn errors", async () => {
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

test("ticket 97: entry sweep surfaces setup-file removal failure and retains .stryker-tmp", async () => {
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

test("ticket 97: entry sweep fails closed when the root setup listing cannot be read", async () => {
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

test("ticket 97: dry-run setup listing failure fails closed and preserves pre-existing setup files", async () => {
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

test("ticket 97: entry sweep fails closed when the Stryker temp entry cannot be inspected", async () => {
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

test("ticket 97: post-run cleanup fails closed when the Stryker temp entry cannot be inspected", async () => {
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

test("ticket 97: unscoped full stage failure reports the stage-named incomplete recovery", async () => {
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

test("ticket 59: preserves dryRun phases, fallback reason, and numeric zeros on normal-lane and pre-spawn dryRun failures", async () => {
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
  });
  expect(Object.hasOwn(hunksDryFail.quality ?? {}, "dryRunMutants")).toBe(false);
});

test("ticket 59: uses exit fallback and numeric zeros on empty-output and pre-spawn dryRun failures", async () => {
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
    }),
  );
  expect(preSpawnDryFail.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(preSpawnDryFail.quality).toEqual({
    lane: "normal",
    wallMs: 0,
    dryRunMs: 0,
    phases: { controls: 0, startup: 0, dryRun: 0 },
  });
});

test("ticket 59: strips OSC, full CSI, and C0/DEL control chars, bounds 64 KiB scan window, and protects UTF-16 surrogate pairs in strykerTail", async () => {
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

test("ticket 59: preserves quality phases, timings, and capped failureTail on nightly corpus and risk-affected failures", async () => {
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

test("ticket 59: preserves quality on changed-hunks measurement failure and reuses a single budget snapshot on post-run deadline", async () => {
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
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        schema: "superman.bootstrap-quality/3",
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
        checker: "superman-cli",
        snapshotRunner: "superman-cli",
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

test("ticket 59: preserves quality on whole-scope critical survivor, empty scope, and forged baseline failures", async () => {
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

  const forged = await executeStageG6(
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
  expect(forged.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(forged.quality).toMatchObject({ lane: "normal", dryRunMutants: 1 });
});

test("ticket 59: preserves quality on below-ratchet-floor failures and passes exact equality boundaries", async () => {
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

test("ticket 59: preserves primary .superman-ci/mutation.json across confirmed and multi-attempt timeout replays without rewriting non-timeout reports", async () => {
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

test("ticket 59: preserves primary .superman-ci/mutation.json across failed, deleted-dir, and throwing timeout replays", async () => {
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

test("ticket 59: returns incomplete-report when primary mutation.json is missing before timeout replay", async () => {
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

test("ticket 59: reports restore I/O errors on passing replays without masking failing replays", async () => {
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

test("ticket 106: scopes timeout replay to covering test files from the primary report", async () => {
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

test("ticket 106: leaves timeout replay unscoped when covering test files are unavailable", async () => {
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

test("ticket 106: scoped timeout replay preserves the primary report and keeps the 120s replay cap", async () => {
  const { dir, twoFileCtx, expectPrimaryReportPreserved } = makeReplayFixture();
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
  } finally {
    spy.mockRestore();
  }
});

test("ticket 106: falls back unscoped for an empty coveredBy test ID list", async () => {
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

test("ticket 106: scopes each of two timeout mutants to its own covering test files", async () => {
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

test("ticket 106: parses primary report entries defensively and keeps the first duplicate test id", async () => {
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

test("ticket 106: falls back unscoped when the primary report testFiles is not an object", async () => {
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

test("ticket 106: sorts covering test files regardless of coveredBy order", async () => {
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

test("ticket 106: falls back unscoped for mixed usable and unusable coveredBy ids", async () => {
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

test("ticket 106: falls back unscoped when a coveredBy id maps to no test file", async () => {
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

test("AC 1 (ticket 54): a mutant wholly inside an added line is selected and blocks, while a node spanning past it is not measured", async () => {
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

test("AC 2 (ticket 54): the pull-request lane's --mutate is the added lines per changed file in the fast lane and g6-slow", async () => {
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

test("AC 3 (ticket 54): a new source file stays whole-file, and its surviving mutant blocks", async () => {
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

test("AC 4 (ticket 54): the routed count and the measurement use the changed-line selection, and the whole-file count never routes", async () => {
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

test("AC 4 (ticket 54): a new-file-only selection needs no whole-file count, and a negative exclusion fails closed", async () => {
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

test("AC 5 (ticket 54): a changed in-scope file whose unified diff cannot be read fails closed", async () => {
  const dir = setupRepo();
  const { host } = changedLineHost(dir, { selected: 1, whole: 2 }, () => ({ mutantsByFile: {} }));
  const outcome = await executeStageG6(changedLineCtx(dir, host, { readUnifiedDiff: async () => undefined }));
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(outcome.result.reason).toContain("cannot read the unified diff of changed file src/a.ts");
});

test("AC 5 (ticket 54): a deletion-only changed file is not part of the selection, even beside an added-line file", async () => {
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

test("AC 5 (ticket 54): a failing whole-file exclusion count fails closed, and a deletion-only change selects nothing", async () => {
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
  expect(outcome.result).toMatchObject({ gate: "G6", status: "n/a", reason: "declared pre-pr n/a" });
  expect(deletionOnly.calls).toHaveLength(0);
});

test("AC 4 (ticket 54): the broad lane allows a changed file that instruments no mutants to be omitted from the report", async () => {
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

test("ticket 55: the 30 s provisional deadline is recorded while the lane's aggregate deadline still bounds the run", async () => {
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

test("ticket 55: a changed-line measurement past the enforced aggregate deadline fails as incomplete evidence", async () => {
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

test("ticket 55: a changed-line measurement between the 15 s p95 target and the deadline passes with performanceDebt", async () => {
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

test("ticket 55: a changed-line measurement under the 15 s target records no performance debt", async () => {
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

test("ticket 57: a slow-lane measurement over the 30 min p95 target records performanceDebt", async () => {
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

test("ticket 57: a slow-lane measurement under the 30 min p95 target records no performanceDebt", async () => {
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

test("ticket 52: a local changed-line measurement passes --incremental to Stryker, and the ci stage refuses it", async () => {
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

test("ticket 79: preserves DryRunExecutor stdout failure summary in reason and strykerTail when stderr throws a 12-line ConfigError stack trace", async () => {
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

test("ticket 79: enforces two-stream line budgets across DryRunExecutor and plain tails", async () => {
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

test("ticket 79: enforces single-stream line and two-stream character budgets", async () => {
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

test("ticket 79: combines spawn ETIMEDOUT with DryRunExecutor stdout summary", async () => {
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

test("ticket 79: protects UTF-16 surrogate pairs at head-cap, two-stream join, and 64 KiB scan boundaries", async () => {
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

test("ticket 90: changed-line lane passes bounded fault controls when selected lines hold 0 mutants but whole-file dry run discovers mutants, keeping fast-lane routing", async () => {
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

test("ticket 90: changed-line lane still fails closed when both changed-line and whole-file dry runs instrument 0 mutants", async () => {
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

test("ticket 90: changed-line ratchet tightening counts full-scope dry-run mutants for discovery and routing when changed file holds 0 mutants", async () => {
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

test("ticket 90: new-file-only changed-line selection passes bounded fault controls when wholeCount is 0", async () => {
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

test("ticket 96: names the killing signal in the reason of a signal-killed Stryker run", async () => {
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

test("ticket 96: names the error code in the reason of an errored Stryker run", async () => {
  const dir = setupRepo();
  const baseHost = makeHost(dir).host as NonNullable<StageMutationContext["host"]>;
  const timedOutHost = interceptCommand(baseHost, (opts, delegate) => {
    if (!opts.args.includes("stryker") || opts.args.includes("--dryRunOnly")) return delegate();
    let resolveStatus!: (val: { code: number; signal: string | null }) => void;
    const status = new Promise<{ code: number; signal: string | null }>((resolve) => {
      resolveStatus = resolve;
    });
    return {
      pid: 4245,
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
      status,
      kill(signal: string) {
        resolveStatus({ code: 143, signal });
      },
    };
  });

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

test("ticket 98: nightly shard runs Stryker only on ownedFiles, records notMeasured, skips --dryRunOnly, and partitions disjointly with consistent partitionDigest", async () => {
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

test("ticket 98: nightly shard verifies discovery directly from measured Stryker report and fails closed on 0 discovered mutants", async () => {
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

test("ticket 98: nightly shard enforces internal shard deadline strictly below 60 minutes and flushes receipt metadata on breach", async () => {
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

test("ticket 98: nightly shard replays confirmTimeouts inside the shard budget and flushes quality.shard on deadline breach", async () => {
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

test("ticket 98: nightly shard runs all 8 fresh critical acceptance cases natively and fails closed on any critical-case failure", async () => {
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

test("ticket 98: partial shard skips whole-repo superman.ratchet.json floor comparison and marks satisfiesFullBar=false in stageQuality", async () => {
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

test("ticket 98: nightly shard spreads temporal dispositions, handles sparse K > |S|, and fails closed on critical survivor, blob lookup failure, or invalid shard args", async () => {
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

test("ticket 98: nightly shard records critical and activation control phases and tolerates triggered fault controls with no missing campaign files", async () => {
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

test("ticket 98: nightly shard bounded fault controls report sorted missing campaign files and fail on missing candidate or disk spans", async () => {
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

test("ticket 98: nightly shard critical failure without readable Stryker policy omits shard metadata", async () => {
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

test("ticket 98: nightly shard fails closed when the measured Stryker run fails", async () => {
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

test("ticket 98: nightly shard caps critical survivor summary at 20", async () => {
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

function runtimeShardLegOrder(): NonNullable<StageMutationContext["shardLegOrder"]> {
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

test("ticket 102: sharded g6-slow whole-scope refresh runs only ownedFiles, skips dryRun, records full quality.shard, runs 8 critical cases, and ignores SUPERMAN_LEG", async () => {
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
  });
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
    deadlineMs: 2_700_000,
    jobCapMs: 3_600_000,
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

test("ticket 102: sharded g6-slow derives discovery and healthy controls from measured report so NoCoverage and confirmed Timeout shards pass controls", async () => {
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
  });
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
  });
  expect(timeout.result.status, timeout.result.reason).toBe("pass");
  expect(timeoutHost.calls.filter(isTimeoutReplay).length).toBeGreaterThan(0);
  expect(timeout.quality?.controls).toEqual({
    discoveryPassed: true,
    activationPassed: true,
    attributionPassed: true,
  });
  expect((timeout.quality?.shard as { counts?: { Timeout?: number } } | undefined)?.counts?.Timeout).toBeGreaterThan(0);
});

test("ticket 102: sharded g6-slow enforces the 45m deadline and replays inside the shard budget, flushing quality.shard and failing closed", async () => {
  const { dir, files, sizes } = setupMultiFileShardRepo();
  const ratchet = proposedSlowRatchet();
  let clock = Date.parse(FIXED_TIME);
  const overDeadlineHost = makeHost(dir, {
    onRun: () => {
      clock += 50 * 60_000;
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
  });
  expect(exceeded.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(exceeded.result.reason).toContain("exceeded aggregate mutation deadline");
  expect(exceeded.quality?.shard).toMatchObject({
    shardIndex: 0,
    shardCount: 2,
    leg: RUNTIME_SHARD_LEG,
    shardWeights: [1, 1],
    qualityInputsHash: ratchet.hash,
    deadlineMs: 2_700_000,
    jobCapMs: 3_600_000,
    dryRunSkipped: true,
  });
  expect(exceeded.result.notMeasured).toBeDefined();

  clock = Date.parse(FIXED_TIME);
  const replayHost = makeHost(dir, {
    onRun: (call, parsed): RunHookResult => {
      if (isTimeoutReplay(call)) clock += 46 * 60_000;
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
  });
  expect(replayHost.calls.filter(isTimeoutReplay)).toHaveLength(1);
  expect(replayExceeded.result).toMatchObject({ gate: "G6", status: "fail", kind: "incomplete-report" });
  expect(replayExceeded.result.reason).toContain("exceeded aggregate mutation deadline");
  expect(replayExceeded.quality?.shard).toMatchObject({
    shardIndex: 0,
    shardCount: 2,
    deadlineMs: 2_700_000,
    jobCapMs: 3_600_000,
  });
  expect(
    (replayExceeded.quality?.shard as { counts?: { Timeout?: number } } | undefined)?.counts?.Timeout,
  ).toBeGreaterThan(0);
});

test("ticket 102: sharded g6-slow tightening enforces changed-line/new-file blocking kills on owned files and records provenance", async () => {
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
  });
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
  });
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
  });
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
  });
  expect(newFileBlocked.result).toMatchObject({ gate: "G6", status: "fail", kind: "mutation-survivor" });
  expect(newFileBlocked.quality?.shard).toMatchObject({
    changedLineChecked: true,
    newOwnedFiles: ["src/new.ts"],
    changedLineBlockingSurvivors: 1,
  });
});

test("ticket 102: sharded g6-slow verifies the assigned canonical leg strictly against runtime and never env.SUPERMAN_LEG", async () => {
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
  });
  expect(outcome.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(outcome.result.reason).toContain(wrongLeg);
  expect(outcome.result.reason).toContain(RUNTIME_SHARD_LEG);
  expect(outcome.quality?.shard).toMatchObject({ leg: wrongLeg, shardIndex: 0, shardCount: 2, dryRunSkipped: true });
  expect(host.calls.some((call) => call.args.includes("stryker"))).toBe(false);
});

test("ticket 102: sharded g6-slow refuses non-Stryker engines and ordinary changed-line PRs in stage execution", async () => {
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
  });
  expect(nonStryker.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(nonStryker.result.reason).toContain("Stryker");

  const envEngine = await executeStageG6({
    ...makeCtx(dir, makeHost(dir).host, { ...baseOverrides, env: { SUPERMAN_MUTATION_ENGINE: "cargo-mutants" } }),
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: runtimeShardLegOrder(),
  });
  expect(envEngine.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(envEngine.result.reason).toContain("Stryker");

  const configuredEngine = await executeStageG6({
    ...makeCtx(dir, makeHost(dir).host, {
      ...baseOverrides,
      mutationEngines: [{ language: "ts", tool: "muex", scope: ["src/**/*.ts"], options: [] }],
    }),
    mutationShard: { shardIndex: 0, shardCount: 2 },
    shardLegOrder: runtimeShardLegOrder(),
  });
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
  });
  expect(changedLine.result).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(changedLine.result.reason).toContain("whole-scope");
  expect(makeHost(dir).calls.some((call) => call.args.includes("stryker"))).toBe(false);
});

test("ticket 102: evaluateFullStageQuality binds sharded g6-slow meta/executionIdentity leg to runtime and emits partial-feedback or fail", async () => {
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
  });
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
    deadlineMs: 2_700_000,
    jobCapMs: 3_600_000,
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
  });
  expect(mismatch.code).toBe(1);
  expect(mismatch.verdict).toBe("fail");
  expect(mismatch.satisfiesFullBar).toBe(false);
  expect(mismatch.executionIdentity.leg).toBe(RUNTIME_SHARD_LEG);
  expect(mismatch.results[0]).toMatchObject({ gate: "G6", status: "fail", kind: "policy-refusal" });
  expect(mismatch.quality?.shard).toMatchObject({ leg: spoofLeg, shardIndex: 0, shardCount: 2 });
});

test("ticket 102: slow-lane inspection reads ratchet/policy/scope from Git trees only and rejects scope or policy symlinks", async () => {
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
        schema: "superman.bootstrap-quality/3",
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
        checker: "superman-cli",
        snapshotRunner: "superman-cli",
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

test("ticket 102: sharded whole-scope scope excludes negated test paths from ownedFiles and notMeasured", async () => {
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
  });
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
