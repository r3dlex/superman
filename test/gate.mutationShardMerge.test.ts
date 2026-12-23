import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { type RunResult, run } from "../src/cli.ts";
import { canonicalProfileHash, type ExecutionProfile } from "../src/gates/executionProfiles.ts";
import {
  type MutationShardPartition,
  partitionMutationCorpus,
  SLOW_SHARD_JOB_CAP_MS,
  SLOW_SHARD_STRYKER_MS,
} from "../src/gates/mutationShard.ts";
import {
  MAX_EXPECTED_SHARDS,
  MAX_SHARD_RECEIPT_BYTES,
  type NightlyMergeOutcome,
  runNightlyMerge,
  runSlowMerge,
} from "../src/gates/mutationShardMerge.ts";
import { readSchema, validateSchema } from "../src/schema.ts";
import { configTemplate } from "../src/templates/config.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const BASE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);
const FIXED_NOW_MS = Date.parse("2026-12-21T12:00:00.000Z");
const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_AUTHOR_NAME: "tester",
  GIT_AUTHOR_EMAIL: "tester@example.com",
  GIT_COMMITTER_NAME: "tester",
  GIT_COMMITTER_EMAIL: "tester@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

const CRITICAL_CASES = [
  { id: "policy-selection-and-result-completeness", module: "src/a.ts", case: "test/c1.test.ts", runner: "vitest" },
  { id: "hbm-artifact-identity-and-receipt-safety", module: "src/a.ts", case: "test/c2.test.ts", runner: "vitest" },
  { id: "policy-preflight-and-tool-routing", module: "src/a.ts", case: "test/c3.test.ts", runner: "vitest" },
  { id: "coverage-inventory-and-floor-safety", module: "src/a.ts", case: "test/c4.test.ts", runner: "vitest" },
  { id: "duplication-and-mutation-evidence", module: "src/a.ts", case: "test/c5.test.ts", runner: "vitest" },
  { id: "protected-path-and-traceability-policy", module: "src/a.ts", case: "test/c6.test.ts", runner: "vitest" },
  { id: "approval-and-credential-boundaries", module: "src/a.ts", case: "test/c7.test.ts", runner: "vitest" },
  { id: "path-and-process-safety", module: "src/a.ts", case: "test/c8.test.ts", runner: "vitest" },
];

const RUNTIME_BIN_SHA: Record<string, string> = {
  "darwin-arm64": "1".repeat(64),
  "linux-x64": "2".repeat(64),
  "linux-arm64": "3".repeat(64),
};
const RUNTIME_CONFIG_SHA = "4".repeat(64);
const DENORT_BINARY_SHA = "5".repeat(64);
const SUPERMAN_BINARY_SHA = "6".repeat(64);
const SUPERMAN_RECIPE_SHA = "7".repeat(64);
const ARCHIVE_SHA = "8".repeat(64);

function toolAssetsDocument(): Record<string, unknown> {
  const denortEntries = Object.fromEntries(
    ["darwin-arm64", "linux-x64", "linux-arm64"].map((platform) => [
      platform,
      {
        url: `https://github.com/denoland/deno/releases/download/v2.9.9/denort-${platform}.zip`,
        sha256: ARCHIVE_SHA,
        binarySha256: DENORT_BINARY_SHA,
        status: "accepted",
        approval: "gate1#1",
      },
    ]),
  );
  const supermanEntries = Object.fromEntries(
    ["darwin-arm64", "linux-x64", "linux-arm64"].map((platform) => [
      platform,
      {
        url: `https://github.com/r3dlex/superman/releases/download/v0.0.0/superman-${platform}.zip`,
        sha256: ARCHIVE_SHA,
        binarySha256: SUPERMAN_BINARY_SHA,
        buildRecipeSha256: SUPERMAN_RECIPE_SHA,
        status: "accepted",
        approval: "gate1#1",
      },
    ]),
  );
  return {
    deno: {
      version: "2.9.9",
      status: "accepted",
      approval: "gate1#1",
      entrypoint: "src/main.ts",
      digests: [
        { name: "runtime-config", path: ".superman/deno-bootstrap/runtime-config.json", sha256: RUNTIME_CONFIG_SHA },
      ],
      ...Object.fromEntries(
        ["darwin-arm64", "linux-x64", "linux-arm64"].map((platform) => [
          platform,
          {
            url: `https://github.com/denoland/deno/releases/download/v2.9.9/deno-${platform}.zip`,
            sha256: ARCHIVE_SHA,
            binarySha256: RUNTIME_BIN_SHA[platform],
            status: "accepted",
            approval: "gate1#1",
          },
        ]),
      ),
    },
    denort: { version: "2.9.9", status: "accepted", approval: "gate1#1", ...denortEntries },
    superman: { version: "0.0.0", status: "accepted", approval: "gate1#1", ...supermanEntries },
  };
}

const DEFAULT_SOURCES: Record<string, string> = {
  "src/a.ts": "export const a = 1;\nexport const aa = 2;\nexport const aaa = 3;\n",
  "src/b.ts": "export const b = 2;\nexport const bb = 3;\n",
  "src/c.ts": "export const c = 3;\nexport const cc = 4;\n",
  "src/d.ts": "export const d = 4;\nexport const dd = 5;\n",
  "src/e.ts": "export const e = 5;\n",
  "src/f.ts": "export const f = 6;\n",
  "src/x.test.ts": "export const x = 0;\n",
};

type ShardCounts = {
  Killed: number;
  Survived: number;
  NoCoverage: number;
  Timeout: number;
  CompileError: number;
  RuntimeError: number;
  Ignored: number;
  Pending: number;
  excluded: number;
  totalMutants: number;
};

const DEFAULT_COUNTS: ShardCounts[] = [
  {
    Killed: 3,
    Survived: 1,
    NoCoverage: 0,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 1,
    totalMutants: 4,
  },
  {
    Killed: 4,
    Survived: 0,
    NoCoverage: 1,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 0,
    totalMutants: 5,
  },
  {
    Killed: 2,
    Survived: 1,
    NoCoverage: 0,
    Timeout: 1,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 2,
    totalMutants: 4,
  },
  {
    Killed: 2,
    Survived: 0,
    NoCoverage: 0,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 0,
    totalMutants: 2,
  },
  {
    Killed: 3,
    Survived: 1,
    NoCoverage: 0,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 1,
    totalMutants: 4,
  },
  {
    Killed: 1,
    Survived: 0,
    NoCoverage: 0,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 0,
    totalMutants: 1,
  },
];

type ProfileFixture = { profile: ExecutionProfile; runnerId: number; runnerName: string };

function makeProfile(leg: "darwin-arm64" | "linux-x64" | "linux-arm64"): ProfileFixture {
  const platform = leg === "darwin-arm64" ? "macos-arm64" : leg;
  const os = leg === "darwin-arm64" ? "macos" : "linux";
  const arch = leg === "linux-x64" ? "x64" : "arm64";
  const runsOn =
    leg === "darwin-arm64"
      ? ["self-hosted", "macOS", "ARM64"]
      : leg === "linux-x64"
        ? ["self-hosted", "Linux", "X64"]
        : ["self-hosted", "Linux", "ARM64"];
  const runnerId = leg === "darwin-arm64" ? 201 : leg === "linux-x64" ? 202 : 203;
  const runnerName = `runner-${leg}`;
  const base: Omit<ExecutionProfile, "profileHash"> = {
    id: `${leg}-shard`,
    platform,
    runnerGroup: "default",
    runsOn,
    trustProfile: "nightly-shard",
    available: true,
    environmentKind: "existing-native",
    jobs: ["nightly-g6-shard"],
    os,
    arch,
    runnerGroupId: 1,
    approvedRunners: [{ id: runnerId, name: runnerName }],
    nativeInventory: {
      recordedAt: "2026-12-20T00:00:00Z",
      host: `fixture-${leg}`,
      runnerVersion: "2.334.0",
    },
    access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
  };
  return { profile: { ...base, profileHash: canonicalProfileHash(base) }, runnerId, runnerName };
}

type Fixture = {
  cwd: string;
  sha: string;
  k: number;
  scopeFiles: string[];
  sizes: Map<string, number>;
  partition: MutationShardPartition;
  profiles: Record<string, ProfileFixture>;
  targetEnv: Record<string, string | undefined>;
};

type FixtureOptions = {
  k?: number;
  ratchetFloor?: number;
  omitRatchet?: boolean;
  malformedRatchet?: boolean;
  temporalFiles?: string[];
  sourceFiles?: Record<string, string>;
  scopePatterns?: string[];
};

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function setupFixture(options?: FixtureOptions): Fixture {
  const cwd = mkdtempSync(join(tmpdir(), "superman-shard-merge-"));
  tempDirs.push(cwd);
  const k = options?.k ?? 6;
  const sources = options?.sourceFiles ?? DEFAULT_SOURCES;
  const profiles: Record<string, ProfileFixture> = {};
  for (const leg of ["darwin-arm64", "linux-x64", "linux-arm64"] as const) {
    profiles[leg] = makeProfile(leg);
  }
  writeFile(
    cwd,
    "superman.config.json",
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "nightly-corpus-merge", app: "github-actions" }],
    }),
  );
  writeFile(
    cwd,
    ".superman/ci/bootstrap.json",
    JSON.stringify({
      version: 1,
      tools: {
        stryker: "10.1.1",
        typescript: "5.9.3",
        biome: "2.6.11",
        node: "26",
        pnpm: "12.29.0",
        vitest: "5.1.2",
      },
      policyInputs: [],
      quality: {
        mutation: {
          scope: options?.scopePatterns ?? ["src/**/*.ts", "!**/*.test.ts"],
          critical: CRITICAL_CASES,
        },
      },
    }),
  );
  writeFile(
    cwd,
    ".superman/ci/execution-profiles.json",
    JSON.stringify({ version: 1, profiles: Object.values(profiles).map((entry) => entry.profile) }),
  );
  writeFile(cwd, ".superman/ci/tool-assets.json", JSON.stringify(toolAssetsDocument()));
  const temporalFiles = options?.temporalFiles ?? [];
  writeFile(
    cwd,
    ".superman/ci/mutation-dispositions.json",
    JSON.stringify({
      version: 1,
      dispositions: temporalFiles.map((file) => ({ kind: "temporal", file })),
    }),
  );
  if (!options?.omitRatchet) {
    writeFile(
      cwd,
      "superman.ratchet.json",
      options?.malformedRatchet
        ? "{not-json"
        : JSON.stringify({
            jscpdPct: 0,
            mutationScore: options?.ratchetFloor ?? 40,
            qualityInputsHash: "f".repeat(64),
          }),
    );
  }
  for (const [rel, content] of Object.entries(sources)) writeFile(cwd, rel, content);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  git("add", ".");
  git("commit", "-m", "init");
  const sha = git("rev-parse", "HEAD");
  const scopeFiles = Object.keys(sources)
    .filter((file) => file.startsWith("src/") && file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .sort();
  const sizes = new Map(scopeFiles.map((file) => [file, Buffer.byteLength(sources[file] as string, "utf8")]));
  const partition = partitionMutationCorpus({
    evaluatedSha: sha,
    scope: scopeFiles,
    blobSizes: sizes,
    shardCount: k,
    temporalFiles,
  });
  if (!partition.ok) throw new Error(partition.reason);
  const targetEnv: Record<string, string | undefined> = {
    ...GIT_ENV,
    GITHUB_RUN_ID: "42",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_REPOSITORY: "acme/widgets",
    GITHUB_WORKFLOW: ".github/workflows/ci.yml",
    GITHUB_JOB: "nightly-corpus-merge",
    GITHUB_EVENT_NAME: "schedule",
    GITHUB_REF: "refs/heads/main",
    HEAD_REF: "main",
    SUPERMAN_LEG: "linux-x64",
    SUPERMAN_WORKFLOW: ".github/workflows/ci.yml",
    SUPERMAN_JOB: "nightly-corpus-merge",
    RUNNER_NAME: "runner-merge",
    RUNNER_ENVIRONMENT: "self-hosted",
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
  };
  return { cwd, sha, k, scopeFiles, sizes, partition: partition.partition, profiles, targetEnv };
}

function gitCommitFiles(cwd: string, paths: readonly string[]): string {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("add", "-A", "--", ...paths);
  git("commit", "-m", "policy change");
  return git("rev-parse", "HEAD");
}

function cloneCounts(index: number, overrides?: Partial<ShardCounts>): ShardCounts {
  const base = DEFAULT_COUNTS[index % DEFAULT_COUNTS.length] as ShardCounts;
  return { ...base, ...overrides };
}

function expectedShardScore(counts: ShardCounts): number {
  return counts.totalMutants > 0 ? (100 * counts.Killed) / counts.totalMutants : 100;
}

function buildExecutionIdentity(fixture: Fixture, index: number): Record<string, unknown> {
  const shard = fixture.partition.shards[index] as MutationShardPartition["shards"][number];
  const profile = (fixture.profiles[shard.leg] as ProfileFixture).profile;
  const runner = profile.approvedRunners[0] as { id: number; name: string };
  return {
    stage: "gate.nightly",
    runId: 42,
    attempt: 1,
    leg: shard.leg,
    platform: profile.platform,
    os: profile.os,
    arch: profile.arch,
    artifactName: `superman-receipt-42-1-${fixture.sha}-${shard.leg}`,
    workflow: ".github/workflows/ci.yml",
    job: "nightly-g6-shard",
    runnerName: runner.name,
    runnerEnvironment: "self-hosted",
    runnerOs: profile.os === "macos" ? "macOS" : "Linux",
    runnerArch: profile.arch === "x64" ? "X64" : "ARM64",
    eventName: "schedule",
    ref: "refs/heads/main",
    access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
    profileId: profile.id,
    profileHash: profile.profileHash,
    trustProfile: profile.trustProfile,
    environmentKind: profile.environmentKind,
    runnerGroup: profile.runnerGroup,
    runsOn: profile.runsOn,
    runnerId: runner.id,
    runnerGroupId: profile.runnerGroupId,
    nativeInventory: profile.nativeInventory,
  };
}

function buildRuntimeIdentity(fixture: Fixture, index: number): Record<string, unknown> {
  const shard = fixture.partition.shards[index] as MutationShardPartition["shards"][number];
  return {
    host: "deno",
    version: "2.9.9",
    denoVersion: "2.9.9",
    channel: "stable",
    form: "source",
    standalone: false,
    v8: "14.2.231.9",
    typescript: "5.9.2",
    mainModule: "file:///repo/src/main.ts",
    execPath: "/opt/superman/bin/deno",
    executableSha256: RUNTIME_BIN_SHA[shard.leg],
    nodeHost: { version: "v26.14.0", nodeDenoGlobal: "undefined" },
    digests: { "runtime-config": RUNTIME_CONFIG_SHA },
    launchFlags: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"],
  };
}

function buildShardReceipt(
  fixture: Fixture,
  index: number,
  overrides?: { counts?: Partial<ShardCounts>; mutate?: (receipt: Record<string, unknown>) => void },
): Record<string, unknown> {
  const counts = cloneCounts(index, overrides?.counts);
  const shard = fixture.partition.shards[index] as MutationShardPartition["shards"][number];
  const ownedSet = new Set(shard.files);
  const notMeasured = fixture.scopeFiles.filter((file) => !ownedSet.has(file));
  const mutationScore = expectedShardScore(counts);
  const receipt: Record<string, unknown> = {
    schema: "superman.receipt/1",
    kind: "gate.nightly",
    stage: "nightly",
    scope: ["G6"],
    satisfiesFullBar: false,
    repo: "acme/widgets",
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    testedMergeSha: fixture.sha,
    evaluatedSha: fixture.sha,
    branch: "main",
    tools: {
      superman: "0.0.0",
      deno: "2.9.9",
      node: "v26.14.0",
      stryker: "10.1.1",
      typescript: "5.9.3",
      biome: "2.6.11",
      pnpm: "12.29.0",
      vitest: "5.1.2",
    },
    results: [
      {
        gate: "G6",
        status: "pass",
        toolVersion: "10.1.1",
        score: mutationScore,
        metrics: { mutants: counts.totalMutants, dryRunMutants: 0 },
        notMeasured,
        rawCounts: counts,
      },
    ],
    inputIntegrity: { status: "pass", scope: "whole-tree" },
    executionIdentity: buildExecutionIdentity(fixture, index),
    runtimeIdentity: buildRuntimeIdentity(fixture, index),
    quality: {
      lane: "corpus",
      shard: {
        algorithm: "lpt-blob-bytes/1",
        shardIndex: index,
        shardCount: fixture.k,
        leg: shard.leg,
        wave: shard.wave,
        partitionDigest: fixture.partition.partitionDigest,
        ownedFiles: [...shard.files],
        notMeasured,
        ownedBytes: shard.totalBytes,
        criticalCases: CRITICAL_CASES.map((item) => ({
          id: item.id,
          case: item.case,
          runner: item.runner,
          status: "pass",
        })),
        deadlineMs: 50 * 60_000,
        jobCapMs: 60 * 60_000,
        dryRunSkipped: true,
        counts,
        mutationScore,
      },
    },
    feedback: "partial",
    exitCode: 0,
    verdict: "pass",
    startedAt: "2026-12-21T00:00:00.000Z",
    durationMs: 1000,
  };
  overrides?.mutate?.(receipt);
  return receipt;
}

function writeShardDirectory(fixture: Fixture, receipts: ReadonlyMap<string, unknown> | readonly unknown[]): string {
  const dir = join(fixture.cwd, ".superman-ci", "shards");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (receipts instanceof Map) {
    for (const [name, content] of receipts) writeFileSync(join(dir, name), String(content), "utf8");
  } else {
    receipts.forEach((receipt, index) => {
      writeFileSync(join(dir, `shard-${index}.json`), JSON.stringify(receipt, null, 2), "utf8");
    });
  }
  return dir;
}

function writeDefaultShards(
  fixture: Fixture,
  mutate?: (index: number, receipt: Record<string, unknown>) => Record<string, unknown> | undefined,
): Record<string, unknown>[] {
  const receipts = Array.from({ length: fixture.k }, (_, index) => buildShardReceipt(fixture, index));
  const next = mutate ? receipts.map((receipt, index) => mutate(index, receipt) ?? receipt) : receipts;
  writeShardDirectory(fixture, next);
  return next;
}

function mergeArgs(
  fixture: Fixture,
  overrides?: Partial<Record<"shards" | "expectedShards" | "receipt", string>>,
): string[] {
  return [
    "gate",
    "nightly-merge",
    "--shards",
    overrides?.shards ?? ".superman-ci/shards",
    "--expected-shards",
    overrides?.expectedShards ?? String(fixture.k),
    "--receipt",
    overrides?.receipt ?? ".superman-ci/merged.json",
  ];
}

async function runMerge(
  fixture: Fixture,
  overrides?: Partial<Record<"shards" | "expectedShards" | "receipt", string>>,
) {
  return run(mergeArgs(fixture, overrides), {
    cwd: fixture.cwd,
    host: nodeHost(),
    env: fixture.targetEnv,
    now: () => FIXED_NOW_MS,
  });
}

function mergedReceiptPath(fixture: Fixture): string {
  return join(realpathSync(fixture.cwd), ".superman-ci", "merged.json");
}

function readMergedReceipt(fixture: Fixture): Record<string, unknown> {
  return JSON.parse(readFileSync(mergedReceiptPath(fixture), "utf8")) as Record<string, unknown>;
}

function expectSchemaValid(receipt: unknown): void {
  expect(validateSchema(receipt, readSchema("receipt"))).toEqual([]);
}

type FailureExpectation = {
  pattern?: RegExp;
  kind?: string;
  receipt?: boolean;
};

function expectMergeRefusal(result: RunResult | NightlyMergeOutcome, fixture: Fixture, expected?: FailureExpectation) {
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toMatch(expected?.pattern ?? /G6/);
  if (expected?.receipt === false) return;
  expect(result.receipt).toBe(mergedReceiptPath(fixture));
  const receipt = readMergedReceipt(fixture);
  expectSchemaValid(receipt);
  expect(receipt.kind).toBe("gate.nightly");
  expect(receipt.stage).toBe("nightly");
  expect(receipt.verdict).toBe("fail");
  expect(receipt.exitCode).toBe(1);
  expect(receipt.satisfiesFullBar).toBe(false);
  const results = receipt.results as Array<Record<string, unknown>>;
  expect(results[0]).toMatchObject({ gate: "G6", status: "fail", ...(expected?.kind ? { kind: expected.kind } : {}) });
}

function setNested(record: Record<string, unknown>, key: string, value: unknown): void {
  record[key] = value;
}

function qualityShard(receipt: Record<string, unknown>): Record<string, unknown> {
  return (receipt.quality as { shard: Record<string, unknown> }).shard;
}

function countsOf(receipt: Record<string, unknown>): Record<string, number> {
  return qualityShard(receipt).counts as Record<string, number>;
}

function executionIdentityOf(receipt: Record<string, unknown>): Record<string, unknown> {
  return receipt.executionIdentity as Record<string, unknown>;
}

function runtimeIdentityOf(receipt: Record<string, unknown>): Record<string, unknown> {
  return receipt.runtimeIdentity as Record<string, unknown>;
}

describe("superman gate nightly-merge complete aggregation", () => {
  test("verifies all K shard receipts, sums exact counts, computes conservative mutationScore, and writes one valid gate.nightly receipt", async () => {
    const fixture = setupFixture({ k: 6, ratchetFloor: 40 });
    writeDefaultShards(fixture);
    const result = await runMerge(fixture);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.receipt).toBe(mergedReceiptPath(fixture));
    const receipt = readMergedReceipt(fixture);
    expectSchemaValid(receipt);
    expect(receipt).toMatchObject({
      schema: "superman.receipt/1",
      kind: "gate.nightly",
      stage: "nightly",
      satisfiesFullBar: true,
      repo: "acme/widgets",
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      testedMergeSha: fixture.sha,
      evaluatedSha: fixture.sha,
      branch: "main",
      feedback: "full",
      exitCode: 0,
      verdict: "pass",
      inputIntegrity: { status: "pass", scope: "whole-tree" },
    });
    expect(receipt.tools).toMatchObject({ superman: "0.0.0", stryker: "10.1.1" });
    expect(receipt.executionIdentity).toMatchObject({
      runId: 42,
      attempt: 1,
      leg: "linux-x64",
      job: "nightly-corpus-merge",
    });
    expect(receipt.runtimeIdentity).toMatchObject({ host: "node", version: process.versions.node });
    const results = receipt.results as Array<Record<string, unknown>>;
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      gate: "G6",
      status: "pass",
      toolVersion: "10.1.1",
      score: 75,
    });
    expect(results[0].rawCounts).toEqual({
      Killed: 15,
      Survived: 3,
      NoCoverage: 1,
      Timeout: 1,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      excluded: 4,
      totalMutants: 20,
    });
    const quality = receipt.quality as Record<string, unknown>;
    expect(quality).toMatchObject({
      lane: "corpus",
      algorithm: "lpt-blob-bytes/1",
      partitionDigest: fixture.partition.partitionDigest,
      shardCount: 6,
      score: 75,
      mutationScore: 75,
      totalMutants: 20,
      ratchet: { floor: 40, ok: true, mutationScore: 75 },
    });
    expect(quality.counts).toEqual(results[0].rawCounts);
    expect(quality.scope).toEqual(fixture.scopeFiles);
    const shards = quality.shards as Array<Record<string, unknown>>;
    expect(shards).toHaveLength(6);
    for (let index = 0; index < 6; index += 1) {
      const shard = shards[index] as Record<string, unknown>;
      const expected = fixture.partition.shards[index] as MutationShardPartition["shards"][number];
      expect(shard).toMatchObject({
        shardIndex: index,
        leg: expected.leg,
        wave: expected.wave,
        ownedFiles: expected.files,
      });
    }
  });

  test("recomputes lpt-blob-bytes/1 independently from evaluatedSha's tree including temporal dispositions", async () => {
    const fixture = setupFixture({ k: 3, ratchetFloor: 40, temporalFiles: ["src/a.ts"] });
    writeDefaultShards(fixture);
    const result = await runMerge(fixture);
    expect(result.code, result.stderr).toBe(0);
    const receipt = readMergedReceipt(fixture);
    expectSchemaValid(receipt);
    const quality = receipt.quality as Record<string, unknown>;
    expect(quality.partitionDigest).toBe(fixture.partition.partitionDigest);
    expect(fixture.partition.shards.flatMap((shard) => shard.files).sort()).toEqual(fixture.scopeFiles);
  });

  test("discovers shard receipts by validated quality.shard.shardIndex in arbitrary flat layouts", async () => {
    const fixture = setupFixture({ k: 3, ratchetFloor: 40 });
    const receipts = Array.from({ length: 3 }, (_, index) => buildShardReceipt(fixture, index));
    const names = [`superman-receipt-42-1-${fixture.sha}-darwin-arm64`, "bundle-payload.json", "shard-2.json"];
    const byName = new Map<string, unknown>();
    receipts.forEach((receipt, index) => {
      byName.set(names[index] as string, JSON.stringify(receipt, null, 2));
    });
    writeShardDirectory(fixture, new Map([...byName.entries()].reverse()));
    const result = await runMerge(fixture);
    expect(result.code, result.stderr).toBe(0);
    const receipt = readMergedReceipt(fixture);
    expectSchemaValid(receipt);
    expect(receipt.quality).toMatchObject({
      shardCount: 3,
      partitionDigest: fixture.partition.partitionDigest,
      score: 900 / 13,
    });
  });

  test("accepts full Deno shard runtime evidence bound to accepted tool-assets platform entries", async () => {
    const fixture = setupFixture({ k: 3, ratchetFloor: 40 });
    const receipts = writeDefaultShards(fixture);
    const runtime = runtimeIdentityOf(receipts[0] as Record<string, unknown>);
    expect(runtime).toMatchObject({
      host: "deno",
      version: "2.9.9",
      denoVersion: "2.9.9",
      channel: "stable",
      form: "source",
      standalone: false,
      v8: "14.2.231.9",
      typescript: "5.9.2",
      mainModule: "file:///repo/src/main.ts",
      execPath: "/opt/superman/bin/deno",
      nodeHost: { version: "v26.14.0", nodeDenoGlobal: "undefined" },
    });
    const result = await runMerge(fixture);
    expect(result.code, result.stderr).toBe(0);
  });
});

describe("superman gate nightly-merge aggregate runtime identity", () => {
  test("probes the Node tool host and emits a full Deno-shaped aggregate runtime identity", async () => {
    const fixture = setupFixture({ k: 3, ratchetFloor: 40 });
    writeDefaultShards(fixture);
    const fakeDeno = join(fixture.cwd, "fake-deno");
    writeFileSync(fakeDeno, "deno-binary", "utf8");
    writeFile(
      fixture.cwd,
      ".superman/deno-bootstrap/runtime-config.json",
      JSON.stringify({ launchFlags: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"] }),
    );
    const runtimeHolder = globalThis as unknown as Record<string, unknown>;
    const previousDeno = runtimeHolder.Deno;
    let result: RunResult;
    try {
      runtimeHolder.Deno = {
        version: { deno: "2.9.9", v8: "14.2.231.9", typescript: "5.9.2" },
        execPath: () => fakeDeno,
        mainModule: "file:///repo/src/main.ts",
        build: { standalone: false },
        permissions: { querySync: () => ({ state: "prompt" }) },
      };
      result = await runMerge(fixture);
    } finally {
      if (previousDeno === undefined) delete runtimeHolder.Deno;
      else runtimeHolder.Deno = previousDeno;
    }
    expect(result.code, result.stderr).toBe(0);
    const receipt = readMergedReceipt(fixture);
    expectSchemaValid(receipt);
    const runtime = receipt.runtimeIdentity as Record<string, unknown>;
    expect(runtime).toMatchObject({
      host: "deno",
      version: "2.9.9",
      denoVersion: "2.9.9",
      channel: "stable",
      form: "source",
      standalone: false,
      v8: "14.2.231.9",
      typescript: "5.9.2",
      mainModule: "file:///repo/src/main.ts",
      execPath: fakeDeno,
      nodeHost: { nodeDenoGlobal: "undefined" },
      launchFlags: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"],
    });
    expect(runtime.nodeHost).toMatchObject({ version: expect.stringMatching(/^v\d+\./u) });
    expect(runtime.executableSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(runtime.digests).toMatchObject({ "runtime-config": expect.stringMatching(/^[a-f0-9]{64}$/u) });
  });
});

const RUNTIME_NEGATIVE_CASES: Array<{
  name: string;
  pattern: RegExp;
  mutate: (runtime: Record<string, unknown>) => void;
}> = [
  { name: "node host", pattern: /deno/i, mutate: (runtime) => setNested(runtime, "host", "node") },
  {
    name: "missing version",
    pattern: /version/i,
    mutate: (runtime) => {
      delete runtime.version;
    },
  },
  {
    name: "missing denoVersion",
    pattern: /denoVersion/i,
    mutate: (runtime) => {
      delete runtime.denoVersion;
    },
  },
  {
    name: "unpinned deno version",
    pattern: /pinned/i,
    mutate: (runtime) => {
      setNested(runtime, "version", "2.9.8");
      setNested(runtime, "denoVersion", "2.9.8");
    },
  },
  {
    name: "prerelease channel",
    pattern: /channel/i,
    mutate: (runtime) => setNested(runtime, "channel", "prerelease"),
  },
  { name: "invalid form", pattern: /form/i, mutate: (runtime) => setNested(runtime, "form", "executable") },
  {
    name: "missing standalone",
    pattern: /standalone/i,
    mutate: (runtime) => {
      delete runtime.standalone;
    },
  },
  {
    name: "source standalone true",
    pattern: /standalone/i,
    mutate: (runtime) => setNested(runtime, "standalone", true),
  },
  {
    name: "missing v8",
    pattern: /v8/i,
    mutate: (runtime) => {
      delete runtime.v8;
    },
  },
  {
    name: "missing bundled typescript",
    pattern: /typescript/i,
    mutate: (runtime) => {
      delete runtime.typescript;
    },
  },
  {
    name: "missing mainModule",
    pattern: /mainModule/i,
    mutate: (runtime) => {
      delete runtime.mainModule;
    },
  },
  {
    name: "missing execPath",
    pattern: /execPath/i,
    mutate: (runtime) => {
      delete runtime.execPath;
    },
  },
  {
    name: "mainModule equals execPath",
    pattern: /execPath/i,
    mutate: (runtime) => setNested(runtime, "mainModule", "file:///opt/superman/bin/deno"),
  },
  {
    name: "wrong entrypoint",
    pattern: /entrypoint/i,
    mutate: (runtime) => setNested(runtime, "mainModule", "file:///repo/src/other.ts"),
  },
  {
    name: "missing executableSha256",
    pattern: /executableSha256/i,
    mutate: (runtime) => {
      delete runtime.executableSha256;
    },
  },
  {
    name: "mismatched executableSha256",
    pattern: /executableSha256/i,
    mutate: (runtime) => setNested(runtime, "executableSha256", "9".repeat(64)),
  },
  {
    name: "missing digests",
    pattern: /digests/i,
    mutate: (runtime) => {
      delete runtime.digests;
    },
  },
  {
    name: "mismatched digest",
    pattern: /digest/i,
    mutate: (runtime) => setNested(runtime, "digests", { "runtime-config": "9".repeat(64) }),
  },
  {
    name: "missing launchFlags",
    pattern: /launchFlags/i,
    mutate: (runtime) => {
      delete runtime.launchFlags;
    },
  },
  {
    name: "launchFlags missing no-prompt",
    pattern: /no-prompt/i,
    mutate: (runtime) => setNested(runtime, "launchFlags", ["--no-config", "--no-lock", "--no-npm", "--no-remote"]),
  },
  {
    name: "launchFlags allow-all",
    pattern: /allow-all/i,
    mutate: (runtime) => setNested(runtime, "launchFlags", ["--no-prompt", "--allow-all"]),
  },
  {
    name: "launchFlags short allow-all",
    pattern: /allow-all/i,
    mutate: (runtime) => setNested(runtime, "launchFlags", ["--no-prompt", "-A"]),
  },
  {
    name: "blanket allowAll",
    pattern: /allow-all/i,
    mutate: (runtime) => setNested(runtime, "allowAll", true),
  },
  {
    name: "missing nodeHost",
    pattern: /nodeHost/i,
    mutate: (runtime) => {
      delete runtime.nodeHost;
    },
  },
  {
    name: "nodeHost wrong major",
    pattern: /nodeHost/i,
    mutate: (runtime) => {
      const nodeHost = runtime.nodeHost as Record<string, unknown>;
      setNested(nodeHost, "version", "v24.1.0");
    },
  },
  {
    name: "nodeHost deno shim",
    pattern: /shim/i,
    mutate: (runtime) => {
      const nodeHost = runtime.nodeHost as Record<string, unknown>;
      setNested(nodeHost, "nodeDenoGlobal", "object");
    },
  },
  {
    name: "nodeHost shim flag",
    pattern: /shim/i,
    mutate: (runtime) => {
      const nodeHost = runtime.nodeHost as Record<string, unknown>;
      setNested(nodeHost, "shim", true);
    },
  },
  {
    name: "compiled form missing provenance",
    pattern: /compiledProvenance/i,
    mutate: (runtime) => {
      setNested(runtime, "form", "compiled");
      setNested(runtime, "standalone", true);
      delete runtime.v8;
      delete runtime.typescript;
      delete runtime.mainModule;
      delete runtime.execPath;
    },
  },
];

describe("superman gate nightly-merge fail-closed shard contract", () => {
  test("refuses missing, extra, duplicate, non-JSON, subdirectory, symlink, malformed, and oversized shard entries", async () => {
    const missingFixture = setupFixture({ k: 3 });
    const missingDir = join(missingFixture.cwd, ".superman-ci", "shards");
    rmSync(missingDir, { recursive: true, force: true });
    mkdirSync(missingDir, { recursive: true });
    for (let index = 0; index < 3; index += 1) {
      if (index === 1) continue;
      writeFileSync(
        join(missingDir, `shard-${index}.json`),
        JSON.stringify(buildShardReceipt(missingFixture, index), null, 2),
        "utf8",
      );
    }
    expectMergeRefusal(await runMerge(missingFixture), missingFixture, { pattern: /missing shard/i });

    const extraFixture = setupFixture({ k: 3 });
    writeDefaultShards(extraFixture);
    const extraReceipt = buildShardReceipt(extraFixture, 0);
    setNested(qualityShard(extraReceipt), "shardIndex", 3);
    writeFileSync(
      join(extraFixture.cwd, ".superman-ci", "shards", "extra.json"),
      JSON.stringify(extraReceipt, null, 2),
      "utf8",
    );
    expectMergeRefusal(await runMerge(extraFixture), extraFixture, { pattern: /extra shard/i });

    const nonJsonFixture = setupFixture({ k: 3 });
    writeDefaultShards(nonJsonFixture);
    writeFileSync(join(nonJsonFixture.cwd, ".superman-ci", "shards", "notes.txt"), "hello", "utf8");
    expectMergeRefusal(await runMerge(nonJsonFixture), nonJsonFixture, {
      pattern: /malformed JSON|non-JSON|invalid shard receipt/i,
    });

    const duplicateFixture = setupFixture({ k: 3 });
    writeDefaultShards(duplicateFixture, (index, receipt) => {
      if (index === 1) {
        const shard = qualityShard(receipt);
        setNested(shard, "shardIndex", 0);
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(duplicateFixture), duplicateFixture, {
      pattern: /duplicate|index/i,
    });

    const directoryFixture = setupFixture({ k: 3 });
    writeDefaultShards(directoryFixture);
    rmSync(join(directoryFixture.cwd, ".superman-ci", "shards", "shard-1.json"), { force: true });
    mkdirSync(join(directoryFixture.cwd, ".superman-ci", "shards", "shard-1.json"));
    expectMergeRefusal(await runMerge(directoryFixture), directoryFixture, { pattern: /directory|subdirectory/i });

    const symlinkFixture = setupFixture({ k: 3 });
    writeDefaultShards(symlinkFixture);
    rmSync(join(symlinkFixture.cwd, ".superman-ci", "shards", "shard-1.json"), { force: true });
    symlinkSync(
      join(symlinkFixture.cwd, ".superman-ci", "shards", "shard-0.json"),
      join(symlinkFixture.cwd, ".superman-ci", "shards", "shard-1.json"),
    );
    expectMergeRefusal(await runMerge(symlinkFixture), symlinkFixture, { pattern: /symlink/i });

    const malformedFixture = setupFixture({ k: 3 });
    writeDefaultShards(malformedFixture);
    writeFileSync(join(malformedFixture.cwd, ".superman-ci", "shards", "shard-1.json"), "{not json", "utf8");
    expectMergeRefusal(await runMerge(malformedFixture), malformedFixture, { pattern: /malformed JSON/i });

    const oversizedFixture = setupFixture({ k: 3 });
    writeDefaultShards(oversizedFixture);
    writeFileSync(
      join(oversizedFixture.cwd, ".superman-ci", "shards", "shard-1.json"),
      "x".repeat(MAX_SHARD_RECEIPT_BYTES + 1),
      "utf8",
    );
    expectMergeRefusal(await runMerge(oversizedFixture), oversizedFixture, { pattern: /oversized/i });
  });

  test("refuses cancelled and failed shard receipts", async () => {
    const cancelledFixture = setupFixture({ k: 3 });
    writeDefaultShards(cancelledFixture, (index, receipt) => {
      if (index === 2) {
        setNested(receipt, "verdict", "fail");
        setNested(receipt, "exitCode", 1);
        setNested(receipt, "results", [
          { gate: "G6", status: "fail", kind: "incomplete-report", reason: "cancelled by runner" },
        ]);
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(cancelledFixture), cancelledFixture, {
      pattern: /cancelled|failed/i,
      kind: "incomplete-report",
    });

    const failedFixture = setupFixture({ k: 3 });
    writeDefaultShards(failedFixture, (index, receipt) => {
      if (index === 1) {
        setNested(receipt, "verdict", "fail");
        setNested(receipt, "exitCode", 1);
        setNested(receipt, "results", [
          { gate: "G6", status: "fail", kind: "incomplete-report", reason: "shard timed out" },
        ]);
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(failedFixture), failedFixture, {
      pattern: /failed|timed out/i,
      kind: "incomplete-report",
    });
  });

  test("refuses wrong evaluatedSha, headSha, baseSha, testedMergeSha, executionIdentity.runId, or missing identity fields", async () => {
    const cases: Array<{ name: string; pattern: RegExp; mutate: (receipt: Record<string, unknown>) => void }> = [
      {
        name: "evaluatedSha",
        pattern: /evaluatedSha/i,
        mutate: (receipt) => setNested(receipt, "evaluatedSha", "a".repeat(40)),
      },
      { name: "headSha", pattern: /headSha/i, mutate: (receipt) => setNested(receipt, "headSha", "a".repeat(40)) },
      { name: "baseSha", pattern: /baseSha/i, mutate: (receipt) => setNested(receipt, "baseSha", "a".repeat(40)) },
      {
        name: "testedMergeSha",
        pattern: /testedMergeSha/i,
        mutate: (receipt) => setNested(receipt, "testedMergeSha", "a".repeat(40)),
      },
      {
        name: "runId",
        pattern: /runId/i,
        mutate: (receipt) => setNested(executionIdentityOf(receipt), "runId", 43),
      },
      {
        name: "missing evaluatedSha",
        pattern: /missing.*evaluatedSha/i,
        mutate: (receipt) => {
          delete receipt.evaluatedSha;
        },
      },
      {
        name: "missing runId",
        pattern: /missing.*runId/i,
        mutate: (receipt) => {
          delete executionIdentityOf(receipt).runId;
        },
      },
    ];
    for (const entry of cases) {
      const fixture = setupFixture({ k: 3 });
      writeDefaultShards(fixture, (index, receipt) => {
        if (index === 1) entry.mutate(receipt);
        return receipt;
      });
      const result = await runMerge(fixture);
      expectMergeRefusal(result, fixture, { pattern: entry.pattern });
    }
  });

  test("refuses mismatched execution profile identity, runtime identity profile, and pinned tool versions", async () => {
    const profileFixture = setupFixture({ k: 3 });
    writeDefaultShards(profileFixture, (index, receipt) => {
      if (index === 1) setNested(executionIdentityOf(receipt), "profileHash", "e".repeat(64));
      return receipt;
    });
    expectMergeRefusal(await runMerge(profileFixture), profileFixture, { pattern: /profileHash|profile/i });

    const unknownProfileFixture = setupFixture({ k: 3 });
    writeDefaultShards(unknownProfileFixture, (index, receipt) => {
      if (index === 1) setNested(executionIdentityOf(receipt), "profileId", "unknown-profile");
      return receipt;
    });
    expectMergeRefusal(await runMerge(unknownProfileFixture), unknownProfileFixture, { pattern: /profile/i });

    const runtimeVersionFixture = setupFixture({ k: 3 });
    writeDefaultShards(runtimeVersionFixture, (index, receipt) => {
      if (index === 1) {
        const runtime = runtimeIdentityOf(receipt);
        setNested(runtime, "version", "2.9.8");
        setNested(runtime, "denoVersion", "2.9.8");
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(runtimeVersionFixture), runtimeVersionFixture, { pattern: /runtime|deno/i });

    const runtimeChannelFixture = setupFixture({ k: 3 });
    writeDefaultShards(runtimeChannelFixture, (index, receipt) => {
      if (index === 1) setNested(runtimeIdentityOf(receipt), "channel", "prerelease");
      return receipt;
    });
    expectMergeRefusal(await runMerge(runtimeChannelFixture), runtimeChannelFixture, { pattern: /runtime|channel/i });

    const runtimeNodeFixture = setupFixture({ k: 3 });
    writeDefaultShards(runtimeNodeFixture, (index, receipt) => {
      if (index === 1) {
        const nodeHost = runtimeIdentityOf(receipt).nodeHost as Record<string, unknown>;
        setNested(nodeHost, "version", "v24.1.0");
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(runtimeNodeFixture), runtimeNodeFixture, { pattern: /node|runtime/i });

    const toolPinFixture = setupFixture({ k: 3 });
    writeDefaultShards(toolPinFixture, (index, receipt) => {
      if (index === 1) {
        const tools = receipt.tools as Record<string, unknown>;
        setNested(tools, "stryker", "10.0.0");
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(toolPinFixture), toolPinFixture, { pattern: /stryker|tool|pinned/i });

    const missingToolFixture = setupFixture({ k: 3 });
    writeDefaultShards(missingToolFixture, (index, receipt) => {
      if (index === 1) {
        const tools = receipt.tools as Record<string, unknown>;
        delete tools.typescript;
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(missingToolFixture), missingToolFixture, { pattern: /typescript|tool|missing/i });

    const nodeMajorFixture = setupFixture({ k: 3 });
    writeDefaultShards(nodeMajorFixture, (index, receipt) => {
      if (index === 1) {
        const tools = receipt.tools as Record<string, unknown>;
        setNested(tools, "node", "v24.0.0");
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(nodeMajorFixture), nodeMajorFixture, { pattern: /node|pinned/i });
  });

  for (const [groupIndex, group] of [RUNTIME_NEGATIVE_CASES.slice(0, 14), RUNTIME_NEGATIVE_CASES.slice(14)].entries()) {
    test(`refuses incomplete or mismatched §5.10 shard runtime identity evidence (${String(groupIndex + 1)})`, async () => {
      const fixture = setupFixture({ k: 3 });
      for (const entry of group) {
        writeDefaultShards(fixture, (index, receipt) => {
          if (index === 1) entry.mutate(runtimeIdentityOf(receipt));
          return receipt;
        });
        expectMergeRefusal(await runMerge(fixture), fixture, { pattern: entry.pattern });
      }
    });
  }

  test("refuses inputIntegrity failures or missing inputIntegrity", async () => {
    const failedFixture = setupFixture({ k: 3 });
    writeDefaultShards(failedFixture, (index, receipt) => {
      if (index === 1) {
        setNested(receipt, "inputIntegrity", { status: "fail", scope: "whole-tree", reason: "dirty tree" });
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(failedFixture), failedFixture, { pattern: /inputIntegrity/i });

    const missingFixture = setupFixture({ k: 3 });
    writeDefaultShards(missingFixture, (index, receipt) => {
      if (index === 1) {
        delete receipt.inputIntegrity;
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(missingFixture), missingFixture, { pattern: /inputIntegrity/i });

    for (const scope of ["index", "gate-inputs"] as const) {
      const weakerFixture = setupFixture({ k: 3 });
      writeDefaultShards(weakerFixture, (index, receipt) => {
        if (index === 1) setNested(receipt, "inputIntegrity", { status: "pass", scope });
        return receipt;
      });
      expectMergeRefusal(await runMerge(weakerFixture), weakerFixture, {
        pattern: /inputIntegrity|whole-tree/i,
      });
    }
  });

  test("refuses partitionDigest mismatch and ownedFiles substitution, overlap, omission, or extra files", async () => {
    const digestFixture = setupFixture({ k: 3 });
    writeDefaultShards(digestFixture, (index, receipt) => {
      if (index === 1) setNested(qualityShard(receipt), "partitionDigest", "e".repeat(64));
      return receipt;
    });
    expectMergeRefusal(await runMerge(digestFixture), digestFixture, { pattern: /partitionDigest/i });

    const substitutedFixture = setupFixture({ k: 3 });
    const shard0 = substitutedFixture.partition.shards[0] as MutationShardPartition["shards"][number];
    const shard1 = substitutedFixture.partition.shards[1] as MutationShardPartition["shards"][number];
    const moved = shard1.files[0] as string;
    writeDefaultShards(substitutedFixture, (index, receipt) => {
      const shard = qualityShard(receipt);
      if (index === 0) setNested(shard, "ownedFiles", [...shard0.files, moved].sort());
      if (index === 1)
        setNested(
          shard,
          "ownedFiles",
          shard1.files.filter((file) => file !== moved),
        );
      return receipt;
    });
    expectMergeRefusal(await runMerge(substitutedFixture), substitutedFixture, {
      pattern: /ownedFiles|partition|recomputed/i,
    });

    const overlapFixture = setupFixture({ k: 3 });
    const overlapShard0 = overlapFixture.partition.shards[0] as MutationShardPartition["shards"][number];
    const overlapFile = overlapShard0.files[0] as string;
    writeDefaultShards(overlapFixture, (index, receipt) => {
      if (index === 1) {
        const shard = qualityShard(receipt);
        setNested(shard, "ownedFiles", [...(shard.ownedFiles as string[]), overlapFile].sort());
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(overlapFixture), overlapFixture, { pattern: /overlap|ownedFiles|partition/i });

    const omissionFixture = setupFixture({ k: 3 });
    const omissionShard = omissionFixture.partition.shards[2] as MutationShardPartition["shards"][number];
    const omittedFile = omissionShard.files[0] as string;
    writeDefaultShards(omissionFixture, (index, receipt) => {
      if (index === 2) {
        const shard = qualityShard(receipt);
        setNested(
          shard,
          "ownedFiles",
          (shard.ownedFiles as string[]).filter((file) => file !== omittedFile),
        );
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(omissionFixture), omissionFixture, {
      pattern: /omits|ownedFiles|partition|union/i,
    });

    const extraFixture = setupFixture({ k: 3 });
    writeDefaultShards(extraFixture, (index, receipt) => {
      if (index === 0) {
        const shard = qualityShard(receipt);
        setNested(shard, "ownedFiles", [...(shard.ownedFiles as string[]), "src/extra.ts"]);
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(extraFixture), extraFixture, { pattern: /extra|ownedFiles|partition/i });
  });

  test("refuses invalidating outcomes, stale or missing reports, truncated counts, and inconsistent counts", async () => {
    for (const outcome of ["CompileError", "RuntimeError", "Ignored", "Pending"] as const) {
      const fixture = setupFixture({ k: 3 });
      writeDefaultShards(fixture, (index, receipt) => {
        if (index === 1) {
          const counts = countsOf(receipt);
          setNested(counts, outcome, 1);
        }
        return receipt;
      });
      expectMergeRefusal(await runMerge(fixture), fixture, { pattern: new RegExp(outcome) });
    }

    const staleFixture = setupFixture({ k: 3 });
    writeDefaultShards(staleFixture, (index, receipt) => {
      if (index === 1) {
        setNested(receipt, "verdict", "fail");
        setNested(receipt, "exitCode", 1);
        setNested(receipt, "results", [{ gate: "G6", status: "fail", kind: "stale-report", reason: "stale report" }]);
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(staleFixture), staleFixture, { pattern: /stale|failed/i });

    const missingReportFixture = setupFixture({ k: 3 });
    writeDefaultShards(missingReportFixture, (index, receipt) => {
      if (index === 1) {
        const quality = receipt.quality as Record<string, unknown>;
        delete quality.shard;
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(missingReportFixture), missingReportFixture, {
      pattern: /quality\.shard|shard report/i,
    });

    const truncatedFixture = setupFixture({ k: 3 });
    writeDefaultShards(truncatedFixture, (index, receipt) => {
      if (index === 1) {
        const counts = countsOf(receipt);
        setNested(counts, "Killed", (counts.Killed as number) - 1);
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(truncatedFixture), truncatedFixture, { pattern: /counts|totalMutants|truncat/i });

    const negativeFixture = setupFixture({ k: 3 });
    writeDefaultShards(negativeFixture, (index, receipt) => {
      if (index === 1) {
        const counts = countsOf(receipt);
        setNested(counts, "Killed", -1);
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(negativeFixture), negativeFixture, { pattern: /count|Killed/i });

    const missingG6Fixture = setupFixture({ k: 3 });
    writeDefaultShards(missingG6Fixture, (index, receipt) => {
      if (index === 1) setNested(receipt, "results", [{ gate: "G5", status: "pass" }]);
      return receipt;
    });
    expectMergeRefusal(await runMerge(missingG6Fixture), missingG6Fixture, { pattern: /G6/i });

    const zeroMutantsFixture = setupFixture({ k: 3 });
    writeDefaultShards(zeroMutantsFixture, (index, receipt) => {
      if (index === 1) {
        const counts = countsOf(receipt);
        for (const key of ["Killed", "Survived", "NoCoverage", "Timeout", "excluded", "totalMutants"]) {
          setNested(counts, key, 0);
        }
        setNested(qualityShard(receipt), "mutationScore", 100);
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(zeroMutantsFixture), zeroMutantsFixture, { pattern: /mutants|counts/i });
  });

  test("refuses unresolved critical acceptance failures or missing critical cases", async () => {
    const missingCriticalFixture = setupFixture({ k: 3 });
    writeDefaultShards(missingCriticalFixture, (index, receipt) => {
      if (index === 1) {
        const shard = qualityShard(receipt);
        const critical = shard.criticalCases as Array<Record<string, unknown>>;
        setNested(shard, "criticalCases", critical.slice(0, -1));
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(missingCriticalFixture), missingCriticalFixture, {
      pattern: /critical/i,
      kind: "critical-survivor",
    });

    const failedCriticalFixture = setupFixture({ k: 3 });
    writeDefaultShards(failedCriticalFixture, (index, receipt) => {
      if (index === 1) {
        const shard = qualityShard(receipt);
        const critical = shard.criticalCases as Array<Record<string, unknown>>;
        setNested(critical[0] as Record<string, unknown>, "status", "fail");
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(failedCriticalFixture), failedCriticalFixture, {
      pattern: /critical/i,
      kind: "critical-survivor",
    });

    const survivorFixture = setupFixture({ k: 3 });
    writeDefaultShards(survivorFixture, (index, receipt) => {
      if (index === 1) {
        setNested(receipt, "verdict", "fail");
        setNested(receipt, "exitCode", 1);
        setNested(receipt, "results", [
          { gate: "G6", status: "fail", kind: "critical-survivor", reason: "unresolved critical survivor" },
        ]);
      }
      return receipt;
    });
    expectMergeRefusal(await runMerge(survivorFixture), survivorFixture, {
      pattern: /critical/i,
      kind: "critical-survivor",
    });
  });

  test("reads every policy input exclusively from evaluatedSha Git tree even when working tree is modified or missing", async () => {
    const dirty = setupFixture({ k: 3, ratchetFloor: 40 });
    writeFileSync(
      join(dirty.cwd, "superman.ratchet.json"),
      JSON.stringify({ jscpdPct: 0, mutationScore: 99, qualityInputsHash: "f".repeat(64) }),
      "utf8",
    );
    rmSync(join(dirty.cwd, ".superman/ci/bootstrap.json"), { force: true });
    rmSync(join(dirty.cwd, ".superman/ci/execution-profiles.json"), { force: true });
    rmSync(join(dirty.cwd, ".superman/ci/tool-assets.json"), { force: true });
    rmSync(join(dirty.cwd, ".superman/ci/mutation-dispositions.json"), { force: true });
    writeDefaultShards(dirty);
    const result = await runMerge(dirty);
    expect(result.code, result.stderr).toBe(0);
    const receipt = readMergedReceipt(dirty);
    expectSchemaValid(receipt);
    expect(receipt.evaluatedSha).toBe(dirty.sha);
    expect(receipt.quality).toMatchObject({ ratchet: { floor: 40, ok: true } });

    const newer = setupFixture({ k: 3, ratchetFloor: 40 });
    writeFileSync(
      join(newer.cwd, "superman.ratchet.json"),
      JSON.stringify({ jscpdPct: 0, mutationScore: 99, qualityInputsHash: "f".repeat(64) }),
      "utf8",
    );
    const newerCommit = gitCommitFiles(newer.cwd, ["superman.ratchet.json"]);
    expect(newerCommit).not.toBe(newer.sha);
    writeDefaultShards(newer);
    const newerResult = await runMerge(newer);
    expect(newerResult.code, newerResult.stderr).toBe(0);
    const newerReceipt = readMergedReceipt(newer);
    expect(newerReceipt.evaluatedSha).toBe(newer.sha);
    expect(newerReceipt.quality).toMatchObject({ ratchet: { floor: 40, ok: true } });
  });

  test("refuses aggregate below superman.ratchet.json floor and uninitialized or malformed ratchets", async () => {
    const belowFixture = setupFixture({ k: 3, ratchetFloor: 90 });
    writeDefaultShards(belowFixture);
    const belowResult = await runMerge(belowFixture);
    expectMergeRefusal(belowResult, belowFixture, { pattern: /ratchet.*below|below.*floor/i, kind: "policy-refusal" });
    const belowReceipt = readMergedReceipt(belowFixture);
    expect(belowReceipt.quality).toMatchObject({
      score: 900 / 13,
      mutationScore: 900 / 13,
      counts: { Killed: 9, Survived: 2, NoCoverage: 1, Timeout: 1, excluded: 3, totalMutants: 13 },
      ratchet: { floor: 90, ok: false },
    });

    const missingFixture = setupFixture({ k: 3, omitRatchet: true });
    writeFileSync(
      join(missingFixture.cwd, "superman.ratchet.json"),
      JSON.stringify({ jscpdPct: 0, mutationScore: 0, qualityInputsHash: "f".repeat(64) }),
      "utf8",
    );
    writeDefaultShards(missingFixture);
    expectMergeRefusal(await runMerge(missingFixture), missingFixture, {
      pattern: /ratchet/i,
      kind: "policy-refusal",
    });

    const malformedFixture = setupFixture({ k: 3, malformedRatchet: true });
    writeDefaultShards(malformedFixture);
    expectMergeRefusal(await runMerge(malformedFixture), malformedFixture, {
      pattern: /ratchet/i,
      kind: "policy-refusal",
    });
  });
});

describe("superman gate nightly-merge CLI validation and exit codes", () => {
  const USAGE =
    "usage: superman --version | doctor | pr open <ticket> [--draft] [--body-file <path>] | init [--force] | gate pre-commit | gate pre-pr|ci|nightly [--base <ref>] [--gate <gate>] [--receipt <path>] [--mutation-lane <fast|slow>] [--incremental] [--affected] [--broad-audit] [--release-revision <sha>] | affected [--base <ref>] [--staged] [--json] | comments record | next | claim <ticket> [--release|--reclaim] | skills sync [--harness claude|codex|opencode] [--copy] | skills lock --pocock <sha> | skills verify [--ci] | merge-ready <pr> | audit [--since <date>] | wiki check [--base <ref>] [--staged] [--full] [--pr <number>] [--receipt <path>]\n";

  test("strictly rejects missing, duplicate, unknown, malformed, and unsafe arguments with exit 2 and usage", async () => {
    const valid = [
      "gate",
      "nightly-merge",
      "--shards",
      ".superman-ci/shards",
      "--expected-shards",
      "6",
      "--receipt",
      ".superman-ci/merged.json",
    ];
    const badCases: string[][] = [
      ["gate", "nightly-merge"],
      ["gate", "nightly-merge", "--shards", ".superman-ci/shards"],
      valid.filter((_, index) => index !== 2 && index !== 3),
      valid.filter((_, index) => index !== 4 && index !== 5),
      valid.filter((_, index) => index !== 6 && index !== 7),
      [...valid, "--unknown"],
      [...valid, "--shards", "other"],
      [...valid, "--expected-shards", "6"],
      [...valid, "--receipt", "other.json"],
      [
        "gate",
        "nightly-merge",
        "--shards",
        ".superman-ci/shards",
        "--expected-shards",
        "0",
        "--receipt",
        ".superman-ci/merged.json",
      ],
      [
        "gate",
        "nightly-merge",
        "--shards",
        ".superman-ci/shards",
        "--expected-shards",
        "-1",
        "--receipt",
        ".superman-ci/merged.json",
      ],
      [
        "gate",
        "nightly-merge",
        "--shards",
        ".superman-ci/shards",
        "--expected-shards",
        "1.5",
        "--receipt",
        ".superman-ci/merged.json",
      ],
      [
        "gate",
        "nightly-merge",
        "--shards",
        ".superman-ci/shards",
        "--expected-shards",
        "abc",
        "--receipt",
        ".superman-ci/merged.json",
      ],
      [
        "gate",
        "nightly-merge",
        "--shards",
        ".superman-ci/shards",
        "--expected-shards",
        "06",
        "--receipt",
        ".superman-ci/merged.json",
      ],
      [
        "gate",
        "nightly-merge",
        "--shards",
        ".superman-ci/shards",
        "--expected-shards",
        " 6",
        "--receipt",
        ".superman-ci/merged.json",
      ],
      [
        "gate",
        "nightly-merge",
        "--shards",
        ".superman-ci/shards",
        "--expected-shards",
        "99999999999999999999",
        "--receipt",
        ".superman-ci/merged.json",
      ],
      [
        "gate",
        "nightly-merge",
        "--shards",
        ".superman-ci/shards",
        "--expected-shards",
        "9007199254740991",
        "--receipt",
        ".superman-ci/merged.json",
      ],
      [
        "gate",
        "nightly-merge",
        "--shards",
        ".superman-ci/shards",
        "--expected-shards",
        String(MAX_EXPECTED_SHARDS + 1),
        "--receipt",
        ".superman-ci/merged.json",
      ],
      ["gate", "nightly-merge", "--shards", ".superman-ci/shards", "--expected-shards", "6", "--receipt"],
      ["gate", "nightly-merge", "--shards", "", "--expected-shards", "6", "--receipt", ".superman-ci/merged.json"],
      ["gate", "nightly-merge", "--shards", "--expected-shards", "6", "--receipt", ".superman-ci/merged.json"],
      [
        "gate",
        "nightly-merge",
        "--shards",
        "../shards",
        "--expected-shards",
        "6",
        "--receipt",
        ".superman-ci/merged.json",
      ],
      [
        "gate",
        "nightly-merge",
        "--shards",
        ".superman-ci/shards",
        "--expected-shards",
        "6",
        "--receipt",
        "../merged.json",
      ],
      [
        "gate",
        "nightly-merge",
        "--shards",
        ".superman-ci/shards",
        "--expected-shards",
        "6",
        "--receipt",
        ".superman-ci/../merged.json",
      ],
      ["gate", "nightly-merge", "positional"],
    ];
    for (const args of badCases) {
      expect(await run(args, { cwd: "/nonexistent" }), args.join(" ")).toEqual({
        code: 2,
        stdout: "",
        stderr: USAGE,
      });
    }
  });

  test("accepts valid nightly-merge flags in any order and safe path characters", async () => {
    const validCases = [
      ["gate", "nightly-merge", "--shards", "shards-", "--expected-shards", "1", "--receipt", "receipt-"],
      ["gate", "nightly-merge", "--expected-shards", "64", "--receipt", "receipt", "--shards", "shards dir"],
      ["gate", "nightly-merge", "--receipt", "receipt", "--expected-shards", "1", "--shards", "shards"],
    ];
    for (const args of validCases) {
      const { host, calls } = responderHost(
        [
          [
            ({ program, args: callArgs }) => program === "git" && callArgs[0] === "rev-parse",
            { status: 128, stderr: "fatal: not a git repository\n" },
          ],
        ],
        "/nonexistent",
      );
      const result = await run(args, { cwd: "/nonexistent", host });
      expect(result.stderr, args.join(" ")).not.toBe(USAGE);
      expect(result.stderr).toContain("gate nightly-merge:");
      expect(calls.length).toBeGreaterThan(0);
    }
  });

  test("refuses malformed nightly-merge characters, values, and flag orderings with usage", async () => {
    const badCases = [
      ["gate", "nightly-merge", "--shards", "bad\u0001path", "--expected-shards", "1", "--receipt", "r"],
      ["gate", "nightly-merge", "--shards", "shards", "--expected-shards", "1", "--receipt", "bad\u007fpath"],
      ["gate", "nightly-merge", "--shards", "shards", "--expected-shards", "1", "--receipt", "bad\npath"],
      ["gate", "nightly-merge", "--shards", "shards", "--expected-shards", "6 ", "--receipt", "r"],
      [
        "gate",
        "nightly-merge",
        "--shards",
        "shards",
        "--expected-shards",
        "0",
        "--expected-shards",
        "1",
        "--receipt",
        "r",
      ],
      ["gate", "nightly-merge", "--bogus", "X", "--expected-shards", "1", "--receipt", "r"],
      ["gate", "nightly-merge", "--shards", "shards", "--expected-shards", "1", "--bogus", "X"],
      ["notgate", "nightly-merge", "--shards", "shards", "--expected-shards", "1", "--receipt", "r"],
      ["gate", "bogus", "--shards", "shards", "--expected-shards", "1", "--receipt", "r"],
    ];
    for (const args of badCases) {
      expect(await run(args, { cwd: "/nonexistent" }), args.join(" ")).toEqual({
        code: 2,
        stdout: "",
        stderr: USAGE,
      });
    }
  });

  test("valid arguments on a non-repository dispatch to the gate and exit 2", async () => {
    const { host } = responderHost(
      [
        [
          ({ program, args }) => program === "git" && args[0] === "rev-parse",
          { status: 128, stderr: "fatal: not a git repository\n" },
        ],
      ],
      "/nonexistent",
    );
    const res = await run(
      [
        "gate",
        "nightly-merge",
        "--shards",
        ".superman-ci/shards",
        "--expected-shards",
        "6",
        "--receipt",
        ".superman-ci/merged.json",
      ],
      { cwd: "/nonexistent", host },
    );
    expect(res).toEqual({ code: 2, stdout: "", stderr: "gate nightly-merge: not a Git repository\n" });
  });

  test("refuses unsafe receipt paths and Git tree errors with exit 2", async () => {
    const fixture = setupFixture({ k: 3 });
    writeDefaultShards(fixture);
    const trackedResult = await runMerge(fixture, { receipt: "superman.config.json" });
    expect(trackedResult.code).toBe(2);
    expect(trackedResult.stderr).toContain("receipt cannot overwrite");
    expect(trackedResult.stderr).not.toBe(USAGE);

    const badSha = "a".repeat(40);
    const gitErrorFixture = setupFixture({ k: 3 });
    writeDefaultShards(gitErrorFixture, (_index, receipt) => {
      setNested(receipt, "evaluatedSha", badSha);
      setNested(receipt, "testedMergeSha", badSha);
      return receipt;
    });
    const gitError = await runMerge(gitErrorFixture);
    expect(gitError.code).toBe(2);
    expect(gitError.stderr).toContain("gate nightly-merge:");
  });

  test("exports runNightlyMerge for direct invocation with exit codes and receipt path", async () => {
    const fixture = setupFixture({ k: 3 });
    writeDefaultShards(fixture);
    const result = await runNightlyMerge({
      cwd: fixture.cwd,
      shards: ".superman-ci/shards",
      expectedShards: 3,
      receipt: ".superman-ci/merged.json",
      host: nodeHost(),
      env: fixture.targetEnv,
      now: () => new Date(FIXED_NOW_MS),
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.receipt).toBe(mergedReceiptPath(fixture));
    expectSchemaValid(readMergedReceipt(fixture));

    for (const expectedShards of [0, -1, 1.5, Number.NaN, MAX_EXPECTED_SHARDS + 1, 9_007_199_254_740_991]) {
      const { host, calls } = responderHost([], "/nonexistent");
      const rejected = await runNightlyMerge({
        cwd: "/nonexistent",
        shards: ".superman-ci/shards",
        expectedShards,
        receipt: ".superman-ci/merged.json",
        host,
        env: fixture.targetEnv,
      });
      expect(rejected.code).toBe(2);
      expect(rejected.stdout).toBe("");
      expect(rejected.stderr).toContain("--expected-shards");
      expect(calls).toHaveLength(0);
    }
    for (const expectedShards of [1, MAX_EXPECTED_SHARDS]) {
      const { host, calls } = responderHost([], "/nonexistent");
      const proceeded = await runNightlyMerge({
        cwd: "/nonexistent",
        shards: ".superman-ci/shards",
        expectedShards,
        receipt: ".superman-ci/merged.json",
        host,
        env: fixture.targetEnv,
      });
      expect(proceeded.code).toBe(2);
      expect(proceeded.stderr).not.toContain("--expected-shards");
      expect(calls.length).toBeGreaterThan(0);
    }
  });
});

describe("ticket 99 chunk4 mutation survivors", () => {
  const replaceShardCounts = (receipt: Record<string, unknown>, next: ShardCounts): void => {
    const counts = countsOf(receipt);
    for (const key of Object.keys(next) as Array<keyof ShardCounts>) {
      setNested(counts, key, next[key]);
    }
    const score = expectedShardScore(next);
    setNested(qualityShard(receipt), "mutationScore", score);
    const results = receipt.results as Array<Record<string, unknown>>;
    const result = results[0] as Record<string, unknown>;
    setNested(result, "score", score);
    setNested(result, "rawCounts", counts);
  };

  const expectExactMergeRefusal = (
    result: RunResult | NightlyMergeOutcome,
    fixture: Fixture,
    reason: string,
    kind = "incomplete-report",
  ): void => {
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`${reason}\n`);
    expect(result.receipt).toBe(mergedReceiptPath(fixture));
    const receipt = readMergedReceipt(fixture);
    expectSchemaValid(receipt);
    expect(receipt).toMatchObject({
      kind: "gate.nightly",
      stage: "nightly",
      verdict: "fail",
      exitCode: 1,
      satisfiesFullBar: false,
    });
    const results = receipt.results as Array<Record<string, unknown>>;
    expect(results[0]).toMatchObject({ gate: "G6", status: "fail", kind, reason });
  };

  test("rejects aggregate count overflow beyond safe integer range", async () => {
    const fixture = setupFixture({ k: 3 });
    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 0) {
        replaceShardCounts(receipt, {
          ...cloneCounts(0),
          Killed: Number.MAX_SAFE_INTEGER,
          Survived: 0,
          NoCoverage: 0,
          Timeout: 0,
          excluded: 0,
          totalMutants: Number.MAX_SAFE_INTEGER,
        });
      }
      if (index === 1) {
        replaceShardCounts(receipt, {
          ...cloneCounts(1),
          Killed: 1,
          Survived: 0,
          NoCoverage: 0,
          Timeout: 0,
          excluded: 0,
          totalMutants: 1,
        });
      }
      return receipt;
    });
    const result = await runMerge(fixture);
    expectExactMergeRefusal(
      result,
      fixture,
      "G6: nightly corpus merge incomplete: aggregate shard counts overflow safe integer range",
    );
  });

  test("rejects zero aggregate totalMutants when excluded outcomes remain", async () => {
    const fixture = setupFixture({ k: 3 });
    writeDefaultShards(fixture, (index, receipt) => {
      replaceShardCounts(receipt, {
        ...cloneCounts(index),
        Killed: 0,
        Survived: 0,
        NoCoverage: 0,
        Timeout: 0,
        CompileError: 0,
        RuntimeError: 0,
        Ignored: 0,
        Pending: 0,
        excluded: 1,
        totalMutants: 0,
      });
      return receipt;
    });
    const result = await runMerge(fixture);
    expectExactMergeRefusal(
      result,
      fixture,
      "G6: nightly corpus merge incomplete: aggregate totalMutants must be positive",
    );
  });

  test("accepts mutation score exactly equal to ratchet floor", async () => {
    const floor = 900 / 13;
    const fixture = setupFixture({ k: 3, ratchetFloor: floor });
    writeDefaultShards(fixture);
    const result = await runMerge(fixture);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    const receipt = readMergedReceipt(fixture);
    expectSchemaValid(receipt);
    expect(receipt.verdict).toBe("pass");
    expect(receipt.quality).toMatchObject({
      score: floor,
      mutationScore: floor,
      ratchet: { floor, mutationScore: floor, ok: true },
    });
    const results = receipt.results as Array<Record<string, unknown>>;
    expect(results[0]).toMatchObject({ status: "pass", score: floor });
  });

  test("refuses runtimeIdentity profile disagreement across shards", async () => {
    const fixture = setupFixture({ k: 3, ratchetFloor: 40 });
    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 1) setNested(runtimeIdentityOf(receipt), "typescript", "5.9.3");
      return receipt;
    });
    const result = await runMerge(fixture);
    expectExactMergeRefusal(
      result,
      fixture,
      "G6: nightly corpus merge incomplete: shard 1 runtimeIdentity profile disagrees with shard 0",
    );
  });

  test("reports git tree lookup failure as a tool error on direct invocation", async () => {
    const fixture = setupFixture({ k: 3 });
    const badSha = "a".repeat(40);
    writeDefaultShards(fixture, (_index, receipt) => {
      setNested(receipt, "evaluatedSha", badSha);
      setNested(receipt, "testedMergeSha", badSha);
      return receipt;
    });
    const result = await runNightlyMerge({
      cwd: fixture.cwd,
      shards: ".superman-ci/shards",
      expectedShards: 3,
      receipt: ".superman-ci/merged.json",
      host: nodeHost(),
      env: fixture.targetEnv,
      now: () => new Date(FIXED_NOW_MS),
    });
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(new RegExp(`^gate nightly-merge: G6: failed to read Git blob sizes at ${badSha}: `));
    expect(result.stderr).not.toContain("tool failure");
    expect(result.receipt).toBeUndefined();
  });

  test("uses shard identity for basic validation failures and prefers shard branch over env HEAD_REF", async () => {
    const fixture = setupFixture({ k: 3, ratchetFloor: 40 });
    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 1) {
        setNested(receipt, "verdict", "fail");
        setNested(receipt, "exitCode", 1);
        setNested(receipt, "results", [
          { gate: "G6", status: "fail", kind: "incomplete-report", reason: "shard timed out" },
        ]);
      }
      return receipt;
    });
    const env = { ...fixture.targetEnv, HEAD_REF: "env-fallback-branch" };
    const result = await runNightlyMerge({
      cwd: fixture.cwd,
      shards: ".superman-ci/shards",
      expectedShards: 3,
      receipt: ".superman-ci/merged.json",
      host: nodeHost(),
      env,
      now: () => new Date(FIXED_NOW_MS),
    });
    expectExactMergeRefusal(result, fixture, "G6: nightly corpus merge incomplete: shard 1 failed: shard timed out");
    const receipt = readMergedReceipt(fixture);
    expect(receipt).toMatchObject({
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      testedMergeSha: fixture.sha,
      evaluatedSha: fixture.sha,
      branch: "main",
    });
  });

  test("refuses out-of-scope extra ownedFiles with the exact reason", async () => {
    const fixture = setupFixture({ k: 3, ratchetFloor: 40 });
    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 0) {
        const shard = qualityShard(receipt);
        setNested(shard, "ownedFiles", [...(shard.ownedFiles as string[]), "src/zz-extra.ts"]);
      }
      return receipt;
    });
    const result = await runMerge(fixture);
    expectExactMergeRefusal(
      result,
      fixture,
      "G6: nightly corpus merge incomplete: shard 0 ownedFiles contains out-of-scope extra file src/zz-extra.ts",
    );
  });

  test("refuses overlapping ownedFiles with the exact reason", async () => {
    const fixture = setupFixture({ k: 3, ratchetFloor: 40 });
    const overlapShard0 = fixture.partition.shards[0] as MutationShardPartition["shards"][number];
    const overlapFile = overlapShard0.files[0] as string;
    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 1) {
        const shard = qualityShard(receipt);
        setNested(shard, "ownedFiles", [...(shard.ownedFiles as string[]), overlapFile].sort());
      }
      return receipt;
    });
    const result = await runMerge(fixture);
    expectExactMergeRefusal(
      result,
      fixture,
      `G6: nightly corpus merge incomplete: shard 1 ownedFiles overlap at ${overlapFile}`,
    );
  });

  test("refuses omitted ownedFiles with the exact reason", async () => {
    const fixture = setupFixture({ k: 3, ratchetFloor: 40 });
    const omissionShard = fixture.partition.shards[2] as MutationShardPartition["shards"][number];
    const omittedFile = omissionShard.files[0] as string;
    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 2) {
        const shard = qualityShard(receipt);
        setNested(
          shard,
          "ownedFiles",
          (shard.ownedFiles as string[]).filter((file) => file !== omittedFile),
        );
      }
      return receipt;
    });
    const result = await runMerge(fixture);
    expectExactMergeRefusal(
      result,
      fixture,
      `G6: nightly corpus merge incomplete: ownedFiles union omits declared scope file(s): ${omittedFile}`,
    );
  });

  test("refuses quality.shard leg or wave disagreement with recomputed partition", async () => {
    for (const entry of [
      { field: "leg", value: "darwin-arm64" },
      { field: "wave", value: 1 },
    ] as const) {
      const fixture = setupFixture({ k: 3, ratchetFloor: 40 });
      writeDefaultShards(fixture, (index, receipt) => {
        if (index === 1) setNested(qualityShard(receipt), entry.field, entry.value);
        return receipt;
      });
      const result = await runMerge(fixture);
      expectExactMergeRefusal(
        result,
        fixture,
        "G6: nightly corpus merge incomplete: shard 1 leg/wave disagrees with recomputed partition",
      );
    }
  });

  test("refuses notMeasured that does not complement ownedFiles", async () => {
    const fixture = setupFixture({ k: 3, ratchetFloor: 40 });
    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 1) {
        const shard = qualityShard(receipt);
        const notMeasured = [...fixture.scopeFiles];
        setNested(shard, "notMeasured", notMeasured);
        const results = receipt.results as Array<Record<string, unknown>>;
        setNested(results[0] as Record<string, unknown>, "notMeasured", notMeasured);
      }
      return receipt;
    });
    const result = await runMerge(fixture);
    expectExactMergeRefusal(
      result,
      fixture,
      "G6: nightly corpus merge incomplete: shard 1 notMeasured does not complement ownedFiles in declared scope S",
    );
  });

  test("refuses mismatched ownedBytes but accepts omitted ownedBytes", async () => {
    const mismatchFixture = setupFixture({ k: 3, ratchetFloor: 40 });
    const expectedBytes = (mismatchFixture.partition.shards[1] as MutationShardPartition["shards"][number]).totalBytes;
    writeDefaultShards(mismatchFixture, (index, receipt) => {
      if (index === 1) setNested(qualityShard(receipt), "ownedBytes", expectedBytes + 1);
      return receipt;
    });
    const mismatchResult = await runMerge(mismatchFixture);
    expectExactMergeRefusal(
      mismatchResult,
      mismatchFixture,
      "G6: nightly corpus merge incomplete: shard 1 ownedBytes disagrees with recomputed partition",
    );

    const omittedFixture = setupFixture({ k: 3, ratchetFloor: 40 });
    writeDefaultShards(omittedFixture, (_index, receipt) => {
      const shard = qualityShard(receipt);
      delete shard.ownedBytes;
      return receipt;
    });
    const omittedResult = await runMerge(omittedFixture);
    expect(omittedResult.code, omittedResult.stderr).toBe(0);
    expect(omittedResult.stderr).toBe("");
    const receipt = readMergedReceipt(omittedFixture);
    expectSchemaValid(receipt);
    expect(receipt.verdict).toBe("pass");
    expect(receipt.quality).toMatchObject({ ratchet: { ok: true } });
  });

  test("success receipt prefers shard branch, applies profile identity, and records exact duration", async () => {
    const fixture = setupFixture({ k: 3, ratchetFloor: 40 });
    writeDefaultShards(fixture);
    const env = {
      ...fixture.targetEnv,
      SUPERMAN_JOB: "nightly-g6-shard",
      GITHUB_JOB: "nightly-g6-shard",
      RUNNER_NAME: "runner-linux-x64",
      HEAD_REF: "env-fallback-branch",
    };
    let clockCalls = 0;
    const result = await runNightlyMerge({
      cwd: fixture.cwd,
      shards: ".superman-ci/shards",
      expectedShards: 3,
      receipt: ".superman-ci/merged.json",
      host: nodeHost(),
      env,
      now: () => {
        clockCalls += 1;
        return new Date(clockCalls === 1 ? FIXED_NOW_MS : FIXED_NOW_MS + 2500);
      },
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    const receipt = readMergedReceipt(fixture);
    expectSchemaValid(receipt);
    expect(receipt).toMatchObject({
      verdict: "pass",
      branch: "main",
      durationMs: 2500,
    });
    const profileFixture = fixture.profiles["linux-x64"] as ProfileFixture;
    expect(executionIdentityOf(receipt)).toMatchObject({
      profileId: profileFixture.profile.id,
      profileHash: profileFixture.profile.profileHash,
      trustProfile: profileFixture.profile.trustProfile,
      environmentKind: profileFixture.profile.environmentKind,
      runnerGroup: profileFixture.profile.runnerGroup,
      runsOn: profileFixture.profile.runsOn,
      runnerId: profileFixture.runnerId,
      runnerGroupId: profileFixture.profile.runnerGroupId,
      nativeInventory: profileFixture.profile.nativeInventory,
    });
  });

  test("fallback failure identity uses parent commit and current branch on missing shards directory", async () => {
    const fixture = setupFixture({ k: 3, ratchetFloor: 40 });
    writeFile(fixture.cwd, "second.txt", "second\n");
    const headSha = gitCommitFiles(fixture.cwd, ["second.txt"]);
    const env = { ...fixture.targetEnv, HEAD_REF: "env-fallback-branch" };
    const result = await runNightlyMerge({
      cwd: fixture.cwd,
      shards: ".superman-ci/shards",
      expectedShards: 3,
      receipt: ".superman-ci/merged.json",
      host: nodeHost(),
      env,
      now: () => new Date(FIXED_NOW_MS),
    });
    expectExactMergeRefusal(
      result,
      fixture,
      "G6: nightly corpus merge incomplete: shard directory missing: .superman-ci/shards",
    );
    const receipt = readMergedReceipt(fixture);
    expect(receipt).toMatchObject({
      baseSha: fixture.sha,
      headSha,
      testedMergeSha: headSha,
      evaluatedSha: headSha,
      branch: "main",
    });
  });

  test("direct nightly merge rejects empty and control-character path arguments before touching Git", async () => {
    const cases = [
      { shards: "", receipt: ".superman-ci/merged.json" },
      { shards: ".superman-ci/shards", receipt: "" },
      { shards: ".superman-ci/\nshards", receipt: ".superman-ci/merged.json" },
      { shards: ".superman-ci/shards", receipt: ".superman-ci/merged\n.json" },
    ];
    for (const entry of cases) {
      const { host, calls } = responderHost([], "/nonexistent");
      const result = await runNightlyMerge({
        cwd: "/nonexistent",
        shards: entry.shards,
        expectedShards: 1,
        receipt: entry.receipt,
        host,
        env: {},
      });
      expect(result, JSON.stringify(entry)).toEqual({
        code: 2,
        stdout: "",
        stderr: "gate nightly-merge: unsafe path argument\n",
      });
      expect(calls).toHaveLength(0);
    }
  });

  test("direct nightly merge reports receipt write failures with exit 2", async () => {
    const fixture = setupFixture({ k: 3, ratchetFloor: 40 });
    writeDefaultShards(fixture);
    let clockCalls = 0;
    const result = await runNightlyMerge({
      cwd: fixture.cwd,
      shards: ".superman-ci/shards",
      expectedShards: 3,
      receipt: ".superman-ci/merged.json",
      host: nodeHost(),
      env: fixture.targetEnv,
      now: () => {
        clockCalls += 1;
        if (clockCalls === 2) mkdirSync(mergedReceiptPath(fixture), { recursive: true });
        return new Date(FIXED_NOW_MS);
      },
    });
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^gate nightly-merge: cannot write receipt: /);
    expect(result.receipt).toBeUndefined();
  });

  test("direct nightly merge rethrows non-tool errors instead of converting them to exit 2", async () => {
    const fixture = setupFixture({ k: 3, ratchetFloor: 40 });
    writeDefaultShards(fixture);
    let clockCalls = 0;
    const failingNow = (): Date => {
      clockCalls += 1;
      if (clockCalls === 1) return new Date(FIXED_NOW_MS);
      return Object.assign(new Date(FIXED_NOW_MS), {
        getTime() {
          throw new Error("clock failed");
        },
      });
    };
    await expect(
      runNightlyMerge({
        cwd: fixture.cwd,
        shards: ".superman-ci/shards",
        expectedShards: 3,
        receipt: ".superman-ci/merged.json",
        host: nodeHost(),
        env: fixture.targetEnv,
        now: failingNow,
      }),
    ).rejects.toThrow("clock failed");
  });
});

describe("ticket 99 partition scope refusal", () => {
  test("refuses an empty declared mutation scope through partition validation", async () => {
    const fixture = setupFixture({ k: 2, scopePatterns: ["nonexistent/**/*.ts"] });
    writeDefaultShards(fixture);
    const result = await runMerge(fixture);
    expectMergeRefusal(result, fixture, { pattern: /scope cannot be empty/i, kind: "policy-refusal" });
  });
});

describe("ticket 99 chunk1 mutation survivors", () => {
  const REFUSED_STDERR =
    "gate nightly-merge: receipt cannot overwrite tracked inputs, Git metadata, or paths outside allowed roots\n";

  async function mergeWithHost(
    fixture: Fixture,
    host: Parameters<typeof runNightlyMerge>[0]["host"],
    overrides?: { shards?: string; receipt?: string },
  ) {
    return runNightlyMerge({
      cwd: fixture.cwd,
      shards: overrides?.shards ?? ".superman-ci/shards",
      expectedShards: fixture.k,
      receipt: overrides?.receipt ?? ".superman-ci/merged.json",
      host,
      env: fixture.targetEnv,
      now: () => new Date(FIXED_NOW_MS),
    });
  }

  function commitJsonChange(fixture: Fixture, rel: string, update: (doc: Record<string, unknown>) => void): void {
    const full = join(fixture.cwd, rel);
    const doc = JSON.parse(readFileSync(full, "utf8")) as Record<string, unknown>;
    update(doc);
    writeFileSync(full, JSON.stringify(doc), "utf8");
    const sha = gitCommitFiles(fixture.cwd, [rel]);
    fixture.sha = sha;
    const partition = partitionMutationCorpus({
      evaluatedSha: sha,
      scope: fixture.scopeFiles,
      blobSizes: fixture.sizes,
      shardCount: fixture.k,
      temporalFiles: [],
    });
    if (!partition.ok) throw new Error(partition.reason);
    fixture.partition = partition.partition;
  }

  function setPolicyScope(fixture: Fixture, scope: string[]): void {
    commitJsonChange(fixture, ".superman/ci/bootstrap.json", (doc) => {
      const quality = doc.quality as Record<string, unknown>;
      const mutation = quality.mutation as Record<string, unknown>;
      mutation.scope = scope;
    });
  }

  test("pins exact shard receipt byte boundary and job cap constants", async () => {
    expect(MAX_SHARD_RECEIPT_BYTES).toBe(1024 * 1024);
    const fixture = setupFixture({ k: 2 });
    const receipts = writeDefaultShards(fixture);
    const serialized = JSON.stringify(receipts[1], null, 2);
    const padded = serialized + " ".repeat(MAX_SHARD_RECEIPT_BYTES - Buffer.byteLength(serialized, "utf8"));
    expect(Buffer.byteLength(padded, "utf8")).toBe(MAX_SHARD_RECEIPT_BYTES);
    writeFileSync(join(fixture.cwd, ".superman-ci", "shards", "shard-1.json"), padded, "utf8");
    const boundary = await runMerge(fixture);
    expect(boundary.code, boundary.stderr).toBe(0);

    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 1) setNested(qualityShard(receipt), "deadlineMs", 60 * 60_000);
      return receipt;
    });
    const deadline = await runMerge(fixture);
    expect(deadline.code).toBe(1);
    expect(deadline.stderr).toBe(
      "G6: nightly corpus merge incomplete: shard 1 deadlineMs must be strictly below 3600000\n",
    );

    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 1) setNested(qualityShard(receipt), "jobCapMs", 1);
      return receipt;
    });
    const jobCap = await runMerge(fixture);
    expect(jobCap.code).toBe(1);
    expect(jobCap.stderr).toBe("G6: nightly corpus merge incomplete: shard 1 jobCapMs must equal 3600000\n");
  });

  test("rejects control characters in options while accepting spaces in safe paths", async () => {
    for (const options of [
      { shards: ".superman-ci/shards\u0001", receipt: ".superman-ci/merged.json" },
      { shards: ".superman-ci/shards", receipt: ".superman-ci/merged\u007f.json" },
    ]) {
      const { host, calls } = responderHost([], "/nonexistent");
      const result = await runNightlyMerge({
        cwd: "/nonexistent",
        shards: options.shards,
        expectedShards: 3,
        receipt: options.receipt,
        host,
        env: { PATH: process.env.PATH },
        now: () => new Date(FIXED_NOW_MS),
      });
      expect(result).toEqual({ code: 2, stdout: "", stderr: "gate nightly-merge: unsafe path argument\n" });
      expect(calls).toHaveLength(0);
    }

    const fixture = setupFixture({ k: 2 });
    writeDefaultShards(fixture);
    const receiptPath = ".superman-ci/merged receipt.json";
    const result = await runMerge(fixture, { receipt: receiptPath });
    expect(result.code, result.stderr).toBe(0);
    expect(result.receipt).toBe(join(realpathSync(fixture.cwd), ".superman-ci", "merged receipt.json"));
  });

  test("rejects non-positive, fractional, and string executionIdentity.runId values", async () => {
    const fixture = setupFixture({ k: 2 });
    for (const runId of [0, 1.5, "2"] as const) {
      writeDefaultShards(fixture, (index, receipt) => {
        if (index === 1) setNested(executionIdentityOf(receipt), "runId", runId);
        return receipt;
      });
      const result = await runMerge(fixture);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe("G6: nightly corpus merge incomplete: shard 1 invalid executionIdentity.runId\n");
      expect(result.receipt).toBe(mergedReceiptPath(fixture));
    }
  });

  test("validates node version majors strictly from the leading digit run", async () => {
    const fixture = setupFixture({ k: 2 });
    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 1) {
        const tools = receipt.tools as Record<string, unknown>;
        setNested(tools, "node", "x26.14.0");
      }
      return receipt;
    });
    const prefixed = await runMerge(fixture);
    expect(prefixed.code).toBe(1);
    expect(prefixed.stderr).toBe(
      "G6: nightly corpus merge incomplete: shard 1 tool node version x26.14.0 disagrees with pinned major 26\n",
    );

    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 1) {
        const tools = receipt.tools as Record<string, unknown>;
        setNested(tools, "node", "abc");
      }
      return receipt;
    });
    const unmatchable = await runMerge(fixture);
    expect(unmatchable.code).toBe(1);
    expect(unmatchable.stderr).toBe(
      "G6: nightly corpus merge incomplete: shard 1 tool node version abc disagrees with pinned major 26\n",
    );
  });

  test("compares executionIdentity.runsOn arrays by exact length and exact string entries", async () => {
    const fixture = setupFixture({ k: 2 });
    const expectedStderr =
      "G6: nightly corpus merge incomplete: shard 1 executionIdentity routing fields disagree with profile linux-x64-shard\n";
    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 1) setNested(executionIdentityOf(receipt), "runsOn", ["self-hosted", "Linux"]);
      return receipt;
    });
    const shorter = await runMerge(fixture);
    expect(shorter.code).toBe(1);
    expect(shorter.stderr).toBe(expectedStderr);

    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 1) {
        setNested(executionIdentityOf(receipt), "runsOn", ["self-hosted", "Linux", "WRONG"]);
      }
      return receipt;
    });
    const wrongEntry = await runMerge(fixture);
    expect(wrongEntry.code).toBe(1);
    expect(wrongEntry.stderr).toBe(expectedStderr);
  });

  test("filters mutation scope with positive and negated patterns including literal bang paths", async () => {
    const fixture = setupFixture({
      k: 2,
      sourceFiles: {
        "src/a.ts": "export const a = 1;\n",
        "src/b.ts": "export const b = 2;\n",
        "!src/bad.ts": "export const bad = 3;\n",
      },
    });
    setPolicyScope(fixture, ["src/**/*.ts", "!src/bad.ts"]);
    writeDefaultShards(fixture);
    const result = await runMerge(fixture);
    expect(result.code, result.stderr).toBe(0);

    const globFixture = setupFixture({
      k: 2,
      sourceFiles: {
        "src/a.ts": "export const a = 1;\n",
        "src/b.ts": "export const b = 2;\n",
      },
    });
    setPolicyScope(globFixture, ["**/*.ts"]);
    writeDefaultShards(globFixture);
    const globResult = await runMerge(globFixture);
    expect(globResult.code, globResult.stderr).toBe(0);
  });

  test("reports git spawn errors and trims or falls back to exit status in runGit failures", async () => {
    const fixture = setupFixture({ k: 2 });
    writeDefaultShards(fixture);
    const root = fixture.cwd;
    const showTop = ({ program, args }: { program: string; args: string[] }) =>
      program === "git" && args.join(" ") === "rev-parse --show-toplevel";
    const absoluteGit = ({ program, args }: { program: string; args: string[] }) =>
      program === "git" && args[0] === "rev-parse" && args.includes("--absolute-git-dir");

    const spawnFailure = responderHost(
      [
        [showTop, { stdout: `${root}\n` }],
        [absoluteGit, { throwNotFound: true }],
      ],
      root,
    );
    const missingGit = await mergeWithHost(fixture, spawnFailure.host);
    expect(missingGit).toEqual({
      code: 2,
      stdout: "",
      stderr: "gate nightly-merge: git rev-parse: spawn git ENOENT\n",
    });
    expect(spawnFailure.calls).toHaveLength(2);

    for (const [stderrText, detail] of [
      ["  boom  \n", "boom"],
      ["", "exit 128"],
    ] as const) {
      const { host } = responderHost(
        [
          [showTop, { stdout: `${root}\n` }],
          [absoluteGit, { status: 128, stderr: stderrText }],
        ],
        root,
      );
      const failed = await mergeWithHost(fixture, host);
      expect(failed).toEqual({
        code: 2,
        stdout: "",
        stderr: `gate nightly-merge: git rev-parse: ${detail}\n`,
      });
    }
  });

  test("rejects directory receipt paths, canonicalizes symlinked ancestors, and admits missing nested directories", async () => {
    const fixture = setupFixture({ k: 2 });
    writeDefaultShards(fixture);
    mkdirSync(join(fixture.cwd, ".superman-ci", "dir.json"));
    const directoryReceipt = await runMerge(fixture, { receipt: ".superman-ci/dir.json" });
    expect(directoryReceipt).toEqual({ code: 2, stdout: "", stderr: REFUSED_STDERR });

    mkdirSync(join(fixture.cwd, ".superman-ci", "real"), { recursive: true });
    symlinkSync("real", join(fixture.cwd, ".superman-ci", "link"));
    const linked = await runMerge(fixture, { receipt: ".superman-ci/link/merged.json" });
    expect(linked.code, linked.stderr).toBe(0);
    expect(linked.receipt).toBe(join(realpathSync(fixture.cwd), ".superman-ci", "real", "merged.json"));

    const nested = await runMerge(fixture, { receipt: ".superman-ci/new/missing/merged.json" });
    expect(nested.code, nested.stderr).toBe(0);
    expect(nested.receipt).toBe(join(realpathSync(fixture.cwd), ".superman-ci", "new", "missing", "merged.json"));
  });

  test("validates git receipt path forms and rejects prefixes, suffixes, and invalid git paths", async () => {
    const fixture = setupFixture({ k: 2 });
    writeDefaultShards(fixture);
    for (const receipt of [".git/foo.txt", ".git/prefix/receipt.json", ".git/receipt-1.json/extra"]) {
      const result = await runMerge(fixture, { receipt });
      expect(result).toEqual({ code: 2, stdout: "", stderr: REFUSED_STDERR });
    }

    const accepted = setupFixture({ k: 2 });
    writeDefaultShards(accepted);
    for (const receipt of [
      ".git/receipt-1.json",
      ".git/superman/artifact.json",
      ".git/superman/receipts/artifact.json",
    ]) {
      const result = await runMerge(accepted, { receipt });
      expect(result.code, result.stderr).toBe(0);
      expect(result.receipt).toBe(join(realpathSync(accepted.cwd), ...receipt.split("/")));
    }
  });

  test("validates project receipt path forms for one and many nested segments", async () => {
    const fixture = setupFixture({ k: 2 });
    writeDefaultShards(fixture);
    for (const receipt of ["notes.txt", "evil/.superman-ci/merged.json", ".superman-ci/merged.json/extra"]) {
      const result = await runMerge(fixture, { receipt });
      expect(result).toEqual({ code: 2, stdout: "", stderr: REFUSED_STDERR });
    }

    const accepted = setupFixture({ k: 2 });
    writeDefaultShards(accepted);
    for (const receipt of [
      ".superman-ci/merged.json",
      ".superman-ci/longdir/merged.json",
      ".superman-ci/a/b/merged.json",
    ]) {
      const result = await runMerge(accepted, { receipt });
      expect(result.code, result.stderr).toBe(0);
      expect(result.receipt).toBe(join(realpathSync(accepted.cwd), ...receipt.split("/")));
    }
  });

  test("uses trimmed git rev-parse metadata for receipt resolution", async () => {
    const fixture = setupFixture({ k: 2 });
    writeDefaultShards(fixture);
    const root = fixture.cwd;
    const { host } = responderHost(
      [
        [
          ({ program, args }) => program === "git" && args.join(" ") === "rev-parse --show-toplevel",
          { stdout: `${root}\n` },
        ],
        [
          ({ program, args }) => program === "git" && args[0] === "rev-parse" && args.includes("--absolute-git-dir"),
          { stdout: `${join(root, ".git")}\n.git\n${root}   \n` },
        ],
      ],
      root,
    );
    const result = await mergeWithHost(fixture, host);
    expect(result).toEqual({ code: 2, stdout: "", stderr: REFUSED_STDERR });
  });

  test("refuses incomplete git rev-parse metadata and common-dir receipt collisions", async () => {
    const fixture = setupFixture({ k: 2 });
    writeDefaultShards(fixture);
    const root = fixture.cwd;
    const incompleteMeta = responderHost(
      [
        [
          ({ program, args }) => program === "git" && args.join(" ") === "rev-parse --show-toplevel",
          { stdout: `${root}\n` },
        ],
        [
          ({ program, args }) => program === "git" && args[0] === "rev-parse" && args.includes("--absolute-git-dir"),
          { stdout: `${join(root, ".git")}\n\n${root}\n` },
        ],
      ],
      root,
    );
    const incomplete = await mergeWithHost(fixture, incompleteMeta.host);
    expect(incomplete).toEqual({
      code: 2,
      stdout: "",
      stderr: "gate nightly-merge: cannot resolve repository paths for receipt\n",
    });

    const commonRoot = responderHost(
      [
        [
          ({ program, args }) => program === "git" && args.join(" ") === "rev-parse --show-toplevel",
          { stdout: `${root}\n` },
        ],
        [
          ({ program, args }) => program === "git" && args[0] === "rev-parse" && args.includes("--absolute-git-dir"),
          { stdout: `${join(root, ".git")}\n.\n${root}\n` },
        ],
        [({ program, args }) => program === "git" && args.join(" ") === "ls-files -z", { stdout: "" }],
      ],
      root,
    );
    const collision = await mergeWithHost(fixture, commonRoot.host);
    expect(collision).toEqual({ code: 2, stdout: "", stderr: REFUSED_STDERR });
  });

  test("skips tracked-path checks for external git directories and refuses failed ls-files lookups", async () => {
    const fixture = setupFixture({ k: 2 });
    writeDefaultShards(fixture);
    const root = fixture.cwd;
    const external = mkdtempSync(join(tmpdir(), "superman-external-git-"));
    tempDirs.push(external);

    const externalHost = responderHost(
      [
        [
          ({ program, args }) => program === "git" && args.join(" ") === "rev-parse --show-toplevel",
          { stdout: `${root}\n` },
        ],
        [
          ({ program, args }) => program === "git" && args[0] === "rev-parse" && args.includes("--absolute-git-dir"),
          { stdout: `${external}\n${external}\n${root}\n` },
        ],
        [({ program, args }) => program === "git" && args.join(" ") === "ls-files -z", { status: 1 }],
      ],
      root,
    );
    const externalResult = await mergeWithHost(fixture, externalHost.host, {
      receipt: join(external, "receipt.json"),
    });
    expect(externalResult).toEqual({
      code: 2,
      stdout: "",
      stderr: `gate nightly-merge: G6: failed to read Git blob sizes at ${fixture.sha}: git exit 1\n`,
    });

    const trackedHost = responderHost(
      [
        [
          ({ program, args }) => program === "git" && args.join(" ") === "rev-parse --show-toplevel",
          { stdout: `${root}\n` },
        ],
        [
          ({ program, args }) => program === "git" && args[0] === "rev-parse" && args.includes("--absolute-git-dir"),
          { stdout: `${join(root, ".git")}\n.git\n${root}\n` },
        ],
        [({ program, args }) => program === "git" && args.join(" ") === "ls-files -z", { status: 1 }],
      ],
      root,
    );
    const trackedFailure = await mergeWithHost(fixture, trackedHost.host);
    expect(trackedFailure).toEqual({ code: 2, stdout: "", stderr: REFUSED_STDERR });
  });

  test("refuses tracked project receipt paths matching the project receipt layout", async () => {
    const fixture = setupFixture({ k: 2 });
    writeFile(fixture.cwd, ".superman-ci/tracked.json", JSON.stringify({ version: 1 }));
    gitCommitFiles(fixture.cwd, [".superman-ci/tracked.json"]);
    writeDefaultShards(fixture);
    const result = await runMerge(fixture, { receipt: ".superman-ci/tracked.json" });
    expect(result).toEqual({ code: 2, stdout: "", stderr: REFUSED_STDERR });
  });

  test("distinguishes missing shard directories from non-ENOENT lstat failures", async () => {
    const fixture = setupFixture({ k: 2 });
    const missing = await runMerge(fixture);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toBe("G6: nightly corpus merge incomplete: shard directory missing: .superman-ci/shards\n");
    expect(missing.receipt).toBe(mergedReceiptPath(fixture));

    const nonDirectory = await runMerge(fixture, { shards: "superman.config.json/child" });
    expect(nonDirectory.code).toBe(2);
    expect(nonDirectory.stderr).toMatch(
      /^gate nightly-merge: cannot inspect shards directory superman\.config\.json\/child: /u,
    );
    expect(nonDirectory.receipt).toBeUndefined();
  });

  test("refuses symlinked and non-directory shards paths with distinct tool errors", async () => {
    const fixture = setupFixture({ k: 2 });
    writeDefaultShards(fixture);
    symlinkSync(join(fixture.cwd, ".superman-ci", "shards"), join(fixture.cwd, ".superman-ci", "shards-link"));
    const symlinked = await runMerge(fixture, { shards: ".superman-ci/shards-link" });
    expect(symlinked).toEqual({
      code: 2,
      stdout: "",
      stderr: "gate nightly-merge: shards path is a symlink: .superman-ci/shards-link\n",
    });

    const filePath = await runMerge(fixture, { shards: "superman.config.json" });
    expect(filePath).toEqual({
      code: 2,
      stdout: "",
      stderr: "gate nightly-merge: shards path is not a directory: superman.config.json\n",
    });
  });

  test("wraps shard directory read and shard receipt read failures as tool errors", async () => {
    const fixture = setupFixture({ k: 2 });
    writeDefaultShards(fixture);
    const shardsDir = join(fixture.cwd, ".superman-ci", "shards");
    chmodSync(shardsDir, 0o000);
    try {
      const unreadableDir = await runMerge(fixture);
      expect(unreadableDir.code).toBe(2);
      expect(unreadableDir.stderr).toMatch(
        /^gate nightly-merge: cannot read shards directory \.superman-ci\/shards: /u,
      );
      expect(unreadableDir.receipt).toBeUndefined();
    } finally {
      chmodSync(shardsDir, 0o755);
    }

    const shardFile = join(shardsDir, "shard-1.json");
    chmodSync(shardFile, 0o000);
    try {
      const unreadableFile = await runMerge(fixture);
      expect(unreadableFile.code).toBe(2);
      expect(unreadableFile.stderr).toMatch(/^gate nightly-merge: cannot read shard receipt shard-1\.json: /u);
      expect(unreadableFile.receipt).toBeUndefined();
    } finally {
      chmodSync(shardFile, 0o644);
    }
  });

  test("refuses subdirectories and non-regular entries with exact messages", async () => {
    const fixture = setupFixture({ k: 2 });
    writeDefaultShards(fixture);
    const shardsDir = join(fixture.cwd, ".superman-ci", "shards");
    rmSync(join(shardsDir, "shard-1.json"), { force: true });
    mkdirSync(join(shardsDir, "shard-1.json"));
    const subdirectory = await runMerge(fixture);
    expect(subdirectory.code).toBe(1);
    expect(subdirectory.stderr).toBe(
      "G6: nightly corpus merge incomplete: unexpected subdirectory shard-1.json in flat shard directory\n",
    );

    rmSync(join(shardsDir, "shard-1.json"), { recursive: true, force: true });
    const pipePath = join(shardsDir, "pipe.json");
    execFileSync("mkfifo", [pipePath]);
    const writer = spawn("sh", ["-c", 'printf %s "$1" > "$2"', "sh", "{}", pipePath], { stdio: "ignore" });
    try {
      const fifo = await runMerge(fixture);
      expect(fifo.code).toBe(1);
      expect(fifo.stderr).toBe(
        "G6: nightly corpus merge incomplete: unexpected non-regular entry pipe.json in shard directory\n",
      );
    } finally {
      await new Promise<void>((resolveExit) => {
        if (writer.exitCode !== null || writer.signalCode !== null) {
          resolveExit();
          return;
        }
        writer.once("exit", () => resolveExit());
        writer.kill("SIGKILL");
      });
    }
  });

  test("refuses non-object, schema-invalid, and missing-quality shard JSON with exact reasons", async () => {
    const fixture = setupFixture({ k: 2 });
    writeDefaultShards(fixture);
    const shardsDir = join(fixture.cwd, ".superman-ci", "shards");
    writeFileSync(join(shardsDir, "shard-1.json"), "[]", "utf8");
    const arrayRoot = await runMerge(fixture);
    expect(arrayRoot.code).toBe(1);
    expect(arrayRoot.stderr).toBe(
      "G6: nightly corpus merge incomplete: invalid shard receipt shard-1.json: root must be a JSON object\n",
    );

    writeFileSync(join(shardsDir, "shard-1.json"), "{}", "utf8");
    const schemaInvalid = await runMerge(fixture);
    expect(schemaInvalid.code).toBe(1);
    expect(schemaInvalid.stderr).toBe(
      "G6: nightly corpus merge incomplete: invalid shard receipt shard-1.json: /durationMs required; /kind required; /results required; /schema required; /startedAt required; /verdict required\n",
    );

    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 1) delete receipt.quality;
      return receipt;
    });
    const missingQuality = await runMerge(fixture);
    expect(missingQuality.code).toBe(1);
    expect(missingQuality.stderr).toBe(
      "G6: nightly corpus merge incomplete: shard file shard-1.json missing shard report quality.shard\n",
    );
  });

  test("refuses invalid shard indices and reports singular or plural missing shards exactly", async () => {
    const fixture = setupFixture({ k: 3 });
    for (const rawIndex of ["0", 1.5, -1, undefined] as const) {
      writeDefaultShards(fixture, (index, receipt) => {
        if (index === 1) {
          const shard = qualityShard(receipt);
          if (rawIndex === undefined) delete shard.shardIndex;
          else setNested(shard, "shardIndex", rawIndex);
        }
        return receipt;
      });
      const invalid = await runMerge(fixture);
      expect(invalid.code).toBe(1);
      expect(invalid.stderr).toBe("G6: nightly corpus merge incomplete: invalid shard index in shard-1.json\n");
    }

    writeShardDirectory(fixture, [buildShardReceipt(fixture, 0), buildShardReceipt(fixture, 2)]);
    const singleMissing = await runMerge(fixture);
    expect(singleMissing.code).toBe(1);
    expect(singleMissing.stderr).toBe("G6: nightly corpus merge incomplete: missing shard 1 of 3\n");

    writeShardDirectory(fixture, [buildShardReceipt(fixture, 0)]);
    const multipleMissing = await runMerge(fixture);
    expect(multipleMissing.code).toBe(1);
    expect(multipleMissing.stderr).toBe("G6: nightly corpus merge incomplete: missing shards 1, 2 of 3\n");
  });

  test("reports extra shard indices with the inclusive expected range", async () => {
    const fixture = setupFixture({ k: 3 });
    writeDefaultShards(fixture);
    const extra = buildShardReceipt(fixture, 0);
    setNested(qualityShard(extra), "shardIndex", 3);
    writeFileSync(join(fixture.cwd, ".superman-ci", "shards", "extra.json"), JSON.stringify(extra, null, 2), "utf8");
    const result = await runMerge(fixture);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "G6: nightly corpus merge incomplete: extra shard file extra.json with shard index 3 (expected 0..2)\n",
    );
  });

  test("sorts directory entries by JavaScript string order before validating them", async () => {
    const fixture = setupFixture({ k: 3 });
    const byName = new Map<string, unknown>();
    for (const name of ["\uE000.json", "\u{10000}.json", "\u{10001}.json"]) byName.set(name, "not json");
    writeShardDirectory(fixture, byName);
    const result = await runMerge(fixture);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "G6: nightly corpus merge incomplete: malformed JSON or non-JSON shard file \u{10000}.json\n",
    );
  });

  test("orders validated shard files by numeric shard index regardless of filename order", async () => {
    const fixture = setupFixture({ k: 3 });
    const receipts = Array.from({ length: 3 }, (_, index) => buildShardReceipt(fixture, index));
    const byName = new Map<string, unknown>();
    byName.set("a.json", JSON.stringify(receipts[2], null, 2));
    byName.set("b.json", JSON.stringify(receipts[0], null, 2));
    byName.set("c.json", JSON.stringify(receipts[1], null, 2));
    writeShardDirectory(fixture, byName);
    const result = await runMerge(fixture);
    expect(result.code, result.stderr).toBe(0);
    const receipt = readMergedReceipt(fixture);
    const shards = (receipt.quality as { shards: Array<{ shardIndex: number }> }).shards;
    expect(shards.map((shard) => shard.shardIndex)).toEqual([0, 1, 2]);
  });

  test("refuses evaluatedSha that disagrees with testedMergeSha with the dedicated reason", async () => {
    const fixture = setupFixture({ k: 2 });
    const other = "a".repeat(40);
    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 1) setNested(receipt, "evaluatedSha", other);
      return receipt;
    });
    const result = await runMerge(fixture);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      `G6: nightly corpus merge incomplete: shard 1 evaluatedSha ${other} does not equal testedMergeSha ${fixture.sha}\n`,
    );
  });

  test("refuses missing executionIdentity objects with the dedicated reason", async () => {
    const fixture = setupFixture({ k: 2 });
    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 1) delete receipt.executionIdentity;
      return receipt;
    });
    const result = await runMerge(fixture);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("G6: nightly corpus merge incomplete: shard 1 missing executionIdentity\n");
  });

  test("propagates non-empty shard branch values into the merged receipt", async () => {
    const fixture = setupFixture({ k: 2 });
    writeDefaultShards(fixture, (_index, receipt) => {
      setNested(receipt, "branch", "feature-x");
      return receipt;
    });
    const result = await runMerge(fixture);
    expect(result.code, result.stderr).toBe(0);
    expect(readMergedReceipt(fixture).branch).toBe("feature-x");
  });

  test("accepts 64-character base and head SHAs alongside 40-character merge SHAs", async () => {
    const fixture = setupFixture({ k: 2 });
    const base64 = "a".repeat(64);
    const head64 = "b".repeat(64);
    writeDefaultShards(fixture, (_index, receipt) => {
      setNested(receipt, "baseSha", base64);
      setNested(receipt, "headSha", head64);
      return receipt;
    });
    const result = await runMerge(fixture);
    expect(result.code, result.stderr).toBe(0);
    const receipt = readMergedReceipt(fixture);
    expect(receipt.baseSha).toBe(base64);
    expect(receipt.headSha).toBe(head64);
  });

  test("rejects prefixed and suffixed profileHash values that contain a 64-hex run", async () => {
    const fixture = setupFixture({ k: 2 });
    const validReceipts = Array.from({ length: 2 }, (_, index) => buildShardReceipt(fixture, index));
    const validHash = executionIdentityOf(validReceipts[1] as Record<string, unknown>).profileHash as string;
    for (const badHash of [`z${validHash}`, `${validHash}z`]) {
      writeDefaultShards(fixture, (index, receipt) => {
        if (index === 1) setNested(executionIdentityOf(receipt), "profileHash", badHash);
        return receipt;
      });
      const result = await runMerge(fixture);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(
        "G6: nightly corpus merge incomplete: shard 1 missing or invalid executionIdentity.profileHash\n",
      );
    }
  });
});

describe("ticket 99 chunk2 mutation survivors", () => {
  const BOOTSTRAP = ".superman/ci/bootstrap.json";
  const PROFILES = ".superman/ci/execution-profiles.json";
  const TOOL_ASSETS = ".superman/ci/tool-assets.json";
  const DISPOSITIONS = ".superman/ci/mutation-dispositions.json";
  const RATCHET = "superman.ratchet.json";
  const LOCK = "superman.lock.json";
  const POLICY_PATHS = [BOOTSTRAP, PROFILES, TOOL_ASSETS, DISPOSITIONS, RATCHET] as const;

  type PolicyHostOptions = {
    blobs?: Record<string, string | undefined>;
    showMissing?: readonly string[];
    reverseTree?: boolean;
  };

  function recordAt(parent: Record<string, unknown>, key: string): Record<string, unknown> {
    const value = parent[key];
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`expected object at ${key}`);
    }
    return value as Record<string, unknown>;
  }

  function readJsonRecord(fixture: Fixture, rel: string): Record<string, unknown> {
    return JSON.parse(readFileSync(join(fixture.cwd, rel), "utf8")) as Record<string, unknown>;
  }

  function policyHost(fixture: Fixture, options?: PolicyHostOptions) {
    const entries = new Map<string, { content?: string; size: number }>();
    for (const path of fixture.scopeFiles) entries.set(path, { size: fixture.sizes.get(path) ?? 0 });
    for (const path of POLICY_PATHS) {
      const content = readFileSync(join(fixture.cwd, path), "utf8");
      entries.set(path, { content, size: Buffer.byteLength(content, "utf8") });
    }
    for (const [path, content] of Object.entries(options?.blobs ?? {})) {
      if (content === undefined) entries.delete(path);
      else entries.set(path, { content, size: Buffer.byteLength(content, "utf8") });
    }
    const paths = [...entries.keys()];
    if (options?.reverseTree) paths.reverse();
    let lsTree = "";
    for (const path of paths) {
      const entry = entries.get(path) as { size: number };
      lsTree += `100644 blob ${"0".repeat(40)} ${String(entry.size)}\t${path}\0`;
    }
    const showMissing = new Set(options?.showMissing ?? []);
    const gitDir = join(fixture.cwd, ".git");
    const { host } = responderHost(
      [
        [
          ({ program, args }) => program === "git" && args[0] === "rev-parse" && args.includes("--absolute-git-dir"),
          { stdout: `${gitDir}\n${gitDir}\n${fixture.cwd}\n` },
        ],
        [
          ({ program, args }) => program === "git" && args[0] === "rev-parse" && args[1] === "--show-toplevel",
          { stdout: `${fixture.cwd}\n` },
        ],
        [({ program, args }) => program === "git" && args[0] === "ls-files", { stdout: "" }],
        [({ program, args }) => program === "git" && args[0] === "ls-tree", { stdout: lsTree }],
        [
          ({ program, args }) => program === "git" && args[0] === "show",
          ({ args }) => {
            const spec = args[1] ?? "";
            const colon = spec.indexOf(":");
            const path = colon >= 0 ? spec.slice(colon + 1) : "";
            const entry = entries.get(path);
            if (showMissing.has(path) || entry?.content === undefined) {
              return { status: 128, stderr: "fatal: missing path\n" };
            }
            return { stdout: entry.content };
          },
        ],
      ],
      fixture.cwd,
    );
    return host;
  }

  async function runPolicy(fixture: Fixture, options?: PolicyHostOptions): Promise<RunResult> {
    return run(mergeArgs(fixture), {
      cwd: fixture.cwd,
      host: policyHost(fixture, options),
      env: fixture.targetEnv,
      now: () => FIXED_NOW_MS,
    });
  }

  function expectExactFailure(result: RunResult, message: string): void {
    expect({ code: result.code, stdout: result.stdout, stderr: result.stderr }).toEqual({
      code: 1,
      stdout: "",
      stderr: `${message}\n`,
    });
  }

  function expectExactSuccess(result: RunResult): void {
    expect({ code: result.code, stdout: result.stdout, stderr: result.stderr }).toEqual({
      code: 0,
      stdout: "G6: pass\n",
      stderr: "",
    });
  }

  function expectExactToolFailure(result: RunResult, message: string): void {
    expect({ code: result.code, stdout: result.stdout, stderr: result.stderr }).toEqual({
      code: 2,
      stdout: "",
      stderr: `gate nightly-merge: ${message}\n`,
    });
  }

  function bootstrapMutation(doc: Record<string, unknown>): Record<string, unknown> {
    return recordAt(recordAt(doc, "quality"), "mutation");
  }

  function toolAssetsDeno(doc: Record<string, unknown>): Record<string, unknown> {
    return recordAt(doc, "deno");
  }

  function writeMutationShards(
    fixture: Fixture,
    mutate: (receipt: Record<string, unknown>, index: number) => void,
  ): void {
    writeDefaultShards(fixture, (index, receipt) => {
      mutate(receipt, index);
      return receipt;
    });
  }

  function writeShardOneMutation(fixture: Fixture, mutate: (receipt: Record<string, unknown>) => void): void {
    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 1) mutate(receipt);
      return receipt;
    });
  }

  function g6ResultOf(receipt: Record<string, unknown>): Record<string, unknown> {
    return (receipt.results as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
  }

  function writeCompiledShards(fixture: Fixture): void {
    writeMutationShards(fixture, (receipt) => {
      const runtime = runtimeIdentityOf(receipt);
      setNested(runtime, "form", "compiled");
      setNested(runtime, "standalone", true);
      delete runtime.v8;
      delete runtime.typescript;
      delete runtime.mainModule;
      delete runtime.execPath;
      setNested(runtime, "executableSha256", SUPERMAN_BINARY_SHA);
      setNested(runtime, "compiledProvenance", {
        compilerVersion: "2.9.9",
        denortSha256: DENORT_BINARY_SHA,
        artifactSha256: SUPERMAN_BINARY_SHA,
        buildRecipeSha256: SUPERMAN_RECIPE_SHA,
        measuredSourceSha: fixture.sha,
        nativeConformance: "pass",
      });
    });
  }

  function versionedProductProfile(mutationScore: number, engine = "stryker"): Record<string, unknown> {
    return {
      profile: "product",
      engine,
      scope: "repo",
      lane: "corpus",
      qualityInputsHash: "a".repeat(64),
      sourceDigest: "b".repeat(64),
      files: { "src/a.ts": "c".repeat(64) },
      mutationScore,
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
    };
  }

  test("loads policy inputs from the evaluated tree and refuses missing or malformed blobs", async () => {
    const fixture = setupFixture({ k: 3 });
    writeDefaultShards(fixture);
    expectExactToolFailure(
      await runPolicy(fixture, { showMissing: [BOOTSTRAP] }),
      `cannot read ${BOOTSTRAP} at ${fixture.sha}`,
    );
    expectExactFailure(await runPolicy(fixture, { blobs: { [BOOTSTRAP]: undefined } }), `G6: ${BOOTSTRAP} is missing`);
    expectExactFailure(await runPolicy(fixture, { blobs: { [BOOTSTRAP]: "{bad" } }), `G6: malformed ${BOOTSTRAP}`);
    expectExactFailure(await runPolicy(fixture, { blobs: { [PROFILES]: undefined } }), `G6: ${PROFILES} is missing`);
    expectExactFailure(await runPolicy(fixture, { blobs: { [PROFILES]: "{bad" } }), `G6: malformed ${PROFILES}`);
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: undefined } }),
      `G6: ${TOOL_ASSETS} is missing`,
    );
    expectExactFailure(await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: "{bad" } }), `G6: malformed ${TOOL_ASSETS}`);
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [RATCHET]: undefined } }),
      `G6: ${RATCHET} is missing; product mutation baseline is uninitialized`,
    );
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [DISPOSITIONS]: "{bad" } }),
      `G6: malformed ${DISPOSITIONS}`,
    );
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [DISPOSITIONS]: JSON.stringify({ version: 1, dispositions: "bad" }) } }),
      `G6: ${DISPOSITIONS}: dispositions must be an array`,
    );
  });

  test("validates bootstrap pins, scope patterns, and absent quality or critical configuration", async () => {
    const fixture = setupFixture({ k: 3 });
    writeDefaultShards(fixture);
    const bootstrap = readJsonRecord(fixture, BOOTSTRAP);
    const noTools = structuredClone(bootstrap);
    delete noTools.tools;
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [BOOTSTRAP]: JSON.stringify(noTools) } }),
      `G6: ${BOOTSTRAP}: tools must be an object`,
    );
    const stringTools = structuredClone(bootstrap);
    setNested(stringTools, "tools", "bad");
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [BOOTSTRAP]: JSON.stringify(stringTools) } }),
      `G6: ${BOOTSTRAP}: tools must be an object`,
    );
    const emptyKey = structuredClone(bootstrap);
    setNested(emptyKey, "tools", { "": "1.0" });
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [BOOTSTRAP]: JSON.stringify(emptyKey) } }),
      `G6: ${BOOTSTRAP}: invalid tool pin for `,
    );
    const emptyValue = structuredClone(bootstrap);
    setNested(recordAt(emptyValue, "tools"), "stryker", "");
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [BOOTSTRAP]: JSON.stringify(emptyValue) } }),
      `G6: ${BOOTSTRAP}: invalid tool pin for stryker`,
    );
    const noScope = structuredClone(bootstrap);
    delete bootstrapMutation(noScope).scope;
    expectExactSuccess(await runPolicy(fixture, { blobs: { [BOOTSTRAP]: JSON.stringify(noScope) } }));
    for (const scope of [[], "src/**/*.ts", ["src/**/*.ts", ""], ["src/**/*.ts", { length: 1 }]] as const) {
      const badScope = structuredClone(bootstrap);
      setNested(bootstrapMutation(badScope), "scope", scope);
      expectExactFailure(
        await runPolicy(fixture, { blobs: { [BOOTSTRAP]: JSON.stringify(badScope) } }),
        `G6: ${BOOTSTRAP}: quality.mutation.scope must be a non-empty string array`,
      );
    }
    const negativeScope = structuredClone(bootstrap);
    setNested(bootstrapMutation(negativeScope), "scope", ["!src/**"]);
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [BOOTSTRAP]: JSON.stringify(negativeScope) } }),
      `G6: ${BOOTSTRAP}: quality.mutation.scope must include a positive pattern`,
    );
    const emptyScope = structuredClone(bootstrap);
    setNested(bootstrapMutation(emptyScope), "scope", ["nope/**"]);
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [BOOTSTRAP]: JSON.stringify(emptyScope) } }),
      "G6: mutation shard scope cannot be empty",
    );

    writeMutationShards(fixture, (receipt) => {
      delete qualityShard(receipt).criticalCases;
    });
    const noQuality = structuredClone(bootstrap);
    delete noQuality.quality;
    expectExactSuccess(await runPolicy(fixture, { blobs: { [BOOTSTRAP]: JSON.stringify(noQuality) } }));
    const noCritical = structuredClone(bootstrap);
    delete bootstrapMutation(noCritical).critical;
    expectExactSuccess(await runPolicy(fixture, { blobs: { [BOOTSTRAP]: JSON.stringify(noCritical) } }));
  });

  test("validates critical case specifications and accepts node-test runners", async () => {
    const fixture = setupFixture({ k: 3 });
    writeDefaultShards(fixture);
    const bootstrap = readJsonRecord(fixture, BOOTSTRAP);
    expectExactFailure(
      await runPolicy(fixture, {
        blobs: {
          [BOOTSTRAP]: JSON.stringify({
            ...bootstrap,
            quality: { mutation: { scope: ["src/**/*.ts"], critical: "nope" } },
          }),
        },
      }),
      `G6: ${BOOTSTRAP}: quality.mutation.critical must be an array`,
    );
    const invalidCases: unknown[] = [
      [null],
      [{ module: "src/a.ts", case: "test/x.test.ts", runner: "vitest" }],
      [{ id: "x", case: "test/x.test.ts", runner: "vitest" }],
      [{ id: "x", module: "src/a.ts", runner: "vitest" }],
      [{ id: "x", module: "src/a.ts", case: "test/x.test.ts" }],
      [{ id: "x", module: "src/a.ts", case: "test/x.test.ts", runner: "jest" }],
    ];
    for (const critical of invalidCases) {
      const doc = structuredClone(bootstrap);
      setNested(bootstrapMutation(doc), "critical", critical);
      expectExactFailure(
        await runPolicy(fixture, { blobs: { [BOOTSTRAP]: JSON.stringify(doc) } }),
        `G6: ${BOOTSTRAP}: quality.mutation.critical contains an invalid critical case`,
      );
    }
    const duplicate = structuredClone(bootstrap);
    setNested(bootstrapMutation(duplicate), "critical", [
      { id: "dup", module: "src/a.ts", case: "test/x.test.ts", runner: "vitest" },
      { id: "dup", module: "src/a.ts", case: "test/x.test.ts", runner: "vitest" },
    ]);
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [BOOTSTRAP]: JSON.stringify(duplicate) } }),
      `G6: ${BOOTSTRAP}: duplicate critical case id dup`,
    );
    const nodeTest = structuredClone(bootstrap);
    setNested(bootstrapMutation(nodeTest), "critical", [
      { id: "node-case", module: "src/a.ts", case: "test/n.test.ts", runner: "node-test" },
    ]);
    writeMutationShards(fixture, (receipt) => {
      setNested(qualityShard(receipt), "criticalCases", [
        { id: "node-case", case: "test/n.test.ts", runner: "node-test", status: "pass" },
      ]);
    });
    expectExactSuccess(await runPolicy(fixture, { blobs: { [BOOTSTRAP]: JSON.stringify(nodeTest) } }));
  });

  test("validates execution profiles documents and rejects duplicate profile ids", async () => {
    const fixture = setupFixture({ k: 3 });
    writeDefaultShards(fixture);
    for (const doc of [
      { version: 1, profiles: [] },
      { version: 2, profiles: [] },
      { version: 1, profiles: "bad" },
    ]) {
      expectExactFailure(
        await runPolicy(fixture, { blobs: { [PROFILES]: JSON.stringify(doc) } }),
        `G6: invalid ${PROFILES}`,
      );
    }
    const profile = (fixture.profiles["darwin-arm64"] as ProfileFixture).profile;
    expectExactFailure(
      await runPolicy(fixture, {
        blobs: { [PROFILES]: JSON.stringify({ version: 1, profiles: [profile, profile] }) },
      }),
      `G6: ${PROFILES} contains duplicate profile ids`,
    );
  });

  test("validates tool assets runtime metadata and accepted platform approvals", async () => {
    const fixture = setupFixture({ k: 3 });
    writeDefaultShards(fixture);
    const assets = readJsonRecord(fixture, TOOL_ASSETS);
    const bootstrap = readJsonRecord(fixture, BOOTSTRAP);
    const noDeno = structuredClone(assets);
    delete noDeno.deno;
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(noDeno) } }),
      `G6: invalid ${TOOL_ASSETS} deno version`,
    );
    const stringDeno = structuredClone(assets);
    setNested(stringDeno, "deno", "bad");
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(stringDeno) } }),
      `G6: invalid ${TOOL_ASSETS} deno version`,
    );
    const noVersion = structuredClone(assets);
    delete toolAssetsDeno(noVersion).version;
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(noVersion) } }),
      `G6: invalid ${TOOL_ASSETS} deno version`,
    );
    const noNodePin = structuredClone(bootstrap);
    delete recordAt(noNodePin, "tools").node;
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [BOOTSTRAP]: JSON.stringify(noNodePin) } }),
      `G6: ${BOOTSTRAP}: tools.node pin is required for runtime identity`,
    );
    const badNodePin = structuredClone(bootstrap);
    setNested(recordAt(badNodePin, "tools"), "node", "x26");
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [BOOTSTRAP]: JSON.stringify(badNodePin) } }),
      `G6: ${BOOTSTRAP}: tools.node pin is invalid for runtime identity`,
    );
    for (const digests of [undefined, "bad", []]) {
      const doc = structuredClone(assets);
      const deno = toolAssetsDeno(doc);
      if (digests === undefined) delete deno.digests;
      else setNested(deno, "digests", digests);
      expectExactFailure(
        await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(doc) } }),
        `G6: invalid ${TOOL_ASSETS} deno.digests`,
      );
    }
    for (const digests of [[null], [{ sha256: "a".repeat(64) }], [{ name: "x" }], [{ name: "x", sha256: "bad" }]]) {
      const doc = structuredClone(assets);
      setNested(toolAssetsDeno(doc), "digests", digests);
      expectExactFailure(
        await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(doc) } }),
        `G6: invalid ${TOOL_ASSETS} deno.digests entry`,
      );
    }
    const missingBinary = structuredClone(assets);
    delete recordAt(toolAssetsDeno(missingBinary), "linux-x64").binarySha256;
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(missingBinary) } }),
      `G6: invalid ${TOOL_ASSETS} deno linux-x64 binarySha256`,
    );
    const badBinary = structuredClone(assets);
    setNested(recordAt(toolAssetsDeno(badBinary), "linux-x64"), "binarySha256", "not-a-sha");
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(badBinary) } }),
      `G6: invalid ${TOOL_ASSETS} deno linux-x64 binarySha256`,
    );
    const linuxShard = fixture.partition.shards.findIndex((shard) => shard.leg === "linux-x64");
    const candidateAsset = structuredClone(assets);
    setNested(recordAt(toolAssetsDeno(candidateAsset), "linux-x64"), "status", "candidate");
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(candidateAsset) } }),
      `G6: nightly corpus merge incomplete: shard ${String(linuxShard)} runtimeIdentity has no accepted pinned deno binary digest for linux-x64`,
    );
    const candidateTool = structuredClone(assets);
    setNested(toolAssetsDeno(candidateTool), "status", "candidate");
    const firstLeg = (fixture.partition.shards[0] as MutationShardPartition["shards"][number]).leg;
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(candidateTool) } }),
      `G6: nightly corpus merge incomplete: shard 0 runtimeIdentity has no accepted pinned deno binary digest for ${firstLeg}`,
    );
    const rejectedAsset = structuredClone(assets);
    setNested(recordAt(toolAssetsDeno(rejectedAsset), "linux-x64"), "status", "rejected");
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(rejectedAsset) } }),
      `G6: nightly corpus merge incomplete: shard ${String(linuxShard)} runtimeIdentity has no accepted pinned deno binary digest for linux-x64`,
    );
    const rejectedTool = structuredClone(assets);
    delete recordAt(toolAssetsDeno(rejectedTool), "linux-x64").status;
    setNested(toolAssetsDeno(rejectedTool), "status", "rejected");
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(rejectedTool) } }),
      `G6: nightly corpus merge incomplete: shard ${String(linuxShard)} runtimeIdentity has no accepted pinned deno binary digest for linux-x64`,
    );
    const missingStatus = structuredClone(assets);
    delete recordAt(toolAssetsDeno(missingStatus), "linux-x64").status;
    delete toolAssetsDeno(missingStatus).status;
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(missingStatus) } }),
      `G6: nightly corpus merge incomplete: shard ${String(linuxShard)} runtimeIdentity has no accepted pinned deno binary digest for linux-x64`,
    );
    const assetApprovalFallback = structuredClone(assets);
    delete recordAt(toolAssetsDeno(assetApprovalFallback), "linux-x64").approval;
    expectExactSuccess(await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(assetApprovalFallback) } }));
    const noApprovals = structuredClone(assets);
    delete toolAssetsDeno(noApprovals).approval;
    delete recordAt(toolAssetsDeno(noApprovals), "linux-x64").approval;
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(noApprovals) } }),
      `G6: nightly corpus merge incomplete: shard ${String(linuxShard)} runtimeIdentity has no accepted pinned deno binary digest for linux-x64`,
    );
    const noDenort = structuredClone(assets);
    delete noDenort.denort;
    expectExactSuccess(await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(noDenort) } }));
    const noSuperman = structuredClone(assets);
    delete noSuperman.superman;
    expectExactSuccess(await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(noSuperman) } }));
    const noEntrypoint = structuredClone(assets);
    delete toolAssetsDeno(noEntrypoint).entrypoint;
    expectExactSuccess(await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(noEntrypoint) } }));
  });

  test("admits compiled runtime evidence only with valid denort and superman asset hashes", async () => {
    const fixture = setupFixture({ k: 3 });
    const assets = readJsonRecord(fixture, TOOL_ASSETS);
    const firstLeg = (fixture.partition.shards[0] as MutationShardPartition["shards"][number]).leg;
    const expectedDenial = `G6: nightly corpus merge incomplete: shard 0 runtimeIdentity compiled form is not admitted by tool-assets for ${firstLeg}`;
    writeCompiledShards(fixture);
    expectExactSuccess(await runPolicy(fixture));
    const oldDenort = structuredClone(assets);
    setNested(recordAt(oldDenort, "denort"), "version", "2.9.7");
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(oldDenort) } }),
      expectedDenial,
    );
    const noDenort = structuredClone(assets);
    delete noDenort.denort;
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(noDenort) } }),
      expectedDenial,
    );
    const invalidSuperman = structuredClone(assets);
    const superman = recordAt(invalidSuperman, "superman");
    for (const key of ["darwin-arm64", "linux-x64", "linux-arm64"]) {
      setNested(recordAt(superman, key), "binarySha256", "not-a-sha");
    }
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [TOOL_ASSETS]: JSON.stringify(invalidSuperman) } }),
      expectedDenial,
    );
  });

  test("validates superman.lock.json deno pins and malformed lock documents", async () => {
    const fixture = setupFixture({ k: 3 });
    writeDefaultShards(fixture);
    expectExactSuccess(await runPolicy(fixture, { blobs: { [LOCK]: JSON.stringify({ tools: { deno: "2.9.9" } }) } }));
    expectExactFailure(
      await runPolicy(fixture, { blobs: { [LOCK]: JSON.stringify({ tools: { deno: "2.9.8" } }) } }),
      `G6: deno pin disagrees between ${TOOL_ASSETS} and ${LOCK}`,
    );
    expectExactFailure(await runPolicy(fixture, { blobs: { [LOCK]: "{bad" } }), `G6: malformed ${LOCK}`);
    expectExactFailure(await runPolicy(fixture, { blobs: { [LOCK]: "null" } }), `G6: malformed ${LOCK}`);
    for (const lock of [{ version: 1 }, { tools: {} }, { tools: "bad" }, { tools: { deno: "" } }]) {
      expectExactSuccess(await runPolicy(fixture, { blobs: { [LOCK]: JSON.stringify(lock) } }));
    }
  });

  test("loads temporal dispositions, ignores non-temporal and malformed entries, and sorts scope files", async () => {
    const fixture = setupFixture({ k: 3 });
    writeDefaultShards(fixture);
    expectExactSuccess(await runPolicy(fixture, { blobs: { [DISPOSITIONS]: JSON.stringify({ version: 1 }) } }));
    expectExactSuccess(await runPolicy(fixture, { blobs: { [DISPOSITIONS]: undefined } }));
    expectExactSuccess(await runPolicy(fixture, { reverseTree: true }));

    const temporal = setupFixture({
      k: 2,
      temporalFiles: ["src/c.ts"],
      sourceFiles: { "src/a.ts": "x".repeat(20), "src/b.ts": "x".repeat(10), "src/c.ts": "x".repeat(9) },
    });
    writeDefaultShards(temporal);
    expectExactSuccess(await runPolicy(temporal));
    const mixed = await runPolicy(temporal, {
      blobs: {
        [DISPOSITIONS]: JSON.stringify({
          version: 1,
          dispositions: [
            { kind: "temporal", file: "src/c.ts" },
            { kind: "equivalent", file: "src/a.ts" },
            null,
            { kind: "temporal", file: "" },
            { kind: "temporal" },
          ],
        }),
      },
    });
    expectExactSuccess(mixed);
    const receipt = readMergedReceipt(temporal);
    const quality = receipt.quality as Record<string, unknown>;
    expect(quality.partitionDigest).toBe(temporal.partition.partitionDigest);
  });

  test("reads versioned product ratchet floors and refuses invalid or uninitialized product profiles", async () => {
    const fixture = setupFixture({ k: 3 });
    writeDefaultShards(fixture);
    const scoped = await runPolicy(fixture, {
      blobs: {
        [RATCHET]: JSON.stringify({ version: 1, profiles: { "product:stryker": versionedProductProfile(40) } }),
      },
    });
    expectExactSuccess(scoped);
    expect((readMergedReceipt(fixture).quality as Record<string, unknown>).ratchet).toEqual({
      floor: 40,
      mutationScore: 900 / 13,
      ok: true,
    });
    const unscoped = await runPolicy(fixture, {
      blobs: { [RATCHET]: JSON.stringify({ version: 1, profiles: { product: versionedProductProfile(35) } }) },
    });
    expectExactSuccess(unscoped);
    expect((readMergedReceipt(fixture).quality as Record<string, unknown>).ratchet).toEqual({
      floor: 35,
      mutationScore: 900 / 13,
      ok: true,
    });
    expectExactFailure(
      await runPolicy(fixture, {
        blobs: {
          [RATCHET]: JSON.stringify({
            version: 1,
            profiles: { product: versionedProductProfile(40, "other-engine") },
          }),
        },
      }),
      `G6: malformed ${RATCHET}: unscoped "product" profile must use engine "stryker"`,
    );
    expectExactFailure(
      await runPolicy(fixture, {
        blobs: { [RATCHET]: JSON.stringify({ version: 1, profiles: {} }) },
      }),
      `G6: ${RATCHET}: product mutation baseline is uninitialized`,
    );
  });

  test("validates shard receipt kind, stage, full-bar, exit code, verdict, and result statuses", async () => {
    const fixture = setupFixture({ k: 3 });
    const expectShardFailure = async (
      mutate: (receipt: Record<string, unknown>) => void,
      message: string,
    ): Promise<void> => {
      writeShardOneMutation(fixture, mutate);
      expectExactFailure(await runPolicy(fixture), message);
    };
    await expectShardFailure(
      (receipt) => setNested(receipt, "kind", "gate.ci"),
      "G6: nightly corpus merge incomplete: shard 1 must be a gate.nightly nightly shard receipt",
    );
    await expectShardFailure(
      (receipt) => setNested(receipt, "stage", "ci"),
      "G6: nightly corpus merge incomplete: shard 1 must be a gate.nightly nightly shard receipt",
    );
    await expectShardFailure(
      (receipt) => setNested(receipt, "satisfiesFullBar", true),
      "G6: nightly corpus merge incomplete: shard 1 must record satisfiesFullBar false",
    );
    await expectShardFailure((receipt) => {
      setNested(receipt, "verdict", "fail");
      setNested(receipt, "results", [
        { gate: "G6", status: "pass" },
        { gate: "G6", status: "fail", kind: "incomplete-report", reason: "boom" },
      ]);
    }, "G6: nightly corpus merge incomplete: shard 1 failed: boom");
    await expectShardFailure((receipt) => {
      setNested(receipt, "verdict", "fail");
      setNested(receipt, "results", [
        { gate: "G6", status: "pass" },
        { gate: "G6", status: "deferred", reason: "later" },
      ]);
    }, "G6: nightly corpus merge incomplete: shard 1 failed: later");
    await expectShardFailure((receipt) => {
      setNested(receipt, "verdict", "fail");
      setNested(receipt, "results", [{ gate: "G6", status: "pass" }]);
    }, "G6: nightly corpus merge incomplete: shard 1 failed: fail");
    await expectShardFailure((receipt) => {
      setNested(receipt, "verdict", "fail");
      setNested(receipt, "results", [{ gate: "G6", status: "fail", kind: "critical-survivor", reason: "crit" }]);
    }, "G6: nightly corpus critical failure: shard 1 failed: crit");
    await expectShardFailure(
      (receipt) => setNested(receipt, "exitCode", 1),
      "G6: nightly corpus merge incomplete: shard 1 failed: exitCode 1",
    );
    writeShardOneMutation(fixture, (receipt) => {
      delete receipt.exitCode;
    });
    expectExactSuccess(await runPolicy(fixture));
    await expectShardFailure((receipt) => {
      setNested(receipt, "results", [
        { gate: "G6", status: "pass" },
        { gate: "G6", status: "fail", kind: "incomplete-report", reason: "why" },
      ]);
    }, "G6: nightly corpus merge incomplete: shard 1 failed: why");
    await expectShardFailure((receipt) => {
      setNested(receipt, "results", [
        { gate: "G6", status: "pass" },
        { gate: "G11", status: "deferred", kind: "critical-survivor", reason: "wait" },
      ]);
    }, "G6: nightly corpus critical failure: shard 1 failed: wait");
    await expectShardFailure((receipt) => {
      setNested(receipt, "results", [
        { gate: "G6", status: "pass" },
        { gate: "G11", status: "fail", reason: "bad" },
      ]);
    }, "G6: nightly corpus merge incomplete: shard 1 failed: bad");
    await expectShardFailure(
      (receipt) => setNested(receipt, "results", [{ gate: "G6", status: "n/a" }]),
      "G6: nightly corpus merge incomplete: shard 1 missing a passing G6 result",
    );
  });

  test("validates shard inputIntegrity, pinned tools, trivy G11 skipping, runtime identity, and stryker tool identity", async () => {
    const fixture = setupFixture({ k: 3 });
    const expectShardFailure = async (
      mutate: (receipt: Record<string, unknown>) => void,
      message: string,
      options?: PolicyHostOptions,
    ): Promise<RunResult> => {
      writeShardOneMutation(fixture, mutate);
      const result = await runPolicy(fixture, options);
      expectExactFailure(result, message);
      return result;
    };
    const missingIntegrity = await expectShardFailure((receipt) => {
      delete receipt.inputIntegrity;
    }, "G6: nightly corpus merge incomplete: shard 1 inputIntegrity is missing");
    expect(missingIntegrity.code).toBe(1);
    expect(readMergedReceipt(fixture).inputIntegrity).toEqual({
      status: "fail",
      scope: "whole-tree",
      reason: "shard inputIntegrity is missing",
    });
    await expectShardFailure(
      (receipt) => setNested(receipt, "inputIntegrity", { status: "fail", scope: "whole-tree", reason: "dirty tree" }),
      "G6: nightly corpus merge incomplete: shard 1 inputIntegrity failed: dirty tree",
    );
    await expectShardFailure(
      (receipt) => setNested(receipt, "inputIntegrity", { status: "fail", scope: "whole-tree" }),
      "G6: nightly corpus merge incomplete: shard 1 inputIntegrity failed: input integrity failed",
    );
    await expectShardFailure(
      (receipt) => setNested(receipt, "inputIntegrity", { status: "pass", scope: "index" }),
      "G6: nightly corpus merge incomplete: shard 1 inputIntegrity.scope must be whole-tree",
    );
    await expectShardFailure((receipt) => {
      delete receipt.tools;
    }, "G6: nightly corpus merge incomplete: shard 1 missing tools identity");
    await expectShardFailure((receipt) => {
      delete (receipt.tools as Record<string, unknown>).typescript;
    }, "G6: nightly corpus merge incomplete: shard 1 missing pinned tool typescript");
    const bootstrap = readJsonRecord(fixture, BOOTSTRAP);
    const trivyBootstrap = structuredClone(bootstrap);
    setNested(recordAt(trivyBootstrap, "tools"), "trivy", "0.50.0");
    const trivyOptions = { blobs: { [BOOTSTRAP]: JSON.stringify(trivyBootstrap) } };
    writeDefaultShards(fixture);
    expectExactSuccess(await runPolicy(fixture, trivyOptions));
    const g11Pass = (receipt: Record<string, unknown>) => {
      const results = receipt.results as Array<Record<string, unknown>>;
      results.push({ gate: "G11", status: "pass" });
    };
    const g11Failure = (receipt: Record<string, unknown>) => {
      const results = receipt.results as Array<Record<string, unknown>>;
      results.push({ gate: "G11", status: "n/a" });
    };
    await expectShardFailure(
      g11Pass,
      "G6: nightly corpus merge incomplete: shard 1 missing pinned tool trivy",
      trivyOptions,
    );
    writeShardOneMutation(fixture, g11Failure);
    expectExactSuccess(await runPolicy(fixture, trivyOptions));

    const noStrykerPin = structuredClone(bootstrap);
    delete recordAt(noStrykerPin, "tools").stryker;
    await expectShardFailure(
      (receipt) => {
        delete (receipt.tools as Record<string, unknown>).stryker;
      },
      "G6: nightly corpus merge incomplete: shard 1 missing stryker tool identity",
      { blobs: { [BOOTSTRAP]: JSON.stringify(noStrykerPin) } },
    );
    await expectShardFailure((receipt) => {
      delete receipt.runtimeIdentity;
    }, "G6: nightly corpus merge incomplete: shard 1 missing runtimeIdentity");
  });

  test("validates shard quality report algorithm, shardCount, and sorted unique string lists", async () => {
    const fixture = setupFixture({ k: 3 });
    const expectShardFailure = async (
      mutate: (receipt: Record<string, unknown>) => void,
      message: string,
    ): Promise<void> => {
      writeShardOneMutation(fixture, mutate);
      expectExactFailure(await runPolicy(fixture), message);
    };
    await expectShardFailure(
      (receipt) => setNested(qualityShard(receipt), "algorithm", "other"),
      "G6: nightly corpus merge incomplete: shard 1 quality.shard.algorithm must be lpt-blob-bytes/1",
    );
    await expectShardFailure(
      (receipt) => setNested(qualityShard(receipt), "shardCount", 4),
      "G6: nightly corpus merge incomplete: shard 1 shardCount 4 disagrees with expected 3",
    );
    await expectShardFailure(
      (receipt) => setNested(qualityShard(receipt), "ownedFiles", "src/a.ts"),
      "G6: nightly corpus merge incomplete: shard 1 quality.shard.ownedFiles must be a string array",
    );
    await expectShardFailure(
      (receipt) => setNested(qualityShard(receipt), "ownedFiles", ["src/a.ts", ""]),
      "G6: nightly corpus merge incomplete: shard 1 quality.shard.ownedFiles must be a string array",
    );
    await expectShardFailure(
      (receipt) => setNested(qualityShard(receipt), "ownedFiles", ["src/a.ts", { length: 1 }]),
      "G6: nightly corpus merge incomplete: shard 1 quality.shard.ownedFiles must be a string array",
    );
    await expectShardFailure(
      (receipt) => setNested(qualityShard(receipt), "ownedFiles", ["src/b.ts", "src/a.ts"]),
      "G6: nightly corpus merge incomplete: shard 1 quality.shard.ownedFiles must be sorted and unique",
    );
    await expectShardFailure(
      (receipt) => setNested(qualityShard(receipt), "ownedFiles", ["src/a.ts", "src/a.ts"]),
      "G6: nightly corpus merge incomplete: shard 1 quality.shard.ownedFiles must be sorted and unique",
    );
    await expectShardFailure(
      (receipt) => setNested(qualityShard(receipt), "notMeasured", "bad"),
      "G6: nightly corpus merge incomplete: shard 1 quality.shard.notMeasured must be a string array",
    );
  });

  test("validates shard counts values, invalidating outcomes, and active total sums", async () => {
    const fixture = setupFixture({ k: 3 });
    const expectShardFailure = async (
      mutate: (receipt: Record<string, unknown>) => void,
      message: string,
    ): Promise<void> => {
      writeShardOneMutation(fixture, mutate);
      expectExactFailure(await runPolicy(fixture), message);
    };
    await expectShardFailure((receipt) => {
      delete qualityShard(receipt).counts;
    }, "G6: nightly corpus merge incomplete: shard 1 missing shard report counts");
    const replaceCount = (receipt: Record<string, unknown>, key: string, value: unknown) => {
      const counts = { ...(qualityShard(receipt).counts as Record<string, unknown>) };
      setNested(counts, key, value);
      setNested(qualityShard(receipt), "counts", counts);
    };
    await expectShardFailure(
      (receipt) => replaceCount(receipt, "Killed", 1.5),
      "G6: nightly corpus merge incomplete: shard 1 count Killed must be a non-negative integer",
    );
    await expectShardFailure(
      (receipt) => replaceCount(receipt, "Killed", -1),
      "G6: nightly corpus merge incomplete: shard 1 count Killed must be a non-negative integer",
    );
    await expectShardFailure(
      (receipt) => replaceCount(receipt, "Killed", "3"),
      "G6: nightly corpus merge incomplete: shard 1 count Killed must be a non-negative integer",
    );
    await expectShardFailure(
      (receipt) => replaceCount(receipt, "CompileError", 1),
      "G6: nightly corpus merge incomplete: shard 1 invalidating outcome CompileError=1",
    );
    await expectShardFailure((receipt) => {
      const counts = qualityShard(receipt).counts as Record<string, number>;
      replaceCount(receipt, "Killed", counts.Killed - 1);
    }, "G6: nightly corpus merge incomplete: shard 1 counts do not sum to totalMutants");
  });

  test("enforces ownedFiles and count boundary rules", async () => {
    const fixture = setupFixture({ k: 3 });
    const shardOne = fixture.partition.shards[1] as MutationShardPartition["shards"][number];
    const omitted = shardOne.files.join(", ");
    const zeros = {
      Killed: 0,
      Survived: 0,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      excluded: 0,
      totalMutants: 0,
    };
    writeShardOneMutation(fixture, (receipt) => {
      const shard = qualityShard(receipt);
      const g6 = g6ResultOf(receipt);
      setNested(shard, "ownedFiles", []);
      setNested(shard, "notMeasured", fixture.scopeFiles);
      setNested(shard, "counts", zeros);
      setNested(shard, "mutationScore", 100);
      setNested(g6, "rawCounts", zeros);
      setNested(g6, "score", 100);
      setNested(g6, "notMeasured", fixture.scopeFiles);
    });
    expectExactFailure(
      await runPolicy(fixture),
      `G6: nightly corpus merge incomplete: ownedFiles union omits declared scope file(s): ${omitted}`,
    );

    const oneMutant = { ...zeros, Killed: 1, totalMutants: 1 };
    writeShardOneMutation(fixture, (receipt) => {
      const shard = qualityShard(receipt);
      const g6 = g6ResultOf(receipt);
      setNested(shard, "ownedFiles", []);
      setNested(shard, "notMeasured", fixture.scopeFiles);
      setNested(shard, "counts", oneMutant);
      setNested(shard, "mutationScore", 100);
      setNested(g6, "rawCounts", oneMutant);
      setNested(g6, "score", 100);
      setNested(g6, "notMeasured", fixture.scopeFiles);
    });
    expectExactFailure(
      await runPolicy(fixture),
      "G6: nightly corpus merge incomplete: shard 1 invalid shard counts: empty ownedFiles with mutants",
    );

    const oneMutantOneExcluded = { ...oneMutant, excluded: 1 };
    writeShardOneMutation(fixture, (receipt) => {
      const shard = qualityShard(receipt);
      const g6 = g6ResultOf(receipt);
      setNested(shard, "counts", oneMutantOneExcluded);
      setNested(shard, "mutationScore", 100);
      setNested(g6, "rawCounts", oneMutantOneExcluded);
      setNested(g6, "score", 100);
    });
    expectExactSuccess(await runPolicy(fixture));
  });
});

describe("ticket 99 chunk3 mutation survivors", () => {
  function g6ResultOf(receipt: Record<string, unknown>): Record<string, unknown> {
    return (receipt.results as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
  }

  function writeMutatedShards(fixture: Fixture, mutate: (receipt: Record<string, unknown>) => void): void {
    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 1) mutate(receipt);
      return receipt;
    });
  }

  function expectExactSuccess(result: RunResult | NightlyMergeOutcome, fixture: Fixture): void {
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("G6: pass\n");
    expect(result.stderr).toBe("");
    expect(result.receipt).toBe(mergedReceiptPath(fixture));
    expectSchemaValid(readMergedReceipt(fixture));
  }

  function expectExactRefusal(
    result: RunResult | NightlyMergeOutcome,
    fixture: Fixture,
    stderr: string,
    kind: "incomplete-report" | "critical-survivor" = "incomplete-report",
  ): void {
    expectMergeRefusal(result, fixture, { pattern: /^G6: /, kind });
    expect(result.stderr).toBe(`${stderr}\n`);
  }

  function commitPolicy(fixture: Fixture, files: Record<string, string>): void {
    for (const [rel, content] of Object.entries(files)) writeFile(fixture.cwd, rel, content);
    fixture.sha = gitCommitFiles(fixture.cwd, Object.keys(files));
    const partition = partitionMutationCorpus({
      evaluatedSha: fixture.sha,
      scope: fixture.scopeFiles,
      blobSizes: fixture.sizes,
      shardCount: fixture.k,
      temporalFiles: [],
    });
    if (!partition.ok) throw new Error(partition.reason);
    fixture.partition = partition.partition;
  }

  function profileBase(profile: ExecutionProfile): Omit<ExecutionProfile, "profileHash"> {
    return {
      id: profile.id,
      platform: profile.platform,
      runnerGroup: profile.runnerGroup,
      runsOn: profile.runsOn,
      trustProfile: profile.trustProfile,
      available: profile.available,
      environmentKind: profile.environmentKind,
      ...(profile.imageDigest !== undefined ? { imageDigest: profile.imageDigest } : {}),
      ...(profile.imageProvenance !== undefined ? { imageProvenance: profile.imageProvenance } : {}),
      ...(profile.nativeInventory !== undefined ? { nativeInventory: profile.nativeInventory } : {}),
      jobs: profile.jobs,
      os: profile.os,
      arch: profile.arch,
      runnerGroupId: profile.runnerGroupId,
      approvedRunners: profile.approvedRunners,
      access: profile.access,
    };
  }

  function rewriteProfile(
    fixture: Fixture,
    leg: "darwin-arm64" | "linux-x64" | "linux-arm64",
    patch: Partial<ExecutionProfile>,
  ): void {
    const current = (fixture.profiles[leg] as ProfileFixture).profile;
    const base = profileBase({ ...current, ...patch });
    const profile: ExecutionProfile = { ...base, profileHash: canonicalProfileHash(base) };
    (fixture.profiles[leg] as ProfileFixture).profile = profile;
    const profiles = (["darwin-arm64", "linux-x64", "linux-arm64"] as const).map(
      (key) => (fixture.profiles[key] as ProfileFixture).profile,
    );
    commitPolicy(fixture, {
      ".superman/ci/execution-profiles.json": JSON.stringify({ version: 1, profiles }, null, 2),
    });
  }

  function mutableToolAssets(): Record<string, Record<string, unknown>> {
    return JSON.parse(JSON.stringify(toolAssetsDocument())) as Record<string, Record<string, unknown>>;
  }

  function editBootstrap(fixture: Fixture, mutate: (doc: Record<string, unknown>) => void): void {
    const rel = ".superman/ci/bootstrap.json";
    const doc = JSON.parse(readFileSync(join(fixture.cwd, rel), "utf8")) as Record<string, unknown>;
    mutate(doc);
    commitPolicy(fixture, { [rel]: JSON.stringify(doc, null, 2) });
  }

  function makeCompiledRuntime(fixture: Fixture, runtime: Record<string, unknown>): void {
    setNested(runtime, "form", "compiled");
    setNested(runtime, "standalone", true);
    delete runtime.v8;
    delete runtime.typescript;
    delete runtime.mainModule;
    delete runtime.execPath;
    setNested(runtime, "executableSha256", SUPERMAN_BINARY_SHA);
    setNested(runtime, "compiledProvenance", {
      compilerVersion: "2.9.9",
      denortSha256: DENORT_BINARY_SHA,
      artifactSha256: SUPERMAN_BINARY_SHA,
      buildRecipeSha256: SUPERMAN_RECIPE_SHA,
      measuredSourceSha: fixture.sha,
      nativeConformance: "pass",
    });
  }

  async function expectRuntimeRefusal(
    fixture: Fixture,
    detail: string,
    mutate: (runtime: Record<string, unknown>) => void,
  ): Promise<void> {
    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 1) mutate(runtimeIdentityOf(receipt));
      return receipt;
    });
    expectExactRefusal(
      await runMerge(fixture),
      fixture,
      `G6: nightly corpus merge incomplete: shard 1 runtimeIdentity ${detail}`,
    );
  }

  async function expectProfileRefusal(
    fixture: Fixture,
    detail: string,
    mutate: (receipt: Record<string, unknown>) => void,
  ): Promise<void> {
    writeMutatedShards(fixture, mutate);
    expectExactRefusal(await runMerge(fixture), fixture, `G6: nightly corpus merge incomplete: shard 1 ${detail}`);
  }

  async function expectCriticalRefusal(
    fixture: Fixture,
    detail: string,
    mutate: (receipt: Record<string, unknown>) => void,
  ): Promise<void> {
    writeMutatedShards(fixture, mutate);
    expectExactRefusal(
      await runMerge(fixture),
      fixture,
      `G6: nightly corpus critical failure: shard 1 ${detail}`,
      "critical-survivor",
    );
  }

  test("refuses invalid quality.shard algorithm, counts, scores, bounds, and G6 agreement", async () => {
    const fixture = setupFixture({ k: 3 });

    const cases: Array<{ stderr: string; mutate: (receipt: Record<string, unknown>) => void }> = [
      {
        stderr: "shard 1 quality.shard.algorithm must be lpt-blob-bytes/1",
        mutate: (receipt) => setNested(qualityShard(receipt), "algorithm", "lpt-blob-bytes/2"),
      },
      {
        stderr: "shard 1 shardCount 2 disagrees with expected 3",
        mutate: (receipt) => setNested(qualityShard(receipt), "shardCount", 2),
      },
      {
        stderr: "shard 1 quality.shard.ownedFiles must be a string array",
        mutate: (receipt) => setNested(qualityShard(receipt), "ownedFiles", "src/a.ts"),
      },
      {
        stderr: "shard 1 quality.shard.ownedFiles must be sorted and unique",
        mutate: (receipt) => setNested(qualityShard(receipt), "ownedFiles", ["src/b.ts", "src/a.ts"]),
      },
      {
        stderr: "shard 1 quality.shard.ownedFiles must be sorted and unique",
        mutate: (receipt) => setNested(qualityShard(receipt), "ownedFiles", ["src/a.ts", "src/a.ts"]),
      },
      {
        stderr: "shard 1 invalid shard counts: empty ownedFiles with mutants",
        mutate: (receipt) => setNested(qualityShard(receipt), "ownedFiles", []),
      },
      {
        stderr: "shard 1 quality.shard.notMeasured must be a string array",
        mutate: (receipt) => setNested(qualityShard(receipt), "notMeasured", ["src/a.ts", ""]),
      },
      {
        stderr: "shard 1 quality.shard.notMeasured must be a string array",
        mutate: (receipt) => setNested(qualityShard(receipt), "notMeasured", "src/a.ts"),
      },
      {
        stderr: "shard 1 quality.shard.notMeasured must be sorted and unique",
        mutate: (receipt) => setNested(qualityShard(receipt), "notMeasured", ["src/e.ts", "src/a.ts"]),
      },
      {
        stderr: "shard 1 quality.shard.notMeasured must be sorted and unique",
        mutate: (receipt) => setNested(qualityShard(receipt), "notMeasured", ["src/a.ts", "src/a.ts"]),
      },
      {
        stderr: "shard 1 shard mutationScore disagrees with shard counts",
        mutate: (receipt) => setNested(qualityShard(receipt), "mutationScore", "80"),
      },
      {
        stderr: "shard 1 shard mutationScore disagrees with shard counts",
        mutate: (receipt) => setNested(qualityShard(receipt), "mutationScore", 80.01),
      },
      {
        stderr: "shard 1 shard mutationScore disagrees with shard counts",
        mutate: (receipt) => {
          const counts = countsOf(receipt);
          for (const key of ["Killed", "Survived", "NoCoverage", "Timeout", "excluded", "totalMutants"]) {
            setNested(counts, key, 0);
          }
          setNested(counts, "excluded", 1);
          setNested(qualityShard(receipt), "mutationScore", 50);
        },
      },
      {
        stderr: "shard 1 G6 rawCounts disagree with quality.shard counts",
        mutate: (receipt) => {
          const rawCounts = { ...(g6ResultOf(receipt).rawCounts as Record<string, unknown>) };
          setNested(g6ResultOf(receipt), "rawCounts", rawCounts);
          delete rawCounts.Killed;
        },
      },
      {
        stderr: "shard 1 G6 rawCounts disagree with quality.shard counts",
        mutate: (receipt) => {
          const rawCounts = { ...(g6ResultOf(receipt).rawCounts as Record<string, unknown>) };
          setNested(g6ResultOf(receipt), "rawCounts", rawCounts);
          setNested(rawCounts, "Killed", (rawCounts.Killed as number) + 1);
        },
      },
      {
        stderr: "shard 1 G6 rawCounts disagree with quality.shard counts",
        mutate: (receipt) => {
          const rawCounts = { ...(g6ResultOf(receipt).rawCounts as Record<string, unknown>) };
          setNested(g6ResultOf(receipt), "rawCounts", rawCounts);
          setNested(rawCounts, "totalMutants", (rawCounts.totalMutants as number) + 1);
        },
      },
      {
        stderr: "shard 1 G6 score disagrees with shard mutationScore",
        mutate: (receipt) => setNested(g6ResultOf(receipt), "score", 81),
      },
      {
        stderr: "shard 1 G6 notMeasured disagrees with quality.shard.notMeasured",
        mutate: (receipt) => {
          const list = [...(qualityShard(receipt).notMeasured as string[])].reverse();
          setNested(g6ResultOf(receipt), "notMeasured", list);
        },
      },
      {
        stderr: "shard 1 G6 notMeasured disagrees with quality.shard.notMeasured",
        mutate: (receipt) => setNested(g6ResultOf(receipt), "notMeasured", []),
      },
      {
        stderr: "shard 1 G6 notMeasured disagrees with quality.shard.notMeasured",
        mutate: (receipt) => {
          const list = [...(qualityShard(receipt).notMeasured as string[]), "src/z.ts"];
          setNested(g6ResultOf(receipt), "notMeasured", list);
        },
      },
    ];
    for (const value of [null, "1000", 1.5, 0, -1, 3_600_000]) {
      cases.push({
        stderr: "shard 1 deadlineMs must be strictly below 3600000",
        mutate: (receipt) => setNested(qualityShard(receipt), "deadlineMs", value),
      });
    }
    for (const value of [null, "3600000", 3_599_999, 3_600_001]) {
      cases.push({
        stderr: "shard 1 jobCapMs must equal 3600000",
        mutate: (receipt) => setNested(qualityShard(receipt), "jobCapMs", value),
      });
    }
    for (const value of [false, "true", null, 1]) {
      cases.push({
        stderr: "shard 1 must skip the redundant dry run",
        mutate: (receipt) => setNested(qualityShard(receipt), "dryRunSkipped", value),
      });
    }
    for (const value of [null, "10", 1.5, -1, 9_007_199_254_740_992]) {
      cases.push({
        stderr: "shard 1 invalid ownedBytes",
        mutate: (receipt) => setNested(qualityShard(receipt), "ownedBytes", value),
      });
    }
    cases.push({
      stderr: "shard 1 ownedBytes disagrees with recomputed partition",
      mutate: (receipt) => setNested(qualityShard(receipt), "ownedBytes", 0),
    });

    for (const entry of cases) {
      writeMutatedShards(fixture, entry.mutate);
      expectExactRefusal(await runMerge(fixture), fixture, `G6: nightly corpus merge incomplete: ${entry.stderr}`);
    }
  });

  test("accepts omitted optional quality, G6 result, and execution identity fields and boundary values", async () => {
    const fixture = setupFixture({ k: 3 });
    writeMutatedShards(fixture, (receipt) => {
      const shard = qualityShard(receipt);
      delete shard.deadlineMs;
      delete shard.jobCapMs;
      delete shard.dryRunSkipped;
      delete shard.ownedBytes;
      const g6 = g6ResultOf(receipt);
      delete g6.rawCounts;
      delete g6.score;
      delete g6.notMeasured;
      delete executionIdentityOf(receipt).runnerEnvironment;
    });
    expectExactSuccess(await runMerge(fixture), fixture);

    writeMutatedShards(fixture, (receipt) => {
      setNested(qualityShard(receipt), "deadlineMs", 3_599_999);
      setNested(qualityShard(receipt), "jobCapMs", 3_600_000);
      setNested(qualityShard(receipt), "dryRunSkipped", true);
    });
    expectExactSuccess(await runMerge(fixture), fixture);
  });

  test("accepts score differences within 1e-9 and refuses differences beyond tolerance", async () => {
    const fixture = setupFixture({ k: 3 });
    const withinCounts: ShardCounts = {
      Killed: 0,
      Survived: 1,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      excluded: 0,
      totalMutants: 1,
    };
    writeMutatedShards(fixture, (receipt) => {
      const counts = countsOf(receipt);
      for (const [key, value] of Object.entries(withinCounts)) setNested(counts, key, value);
      setNested(qualityShard(receipt), "mutationScore", 1e-9);
      setNested(g6ResultOf(receipt), "rawCounts", { ...withinCounts });
      setNested(g6ResultOf(receipt), "score", 1e-9);
    });
    expectExactSuccess(await runMerge(fixture), fixture);

    writeMutatedShards(fixture, (receipt) => {
      const counts = countsOf(receipt);
      for (const [key, value] of Object.entries(withinCounts)) setNested(counts, key, value);
      setNested(qualityShard(receipt), "mutationScore", 1e-8);
      setNested(g6ResultOf(receipt), "rawCounts", { ...withinCounts });
      setNested(g6ResultOf(receipt), "score", 0);
    });
    expectExactRefusal(
      await runMerge(fixture),
      fixture,
      "G6: nightly corpus merge incomplete: shard 1 shard mutationScore disagrees with shard counts",
    );

    writeMutatedShards(fixture, (receipt) => {
      const counts = countsOf(receipt);
      for (const [key, value] of Object.entries(withinCounts)) setNested(counts, key, value);
      setNested(qualityShard(receipt), "mutationScore", 0);
      setNested(g6ResultOf(receipt), "rawCounts", { ...withinCounts });
      setNested(g6ResultOf(receipt), "score", 1e-8);
    });
    expectExactRefusal(
      await runMerge(fixture),
      fixture,
      "G6: nightly corpus merge incomplete: shard 1 G6 score disagrees with shard mutationScore",
    );
  });

  test("handles relative, file URL, non-file, and malformed source entrypoints", async () => {
    const fixture = setupFixture({ k: 3 });
    const accepted: Array<Record<string, unknown>> = [
      { mainModule: "src/main.ts" },
      { mainModule: "file:///repo/src/main%2Ets" },
    ];
    for (const patch of accepted) {
      writeMutatedShards(fixture, (receipt) => {
        for (const [key, value] of Object.entries(patch)) setNested(runtimeIdentityOf(receipt), key, value);
      });
      expectExactSuccess(await runMerge(fixture), fixture);
    }

    const refused: Array<{ mainModule: string; detail: string }> = [
      {
        mainModule: "https://repo/src/main.ts",
        detail: "source entrypoint https://repo/src/main.ts is not a source file",
      },
      { mainModule: "file://[", detail: "source entrypoint file://[ is not a source file" },
      {
        mainModule: "file:///repo/src/%E0%A4%A.ts",
        detail: "source entrypoint file:///repo/src/%E0%A4%A.ts is not a source file",
      },
      {
        mainModule: "file:///repo/src/main.py",
        detail: "source entrypoint file:///repo/src/main.py is not a source file",
      },
      {
        mainModule: "file:///repo/src/other.ts",
        detail: "source entrypoint file:///repo/src/other.ts does not match src/main.ts",
      },
      {
        mainModule: "/opt/superman/bin/deno",
        detail: "source entrypoint cannot equal execPath",
      },
      {
        mainModule: "file:///opt/superman/bin/deno",
        detail: "source entrypoint cannot equal execPath",
      },
    ];
    for (const entry of refused) {
      await expectRuntimeRefusal(fixture, entry.detail, (runtime) =>
        setNested(runtime, "mainModule", entry.mainModule),
      );
    }
  });

  test("refuses runtime identity host, version, channel, form, standalone, assertion, historical, and verifier fields", async () => {
    const fixture = setupFixture({ k: 3 });
    const cases: Array<{ detail: string; mutate: (runtime: Record<string, unknown>) => void }> = [
      { detail: "host node must be deno", mutate: (runtime) => setNested(runtime, "host", "node") },
      {
        detail: "host undefined must be deno",
        mutate: (runtime) => {
          delete runtime.host;
        },
      },
      {
        detail: "version and denoVersion are required",
        mutate: (runtime) => {
          delete runtime.version;
        },
      },
      {
        detail: "version and denoVersion are required",
        mutate: (runtime) => {
          delete runtime.denoVersion;
        },
      },
      {
        detail: "version and denoVersion are required",
        mutate: (runtime) => {
          setNested(runtime, "version", "   ");
          setNested(runtime, "denoVersion", "   ");
        },
      },
      {
        detail: "denoVersion 2.9.8 disagrees with version 2.9.9",
        mutate: (runtime) => setNested(runtime, "denoVersion", "2.9.8"),
      },
      {
        detail: "deno version 2.9.8 disagrees with pinned 2.9.9",
        mutate: (runtime) => {
          setNested(runtime, "version", "2.9.8");
          setNested(runtime, "denoVersion", "2.9.8");
        },
      },
      {
        detail: "channel beta must be stable",
        mutate: (runtime) => setNested(runtime, "channel", "beta"),
      },
      {
        detail: "form executable is invalid",
        mutate: (runtime) => setNested(runtime, "form", "executable"),
      },
      {
        detail: "form undefined is invalid",
        mutate: (runtime) => {
          delete runtime.form;
        },
      },
      {
        detail: "standalone is required",
        mutate: (runtime) => {
          delete runtime.standalone;
        },
      },
      {
        detail: "standalone is required",
        mutate: (runtime) => setNested(runtime, "standalone", "false"),
      },
      {
        detail: "source form requires standalone false",
        mutate: (runtime) => setNested(runtime, "standalone", true),
      },
      {
        detail: "compiled form requires standalone true",
        mutate: (runtime) => {
          setNested(runtime, "form", "compiled");
          setNested(runtime, "standalone", false);
        },
      },
      {
        detail: "candidate-only or label-only runtime assertion is refused",
        mutate: (runtime) => setNested(runtime, "source", "candidate-assertion"),
      },
      {
        detail: "candidate-only or label-only runtime assertion is refused",
        mutate: (runtime) => setNested(runtime, "candidateOnly", true),
      },
      {
        detail: "candidate-only or label-only runtime assertion is refused",
        mutate: (runtime) => setNested(runtime, "labelOnly", true),
      },
      {
        detail: "historical Node or bounded fixture evidence is refused",
        mutate: (runtime) => setNested(runtime, "historicalNodeEvidence", true),
      },
      {
        detail: "historical Node or bounded fixture evidence is refused",
        mutate: (runtime) => setNested(runtime, "boundedFixture", "SUP-005"),
      },
      {
        detail: "historical Node or bounded fixture evidence is refused",
        mutate: (runtime) => setNested(runtime, "evidenceKind", "historical-node"),
      },
      {
        detail: "historical Node or bounded fixture evidence is refused",
        mutate: (runtime) => setNested(runtime, "evidenceKind", "sup-005-bounded-fixture"),
      },
      {
        detail: "Node-compatible labels cannot establish deno runtime identity",
        mutate: (runtime) => setNested(runtime, "verifiedBy", "process.versions.node"),
      },
      {
        detail: "Node-compatible labels cannot establish deno runtime identity",
        mutate: (runtime) => setNested(runtime, "verifiedBy", "node-compat-label"),
      },
    ];
    for (const entry of cases) await expectRuntimeRefusal(fixture, entry.detail, entry.mutate);
  });

  test("refuses runtime grant claims, claims flags, prompt flags, digests, executable hashes, and missing source fields", async () => {
    const fixture = setupFixture({ k: 3 });
    const cases: Array<{ detail: string; mutate: (runtime: Record<string, unknown>) => void }> = [
      {
        detail: "grantClaims must be a string array",
        mutate: (runtime) => setNested(runtime, "grantClaims", "sandbox"),
      },
      {
        detail: "grantClaims must be a string array",
        mutate: (runtime) => setNested(runtime, "grantClaims", ["ok", 1]),
      },
      {
        detail: "grantClaims cannot assert sandbox, credential separation, or exact-head approval",
        mutate: (runtime) => setNested(runtime, "grantClaims", ["sandbox"]),
      },
      {
        detail: "grantClaims cannot assert sandbox, credential separation, or exact-head approval",
        mutate: (runtime) => setNested(runtime, "grantClaims", ["ok", "credential-separation"]),
      },
      {
        detail: "grantClaims cannot assert sandbox, credential separation, or exact-head approval",
        mutate: (runtime) => setNested(runtime, "grantClaims", ["exact-head-approval"]),
      },
      {
        detail: "grantClaims cannot assert sandbox, credential separation, or exact-head approval",
        mutate: (runtime) => setNested(runtime, "grantClaims", ["ok", "sandbox"]),
      },
      {
        detail: "runtime claims cannot assert sandbox, credential separation, or exact-head approval",
        mutate: (runtime) => setNested(runtime, "claimsSandbox", true),
      },
      {
        detail: "runtime claims cannot assert sandbox, credential separation, or exact-head approval",
        mutate: (runtime) => setNested(runtime, "claimsCredentialSeparation", true),
      },
      {
        detail: "runtime claims cannot assert sandbox, credential separation, or exact-head approval",
        mutate: (runtime) => setNested(runtime, "claimsExactHeadApproval", true),
      },
      {
        detail: "blanket allow-all or interactive permission prompts are refused",
        mutate: (runtime) => setNested(runtime, "allowAll", true),
      },
      {
        detail: "blanket allow-all or interactive permission prompts are refused",
        mutate: (runtime) => setNested(runtime, "promptEnabled", true),
      },
      {
        detail: "launchFlags must be a non-empty string array",
        mutate: (runtime) => {
          delete runtime.launchFlags;
        },
      },
      {
        detail: "launchFlags must be a non-empty string array",
        mutate: (runtime) => setNested(runtime, "launchFlags", "--no-prompt"),
      },
      {
        detail: "launchFlags must be a non-empty string array",
        mutate: (runtime) => setNested(runtime, "launchFlags", [1]),
      },
      {
        detail: "launchFlags must be a non-empty string array",
        mutate: (runtime) => setNested(runtime, "launchFlags", ["--no-prompt", ""]),
      },
      {
        detail: "launchFlags must be a non-empty string array",
        mutate: (runtime) => setNested(runtime, "launchFlags", ["--no-prompt", "   "]),
      },
      {
        detail: "launchFlags requires --no-prompt",
        mutate: (runtime) => setNested(runtime, "launchFlags", []),
      },
      {
        detail: "launchFlags requires --no-prompt",
        mutate: (runtime) => setNested(runtime, "launchFlags", ["--no-config"]),
      },
      {
        detail: "launchFlags grants allow-all",
        mutate: (runtime) => setNested(runtime, "launchFlags", ["--no-prompt", "--allow-all"]),
      },
      {
        detail: "launchFlags grants allow-all",
        mutate: (runtime) => setNested(runtime, "launchFlags", ["--no-prompt", "-A"]),
      },
      {
        detail: "digests are required",
        mutate: (runtime) => {
          delete runtime.digests;
        },
      },
      {
        detail: "digests are required",
        mutate: (runtime) => setNested(runtime, "digests", []),
      },
      {
        detail: "digests are required",
        mutate: (runtime) => setNested(runtime, "digests", "runtime-config"),
      },
      {
        detail: "digest runtime-config is missing or mismatched",
        mutate: (runtime) => setNested(runtime, "digests", {}),
      },
      {
        detail: "digest runtime-config is missing or mismatched",
        mutate: (runtime) => setNested(runtime, "digests", { "runtime-config": "9".repeat(64) }),
      },
      {
        detail: "executableSha256 is required",
        mutate: (runtime) => {
          delete runtime.executableSha256;
        },
      },
      {
        detail: "executableSha256 is required",
        mutate: (runtime) => setNested(runtime, "executableSha256", "not-a-sha"),
      },
      {
        detail: "executableSha256 is required",
        mutate: (runtime) => setNested(runtime, "executableSha256", "a".repeat(63)),
      },
      {
        detail: "executableSha256 is required",
        mutate: (runtime) => setNested(runtime, "executableSha256", "a".repeat(65)),
      },
      {
        detail: "executableSha256 is required",
        mutate: (runtime) => setNested(runtime, "executableSha256", "A".repeat(64)),
      },
      {
        detail: "executableSha256 does not match pinned linux-x64 deno binary",
        mutate: (runtime) => setNested(runtime, "executableSha256", "9".repeat(64)),
      },
      {
        detail: "source form requires v8 and bundled typescript versions",
        mutate: (runtime) => {
          delete runtime.v8;
        },
      },
      {
        detail: "source form requires v8 and bundled typescript versions",
        mutate: (runtime) => {
          delete runtime.typescript;
        },
      },
      {
        detail: "source form requires v8 and bundled typescript versions",
        mutate: (runtime) => setNested(runtime, "v8", "   "),
      },
      {
        detail: "source form requires mainModule and execPath",
        mutate: (runtime) => {
          delete runtime.mainModule;
        },
      },
      {
        detail: "source form requires mainModule and execPath",
        mutate: (runtime) => {
          delete runtime.execPath;
        },
      },
    ];
    for (const entry of cases) await expectRuntimeRefusal(fixture, entry.detail, entry.mutate);
  });

  test("refuses runtime nodeHost missing, wrong major, and shim indicators", async () => {
    const fixture = setupFixture({ k: 3 });
    const cases: Array<{ detail: string; mutate: (runtime: Record<string, unknown>) => void }> = [
      {
        detail: "nodeHost evidence is required",
        mutate: (runtime) => {
          delete runtime.nodeHost;
        },
      },
      {
        detail: "nodeHost evidence is required",
        mutate: (runtime) => setNested(runtime, "nodeHost", "v26.14.0"),
      },
      {
        detail: "nodeHost.version is required",
        mutate: (runtime) => setNested(runtime, "nodeHost", {}),
      },
      {
        detail: "nodeHost.version is required",
        mutate: (runtime) => setNested(runtime, "nodeHost", { version: "   ", nodeDenoGlobal: "undefined" }),
      },
      {
        detail: "nodeHost version v24.1.0 does not match pinned major 26",
        mutate: (runtime) => setNested(runtime, "nodeHost", { version: "v24.1.0", nodeDenoGlobal: "undefined" }),
      },
      {
        detail: "nodeHost appears to be a deno shim, not real Node",
        mutate: (runtime) => setNested(runtime, "nodeHost", { version: "v26.14.0" }),
      },
      {
        detail: "nodeHost appears to be a deno shim, not real Node",
        mutate: (runtime) => setNested(runtime, "nodeHost", { version: "v26.14.0", nodeDenoGlobal: "object" }),
      },
      {
        detail: "nodeHost appears to be a deno shim, not real Node",
        mutate: (runtime) =>
          setNested(runtime, "nodeHost", { version: "v26.14.0", nodeDenoGlobal: "undefined", shim: true }),
      },
      {
        detail: "nodeHost appears to be a deno shim, not real Node",
        mutate: (runtime) =>
          setNested(runtime, "nodeHost", {
            version: "v26.14.0",
            nodeDenoGlobal: "undefined",
            isDenoCompat: true,
          }),
      },
    ];
    for (const entry of cases) await expectRuntimeRefusal(fixture, entry.detail, entry.mutate);
  });

  test("accepts benign optional runtime fields and minimal launch flags", async () => {
    const fixture = setupFixture({ k: 3 });
    writeMutatedShards(fixture, (receipt) => {
      const runtime = runtimeIdentityOf(receipt);
      setNested(runtime, "source", "runner");
      setNested(runtime, "candidateOnly", false);
      setNested(runtime, "labelOnly", false);
      setNested(runtime, "historicalNodeEvidence", false);
      setNested(runtime, "boundedFixture", "other");
      setNested(runtime, "evidenceKind", "normal");
      setNested(runtime, "verifiedBy", "probe");
      setNested(runtime, "grantClaims", ["declared"]);
      setNested(runtime, "claimsSandbox", false);
      setNested(runtime, "claimsCredentialSeparation", false);
      setNested(runtime, "claimsExactHeadApproval", false);
      setNested(runtime, "allowAll", false);
      setNested(runtime, "promptEnabled", false);
      setNested(runtime, "launchFlags", ["--no-prompt"]);
      setNested(runtime, "digests", { "runtime-config": RUNTIME_CONFIG_SHA, extra: "x" });
      setNested(runtime, "nodeHost", {
        version: "26",
        nodeDenoGlobal: "undefined",
        shim: false,
        isDenoCompat: false,
      });
    });
    expectExactSuccess(await runMerge(fixture), fixture);
  });

  test("accepts compiled runtime evidence and refuses each missing or mismatched provenance field", async () => {
    const fixture = setupFixture({ k: 3 });
    writeDefaultShards(fixture, (_index, receipt) => {
      makeCompiledRuntime(fixture, runtimeIdentityOf(receipt));
      return receipt;
    });
    expectExactSuccess(await runMerge(fixture), fixture);

    const cases: Array<{ detail: string; mutate: (runtime: Record<string, unknown>) => void }> = [
      {
        detail: "compiled form is missing compiledProvenance",
        mutate: (runtime) => {
          delete runtime.compiledProvenance;
        },
      },
      {
        detail: "compiled form is missing compiledProvenance",
        mutate: (runtime) => setNested(runtime, "compiledProvenance", "provenance"),
      },
      {
        detail: "compiled compilerVersion disagrees with deno version",
        mutate: (runtime) =>
          setNested(runtime.compiledProvenance as Record<string, unknown>, "compilerVersion", "2.9.8"),
      },
      {
        detail: "compiled provenance digests disagree with tool-assets",
        mutate: (runtime) =>
          setNested(runtime.compiledProvenance as Record<string, unknown>, "denortSha256", "9".repeat(64)),
      },
      {
        detail: "compiled provenance digests disagree with tool-assets",
        mutate: (runtime) =>
          setNested(runtime.compiledProvenance as Record<string, unknown>, "artifactSha256", "9".repeat(64)),
      },
      {
        detail: "compiled provenance digests disagree with tool-assets",
        mutate: (runtime) =>
          setNested(runtime.compiledProvenance as Record<string, unknown>, "buildRecipeSha256", "9".repeat(64)),
      },
      {
        detail: "compiled measuredSourceSha disagrees with evaluatedSha",
        mutate: (runtime) =>
          setNested(runtime.compiledProvenance as Record<string, unknown>, "measuredSourceSha", "a".repeat(40)),
      },
      {
        detail: "compiled nativeConformance did not pass",
        mutate: (runtime) =>
          setNested(runtime.compiledProvenance as Record<string, unknown>, "nativeConformance", "fail"),
      },
      {
        detail: "compiled nativeConformance did not pass",
        mutate: (runtime) => {
          delete (runtime.compiledProvenance as Record<string, unknown>).nativeConformance;
        },
      },
      {
        detail: "executableSha256 does not match pinned linux-x64 compiled binary",
        mutate: (runtime) => setNested(runtime, "executableSha256", "9".repeat(64)),
      },
    ];
    for (const entry of cases) {
      writeMutatedShards(fixture, (receipt) => {
        makeCompiledRuntime(fixture, runtimeIdentityOf(receipt));
        entry.mutate(runtimeIdentityOf(receipt));
      });
      expectExactRefusal(
        await runMerge(fixture),
        fixture,
        `G6: nightly corpus merge incomplete: shard 1 runtimeIdentity ${entry.detail}`,
      );
    }
  });

  test("refuses compiled runtime evidence when tool-assets does not admit the compiled pin", async () => {
    const fixture = setupFixture({ k: 3 });
    const assets = mutableToolAssets();
    setNested(assets.superman as Record<string, unknown>, "status", "candidate");
    commitPolicy(fixture, { ".superman/ci/tool-assets.json": JSON.stringify(assets, null, 2) });
    writeMutatedShards(fixture, (receipt) => makeCompiledRuntime(fixture, runtimeIdentityOf(receipt)));
    expectExactRefusal(
      await runMerge(fixture),
      fixture,
      "G6: nightly corpus merge incomplete: shard 1 runtimeIdentity compiled form is not admitted by tool-assets for linux-x64",
    );
  });

  test("refuses runtime evidence when tool-assets has no accepted pinned platform entry", async () => {
    const fixture = setupFixture({ k: 3 });
    const assets = mutableToolAssets();
    setNested((assets.deno as Record<string, unknown>)["linux-x64"] as Record<string, unknown>, "status", "candidate");
    commitPolicy(fixture, { ".superman/ci/tool-assets.json": JSON.stringify(assets, null, 2) });
    writeDefaultShards(fixture);
    expectExactRefusal(
      await runMerge(fixture),
      fixture,
      "G6: nightly corpus merge incomplete: shard 1 runtimeIdentity has no accepted pinned deno binary digest for linux-x64",
    );
  });

  test("refuses executionIdentity stage, attempt, identity keys, runnerEnvironment, access, profileId, and profileHash", async () => {
    const fixture = setupFixture({ k: 3 });
    for (const stage of [undefined, "ci", "gate.nightly "]) {
      await expectProfileRefusal(fixture, "executionIdentity.stage must be gate.nightly", (receipt) => {
        if (stage === undefined) delete executionIdentityOf(receipt).stage;
        else setNested(executionIdentityOf(receipt), "stage", stage);
      });
    }
    for (const attempt of [undefined, 0, -1, 1.5, "1"]) {
      await expectProfileRefusal(fixture, "missing or invalid executionIdentity.attempt", (receipt) => {
        if (attempt === undefined) delete executionIdentityOf(receipt).attempt;
        else setNested(executionIdentityOf(receipt), "attempt", attempt);
      });
    }
    for (const key of ["leg", "platform", "os", "arch", "artifactName", "workflow", "job", "runnerName"]) {
      await expectProfileRefusal(fixture, `missing executionIdentity.${key}`, (receipt) => {
        delete executionIdentityOf(receipt)[key];
      });
    }
    await expectProfileRefusal(fixture, "missing executionIdentity.workflow", (receipt) =>
      setNested(executionIdentityOf(receipt), "workflow", "   "),
    );
    await expectProfileRefusal(fixture, "executionIdentity.runnerEnvironment must be self-hosted", (receipt) =>
      setNested(executionIdentityOf(receipt), "runnerEnvironment", "github-hosted"),
    );
    const accessMutations: Array<(receipt: Record<string, unknown>) => void> = [
      (receipt) => {
        delete executionIdentityOf(receipt).access;
      },
      (receipt) => setNested(executionIdentityOf(receipt), "access", "read-only"),
      (receipt) =>
        setNested(executionIdentityOf(receipt).access as Record<string, unknown>, "tokenPermission", "write"),
      (receipt) => {
        delete (executionIdentityOf(receipt).access as Record<string, unknown>).tokenPermission;
      },
      (receipt) =>
        setNested(executionIdentityOf(receipt).access as Record<string, unknown>, "persistedCredentials", true),
      (receipt) => {
        delete (executionIdentityOf(receipt).access as Record<string, unknown>).persistedCredentials;
      },
      (receipt) => setNested(executionIdentityOf(receipt).access as Record<string, unknown>, "privilegedSecrets", true),
      (receipt) => {
        delete (executionIdentityOf(receipt).access as Record<string, unknown>).privilegedSecrets;
      },
    ];
    for (const mutate of accessMutations) {
      await expectProfileRefusal(fixture, "executionIdentity.access violates the read-only boundary", mutate);
    }
    for (const profileId of [undefined, "", "   "]) {
      await expectProfileRefusal(fixture, "missing executionIdentity.profileId", (receipt) => {
        if (profileId === undefined) delete executionIdentityOf(receipt).profileId;
        else setNested(executionIdentityOf(receipt), "profileId", profileId);
      });
    }
    for (const profileHash of [
      undefined,
      "",
      "   ",
      "abc",
      "a".repeat(63),
      "a".repeat(65),
      "A".repeat(64),
      "g".repeat(64),
    ]) {
      await expectProfileRefusal(fixture, "missing or invalid executionIdentity.profileHash", (receipt) => {
        if (profileHash === undefined) delete executionIdentityOf(receipt).profileHash;
        else setNested(executionIdentityOf(receipt), "profileHash", profileHash);
      });
    }
  });

  test("refuses unavailable profiles, job mismatches, platform/os/arch/leg mismatches, routing mismatches, and runner mismatches", async () => {
    const fixture = setupFixture({ k: 3 });
    await expectProfileRefusal(fixture, "unknown execution profile unknown-profile", (receipt) =>
      setNested(executionIdentityOf(receipt), "profileId", "unknown-profile"),
    );
    await expectProfileRefusal(
      fixture,
      "executionIdentity.profileHash disagrees with approved profile linux-x64-shard",
      (receipt) => setNested(executionIdentityOf(receipt), "profileHash", "e".repeat(64)),
    );
    await expectProfileRefusal(fixture, "execution profile linux-x64-shard does not serve job other-job", (receipt) =>
      setNested(executionIdentityOf(receipt), "job", "other-job"),
    );
    for (const [key, value] of [
      ["platform", "macos-arm64"],
      ["os", "macos"],
      ["arch", "arm64"],
    ] as const) {
      await expectProfileRefusal(
        fixture,
        "executionIdentity platform/os/arch disagrees with profile linux-x64-shard",
        (receipt) => setNested(executionIdentityOf(receipt), key, value),
      );
    }
    await expectProfileRefusal(
      fixture,
      "executionIdentity.leg darwin-arm64 disagrees with shard leg linux-x64",
      (receipt) => setNested(executionIdentityOf(receipt), "leg", "darwin-arm64"),
    );

    const routingMutations: Array<(receipt: Record<string, unknown>) => void> = [
      (receipt) => setNested(executionIdentityOf(receipt), "trustProfile", "other-profile"),
      (receipt) => setNested(executionIdentityOf(receipt), "environmentKind", "existing-image"),
      (receipt) => setNested(executionIdentityOf(receipt), "runnerGroup", "other-group"),
      (receipt) => setNested(executionIdentityOf(receipt), "runnerGroupId", 2),
      (receipt) => setNested(executionIdentityOf(receipt), "runnerGroupId", "1"),
      (receipt) => {
        const runsOn = executionIdentityOf(receipt).runsOn as string[];
        setNested(executionIdentityOf(receipt), "runsOn", [...runsOn, "extra"]);
      },
      (receipt) => {
        const runsOn = executionIdentityOf(receipt).runsOn as string[];
        setNested(executionIdentityOf(receipt), "runsOn", [...runsOn].reverse());
      },
      (receipt) => setNested(executionIdentityOf(receipt), "runsOn", "self-hosted"),
    ];
    for (const mutate of routingMutations) {
      await expectProfileRefusal(
        fixture,
        "executionIdentity routing fields disagree with profile linux-x64-shard",
        mutate,
      );
    }

    const runnerMutations: Array<(receipt: Record<string, unknown>) => void> = [
      (receipt) => setNested(executionIdentityOf(receipt), "runnerName", "other-runner"),
      (receipt) => setNested(executionIdentityOf(receipt), "runnerId", 203),
      (receipt) => setNested(executionIdentityOf(receipt), "runnerId", "202"),
      (receipt) => {
        delete executionIdentityOf(receipt).runnerId;
      },
    ];
    for (const mutate of runnerMutations) {
      await expectProfileRefusal(
        fixture,
        "executionIdentity runner is not approved by profile linux-x64-shard",
        mutate,
      );
    }

    const unavailableFixture = setupFixture({ k: 3 });
    rewriteProfile(unavailableFixture, "linux-x64", { available: false });
    writeDefaultShards(unavailableFixture);
    expectExactRefusal(
      await runMerge(unavailableFixture),
      unavailableFixture,
      "G6: nightly corpus merge incomplete: shard 1 execution profile linux-x64-shard is unavailable",
    );

    const legFixture = setupFixture({ k: 3 });
    rewriteProfile(legFixture, "linux-x64", { platform: "macos-arm64", os: "macos", arch: "arm64" });
    writeDefaultShards(legFixture);
    expectExactRefusal(
      await runMerge(legFixture),
      legFixture,
      "G6: nightly corpus merge incomplete: shard 1 executionIdentity.leg disagrees with profile linux-x64-shard platform",
    );
  });

  test("enforces existing-native nativeInventory and imageDigest rules", async () => {
    const fixture = setupFixture({ k: 3 });
    const cases: Array<{ detail: string; mutate: (receipt: Record<string, unknown>) => void }> = [
      {
        detail: "nativeInventory disagrees with profile linux-x64-shard",
        mutate: (receipt) => {
          delete executionIdentityOf(receipt).nativeInventory;
        },
      },
      {
        detail: "nativeInventory disagrees with profile linux-x64-shard",
        mutate: (receipt) => setNested(executionIdentityOf(receipt), "nativeInventory", "fixture-linux-x64"),
      },
      {
        detail: "nativeInventory disagrees with profile linux-x64-shard",
        mutate: (receipt) => {
          const execId = executionIdentityOf(receipt);
          const inventory = { ...(execId.nativeInventory as Record<string, unknown>) };
          setNested(execId, "nativeInventory", inventory);
          setNested(inventory, "recordedAt", "2020-01-01T00:00:00Z");
        },
      },
      {
        detail: "nativeInventory disagrees with profile linux-x64-shard",
        mutate: (receipt) => {
          const execId = executionIdentityOf(receipt);
          const inventory = { ...(execId.nativeInventory as Record<string, unknown>) };
          setNested(execId, "nativeInventory", inventory);
          setNested(inventory, "host", "other-host");
        },
      },
      {
        detail: "nativeInventory disagrees with profile linux-x64-shard",
        mutate: (receipt) => {
          const execId = executionIdentityOf(receipt);
          const inventory = { ...(execId.nativeInventory as Record<string, unknown>) };
          setNested(execId, "nativeInventory", inventory);
          setNested(inventory, "runnerVersion", "0.0.0");
        },
      },
      {
        detail: "nativeInventory disagrees with profile linux-x64-shard",
        mutate: (receipt) => {
          const execId = executionIdentityOf(receipt);
          const inventory = { ...(execId.nativeInventory as Record<string, unknown>) };
          setNested(execId, "nativeInventory", inventory);
          delete inventory.host;
        },
      },
      {
        detail: "existing-native profile cannot claim imageDigest",
        mutate: (receipt) => setNested(executionIdentityOf(receipt), "imageDigest", `sha256:${"9".repeat(64)}`),
      },
      {
        detail: "existing-native profile cannot claim imageDigest",
        mutate: (receipt) => setNested(executionIdentityOf(receipt), "imageDigest", null),
      },
    ];
    for (const entry of cases) {
      await expectProfileRefusal(fixture, entry.detail, entry.mutate);
    }
  });

  test("accepts existing-image profile identity and refuses mismatched image digest or provenance", async () => {
    const fixture = setupFixture({ k: 3 });
    const imageDigest = `sha256:${"9".repeat(64)}`;
    const imageProvenance = "fixture-image#2";
    rewriteProfile(fixture, "linux-x64", {
      environmentKind: "existing-image",
      imageDigest,
      imageProvenance,
      nativeInventory: undefined,
    });
    const writeImageShards = (mutate?: (execId: Record<string, unknown>) => void): void => {
      writeDefaultShards(fixture, (index, receipt) => {
        if (index === 1) {
          const execId = executionIdentityOf(receipt);
          setNested(execId, "imageDigest", imageDigest);
          setNested(execId, "imageProvenance", imageProvenance);
          mutate?.(execId);
        }
        return receipt;
      });
    };
    writeImageShards();
    expectExactSuccess(await runMerge(fixture), fixture);
    const cases: Array<(execId: Record<string, unknown>) => void> = [
      (execId) => setNested(execId, "imageDigest", `sha256:${"8".repeat(64)}`),
      (execId) => setNested(execId, "imageProvenance", "other#3"),
      (execId) => {
        delete execId.imageDigest;
      },
      (execId) => {
        delete execId.imageProvenance;
      },
      (execId) => setNested(execId, "imageDigest", null),
    ];
    for (const mutate of cases) {
      writeImageShards(mutate);
      expectExactRefusal(
        await runMerge(fixture),
        fixture,
        "G6: nightly corpus merge incomplete: shard 1 image identity disagrees with profile linux-x64-shard",
      );
    }
  });

  test("accepts absent critical cases when policy declares none and refuses undeclared cases", async () => {
    const fixture = setupFixture({ k: 3 });
    editBootstrap(fixture, (doc) => {
      const quality = doc.quality as Record<string, unknown>;
      const mutation = quality.mutation as Record<string, unknown>;
      setNested(mutation, "critical", []);
    });
    writeDefaultShards(fixture, (_index, receipt) => {
      delete qualityShard(receipt).criticalCases;
      return receipt;
    });
    expectExactSuccess(await runMerge(fixture), fixture);

    writeDefaultShards(fixture, (index, receipt) => {
      if (index === 1) {
        setNested(qualityShard(receipt), "criticalCases", [
          { id: "extra", case: "test/extra.test.ts", runner: "vitest", status: "pass" },
        ]);
      } else {
        delete qualityShard(receipt).criticalCases;
      }
      return receipt;
    });
    expectExactRefusal(
      await runMerge(fixture),
      fixture,
      "G6: nightly corpus critical failure: shard 1 has undeclared critical acceptance case extra",
      "critical-survivor",
    );
  });

  test("refuses missing, malformed, duplicate, unresolved, mismatched, and undeclared critical cases", async () => {
    const fixture = setupFixture({ k: 3 });
    const first = CRITICAL_CASES[0] as { id: string; case: string; runner: string };
    const missingCases: Array<{ detail: string; mutate: (receipt: Record<string, unknown>) => void }> = [
      {
        detail: "missing critical acceptance case results",
        mutate: (receipt) => {
          delete qualityShard(receipt).criticalCases;
        },
      },
      {
        detail: "missing critical acceptance case results",
        mutate: (receipt) => setNested(qualityShard(receipt), "criticalCases", {}),
      },
      {
        detail: "missing critical acceptance case results",
        mutate: (receipt) => setNested(qualityShard(receipt), "criticalCases", null),
      },
      {
        detail: "has an invalid critical acceptance case record",
        mutate: (receipt) => setNested(qualityShard(receipt), "criticalCases", [null]),
      },
      {
        detail: "has an invalid critical acceptance case record",
        mutate: (receipt) => setNested(qualityShard(receipt), "criticalCases", ["bad"]),
      },
      {
        detail: "has an invalid critical acceptance case record",
        mutate: (receipt) => setNested(qualityShard(receipt), "criticalCases", [{}]),
      },
      {
        detail: "has an invalid critical acceptance case record",
        mutate: (receipt) =>
          setNested(qualityShard(receipt), "criticalCases", [
            { case: "test/c1.test.ts", runner: "vitest", status: "pass" },
          ]),
      },
      {
        detail: "has an invalid critical acceptance case record",
        mutate: (receipt) =>
          setNested(qualityShard(receipt), "criticalCases", [
            { id: "   ", case: "test/c1.test.ts", runner: "vitest", status: "pass" },
          ]),
      },
      {
        detail: "has an invalid critical acceptance case record",
        mutate: (receipt) =>
          setNested(qualityShard(receipt), "criticalCases", [{ id: "case-id", runner: "vitest", status: "pass" }]),
      },
      {
        detail: "has an invalid critical acceptance case record",
        mutate: (receipt) =>
          setNested(qualityShard(receipt), "criticalCases", [
            { id: "case-id", case: "test/c1.test.ts", status: "pass" },
          ]),
      },
      {
        detail: "has an invalid critical acceptance case record",
        mutate: (receipt) =>
          setNested(qualityShard(receipt), "criticalCases", [
            { id: "case-id", case: "test/c1.test.ts", runner: "vitest" },
          ]),
      },
      {
        detail: "has an invalid critical acceptance case record",
        mutate: (receipt) =>
          setNested(qualityShard(receipt), "criticalCases", [
            { id: 1, case: "test/c1.test.ts", runner: "vitest", status: "pass" },
          ]),
      },
    ];
    for (const entry of missingCases) await expectCriticalRefusal(fixture, entry.detail, entry.mutate);

    const caseMutations: Array<{ detail: string; mutate: (receipt: Record<string, unknown>) => void }> = [
      {
        detail: `has duplicate critical acceptance case ${first.id}`,
        mutate: (receipt) => {
          const list = (qualityShard(receipt).criticalCases as Array<Record<string, unknown>>).map((entry) => ({
            ...entry,
          }));
          list.push({ ...(list[0] as Record<string, unknown>) });
          setNested(qualityShard(receipt), "criticalCases", list);
        },
      },
      {
        detail: `missing critical acceptance case ${first.id}`,
        mutate: (receipt) => {
          const list = qualityShard(receipt).criticalCases as Array<Record<string, unknown>>;
          setNested(qualityShard(receipt), "criticalCases", list.slice(1));
        },
      },
      {
        detail: `missing critical acceptance case ${first.id}`,
        mutate: (receipt) => setNested(qualityShard(receipt), "criticalCases", []),
      },
      {
        detail: `critical acceptance case ${first.id} is unresolved (fail)`,
        mutate: (receipt) =>
          setNested(qualityShard(receipt), "criticalCases", [
            { ...(qualityShard(receipt).criticalCases as Array<Record<string, unknown>>)[0], status: "fail" },
            ...(qualityShard(receipt).criticalCases as Array<Record<string, unknown>>).slice(1),
          ]),
      },
      {
        detail: `critical acceptance case ${first.id} is mismatched`,
        mutate: (receipt) =>
          setNested(qualityShard(receipt), "criticalCases", [
            {
              ...(qualityShard(receipt).criticalCases as Array<Record<string, unknown>>)[0],
              case: "test/other.test.ts",
            },
            ...(qualityShard(receipt).criticalCases as Array<Record<string, unknown>>).slice(1),
          ]),
      },
      {
        detail: `critical acceptance case ${first.id} is mismatched`,
        mutate: (receipt) =>
          setNested(qualityShard(receipt), "criticalCases", [
            { ...(qualityShard(receipt).criticalCases as Array<Record<string, unknown>>)[0], runner: "node-test" },
            ...(qualityShard(receipt).criticalCases as Array<Record<string, unknown>>).slice(1),
          ]),
      },
      {
        detail: "has undeclared critical acceptance case extra-case",
        mutate: (receipt) => {
          const list = (qualityShard(receipt).criticalCases as Array<Record<string, unknown>>).map((entry) => ({
            ...entry,
          }));
          list.push({ id: "extra-case", case: "test/extra.test.ts", runner: "vitest", status: "pass" });
          setNested(qualityShard(receipt), "criticalCases", list);
        },
      },
    ];
    for (const entry of caseMutations) await expectCriticalRefusal(fixture, entry.detail, entry.mutate);
  });

  test("refuses aggregate count overflow and non-positive totalMutants", async () => {
    const zeroFixture = setupFixture({ k: 3 });
    const zeroCounts: ShardCounts = {
      Killed: 0,
      Survived: 0,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      excluded: 1,
      totalMutants: 0,
    };
    writeShardDirectory(
      zeroFixture,
      Array.from({ length: zeroFixture.k }, (_, index) =>
        buildShardReceipt(zeroFixture, index, { counts: zeroCounts }),
      ),
    );
    expectExactRefusal(
      await runMerge(zeroFixture),
      zeroFixture,
      "G6: nightly corpus merge incomplete: aggregate totalMutants must be positive",
    );

    const overflowFixture = setupFixture({ k: 3 });
    const overflowCounts: ShardCounts = {
      Killed: 4_600_000_000_000_000,
      Survived: 0,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      excluded: 0,
      totalMutants: 4_600_000_000_000_000,
    };
    writeShardDirectory(
      overflowFixture,
      Array.from({ length: overflowFixture.k }, (_, index) =>
        buildShardReceipt(overflowFixture, index, { counts: overflowCounts }),
      ),
    );
    expectExactRefusal(
      await runMerge(overflowFixture),
      overflowFixture,
      "G6: nightly corpus merge incomplete: aggregate shard counts overflow safe integer range",
    );

    const totalOverflowFixture = setupFixture({ k: 2 });
    const totalOverflowCounts: ShardCounts = {
      Killed: 1_500_000_000_000_000,
      Survived: 1_500_000_000_000_000,
      NoCoverage: 1_500_000_000_000_000,
      Timeout: 1_500_000_000_000_000,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      excluded: 0,
      totalMutants: 6_000_000_000_000_000,
    };
    writeShardDirectory(
      totalOverflowFixture,
      Array.from({ length: totalOverflowFixture.k }, (_, index) =>
        buildShardReceipt(totalOverflowFixture, index, { counts: totalOverflowCounts }),
      ),
    );
    expectExactRefusal(
      await runMerge(totalOverflowFixture),
      totalOverflowFixture,
      "G6: nightly corpus merge incomplete: aggregate shard counts overflow safe integer range",
    );
  });
});

describe("ticket 99 success receipt leg prerequisite", () => {
  test("prefers an explicit canonical SUPERMAN_LEG over the runtime platform fallback", async () => {
    const fixture = setupFixture({ k: 3, ratchetFloor: 40 });
    writeDefaultShards(fixture);
    const runtimeLeg = `${process.platform}-${process.arch}`;
    const envLeg = runtimeLeg === "linux-arm64" ? "linux-x64" : "linux-arm64";
    const result = await runNightlyMerge({
      cwd: fixture.cwd,
      shards: ".superman-ci/shards",
      expectedShards: 3,
      receipt: ".superman-ci/merged.json",
      host: nodeHost(),
      env: { ...fixture.targetEnv, SUPERMAN_LEG: envLeg },
    });
    expect(result.code, result.stderr).toBe(0);
    expect(executionIdentityOf(readMergedReceipt(fixture)).leg).toBe(envLeg);
  });
});

const SLOW_TOOL_PINS: Record<string, string> = {
  node: "26",
  pnpm: "12.29.0",
  archgate: "0.63.0",
  tsrs: "7.1.0-rc.4",
  typescript: "5.9.3",
  biome: "2.6.11",
  vitest: "5.1.2",
  coverageV8: "5.1.2",
  c8: "12.0.0",
  knip: "6.56.0",
  jscpd: "5.4.3",
  stryker: "10.1.1",
  trivy: "0.77.0",
};

const SLOW_SHARD_TOOLS: Record<string, string> = {
  superman: "0.0.0",
  deno: "2.9.9",
  node: "v26.14.0",
  pnpm: SLOW_TOOL_PINS.pnpm as string,
  archgate: SLOW_TOOL_PINS.archgate as string,
  tsrs: SLOW_TOOL_PINS.tsrs as string,
  typescript: SLOW_TOOL_PINS.typescript as string,
  biome: SLOW_TOOL_PINS.biome as string,
  vitest: SLOW_TOOL_PINS.vitest as string,
  coverageV8: SLOW_TOOL_PINS.coverageV8 as string,
  c8: SLOW_TOOL_PINS.c8 as string,
  knip: SLOW_TOOL_PINS.knip as string,
  jscpd: SLOW_TOOL_PINS.jscpd as string,
  stryker: SLOW_TOOL_PINS.stryker as string,
};

const SLOW_PROPOSED_SOURCES: Record<string, string> = {
  "src/a.ts": "export const a = 1;\n",
  "src/b.ts": "export const b = 2;\n",
  "src/c.ts": "export const c = 3;\n",
  "src/d.ts": "export const d = 4;\n",
};

const SLOW_TIGHTENING_BEFORE: Record<string, string> = {
  "src/a.ts": "export const a = 1;\n",
  "src/b.ts": "export const b = 2;\nexport const keep = 0;\n",
  "src/c.ts": "export const c = 3;\n",
  "src/d.ts": "export const d = 4;\n",
};

const SLOW_TIGHTENING_AFTER: Record<string, string> = {
  "src/a.ts": "export const a = 1;\nexport const aaa = 2;\n",
  "src/b.ts": "export const keep = 0;\n",
  "src/c.ts": "export const c = 3;\n",
  "src/d.ts": "export const d = 4;\n",
  "src/new.ts": "export const n = 5;\n",
};

function slowRuntimeLeg(): "darwin-arm64" | "linux-x64" | "linux-arm64" {
  const leg = `${process.platform}-${process.arch}`;
  if (leg === "darwin-arm64" || leg === "linux-x64" || leg === "linux-arm64") return leg;
  throw new Error(`unsupported test runtime platform ${leg}`);
}

function makeSlowProfile(leg: "darwin-arm64" | "linux-x64" | "linux-arm64", k: number): ProfileFixture {
  const platform = leg === "darwin-arm64" ? "macos-arm64" : leg;
  const os = leg === "darwin-arm64" ? "macos" : "linux";
  const arch = leg === "linux-x64" ? "x64" : "arm64";
  const runsOn =
    leg === "darwin-arm64"
      ? ["self-hosted", "macOS", "ARM64"]
      : leg === "linux-x64"
        ? ["self-hosted", "Linux", "X64"]
        : ["self-hosted", "Linux", "ARM64"];
  const runnerId = leg === "darwin-arm64" ? 501 : leg === "linux-x64" ? 502 : 503;
  const runnerName = `runner-${leg}`;
  const jobs = ["g6-slow", ...Array.from({ length: k }, (_, index) => `g6-slow-shard (${String(index)})`)];
  const base: Omit<ExecutionProfile, "profileHash"> = {
    id: `slow-${leg}`,
    platform,
    runnerGroup: "default",
    runsOn,
    trustProfile: "slow-shard",
    available: true,
    environmentKind: "existing-native",
    jobs,
    os,
    arch,
    runnerGroupId: 1,
    approvedRunners: [{ id: runnerId, name: runnerName }],
    nativeInventory: {
      recordedAt: "2026-12-20T00:00:00Z",
      host: `fixture-${leg}`,
      runnerVersion: "2.334.0",
    },
    access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
  };
  return { profile: { ...base, profileHash: canonicalProfileHash(base) }, runnerId, runnerName };
}

function slowShardRuntimeIdentity(leg: "darwin-arm64" | "linux-x64" | "linux-arm64"): Record<string, unknown> {
  return {
    host: "deno",
    version: "2.9.9",
    denoVersion: "2.9.9",
    channel: "stable",
    form: "source",
    standalone: false,
    v8: "14.2.231.9",
    typescript: "5.9.2",
    mainModule: "file:///repo/src/main.ts",
    execPath: "/opt/superman/bin/deno",
    executableSha256: RUNTIME_BIN_SHA[leg],
    nodeHost: { version: "v26.14.0", nodeDenoGlobal: "undefined" },
    digests: { "runtime-config": RUNTIME_CONFIG_SHA },
    launchFlags: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"],
  };
}

function slowShardCounts(): ShardCounts {
  return {
    Killed: 8,
    Survived: 1,
    NoCoverage: 1,
    Timeout: 0,
    CompileError: 0,
    RuntimeError: 0,
    Ignored: 0,
    Pending: 0,
    excluded: 0,
    totalMutants: 10,
  };
}

function slowQualityHash(files: Record<string, string>, bootstrap: Record<string, unknown>): string {
  const allTracked = new Set(Object.keys(files));
  const fixedInputs = [
    ".superman/ci/bootstrap.json",
    "pnpm-lock.yaml",
    ".npmrc",
    ".jscpd.json",
    "stryker.config.json",
    "vitest.config.ts",
    "tsconfig.json",
  ];
  const policies = new Set<string>();
  for (const path of fixedInputs) if (allTracked.has(path)) policies.add(path);
  for (const path of allTracked) {
    const base = path.split("/").at(-1);
    if (base === ".gitignore" || base === ".ignore") policies.add(path);
  }
  const rawInputs = Array.isArray(bootstrap.policyInputs)
    ? bootstrap.policyInputs.filter((entry): entry is string => typeof entry === "string")
    : [];
  for (const path of rawInputs) {
    if (path !== "superman.ratchet.json") policies.add(path);
  }
  const identities = [...policies].sort().map((path) => {
    const text = files[path];
    if (text === undefined) throw new Error(`missing test policy input ${path}`);
    const bytes = Buffer.from(text, "utf8");
    const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    return [path, `100644 blob ${oid}\t${path}\0`];
  });
  const quality = (bootstrap.quality ?? {}) as Record<string, unknown>;
  const mutation = (quality.mutation ?? {}) as Record<string, unknown>;
  const duplication = (quality.duplication ?? {}) as Record<string, unknown>;
  const rawTools = (bootstrap.tools ?? {}) as Record<string, unknown>;
  const tools = Object.fromEntries(
    Object.entries(rawTools).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  const rawCritical = Array.isArray(mutation.critical) ? mutation.critical : [];
  const critical = rawCritical.map((entry) => {
    const item = entry as Record<string, unknown>;
    return { id: item.id, module: item.module, case: item.case, runner: item.runner };
  });
  const scope = mutation.scope as string[];
  return createHash("sha256")
    .update(
      JSON.stringify({
        schema: "superman.bootstrap-quality/3",
        tools,
        policies: identities,
        scopes: {
          duplication: [typeof duplication.corpus === "string" ? duplication.corpus : "src/**/*.ts"],
          mutation: scope,
          pullRequest: (mutation.pullRequestScope as string[] | undefined) ?? scope,
          pullRequestSelection: (mutation.pullRequestSelection as string | undefined) ?? "changed-files",
        },
        execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
        critical,
        checker: "superman-cli",
        snapshotRunner: "superman-cli",
      }),
    )
    .digest("hex");
}

type SlowScenario = "proposed" | "init" | "tightening";

type SlowFixture = {
  cwd: string;
  shardsDir: string;
  k: number;
  sha: string;
  headSha: string;
  baseSha: string;
  branch: string;
  prKind: "spec" | "ticket" | "chore";
  scenario: SlowScenario;
  mode: "proposed" | "tightening";
  hash: string;
  scopeFiles: string[];
  sizes: Map<string, number>;
  partition: MutationShardPartition;
  profiles: Record<string, ProfileFixture>;
  env: Record<string, string | undefined>;
  expectedChanged: string[];
  expectedAdded: string[];
  receipts: Record<string, unknown>[];
};

type SlowFixtureOptions = {
  k?: number;
  scenario?: SlowScenario;
  branch?: string;
  baseRatchetScore?: number;
  candidateRatchetScore?: number;
  includeDecision?: boolean;
  sameRatchet?: boolean;
  sourcesBefore?: Record<string, string>;
  sourcesAfter?: Record<string, string>;
  expectedChanged?: string[];
  expectedAdded?: string[];
  ci?: boolean;
  critical?: Array<{ id: string; module: string; case: string; runner: string }>;
  sharedOverrides?: Record<string, string | null>;
  scopePatterns?: string[];
  pullRequestScopePatterns?: string[];
};

function setupSlowFixture(options?: SlowFixtureOptions): SlowFixture {
  const k = options?.k ?? 2;
  const scenario = options?.scenario ?? "proposed";
  const branch = options?.branch ?? (scenario === "tightening" ? "ticket/slow-104" : "spec/slow-104");
  const sourcesBefore =
    options?.sourcesBefore ?? (scenario === "tightening" ? SLOW_TIGHTENING_BEFORE : SLOW_PROPOSED_SOURCES);
  const sourcesAfter =
    options?.sourcesAfter ?? (scenario === "tightening" ? SLOW_TIGHTENING_AFTER : SLOW_PROPOSED_SOURCES);
  const cwd = mkdtempSync(join(tmpdir(), "superman-slow-merge-"));
  tempDirs.push(cwd);
  const shardsDir = mkdtempSync(join(tmpdir(), "superman-slow-shards-"));
  tempDirs.push(shardsDir);
  const profiles: Record<string, ProfileFixture> = {};
  for (const leg of ["darwin-arm64", "linux-x64", "linux-arm64"] as const) {
    profiles[leg] = makeSlowProfile(leg, k);
  }
  const bootstrap = {
    version: 1,
    tools: { ...SLOW_TOOL_PINS },
    policyInputs: [],
    quality: {
      mutation: {
        scope: options?.scopePatterns ?? ["src/**/*.ts", "!**/*.test.ts"],
        ...(options?.pullRequestScopePatterns ? { pullRequestScope: options.pullRequestScopePatterns } : {}),
        critical: options?.critical ?? CRITICAL_CASES,
      },
    },
  };
  const sharedFiles: Record<string, string> = {
    "superman.config.json": configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "g6-slow", app: "github-actions" }],
    }),
    ".superman/ci/bootstrap.json": JSON.stringify(bootstrap, null, 2),
    ".superman/ci/execution-profiles.json": JSON.stringify({
      version: 1,
      profiles: Object.values(profiles).map((entry) => entry.profile),
    }),
    ".superman/ci/tool-assets.json": JSON.stringify(toolAssetsDocument()),
    ".superman/ci/mutation-dispositions.json": JSON.stringify({ version: 1, dispositions: [] }),
    ".superman/deno-bootstrap/runtime-config.json": JSON.stringify({
      launchFlags: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"],
    }),
  };
  for (const [rel, content] of Object.entries(options?.sharedOverrides ?? {})) {
    if (content === null) delete sharedFiles[rel];
    else sharedFiles[rel] = content;
  }
  const hash = slowQualityHash({ ...sharedFiles, ...sourcesAfter }, bootstrap);
  const baseRatchet =
    scenario === "init"
      ? undefined
      : scenario === "tightening"
        ? { jscpdPct: 0, mutationScore: options?.baseRatchetScore ?? 50, qualityInputsHash: hash }
        : {
            jscpdPct: 0,
            mutationScore: options?.baseRatchetScore ?? 50,
            qualityInputsHash: "1".repeat(64),
          };
  const candidateScore =
    scenario === "proposed"
      ? (options?.candidateRatchetScore ?? 80)
      : scenario === "init"
        ? (options?.candidateRatchetScore ?? 80)
        : options?.sameRatchet === true
          ? (options?.baseRatchetScore ?? 50)
          : (options?.candidateRatchetScore ?? 70);
  const candidateHash = scenario === "tightening" && options?.sameRatchet === true ? hash : hash;
  const candidateRatchet =
    scenario === "tightening" && options?.sameRatchet === true
      ? { jscpdPct: 0, mutationScore: options?.baseRatchetScore ?? 50, qualityInputsHash: hash }
      : {
          jscpdPct: 0,
          mutationScore: candidateScore,
          qualityInputsHash: candidateHash,
          ...((options?.includeDecision ?? scenario !== "init") ? { decision: "gate1#1" } : {}),
        };
  const baseFiles: Record<string, string> = {
    ...sharedFiles,
    ...sourcesBefore,
    ...(baseRatchet ? { "superman.ratchet.json": JSON.stringify(baseRatchet) } : {}),
  };
  const candidateFiles: Record<string, string> = {
    ...sharedFiles,
    ...sourcesAfter,
    "superman.ratchet.json": JSON.stringify(candidateRatchet),
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  mkdirSync(join(cwd, ".git/info"), { recursive: true });
  writeFileSync(join(cwd, ".git/info/exclude"), ".superman-ci/\n", "utf8");
  for (const [rel, content] of Object.entries(baseFiles)) writeFile(cwd, rel, content);
  git("add", "-A");
  git("commit", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");
  if (branch !== "main") git("checkout", "-b", branch);
  for (const rel of Object.keys(baseFiles)) {
    if (!Object.hasOwn(candidateFiles, rel)) rmSync(join(cwd, rel), { force: true });
  }
  for (const [rel, content] of Object.entries(candidateFiles)) writeFile(cwd, rel, content);
  git("add", "-A");
  git("commit", "--allow-empty", "-m", "candidate");
  const candidateSha = git("rev-parse", "HEAD");
  let sha = candidateSha;
  let headSha = candidateSha;
  if (options?.ci === true) {
    git("checkout", "main");
    git("merge", "--no-ff", "--no-edit", branch);
    sha = git("rev-parse", "HEAD");
    headSha = candidateSha;
  }
  const scopeFiles = Object.keys(sourcesAfter)
    .filter((file) => file.startsWith("src/") && file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .sort();
  const sizes = new Map(scopeFiles.map((file) => [file, Buffer.byteLength(sourcesAfter[file] as string, "utf8")]));
  const weights = Array.from({ length: k }, () => 1);
  const partition = partitionMutationCorpus({
    evaluatedSha: sha,
    scope: scopeFiles,
    blobSizes: sizes,
    shardCount: k,
    temporalFiles: [],
    legOrder: ["linux-x64"],
    shardWeights: weights,
  });
  if (!partition.ok) throw new Error(partition.reason);
  const mode: "proposed" | "tightening" = scenario === "tightening" ? "tightening" : "proposed";
  const prKind: "spec" | "ticket" | "chore" = branch.startsWith("spec/")
    ? "spec"
    : branch.startsWith("ticket/")
      ? "ticket"
      : "chore";
  const runtimeLeg = slowRuntimeLeg();
  const runtimeProfile = (profiles[runtimeLeg] as ProfileFixture).profile;
  const env: Record<string, string | undefined> = {
    ...GIT_ENV,
    GITHUB_RUN_ID: "42",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_REPOSITORY: "acme/widgets",
    GITHUB_WORKFLOW: ".github/workflows/ci.yml",
    SUPERMAN_WORKFLOW: ".github/workflows/ci.yml",
    HEAD_REF: branch,
    RUNNER_NAME: (profiles[runtimeLeg] as ProfileFixture).runnerName,
    RUNNER_ENVIRONMENT: "self-hosted",
    RUNNER_OS: runtimeProfile.os === "macos" ? "macOS" : "Linux",
    RUNNER_ARCH: runtimeProfile.arch === "x64" ? "X64" : "ARM64",
  };
  if (options?.ci === true) {
    const eventDir = mkdtempSync(join(tmpdir(), "superman-slow-event-"));
    tempDirs.push(eventDir);
    const eventPath = join(eventDir, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          head: { sha: headSha, ref: branch },
          base: { sha: baseSha },
          merge_commit_sha: sha,
        },
      }),
      "utf8",
    );
    env.GITHUB_ACTIONS = "true";
    env.GITHUB_EVENT_NAME = "pull_request";
    env.GITHUB_EVENT_PATH = eventPath;
    env.GITHUB_SHA = sha;
    env.GITHUB_HEAD_REF = branch;
  }
  const fixture: SlowFixture = {
    cwd,
    shardsDir,
    k,
    sha,
    headSha,
    baseSha,
    branch,
    prKind,
    scenario,
    mode,
    hash,
    scopeFiles,
    sizes,
    partition: partition.partition,
    profiles,
    env,
    expectedChanged: scenario === "tightening" ? (options?.expectedChanged ?? ["src/a.ts"]) : [],
    expectedAdded: scenario === "tightening" ? (options?.expectedAdded ?? ["src/new.ts"]) : [],
    receipts: [],
  };
  fixture.receipts = Array.from({ length: k }, (_, index) => buildSlowShardReceipt(fixture, index));
  return fixture;
}

function buildSlowShardExecutionIdentity(fixture: SlowFixture, index: number): Record<string, unknown> {
  const shard = fixture.partition.shards[index] as MutationShardPartition["shards"][number];
  const profileEntry = fixture.profiles[shard.leg] as ProfileFixture;
  const profile = profileEntry.profile;
  return {
    stage: "gate.ci",
    runId: 42,
    attempt: 1,
    leg: shard.leg,
    platform: profile.platform,
    os: profile.os,
    arch: profile.arch,
    artifactName: `superman-receipt-42-1-${fixture.sha}-${shard.leg}`,
    workflow: ".github/workflows/ci.yml",
    job: `g6-slow-shard (${String(index)})`,
    runnerName: profileEntry.runnerName,
    runnerEnvironment: "self-hosted",
    runnerOs: profile.os === "macos" ? "macOS" : "Linux",
    runnerArch: profile.arch === "x64" ? "X64" : "ARM64",
    eventName: "pull_request",
    ref: "refs/pull/1/merge",
    repository: "acme/widgets",
    access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
    profileId: profile.id,
    profileHash: profile.profileHash,
    trustProfile: profile.trustProfile,
    environmentKind: profile.environmentKind,
    runnerGroup: profile.runnerGroup,
    runsOn: [...profile.runsOn],
    runnerId: profileEntry.runnerId,
    runnerGroupId: profile.runnerGroupId,
    nativeInventory: profile.nativeInventory,
  };
}

function buildSlowShardReceipt(
  fixture: SlowFixture,
  index: number,
  countsOverride?: ShardCounts,
): Record<string, unknown> {
  const shard = fixture.partition.shards[index] as MutationShardPartition["shards"][number];
  const counts = countsOverride ?? slowShardCounts();
  const score = (100 * counts.Killed) / counts.totalMutants;
  const ownedSet = new Set(shard.files);
  const notMeasured = fixture.scopeFiles.filter((file) => !ownedSet.has(file));
  const changedOwnedFiles = fixture.expectedChanged.filter((file) => ownedSet.has(file)).sort();
  const newOwnedFiles = fixture.expectedAdded.filter((file) => ownedSet.has(file)).sort();
  const tools = { ...SLOW_SHARD_TOOLS };
  return {
    schema: "superman.receipt/1",
    kind: "gate.ci",
    stage: "ci",
    scope: ["G6"],
    satisfiesFullBar: false,
    repo: "acme/widgets",
    baseSha: fixture.baseSha,
    headSha: fixture.headSha,
    testedMergeSha: fixture.sha,
    evaluatedSha: fixture.sha,
    branch: fixture.branch,
    prKind: fixture.prKind,
    tools,
    results: [
      {
        gate: "G6",
        status: "pass",
        toolVersion: "10.1.1",
        engine: "stryker",
        version: "10.1.1",
        score,
        rawCounts: { ...counts },
        notMeasured,
      },
    ],
    inputIntegrity: { status: "pass", scope: "whole-tree" },
    executionIdentity: buildSlowShardExecutionIdentity(fixture, index),
    runtimeIdentity: slowShardRuntimeIdentity(shard.leg),
    quality: {
      lane: "slow",
      shard: {
        algorithm: "lpt-blob-bytes/1",
        shardIndex: index,
        shardCount: fixture.k,
        leg: shard.leg,
        wave: shard.wave,
        partitionDigest: fixture.partition.partitionDigest,
        ownedFiles: [...shard.files],
        notMeasured,
        ownedBytes: shard.totalBytes,
        criticalCases: CRITICAL_CASES.map((item) => ({
          id: item.id,
          case: item.case,
          runner: item.runner,
          status: "pass",
        })),
        deadlineMs: SLOW_SHARD_STRYKER_MS,
        jobCapMs: SLOW_SHARD_JOB_CAP_MS,
        dryRunSkipped: true,
        shardWeights: Array.from({ length: fixture.k }, () => 1),
        qualityInputsHash: fixture.hash,
        criticalCaseIds: CRITICAL_CASES.map((item) => item.id),
        counts: { ...counts },
        mutationScore: score,
        ...(fixture.mode === "tightening"
          ? {
              changedLineChecked: true,
              changedOwnedFiles,
              newOwnedFiles,
              changedLineBlockingSurvivors: 0,
            }
          : {}),
      },
    },
    feedback: "scoped",
    exitCode: 0,
    verdict: "partial-feedback",
    startedAt: "2026-12-21T00:00:00.000Z",
    durationMs: 1000,
  };
}

function setSlowShardCounts(receipt: Record<string, unknown>, counts: ShardCounts): void {
  const shard = qualityShard(receipt);
  setNested(shard, "counts", { ...counts });
  const score = counts.totalMutants > 0 ? (100 * counts.Killed) / counts.totalMutants : 100;
  setNested(shard, "mutationScore", score);
  const results = receipt.results as Array<Record<string, unknown>>;
  const g6 = results.find((entry) => entry.gate === "G6") as Record<string, unknown>;
  setNested(g6, "rawCounts", { ...counts });
  setNested(g6, "score", score);
}

function writeSlowShards(
  fixture: SlowFixture,
  mutate?: (index: number, receipt: Record<string, unknown>) => Record<string, unknown> | undefined,
): void {
  rmSync(fixture.shardsDir, { recursive: true, force: true });
  mkdirSync(fixture.shardsDir, { recursive: true });
  fixture.receipts.forEach((base, index) => {
    const receipt = mutate ? (mutate(index, structuredClone(base)) ?? structuredClone(base)) : base;
    writeFileSync(
      join(fixture.shardsDir, `g6-slow-shard-${String(index)}.json`),
      JSON.stringify(receipt, null, 2),
      "utf8",
    );
  });
}

function slowMergeArgs(fixture: SlowFixture, extras: readonly string[] = []): string[] {
  return [
    "gate",
    "slow-merge",
    "--base",
    fixture.baseSha,
    "--shards",
    fixture.shardsDir,
    "--expected-shards",
    String(fixture.k),
    "--receipt",
    ".superman-ci/merged.json",
    ...extras,
  ];
}

type SlowCliOptions = {
  extras?: readonly string[];
  env?: Record<string, string | undefined>;
  now?: () => number;
};

async function runSlowMergeCli(fixture: SlowFixture, options?: SlowCliOptions): Promise<RunResult> {
  return run(slowMergeArgs(fixture, options?.extras), {
    cwd: fixture.cwd,
    host: nodeHost(),
    env: options?.env ?? fixture.env,
    now: options?.now ?? (() => FIXED_NOW_MS),
  });
}

async function expectSlowPass(fixture: SlowFixture, options?: SlowCliOptions): Promise<Record<string, unknown>> {
  const result = await runSlowMergeCli(fixture, options);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  const receipt = readSlowMerged(fixture);
  expectSchemaValid(receipt);
  return receipt;
}

function detachHead(cwd: string): void {
  execFileSync("git", ["checkout", "--detach"], {
    cwd,
    env: GIT_ENV,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function withFakeDenoRuntime<T>(work: () => Promise<T>): Promise<T> {
  const denoDir = mkdtempSync(join(tmpdir(), "superman-slow-deno-"));
  tempDirs.push(denoDir);
  const fakeDeno = join(denoDir, "fake-deno");
  writeFileSync(fakeDeno, "deno-binary", "utf8");
  const runtimeHolder = globalThis as unknown as Record<string, unknown>;
  const previousDeno = runtimeHolder.Deno;
  runtimeHolder.Deno = {
    version: { deno: "2.9.9", v8: "14.2.231.9", typescript: "5.9.2" },
    execPath: () => fakeDeno,
    mainModule: "file:///repo/src/main.ts",
    build: { standalone: false },
    permissions: { querySync: () => ({ state: "prompt" }) },
  };
  try {
    return await work();
  } finally {
    if (previousDeno === undefined) delete runtimeHolder.Deno;
    else runtimeHolder.Deno = previousDeno;
  }
}

type FakeGitRule = {
  match: string;
  stdout?: string;
  nulItems?: readonly string[];
  status?: number;
  overflow?: boolean;
};

function fakeGitEnv(
  env: Record<string, string | undefined>,
  rules: readonly FakeGitRule[],
): Record<string, string | undefined> {
  const binDir = mkdtempSync(join(tmpdir(), "superman-fake-git-"));
  tempDirs.push(binDir);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  const cases = rules
    .map((rule) => {
      let action: string;
      if (rule.overflow === true) action = "head -c 17000000 /dev/zero; exit 0";
      else if (rule.nulItems !== undefined) {
        action = `printf '%s\\0' ${rule.nulItems.map(quote).join(" ")}; exit ${String(rule.status ?? 0)}`;
      } else if (rule.stdout !== undefined)
        action = `printf '%s' ${quote(rule.stdout)}; exit ${String(rule.status ?? 0)}`;
      else action = `exit ${String(rule.status ?? 1)}`;
      return `  *${quote(rule.match)}*) ${action} ;;`;
    })
    .join("\n");
  const script = `#!/bin/sh\ncase "$*" in\n${cases}\n  *) exec ${quote(realGit)} "$@" ;;\nesac\n`;
  writeFileSync(join(binDir, "git"), script, "utf8");
  chmodSync(join(binDir, "git"), 0o755);
  return { ...env, PATH: `${binDir}:${env.PATH ?? ""}` };
}

function slowMergedPath(fixture: SlowFixture): string {
  return join(realpathSync(fixture.cwd), ".superman-ci", "merged.json");
}

function readSlowMerged(fixture: SlowFixture): Record<string, unknown> {
  return JSON.parse(readFileSync(slowMergedPath(fixture), "utf8")) as Record<string, unknown>;
}

function expectSlowRefusal(
  result: RunResult | { code: 0 | 1 | 2; stdout: string; stderr: string; receipt?: string },
  fixture: SlowFixture,
  expected?: { pattern?: RegExp; kind?: string },
): Record<string, unknown> {
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toMatch(expected?.pattern ?? /G6/);
  expect(result.receipt).toBe(slowMergedPath(fixture));
  const receipt = readSlowMerged(fixture);
  expectSchemaValid(receipt);
  expect(receipt).toMatchObject({
    kind: "gate.ci",
    stage: "ci",
    scope: ["G6"],
    feedback: "scoped",
    satisfiesFullBar: false,
    verdict: "fail",
    exitCode: 1,
  });
  const results = receipt.results as Array<Record<string, unknown>>;
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({
    gate: "G6",
    status: "fail",
    ...(expected?.kind ? { kind: expected.kind } : {}),
  });
  return receipt;
}

describe("superman gate slow-merge D26 sharded PR g6-slow aggregation", () => {
  test("passes proposed baseline refresh, emits ONE scoped gate.ci G6 shardMerge receipt with consensus tools and own runtime identity", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "proposed" });
    writeSlowShards(fixture);
    const result = await runSlowMergeCli(fixture);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("G6: pass\n");
    expect(result.receipt).toBe(slowMergedPath(fixture));
    const receipt = readSlowMerged(fixture);
    expectSchemaValid(receipt);
    expect(receipt).toMatchObject({
      schema: "superman.receipt/1",
      kind: "gate.ci",
      stage: "ci",
      scope: ["G6"],
      feedback: "scoped",
      satisfiesFullBar: false,
      verdict: "partial-feedback",
      exitCode: 0,
      repo: "acme/widgets",
      branch: "spec/slow-104",
      prKind: "spec",
      baseSha: fixture.baseSha,
      headSha: fixture.sha,
      testedMergeSha: fixture.sha,
      evaluatedSha: fixture.sha,
      inputIntegrity: { status: "pass", scope: "whole-tree" },
    });
    expect(receipt.tools).toMatchObject({
      superman: "0.0.0",
      deno: "2.9.9",
      node: "v26.14.0",
      pnpm: "12.29.0",
      archgate: "0.63.0",
      tsrs: "7.1.0-rc.4",
      typescript: "5.9.3",
      biome: "2.6.11",
      vitest: "5.1.2",
      coverageV8: "5.1.2",
      c8: "12.0.0",
      knip: "6.56.0",
      jscpd: "5.4.3",
      stryker: "10.1.1",
    });
    const execution = receipt.executionIdentity as Record<string, unknown>;
    expect(execution).toMatchObject({
      stage: "gate.ci",
      job: "g6-slow",
      runId: 42,
      attempt: 1,
      repository: "acme/widgets",
      workflow: ".github/workflows/ci.yml",
      leg: `${process.platform}-${process.arch}`,
    });
    expect(execution.aggregator).not.toBe(true);
    expect(execution.profileId).toBe(`slow-${`${process.platform}-${process.arch}`}`);
    expect(receipt.runtimeIdentity).toMatchObject({
      host: "node",
      version: process.versions.node,
    });
    const results = receipt.results as Array<Record<string, unknown>>;
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      gate: "G6",
      status: "pass",
      score: 80,
      engine: "stryker",
      version: "10.1.1",
      toolVersion: "10.1.1",
      notMeasured: [],
    });
    expect(results[0].rawCounts).toEqual({
      Killed: 16,
      Survived: 2,
      NoCoverage: 2,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      excluded: 0,
      totalMutants: 20,
    });
    const quality = receipt.quality as Record<string, unknown>;
    expect(quality).toMatchObject({
      lane: "slow",
      mode: "proposed",
      ratchetOk: true,
      criticalSurvivors: 0,
      score: 80,
      totalMutants: 20,
      baseline: {
        jscpdPct: 0,
        mutationScore: 80,
        qualityInputsHash: fixture.hash,
        decision: "gate1#1",
      },
      floor: { from: 50, to: 80, decision: "gate1#1" },
      ratchetRefresh: { recorded: 80, approved: 50, measured: 80, gap: 0, Killed: 16, totalMutants: 20 },
    });
    expect(quality.counts).toEqual(results[0].rawCounts);
    const shardMerge = quality.shardMerge as Record<string, unknown>;
    expect(shardMerge).toMatchObject({
      algorithm: "lpt-blob-bytes/1",
      shardCount: 2,
      partitionDigest: fixture.partition.partitionDigest,
      shardWeights: [1, 1],
      legOrder: ["linux-x64"],
      qualityInputsHash: fixture.hash,
      headSha: fixture.sha,
      baseSha: fixture.baseSha,
      testedMergeSha: fixture.sha,
      evaluatedSha: fixture.sha,
      prKind: "spec",
      runId: 42,
      attempt: 1,
      repository: "acme/widgets",
      workflow: ".github/workflows/ci.yml",
      mode: "proposed",
      counts: results[0].rawCounts,
      totalMutants: 20,
      excluded: 0,
      mutationScore: 80,
    });
    const shards = shardMerge.shards as Array<Record<string, unknown>>;
    expect(shards).toHaveLength(2);
    for (let index = 0; index < 2; index += 1) {
      const expected = fixture.partition.shards[index] as MutationShardPartition["shards"][number];
      expect(shards[index]).toMatchObject({
        shardIndex: index,
        job: `g6-slow-shard (${String(index)})`,
        leg: expected.leg,
        headSha: fixture.sha,
        baseSha: fixture.baseSha,
        testedMergeSha: fixture.sha,
        evaluatedSha: fixture.sha,
        runId: 42,
        attempt: 1,
        inputIntegrity: { status: "pass", scope: "whole-tree" },
        ownedFiles: expected.files,
        counts: slowShardCounts(),
        totalMutants: 10,
        excluded: 0,
        criticalCaseIds: CRITICAL_CASES.map((item) => item.id),
      });
      expect(shards[index]).not.toHaveProperty("changedLineChecked");
      expect(shards[index]).not.toHaveProperty("changedOwnedFiles");
      expect(shards[index]).not.toHaveProperty("newOwnedFiles");
      expect(shards[index]).not.toHaveProperty("changedLineBlockingSurvivors");
      expect(shards[index]?.executionIdentity).toEqual(buildSlowShardExecutionIdentity(fixture, index));
      expect(shards[index]?.runtimeIdentity).toEqual(slowShardRuntimeIdentity(expected.leg));
      expect(shards[index]?.tools).toEqual({ ...SLOW_SHARD_TOOLS });
    }
  });

  test("passes tightening at or above candidate floor and records changed/new owned provenance", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "tightening" });
    writeSlowShards(fixture);
    const result = await runSlowMergeCli(fixture);
    expect(result.code, result.stderr).toBe(0);
    const receipt = readSlowMerged(fixture);
    expectSchemaValid(receipt);
    const quality = receipt.quality as Record<string, unknown>;
    expect(quality).toMatchObject({
      lane: "slow",
      mode: "tightening",
      ratchetOk: true,
      criticalSurvivors: 0,
      score: 80,
      totalMutants: 20,
      ratchetTightening: {
        mutationScore: 80,
        totalMutants: 20,
        counts: {
          Killed: 16,
          Survived: 2,
          NoCoverage: 2,
          Timeout: 0,
          CompileError: 0,
          RuntimeError: 0,
          Ignored: 0,
          Pending: 0,
          excluded: 0,
          totalMutants: 20,
        },
      },
    });
    expect(quality.baseline).toBeUndefined();
    expect(quality.floor).toBeUndefined();
    const shardMerge = quality.shardMerge as Record<string, unknown>;
    expect(shardMerge.mode).toBe("tightening");
    const shards = shardMerge.shards as Array<Record<string, unknown>>;
    const seenChanged = new Set<string>();
    const seenNew = new Set<string>();
    for (const [index, entry] of shards.entries()) {
      expect(entry).toMatchObject({
        shardIndex: index,
        changedLineChecked: true,
        changedLineBlockingSurvivors: 0,
      });
      expect(Array.isArray(entry.changedOwnedFiles)).toBe(true);
      expect(Array.isArray(entry.newOwnedFiles)).toBe(true);
      for (const file of entry.changedOwnedFiles as string[]) {
        expect(file).not.toBe("src/b.ts");
        seenChanged.add(file);
      }
      for (const file of entry.newOwnedFiles as string[]) seenNew.add(file);
    }
    expect([...seenChanged]).toEqual(["src/a.ts"]);
    expect([...seenNew]).toEqual(["src/new.ts"]);
  });

  test("ignores empty Git paths when tightening scope patterns match the empty path", async () => {
    const fixture = setupSlowFixture({
      k: 2,
      scenario: "tightening",
      scopePatterns: ["**/*", "!**/*.json", "!**/*.test.ts"],
    });
    writeSlowShards(fixture);
    const result = await runSlowMergeCli(fixture);
    expect(result.code, result.stderr).toBe(0);
    const receipt = readSlowMerged(fixture);
    expectSchemaValid(receipt);
    const quality = receipt.quality as Record<string, unknown>;
    expect(quality).toMatchObject({ lane: "slow", mode: "tightening", ratchetOk: true });
    const shardMerge = quality.shardMerge as Record<string, unknown>;
    const shards = shardMerge.shards as Array<Record<string, unknown>>;
    expect(shards.flatMap((entry) => entry.changedOwnedFiles as string[]).sort()).toEqual(["src/a.ts"]);
    expect(shards.flatMap((entry) => entry.newOwnedFiles as string[]).sort()).toEqual(["src/new.ts"]);
  });

  test("intersects tightening expectations with declared scope when pullRequestScope is broader", async () => {
    const fixture = setupSlowFixture({
      k: 2,
      scenario: "tightening",
      pullRequestScopePatterns: ["**/*", "!**/*.json", "!**/*.test.ts"],
      sourcesBefore: { ...SLOW_TIGHTENING_BEFORE, "docs/note.md": "old\n" },
      sourcesAfter: { ...SLOW_TIGHTENING_AFTER, "docs/note.md": "new\n" },
    });
    writeSlowShards(fixture);
    const result = await runSlowMergeCli(fixture);
    expect(result.code, result.stderr).toBe(0);
    const receipt = readSlowMerged(fixture);
    expectSchemaValid(receipt);
    const quality = receipt.quality as Record<string, unknown>;
    expect(quality).toMatchObject({ lane: "slow", mode: "tightening", ratchetOk: true });
    const shardMerge = quality.shardMerge as Record<string, unknown>;
    const shards = shardMerge.shards as Array<Record<string, unknown>>;
    expect(shards.flatMap((entry) => entry.changedOwnedFiles as string[]).sort()).toEqual(["src/a.ts"]);
    expect(shards.flatMap((entry) => entry.newOwnedFiles as string[]).sort()).toEqual(["src/new.ts"]);
  });

  test("passes first-baseline initialization on a spec branch and omits floor", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "init" });
    writeSlowShards(fixture);
    const result = await runSlowMergeCli(fixture);
    expect(result.code, result.stderr).toBe(0);
    const receipt = readSlowMerged(fixture);
    expectSchemaValid(receipt);
    const quality = receipt.quality as Record<string, unknown>;
    expect(quality).toMatchObject({
      lane: "slow",
      mode: "proposed",
      ratchetOk: true,
      score: 80,
      baseline: { mutationScore: 80, qualityInputsHash: fixture.hash },
    });
    expect(quality.floor).toBeUndefined();
  });

  test("emits own Deno runtimeIdentity with probed digests and real nodeHost when running under Deno", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "proposed" });
    writeSlowShards(fixture);
    const denoDir = mkdtempSync(join(tmpdir(), "superman-slow-deno-"));
    tempDirs.push(denoDir);
    const fakeDeno = join(denoDir, "fake-deno");
    writeFileSync(fakeDeno, "deno-binary", "utf8");
    const runtimeHolder = globalThis as unknown as Record<string, unknown>;
    const previousDeno = runtimeHolder.Deno;
    let result: RunResult;
    try {
      runtimeHolder.Deno = {
        version: { deno: "2.9.9", v8: "14.2.231.9", typescript: "5.9.2" },
        execPath: () => fakeDeno,
        mainModule: "file:///repo/src/main.ts",
        build: { standalone: false },
        permissions: { querySync: () => ({ state: "prompt" }) },
      };
      result = await runSlowMergeCli(fixture);
    } finally {
      if (previousDeno === undefined) delete runtimeHolder.Deno;
      else runtimeHolder.Deno = previousDeno;
    }
    expect(result.code, result.stderr).toBe(0);
    const receipt = readSlowMerged(fixture);
    expectSchemaValid(receipt);
    const runtime = receipt.runtimeIdentity as Record<string, unknown>;
    expect(runtime).toMatchObject({
      host: "deno",
      version: "2.9.9",
      denoVersion: "2.9.9",
      channel: "stable",
      form: "source",
      standalone: false,
      mainModule: "file:///repo/src/main.ts",
      execPath: fakeDeno,
      nodeHost: { nodeDenoGlobal: "undefined" },
      digests: { "runtime-config": expect.stringMatching(/^[a-f0-9]{64}$/u) },
      launchFlags: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"],
    });
    expect(runtime.executableSha256).toMatch(/^[a-f0-9]{64}$/u);
  });

  test("verifies slow-merge CI H/B/M via validateCiHbm merge parents and refuses event identity drift", async () => {
    const fixture = setupSlowFixture({ k: 2, ci: true });
    writeSlowShards(fixture);
    const result = await runSlowMergeCli(fixture);
    expect(result.code, result.stderr).toBe(0);
    const receipt = readSlowMerged(fixture);
    expectSchemaValid(receipt);
    expect(receipt).toMatchObject({
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      testedMergeSha: fixture.sha,
      evaluatedSha: fixture.sha,
    });
    const quality = receipt.quality as Record<string, unknown>;
    const shardMerge = quality.shardMerge as Record<string, unknown>;
    expect(shardMerge).toMatchObject({
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      testedMergeSha: fixture.sha,
      evaluatedSha: fixture.sha,
    });
    expect((shardMerge.shards as Array<Record<string, unknown>>)[0]).toMatchObject({
      headSha: fixture.headSha,
      testedMergeSha: fixture.sha,
      evaluatedSha: fixture.sha,
    });

    writeSlowShards(fixture, (index, shard) => {
      if (index === 1) setNested(shard, "headSha", fixture.sha);
      return shard;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /headSha/i });

    const drift = setupSlowFixture({ k: 2, ci: true });
    writeSlowShards(drift);
    const eventPath = drift.env.GITHUB_EVENT_PATH as string;
    const event = JSON.parse(readFileSync(eventPath, "utf8")) as {
      pull_request: { head: { ref: string } };
    };
    event.pull_request.head.ref = "spec/other-branch";
    writeFileSync(eventPath, JSON.stringify(event), "utf8");
    expectSlowRefusal(await runSlowMergeCli(drift), drift, { pattern: /CI H\/B\/M|head\.ref/i });
  });
});

describe("superman gate slow-merge fail-closed shard requirements", () => {
  test("refuses missing, duplicate, extra, malformed, cancelled, failed, symlinked, subdirectory, non-regular, and oversized shard entries", async () => {
    const missing = setupSlowFixture({ k: 2 });
    writeSlowShards(missing);
    rmSync(join(missing.shardsDir, "g6-slow-shard-1.json"));
    expectSlowRefusal(await runSlowMergeCli(missing), missing, { pattern: /missing shard/i });

    const duplicate = setupSlowFixture({ k: 2 });
    writeSlowShards(duplicate, (index, receipt) => {
      if (index === 1) setNested(qualityShard(receipt), "shardIndex", 0);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(duplicate), duplicate, { pattern: /duplicate shard index/i });

    const extraFile = setupSlowFixture({ k: 2 });
    writeSlowShards(extraFile);
    writeFileSync(join(extraFile.shardsDir, "notes.txt"), "extra", "utf8");
    expectSlowRefusal(await runSlowMergeCli(extraFile), extraFile, { pattern: /unexpected extra file/i });

    const extraShard = setupSlowFixture({ k: 2 });
    writeSlowShards(extraShard);
    writeFileSync(
      join(extraShard.shardsDir, "g6-slow-shard-2.json"),
      JSON.stringify(extraShard.receipts[0], null, 2),
      "utf8",
    );
    expectSlowRefusal(await runSlowMergeCli(extraShard), extraShard, { pattern: /extra shard file/i });

    const malformed = setupSlowFixture({ k: 2 });
    writeSlowShards(malformed);
    writeFileSync(join(malformed.shardsDir, "g6-slow-shard-1.json"), "{not json", "utf8");
    expectSlowRefusal(await runSlowMergeCli(malformed), malformed, { pattern: /malformed JSON/i });

    const cancelled = setupSlowFixture({ k: 2 });
    writeSlowShards(cancelled, (index, receipt) => {
      if (index === 1) {
        setNested(receipt, "verdict", "fail");
        setNested(receipt, "exitCode", 1);
        setNested(receipt, "results", [
          { gate: "G6", status: "fail", kind: "incomplete-report", reason: "cancelled by runner" },
        ]);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(cancelled), cancelled, { pattern: /cancelled|failed/i });

    const failed = setupSlowFixture({ k: 2 });
    writeSlowShards(failed, (index, receipt) => {
      if (index === 1) {
        setNested(receipt, "verdict", "fail");
        setNested(receipt, "exitCode", 1);
        setNested(receipt, "results", [
          { gate: "G6", status: "fail", kind: "incomplete-report", reason: "shard timed out" },
        ]);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(failed), failed, { pattern: /failed|timed out/i });

    const subdirectory = setupSlowFixture({ k: 2 });
    writeSlowShards(subdirectory);
    rmSync(join(subdirectory.shardsDir, "g6-slow-shard-1.json"));
    mkdirSync(join(subdirectory.shardsDir, "g6-slow-shard-1.json"));
    expectSlowRefusal(await runSlowMergeCli(subdirectory), subdirectory, { pattern: /subdirectory/i });

    const symlink = setupSlowFixture({ k: 2 });
    writeSlowShards(symlink);
    rmSync(join(symlink.shardsDir, "g6-slow-shard-1.json"));
    symlinkSync(join(symlink.shardsDir, "g6-slow-shard-0.json"), join(symlink.shardsDir, "g6-slow-shard-1.json"));
    expectSlowRefusal(await runSlowMergeCli(symlink), symlink, { pattern: /symlink/i });

    const oversized = setupSlowFixture({ k: 2 });
    writeSlowShards(oversized);
    writeFileSync(join(oversized.shardsDir, "g6-slow-shard-1.json"), "x".repeat(MAX_SHARD_RECEIPT_BYTES + 1), "utf8");
    expectSlowRefusal(await runSlowMergeCli(oversized), oversized, { pattern: /oversized/i });

    const missingDir = setupSlowFixture({ k: 2 });
    rmSync(missingDir.shardsDir, { recursive: true, force: true });
    expectSlowRefusal(await runSlowMergeCli(missingDir), missingDir, { pattern: /shard directory missing/i });
  }, 180_000);

  test("refuses symlinked or non-directory shards paths, unsafe receipts, and Git errors with exit 2", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    const linkedDir = `${fixture.shardsDir}-link`;
    symlinkSync(fixture.shardsDir, linkedDir);
    tempDirs.push(linkedDir);
    const linked = await runSlowMergeCli(fixture, { extras: [] });
    expect(linked.code).toBe(0);
    const symlinkRun = await run(
      [
        "gate",
        "slow-merge",
        "--base",
        fixture.baseSha,
        "--shards",
        linkedDir,
        "--expected-shards",
        "2",
        "--receipt",
        ".superman-ci/other.json",
      ],
      { cwd: fixture.cwd, host: nodeHost(), env: fixture.env, now: () => FIXED_NOW_MS },
    );
    expect(symlinkRun.code).toBe(2);
    expect(symlinkRun.stderr).toContain("symlink");
    expect(symlinkRun.receipt).toBeUndefined();

    const outsideDir = mkdtempSync(join(tmpdir(), "superman-slow-outside-"));
    tempDirs.push(outsideDir);
    const filePath = join(outsideDir, "not-a-dir");
    writeFileSync(filePath, "x", "utf8");
    const notDir = await run(
      [
        "gate",
        "slow-merge",
        "--base",
        fixture.baseSha,
        "--shards",
        filePath,
        "--expected-shards",
        "2",
        "--receipt",
        ".superman-ci/other.json",
      ],
      { cwd: fixture.cwd, host: nodeHost(), env: fixture.env, now: () => FIXED_NOW_MS },
    );
    expect(notDir.code).toBe(2);
    expect(notDir.stderr).toContain("not a directory");
    expect(notDir.receipt).toBeUndefined();

    const trackedReceipt = await runSlowMergeCli(fixture, { extras: [] });
    expect(trackedReceipt.code).toBe(0);
    const unsafe = await run(
      [
        "gate",
        "slow-merge",
        "--base",
        fixture.baseSha,
        "--shards",
        fixture.shardsDir,
        "--expected-shards",
        "2",
        "--receipt",
        "superman.config.json",
      ],
      { cwd: fixture.cwd, host: nodeHost(), env: fixture.env, now: () => FIXED_NOW_MS },
    );
    expect(unsafe.code).toBe(2);
    expect(unsafe.stderr).toContain("receipt cannot overwrite");
    expect(unsafe.receipt).toBeUndefined();

    const badBase = await run(
      [
        "gate",
        "slow-merge",
        "--base",
        "refs/does-not-exist",
        "--shards",
        fixture.shardsDir,
        "--expected-shards",
        "2",
        "--receipt",
        ".superman-ci/bad-base.json",
      ],
      { cwd: fixture.cwd, host: nodeHost(), env: fixture.env, now: () => FIXED_NOW_MS },
    );
    expect(badBase.code).toBe(2);
    expect(badBase.stderr).toContain("gate slow-merge:");
    expect(badBase.receipt).toBeUndefined();
  });

  test("refuses wrong kind, stage, scope, feedback, verdict, lane, algorithm, shard count, and exits", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    const cases: Array<{ name: string; pattern: RegExp; mutate: (receipt: Record<string, unknown>) => void }> = [
      { name: "kind", pattern: /kind must be gate\.ci/i, mutate: (r) => setNested(r, "kind", "gate.nightly") },
      { name: "stage", pattern: /stage must be ci/i, mutate: (r) => setNested(r, "stage", "nightly") },
      { name: "scope", pattern: /scope/i, mutate: (r) => setNested(r, "scope", ["G6", "G8"]) },
      { name: "feedback", pattern: /feedback/i, mutate: (r) => setNested(r, "feedback", "full") },
      { name: "full bar", pattern: /satisfiesFullBar/i, mutate: (r) => setNested(r, "satisfiesFullBar", true) },
      { name: "verdict", pattern: /partial-feedback/i, mutate: (r) => setNested(r, "verdict", "pass") },
      { name: "exit code", pattern: /exitCode/i, mutate: (r) => setNested(r, "exitCode", 1) },
      {
        name: "lane",
        pattern: /lane must be slow/i,
        mutate: (r) => setNested(r.quality as Record<string, unknown>, "lane", "corpus"),
      },
      {
        name: "algorithm",
        pattern: /algorithm/i,
        mutate: (r) => setNested(qualityShard(r), "algorithm", "other"),
      },
      {
        name: "shardCount",
        pattern: /shardCount/i,
        mutate: (r) => setNested(qualityShard(r), "shardCount", 5),
      },
      {
        name: "missing shard report",
        pattern: /counts|quality\.shard/i,
        mutate: (r) => setNested(qualityShard(r), "counts", undefined),
      },
    ];
    for (const entry of cases) {
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) entry.mutate(receipt);
        return receipt;
      });
      expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: entry.pattern });
    }
    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        setNested(receipt, "results", [
          { gate: "G6", status: "pass" },
          { gate: "G6", status: "fail", kind: "incomplete-report", reason: "extra failure" },
        ]);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /failed|one passing G6/i });
  });

  test("refuses cross-run, cross-commit, cross-profile, tool, runtime, and inputIntegrity shard mismatches", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    const cases: Array<{
      name: string;
      pattern: RegExp;
      mutate: (receipt: Record<string, unknown>) => void;
    }> = [
      {
        name: "baseSha",
        pattern: /baseSha/i,
        mutate: (r) => setNested(r, "baseSha", "a".repeat(40)),
      },
      { name: "headSha", pattern: /headSha/i, mutate: (r) => setNested(r, "headSha", "a".repeat(40)) },
      {
        name: "testedMergeSha",
        pattern: /testedMergeSha/i,
        mutate: (r) => setNested(r, "testedMergeSha", "a".repeat(40)),
      },
      {
        name: "evaluatedSha",
        pattern: /evaluatedSha/i,
        mutate: (r) => setNested(r, "evaluatedSha", "a".repeat(40)),
      },
      { name: "branch", pattern: /branch/i, mutate: (r) => setNested(r, "branch", "ticket/other-1") },
      { name: "prKind", pattern: /prKind/i, mutate: (r) => setNested(r, "prKind", "ticket") },
      {
        name: "runId mismatch",
        pattern: /runId/i,
        mutate: (r) => setNested(executionIdentityOf(r), "runId", 43),
      },
      {
        name: "attempt mismatch",
        pattern: /attempt/i,
        mutate: (r) => setNested(executionIdentityOf(r), "attempt", 2),
      },
      {
        name: "repository mismatch",
        pattern: /repository/i,
        mutate: (r) => setNested(executionIdentityOf(r), "repository", "acme/other"),
      },
      {
        name: "workflow mismatch",
        pattern: /workflow/i,
        mutate: (r) => setNested(executionIdentityOf(r), "workflow", ".github/workflows/other.yml"),
      },
      {
        name: "profile hash",
        pattern: /profileHash/i,
        mutate: (r) => setNested(executionIdentityOf(r), "profileHash", "e".repeat(64)),
      },
      {
        name: "unknown profile",
        pattern: /unknown execution profile/i,
        mutate: (r) => setNested(executionIdentityOf(r), "profileId", "unknown-profile"),
      },
      {
        name: "job",
        pattern: /executionIdentity\.job g6-slow-shard \(9\) must be g6-slow-shard \(1\)/,
        mutate: (r) => setNested(executionIdentityOf(r), "job", "g6-slow-shard (9)"),
      },
      {
        name: "runtime version",
        pattern: /runtime/i,
        mutate: (r) => setNested(runtimeIdentityOf(r), "version", "2.9.8"),
      },
      {
        name: "runtime node shim",
        pattern: /runtime|nodeHost/i,
        mutate: (r) => setNested(asRuntimeNode(runtimeIdentityOf(r)), "nodeDenoGlobal", "object"),
      },
      {
        name: "inputIntegrity missing",
        pattern: /inputIntegrity/i,
        mutate: (r) => {
          delete r.inputIntegrity;
        },
      },
      {
        name: "inputIntegrity fail",
        pattern: /inputIntegrity/i,
        mutate: (r) => setNested(r, "inputIntegrity", { status: "fail", scope: "whole-tree", reason: "dirty" }),
      },
      {
        name: "inputIntegrity scope",
        pattern: /inputIntegrity/i,
        mutate: (r) => setNested(r, "inputIntegrity", { status: "pass", scope: "gate-inputs" }),
      },
    ];
    for (const entry of cases) {
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) entry.mutate(receipt);
        return receipt;
      });
      const receipt = expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: entry.pattern });
      if (entry.name === "inputIntegrity missing") {
        expect(receipt.inputIntegrity).toMatchObject({
          status: "fail",
          scope: "whole-tree",
          reason: "slow shard inputIntegrity is missing",
        });
      } else if (entry.name === "inputIntegrity fail") {
        expect(receipt.inputIntegrity).toMatchObject({
          status: "fail",
          scope: "whole-tree",
          reason: "dirty",
        });
      } else if (entry.name.startsWith("inputIntegrity")) {
        expect(receipt.inputIntegrity).toMatchObject({ status: "fail", scope: "whole-tree" });
      }
    }
    const missingFields: Array<{
      pattern: RegExp;
      mutate: (r: Record<string, unknown>) => void;
    }> = [
      {
        pattern: /slow shard 1 missing baseSha/,
        mutate: (r) => {
          delete r.baseSha;
        },
      },
      {
        pattern: /slow shard 1 executionIdentity\.runId must be a positive safe integer/,
        mutate: (r) => {
          delete executionIdentityOf(r).runId;
        },
      },
      {
        pattern: /slow shard 1 executionIdentity\.runId must be a positive safe integer/,
        mutate: (r) => setNested(executionIdentityOf(r), "runId", 0),
      },
      {
        pattern: /slow shard 1 executionIdentity\.runId must be a positive safe integer/,
        mutate: (r) => setNested(executionIdentityOf(r), "runId", "42"),
      },
      {
        pattern: /slow shard 1 executionIdentity\.attempt must be a positive safe integer/,
        mutate: (r) => {
          delete executionIdentityOf(r).attempt;
        },
      },
      {
        pattern: /slow shard 1 executionIdentity\.attempt must be a positive safe integer/,
        mutate: (r) => setNested(executionIdentityOf(r), "attempt", 0),
      },
      {
        pattern: /slow shard 1 executionIdentity\.attempt must be a positive safe integer/,
        mutate: (r) => setNested(executionIdentityOf(r), "attempt", 1.5),
      },
      {
        pattern: /slow shard 1 executionIdentity\.repository must be non-empty/,
        mutate: (r) => setNested(executionIdentityOf(r), "repository", ""),
      },
      {
        pattern: /slow shard 1 executionIdentity\.workflow must be non-empty/,
        mutate: (r) => setNested(executionIdentityOf(r), "workflow", ""),
      },
      {
        pattern: /executionIdentity/,
        mutate: (r) => {
          delete r.executionIdentity;
        },
      },
      {
        pattern: /runtimeIdentity/,
        mutate: (r) => {
          delete r.runtimeIdentity;
        },
      },
      {
        pattern: /tools/,
        mutate: (r) => {
          delete r.tools;
        },
      },
      {
        pattern: /tool/i,
        mutate: (r) => setNested(r.tools as Record<string, unknown>, "typescript", "5.9.4"),
      },
      {
        pattern: /missing pinned tool/i,
        mutate: (r) => {
          delete (r.tools as Record<string, unknown>).pnpm;
        },
      },
    ];
    for (const entry of missingFields) {
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) entry.mutate(receipt);
        return receipt;
      });
      expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: entry.pattern });
    }
    writeSlowShards(fixture, (index, receipt) => {
      if (index === 0) setNested(receipt.tools as Record<string, unknown>, "node", "v26.14.0");
      if (index === 1) setNested(receipt.tools as Record<string, unknown>, "node", "v26.15.0");
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /node.*disagrees|consensus/i,
    });
  }, 180_000);

  test("refuses own executionIdentity and runtimeIdentity failures with exit 1 and diagnostic receipts", async () => {
    const base = setupSlowFixture({ k: 2 });
    writeSlowShards(base);
    const envCases: Array<{ name: string; env: Record<string, string | undefined>; pattern: RegExp }> = [
      {
        name: "missing runId",
        env: { ...base.env, GITHUB_RUN_ID: undefined },
        pattern: /executionIdentity\.runId must be a positive safe integer/,
      },
      {
        name: "non-integer runId",
        env: { ...base.env, GITHUB_RUN_ID: "abc" },
        pattern: /executionIdentity\.runId must be a positive safe integer/,
      },
      {
        name: "missing attempt",
        env: { ...base.env, GITHUB_RUN_ATTEMPT: undefined },
        pattern: /executionIdentity\.attempt requires a positive safe integer GITHUB_RUN_ATTEMPT/,
      },
      {
        name: "zero attempt",
        env: { ...base.env, GITHUB_RUN_ATTEMPT: "0" },
        pattern: /executionIdentity\.attempt requires a positive safe integer GITHUB_RUN_ATTEMPT/,
      },
      {
        name: "leading zero attempt",
        env: { ...base.env, GITHUB_RUN_ATTEMPT: "01" },
        pattern: /executionIdentity\.attempt requires a positive safe integer GITHUB_RUN_ATTEMPT/,
      },
      {
        name: "exponent attempt",
        env: { ...base.env, GITHUB_RUN_ATTEMPT: "1e2" },
        pattern: /executionIdentity\.attempt requires a positive safe integer GITHUB_RUN_ATTEMPT/,
      },
      {
        name: "trailing space attempt",
        env: { ...base.env, GITHUB_RUN_ATTEMPT: "1 " },
        pattern: /executionIdentity\.attempt requires a positive safe integer GITHUB_RUN_ATTEMPT/,
      },
      {
        name: "empty repository",
        env: { ...base.env, GITHUB_REPOSITORY: undefined },
        pattern: /executionIdentity\.repository must be non-empty/,
      },
      {
        name: "empty workflow",
        env: { ...base.env, SUPERMAN_WORKFLOW: undefined, GITHUB_WORKFLOW: undefined },
        pattern: /executionIdentity\.workflow must be non-empty/,
      },
      {
        name: "unknown runner",
        env: { ...base.env, RUNNER_NAME: "unknown-runner" },
        pattern: /profile/i,
      },
    ];
    for (const entry of envCases) {
      expectSlowRefusal(await runSlowMergeCli(base, { env: entry.env }), base, { pattern: entry.pattern });
    }
  });
});

function asRuntimeNode(runtime: Record<string, unknown>): Record<string, unknown> {
  return runtime.nodeHost as Record<string, unknown>;
}

describe("superman gate slow-merge partition, ratchet, counts, critical, tightening, and integrity refusals", () => {
  test("refuses partitionDigest, leg, ownedFiles, notMeasured, weights, qualityInputsHash, wave, ownedBytes, and score mismatches", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    const cases: Array<{ pattern: RegExp; mutate: (receipt: Record<string, unknown>) => void }> = [
      {
        pattern: /partitionDigest/,
        mutate: (r) => setNested(qualityShard(r), "partitionDigest", "e".repeat(64)),
      },
      {
        pattern: /leg/i,
        mutate: (r) => setNested(qualityShard(r), "leg", "linux-arm64"),
      },
      {
        pattern: /leg.*canonical|canonical.*leg/i,
        mutate: (r) => setNested(qualityShard(r), "leg", "macos-arm64"),
      },
      {
        pattern: /sorted and unique/,
        mutate: (r) => {
          const owned = qualityShard(r).ownedFiles as string[];
          if (owned.length > 1) setNested(qualityShard(r), "ownedFiles", [...owned].reverse());
        },
      },
      {
        pattern: /shardWeights/,
        mutate: (r) => setNested(qualityShard(r), "shardWeights", [1, 2]),
      },
      {
        pattern: /qualityInputsHash/,
        mutate: (r) => setNested(qualityShard(r), "qualityInputsHash", "e".repeat(64)),
      },
      {
        pattern: /ownedBytes/,
        mutate: (r) => setNested(qualityShard(r), "ownedBytes", 1),
      },
      {
        pattern: /wave/,
        mutate: (r) => setNested(qualityShard(r), "wave", 9),
      },
      {
        pattern: /mutationScore|shard counts/,
        mutate: (r) => setNested(qualityShard(r), "mutationScore", 90),
      },
    ];
    for (const entry of cases) {
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) entry.mutate(receipt);
        return receipt;
      });
      expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: entry.pattern });
    }

    const shard0Owned = (fixture.partition.shards[0] as MutationShardPartition["shards"][number]).files;
    const shard1Owned = (fixture.partition.shards[1] as MutationShardPartition["shards"][number]).files;
    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        const merged = [...new Set([...shard1Owned, shard0Owned[0] as string])].sort();
        setNested(qualityShard(receipt), "ownedFiles", merged);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /overlap/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        setNested(
          qualityShard(receipt),
          "ownedFiles",
          shard1Owned.filter((file) => file !== shard1Owned[0]),
        );
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /omits|ownedFiles union/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        setNested(qualityShard(receipt), "ownedFiles", [...new Set([...shard1Owned, "src/extra.ts"])].sort());
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /out-of-scope|extra file/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        const notMeasured = qualityShard(receipt).notMeasured as string[];
        setNested(qualityShard(receipt), "notMeasured", notMeasured.slice(0, -1));
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /notMeasured/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) setNested(qualityShard(receipt), "shardCount", 3);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /shardCount/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 0) setNested(receipt, "results", [{ gate: "G6", status: "fail", reason: "stale report" }]);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /failed|stale/i, kind: "incomplete-report" });
  });

  test("refuses CLI shard-leg/weights that disagree with shards and K greater than scope |S|", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    const weightsDisagree = await runSlowMergeCli(fixture, { extras: ["--shard-weights", "2,1"] });
    expect(weightsDisagree.code).toBe(1);
    expect(weightsDisagree.stderr).toMatch(/shardWeights|partitionDigest|ownedFiles/i);
    expect(weightsDisagree.receipt).toBe(slowMergedPath(fixture));

    writeSlowShards(fixture);
    const legDisagree = await runSlowMergeCli(fixture, { extras: ["--shard-leg", "linux-arm64"] });
    expect(legDisagree.code).toBe(1);
    expect(legDisagree.stderr).toMatch(/leg|partition/i);
    expect(legDisagree.receipt).toBe(slowMergedPath(fixture));

    writeSlowShards(fixture);
    const tooMany = await run(
      [
        "gate",
        "slow-merge",
        "--base",
        fixture.baseSha,
        "--shards",
        fixture.shardsDir,
        "--expected-shards",
        "5",
        "--receipt",
        ".superman-ci/too-many.json",
      ],
      { cwd: fixture.cwd, host: nodeHost(), env: fixture.env, now: () => FIXED_NOW_MS },
    );
    expect(tooMany.code).toBe(1);
    expect(tooMany.stderr).toMatch(/exceeds declared scope/i);
    const tooManyReceipt = JSON.parse(
      readFileSync(join(realpathSync(fixture.cwd), ".superman-ci", "too-many.json"), "utf8"),
    ) as Record<string, unknown>;
    expectSchemaValid(tooManyReceipt);
  });

  test("enforces inspectQualityRatchet refusals, proposed refresh floor, and tightening floor", async () => {
    const ticketProposed = setupSlowFixture({ k: 2, scenario: "proposed", branch: "ticket/slow-104" });
    writeSlowShards(ticketProposed);
    expectSlowRefusal(await runSlowMergeCli(ticketProposed), ticketProposed, {
      pattern: /spec-kind|baseline/i,
      kind: "policy-refusal",
    });

    const noDecision = setupSlowFixture({ k: 2, scenario: "proposed", includeDecision: false });
    writeSlowShards(noDecision);
    expectSlowRefusal(await runSlowMergeCli(noDecision), noDecision, {
      pattern: /decision/i,
      kind: "policy-refusal",
    });

    const sameRatchet = setupSlowFixture({ k: 2, scenario: "tightening", sameRatchet: true });
    writeSlowShards(sameRatchet);
    expectSlowRefusal(await runSlowMergeCli(sameRatchet), sameRatchet, {
      pattern: /refresh|tightening/i,
      kind: "policy-refusal",
    });

    const forged = setupSlowFixture({ k: 2, scenario: "proposed", candidateRatchetScore: 81 });
    writeSlowShards(forged);
    const forgedReceipt = expectSlowRefusal(await runSlowMergeCli(forged), forged, {
      pattern: /proposed|forged|measured/i,
      kind: "policy-refusal",
    });
    expect(forgedReceipt.quality).toMatchObject({
      ratchetOk: false,
      baseline: { mutationScore: 81 },
      score: 80,
      ratchetRefresh: { recorded: 81, approved: 50, measured: 80, gap: -1, Killed: 16, totalMutants: 20 },
    });

    const belowFloor = setupSlowFixture({ k: 2, scenario: "tightening", candidateRatchetScore: 90 });
    writeSlowShards(belowFloor);
    const belowReceipt = expectSlowRefusal(await runSlowMergeCli(belowFloor), belowFloor, {
      pattern: /below tightening floor/i,
      kind: "policy-refusal",
    });
    expect(belowReceipt.quality).toMatchObject({ ratchetOk: false, score: 80 });

    const lowered = setupSlowFixture({ k: 2, scenario: "tightening", candidateRatchetScore: 40 });
    writeSlowShards(lowered);
    expectSlowRefusal(await runSlowMergeCli(lowered), lowered, {
      pattern: /lowers approved floor/i,
      kind: "policy-refusal",
    });
  });

  test("applies the D27 baseline refresh floor and lowering/first-baseline gap limits in slow-merge", async () => {
    const above = setupSlowFixture({ k: 2, scenario: "proposed", candidateRatchetScore: 80 });
    writeSlowShards(above, (index, receipt) => {
      if (index === 1) {
        setSlowShardCounts(receipt, { ...slowShardCounts(), Killed: 9, Survived: 0, NoCoverage: 1 });
      }
      return receipt;
    });
    const aboveResult = await runSlowMergeCli(above);
    expect(aboveResult.code, aboveResult.stderr).toBe(0);
    const aboveReceipt = readSlowMerged(above);
    expectSchemaValid(aboveReceipt);
    expect(aboveReceipt.quality).toMatchObject({
      lane: "slow",
      mode: "proposed",
      ratchetOk: true,
      score: 85,
      baseline: { mutationScore: 80 },
      floor: { from: 50, to: 80, decision: "gate1#1" },
      ratchetRefresh: { recorded: 80, approved: 50, measured: 85, gap: 5, Killed: 17, totalMutants: 20 },
    });
    const aboveShardMerge = (aboveReceipt.quality as Record<string, unknown>).shardMerge as Record<string, unknown>;
    expect(aboveShardMerge).not.toHaveProperty("ratchetRefresh");
    expect(aboveShardMerge.mutationScore).toBe(85);

    const loweringOverApproved = setupSlowFixture({
      k: 2,
      scenario: "proposed",
      baseRatchetScore: 79.98,
      candidateRatchetScore: 79.95,
    });
    writeSlowShards(loweringOverApproved);
    const loweringOverApprovedReceipt = expectSlowRefusal(
      await runSlowMergeCli(loweringOverApproved),
      loweringOverApproved,
      {
        pattern: /forged baseline metric/i,
        kind: "policy-refusal",
      },
    );
    expect(loweringOverApprovedReceipt.quality).toMatchObject({
      ratchetOk: false,
      score: 80,
      baseline: { mutationScore: 79.95 },
      floor: { from: 79.98, to: 79.95, decision: "gate1#1" },
      ratchetRefresh: { recorded: 79.95, approved: 79.98, measured: 80, gap: 0.05, Killed: 16, totalMutants: 20 },
    });

    const lowered = setupSlowFixture({
      k: 2,
      scenario: "proposed",
      baseRatchetScore: 90,
      candidateRatchetScore: 79.95,
    });
    writeSlowShards(lowered);
    const loweredResult = await runSlowMergeCli(lowered);
    expect(loweredResult.code, loweredResult.stderr).toBe(0);
    const loweredReceipt = readSlowMerged(lowered);
    expectSchemaValid(loweredReceipt);
    expect(loweredReceipt.quality).toMatchObject({
      lane: "slow",
      mode: "proposed",
      ratchetOk: true,
      score: 80,
      baseline: { mutationScore: 79.95 },
      floor: { from: 90, to: 79.95, decision: "gate1#1" },
      ratchetRefresh: { recorded: 79.95, approved: 90, measured: 80, gap: 0.05, Killed: 16, totalMutants: 20 },
    });

    const loweredTooFar = setupSlowFixture({
      k: 2,
      scenario: "proposed",
      baseRatchetScore: 90,
      candidateRatchetScore: 79.8,
    });
    writeSlowShards(loweredTooFar);
    const loweredTooFarReceipt = expectSlowRefusal(await runSlowMergeCli(loweredTooFar), loweredTooFar, {
      pattern: /0\.10 points/i,
      kind: "policy-refusal",
    });
    expect(loweredTooFarReceipt.quality).toMatchObject({
      ratchetOk: false,
      score: 80,
      ratchetRefresh: { recorded: 79.8, approved: 90, measured: 80, gap: 0.2, Killed: 16, totalMutants: 20 },
    });

    const initialized = setupSlowFixture({ k: 2, scenario: "init", candidateRatchetScore: 79.95 });
    writeSlowShards(initialized);
    const initializedResult = await runSlowMergeCli(initialized);
    expect(initializedResult.code, initializedResult.stderr).toBe(0);
    const initializedReceipt = readSlowMerged(initialized);
    expectSchemaValid(initializedReceipt);
    expect(initializedReceipt.quality).toMatchObject({
      lane: "slow",
      mode: "proposed",
      ratchetOk: true,
      score: 80,
      baseline: { mutationScore: 79.95 },
      ratchetRefresh: { recorded: 79.95, approved: null, measured: 80, gap: 0.05, Killed: 16, totalMutants: 20 },
    });
    expect((initializedReceipt.quality as Record<string, unknown>).floor).toBeUndefined();

    const initializedTooFar = setupSlowFixture({ k: 2, scenario: "init", candidateRatchetScore: 79.8 });
    writeSlowShards(initializedTooFar);
    const initializedTooFarReceipt = expectSlowRefusal(await runSlowMergeCli(initializedTooFar), initializedTooFar, {
      pattern: /0\.10 points/i,
      kind: "policy-refusal",
    });
    expect(initializedTooFarReceipt.quality).toMatchObject({
      ratchetOk: false,
      score: 80,
      ratchetRefresh: { recorded: 79.8, approved: null, measured: 80, gap: 0.2, Killed: 16, totalMutants: 20 },
    });
  });

  test("refuses invalidating outcomes, bad count integers/sums, zero totals, aggregate overflow, missing counts, and G6 disagreement", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    for (const key of ["CompileError", "RuntimeError", "Ignored", "Pending"] as const) {
      const counts = { ...slowShardCounts(), [key]: 1 };
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) setSlowShardCounts(receipt, counts);
        return receipt;
      });
      expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
        pattern: new RegExp(`invalidating outcome ${key}`, "i"),
      });
    }
    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) setNested(qualityShard(receipt), "counts", { ...slowShardCounts(), Killed: -1 });
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /non-negative integer/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) setSlowShardCounts(receipt, { ...slowShardCounts(), Survived: 2 });
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /sum to totalMutants/i });

    const zeroCounts: ShardCounts = {
      Killed: 0,
      Survived: 0,
      NoCoverage: 0,
      Timeout: 0,
      CompileError: 0,
      RuntimeError: 0,
      Ignored: 0,
      Pending: 0,
      excluded: 1,
      totalMutants: 0,
    };
    writeSlowShards(fixture, (_index, receipt) => {
      setSlowShardCounts(receipt, zeroCounts);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /totalMutants must be positive/i });

    const overflowCounts: ShardCounts = { ...slowShardCounts(), excluded: Number.MAX_SAFE_INTEGER };
    writeSlowShards(fixture, (_index, receipt) => {
      setSlowShardCounts(receipt, overflowCounts);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /overflow/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        const q = qualityShard(receipt);
        delete q.counts;
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /missing shard report counts/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        const results = receipt.results as Array<Record<string, unknown>>;
        const g6 = results[0] as Record<string, unknown>;
        setNested(g6, "rawCounts", { ...slowShardCounts(), Killed: 9 });
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /rawCounts/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        const results = receipt.results as Array<Record<string, unknown>>;
        setNested(results[0] as Record<string, unknown>, "score", 99);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /G6 score|score/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        const results = receipt.results as Array<Record<string, unknown>>;
        setNested(results[0] as Record<string, unknown>, "notMeasured", ["src/stale.ts"]);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /notMeasured/i });
  });

  test("refuses missing, unresolved, duplicated, mismatched, or undeclared critical acceptance evidence", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    const cases: Array<{
      pattern: RegExp;
      mutate: (shard: Record<string, unknown>) => void;
    }> = [
      {
        pattern: /missing critical acceptance case IDs/i,
        mutate: (shard) => {
          delete shard.criticalCaseIds;
        },
      },
      {
        pattern: /missing critical acceptance case id/i,
        mutate: (shard) => {
          const ids = shard.criticalCaseIds as string[];
          setNested(shard, "criticalCaseIds", ids.slice(1));
        },
      },
      {
        pattern: /unresolved/i,
        mutate: (shard) => {
          const casesList = shard.criticalCases as Array<Record<string, unknown>>;
          setNested(casesList[0] as Record<string, unknown>, "status", "fail");
        },
      },
      {
        pattern: /duplicate critical acceptance case/i,
        mutate: (shard) => {
          const casesList = shard.criticalCases as Array<Record<string, unknown>>;
          casesList.push(structuredClone(casesList[0] as Record<string, unknown>));
        },
      },
      {
        pattern: /mismatched/i,
        mutate: (shard) => {
          const casesList = shard.criticalCases as Array<Record<string, unknown>>;
          setNested(casesList[0] as Record<string, unknown>, "case", "test/other.test.ts");
        },
      },
      {
        pattern: /missing critical acceptance case/i,
        mutate: (shard) => {
          const casesList = shard.criticalCases as Array<Record<string, unknown>>;
          casesList.shift();
        },
      },
      {
        pattern: /undeclared critical acceptance case/i,
        mutate: (shard) => {
          const casesList = shard.criticalCases as Array<Record<string, unknown>>;
          casesList.push({ id: "undeclared-case", case: "test/x.test.ts", runner: "vitest", status: "pass" });
        },
      },
    ];
    for (const entry of cases) {
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) entry.mutate(qualityShard(receipt));
        return receipt;
      });
      expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
        pattern: entry.pattern,
        kind: "critical-survivor",
      });
    }
  });

  test("refuses tightening changedLine provenance gaps, delete-only inclusion, unowned claims, and missing provenance flags", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "tightening" });
    const ownerOf = (file: string): number => fixture.partition.shards.findIndex((shard) => shard.files.includes(file));
    const ownerA = ownerOf("src/a.ts");
    const ownerNew = ownerOf("src/new.ts");
    const ownerDeleteOnly = ownerOf("src/b.ts");
    const notOwnerA = ownerA === 0 ? 1 : 0;

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) setNested(qualityShard(receipt), "changedLineChecked", false);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /changedLineChecked/i });
    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) setNested(qualityShard(receipt), "changedLineBlockingSurvivors", 1);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /changedLineBlockingSurvivors/i });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === ownerA) setNested(qualityShard(receipt), "changedOwnedFiles", []);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /changedOwnedFiles|incomplete|missing/i,
    });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === ownerNew) setNested(qualityShard(receipt), "newOwnedFiles", []);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /newOwnedFiles|incomplete|missing/i,
    });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === ownerDeleteOnly) {
        const changed = qualityShard(receipt).changedOwnedFiles as string[];
        setNested(qualityShard(receipt), "changedOwnedFiles", [...new Set([...changed, "src/b.ts"])].sort());
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /changedOwnedFiles|unexpected|changed file/i,
    });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === notOwnerA) {
        setNested(qualityShard(receipt), "changedOwnedFiles", ["src/a.ts"]);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /changedOwnedFiles contains unowned file src\/a\.ts/,
    });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        setNested(qualityShard(receipt), "newOwnedFiles", ["src/c.ts"]);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: /newOwnedFiles|unexpected/i });
  });

  test("measures own whole-tree inputIntegrity: dirty before merge and mutated during merge fail closed", async () => {
    const dirty = setupSlowFixture({ k: 2 });
    writeSlowShards(dirty);
    writeFileSync(join(dirty.cwd, "dirty-untracked.txt"), "dirty", "utf8");
    const dirtyReceipt = expectSlowRefusal(await runSlowMergeCli(dirty), dirty, {
      pattern: /dirty|inputIntegrity/i,
      kind: "policy-refusal",
    });
    expect(dirtyReceipt.inputIntegrity).toMatchObject({
      status: "fail",
      scope: "whole-tree",
      reason: expect.stringMatching(/dirty/i),
    });

    const mutated = setupSlowFixture({ k: 2 });
    writeSlowShards(mutated);
    let calls = 0;
    const result = await run(slowMergeArgs(mutated), {
      cwd: mutated.cwd,
      host: nodeHost(),
      env: mutated.env,
      now: () => {
        calls += 1;
        if (calls === 2) writeFileSync(join(mutated.cwd, "mutated-during-merge.txt"), "x", "utf8");
        return FIXED_NOW_MS;
      },
    });
    const mutatedReceipt = expectSlowRefusal(result, mutated, {
      pattern: /mutated|inputIntegrity/i,
      kind: "policy-refusal",
    });
    expect(mutatedReceipt.inputIntegrity).toMatchObject({
      status: "fail",
      scope: "whole-tree",
      reason: expect.stringMatching(/mutated/i),
    });
  });

  test("refuses an own Deno runtimeIdentity with a non-real nodeHost probe", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    const binDir = mkdtempSync(join(tmpdir(), "superman-slow-fake-node-"));
    tempDirs.push(binDir);
    const fakeNode = join(binDir, "node");
    writeFileSync(fakeNode, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo v26.5.0; else echo object; fi\n', "utf8");
    chmodSync(fakeNode, 0o755);
    const fakeDeno = join(binDir, "deno");
    writeFileSync(fakeDeno, "deno-binary", "utf8");
    const runtimeHolder = globalThis as unknown as Record<string, unknown>;
    const previousDeno = runtimeHolder.Deno;
    let result: RunResult;
    try {
      runtimeHolder.Deno = {
        version: { deno: "2.9.9", v8: "14.2.231.9", typescript: "5.9.2" },
        execPath: () => fakeDeno,
        mainModule: "file:///repo/src/main.ts",
        build: { standalone: false },
        permissions: { querySync: () => ({ state: "prompt" }) },
      };
      result = await runSlowMergeCli(fixture, {
        env: { ...fixture.env, SUPERMAN_NODE_BIN: fakeNode },
      });
    } finally {
      if (previousDeno === undefined) delete runtimeHolder.Deno;
      else runtimeHolder.Deno = previousDeno;
    }
    const receipt = expectSlowRefusal(result, fixture, {
      pattern: /nodeHost|runtimeIdentity/i,
      kind: "policy-refusal",
    });
    expect(receipt.quality).toBeUndefined();
  });

  test("direct runSlowMerge validates options before Git and emits a receipt only for verification refusals", async () => {
    for (const expectedShards of [0, -1, 1.5, Number.NaN, MAX_EXPECTED_SHARDS + 1, Number.MAX_SAFE_INTEGER]) {
      const { host, calls } = responderHost([], "/nonexistent");
      const rejected = await runSlowMerge({
        cwd: "/nonexistent",
        shards: "shards",
        expectedShards,
        receipt: ".superman-ci/merged.json",
        host,
        env: {},
      });
      expect(rejected.code).toBe(2);
      expect(rejected.stderr).toContain("--expected-shards");
      expect(rejected.receipt).toBeUndefined();
      expect(calls).toHaveLength(0);
    }
    for (const options of [
      { shardLegOrder: ["macos-arm64"] },
      { shardLegOrder: ["darwin-arm64", "linux-x64", "linux-arm64"] },
      { shardWeights: [1, 0] },
      { shardWeights: [1] },
    ]) {
      const { host, calls } = responderHost([], "/nonexistent");
      const rejected = await runSlowMerge({
        cwd: "/nonexistent",
        shards: "shards",
        expectedShards: 2,
        receipt: ".superman-ci/merged.json",
        host,
        env: {},
        ...options,
      });
      expect(rejected.code).toBe(2);
      expect(rejected.receipt).toBeUndefined();
      expect(calls).toHaveLength(0);
    }
    for (const options of [
      { shardLegOrder: "linux-x64" as unknown as readonly string[] },
      { shardWeights: "1,1" as unknown as readonly number[] },
    ]) {
      const { host, calls } = responderHost([], "/nonexistent");
      const rejected = await runSlowMerge({
        cwd: "/nonexistent",
        shards: "shards",
        expectedShards: 2,
        receipt: ".superman-ci/merged.json",
        host,
        env: {},
        ...options,
      });
      expect(rejected.code).toBe(2);
      expect(rejected.stderr).toMatch(
        /--shard-(?:leg must be a list of canonical legs|weights must be a list of positive finite numbers)/,
      );
      expect(rejected.receipt).toBeUndefined();
      expect(calls).toHaveLength(0);
    }
    for (const options of [{ shards: "" }, { receipt: "" }, { shards: "bad\u0001path" }]) {
      const { host, calls } = responderHost([], "/nonexistent");
      const rejected = await runSlowMerge({
        cwd: "/nonexistent",
        shards: "shards",
        expectedShards: 2,
        receipt: ".superman-ci/merged.json",
        host,
        env: {},
        ...options,
      });
      expect(rejected.code).toBe(2);
      expect(rejected.stderr).toContain("unsafe path");
      expect(calls).toHaveLength(0);
    }
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    const result = await runSlowMerge({
      cwd: fixture.cwd,
      base: fixture.baseSha,
      shards: fixture.shardsDir,
      expectedShards: 2,
      receipt: ".superman-ci/merged.json",
      host: nodeHost(),
      env: fixture.env,
      now: () => new Date(FIXED_NOW_MS),
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.receipt).toBe(slowMergedPath(fixture));
    expectSchemaValid(readSlowMerged(fixture));
  });
});

describe("superman gate slow-merge mutation coverage", () => {
  test("validates strict slow shard filenames, index bounds, filename alignment, and entry inspection", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    const reset = (): void => writeSlowShards(fixture);
    reset();
    writeFileSync(join(fixture.shardsDir, "xg6-slow-shard-0.json"), "{}", "utf8");
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /unexpected extra file xg6-slow-shard-0\.json/,
    });
    reset();
    writeFileSync(join(fixture.shardsDir, "g6-slow-shard-2.json.bak"), JSON.stringify(fixture.receipts[0]), "utf8");
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /unexpected extra file g6-slow-shard-2\.json\.bak/,
    });
    reset();
    writeFileSync(join(fixture.shardsDir, "g6-slow-shard-1abc.json"), "{}", "utf8");
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /unexpected extra file g6-slow-shard-1abc\.json/,
    });
    reset();
    writeFileSync(join(fixture.shardsDir, "g6-slow-shard-2.json"), JSON.stringify(fixture.receipts[0]), "utf8");
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /extra shard file g6-slow-shard-2\.json with shard index 2 \(expected 0\.\.1\)/,
    });
    reset();
    writeFileSync(join(fixture.shardsDir, "g6-slow-shard-0.json"), JSON.stringify(fixture.receipts[1]), "utf8");
    writeFileSync(join(fixture.shardsDir, "g6-slow-shard-1.json"), JSON.stringify(fixture.receipts[0]), "utf8");
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /slow shard file g6-slow-shard-0\.json shardIndex 1 does not match filename index 0/,
    });
    reset();
    chmodSync(fixture.shardsDir, 0o444);
    try {
      const inspected = await runSlowMergeCli(fixture);
      expect(inspected.code).toBe(2);
      expect(inspected.stderr).toMatch(/gate slow-merge: cannot inspect shard entry g6-slow-shard-0\.json: /);
      expect(inspected.receipt).toBeUndefined();
    } finally {
      chmodSync(fixture.shardsDir, 0o755);
    }
  });

  test("validates critical evidence when policy declares no critical cases or IDs are malformed, duplicated, or undeclared", async () => {
    const ids = CRITICAL_CASES.map((item) => item.id);
    const emptyPolicy = setupSlowFixture({ k: 2, critical: [] });
    const resetEmpty = (mutate: (shard: Record<string, unknown>) => void): void => {
      writeSlowShards(emptyPolicy, (_index, receipt) => {
        mutate(qualityShard(receipt));
        return receipt;
      });
    };
    resetEmpty((shard) => {
      delete shard.criticalCases;
      delete shard.criticalCaseIds;
    });
    await expectSlowPass(emptyPolicy);
    resetEmpty((shard) => {
      delete shard.criticalCases;
      shard.criticalCaseIds = [];
    });
    await expectSlowPass(emptyPolicy);
    const emptyRefusals: Array<[RegExp, (shard: Record<string, unknown>) => void]> = [
      [
        /undeclared critical acceptance case id x/,
        (s) => {
          delete s.criticalCases;
          s.criticalCaseIds = ["x"];
        },
      ],
      [
        /critical acceptance case IDs must be a string array/,
        (s) => {
          delete s.criticalCases;
          s.criticalCaseIds = "bad";
        },
      ],
      [
        /critical acceptance case IDs must be a string array/,
        (s) => {
          delete s.criticalCases;
          s.criticalCaseIds = [""];
        },
      ],
      [
        /critical acceptance case IDs must be a string array/,
        (s) => {
          delete s.criticalCases;
          s.criticalCaseIds = [1];
        },
      ],
      [
        /critical acceptance case IDs must be a string array/,
        (s) => {
          delete s.criticalCases;
          s.criticalCaseIds = [{ length: 1 }];
        },
      ],
    ];
    for (const [pattern, mutate] of emptyRefusals) {
      resetEmpty(mutate);
      expectSlowRefusal(await runSlowMergeCli(emptyPolicy), emptyPolicy, { pattern, kind: "critical-survivor" });
    }
    resetEmpty((shard) => {
      shard.criticalCases = [];
      delete shard.criticalCaseIds;
    });
    await expectSlowPass(emptyPolicy);
    resetEmpty((shard) => {
      shard.criticalCases = [];
      shard.criticalCaseIds = ["x"];
    });
    expectSlowRefusal(await runSlowMergeCli(emptyPolicy), emptyPolicy, {
      pattern: /undeclared critical acceptance case id x/,
      kind: "critical-survivor",
    });

    const fixture = setupSlowFixture({ k: 2 });
    const reset = (mutate: (shard: Record<string, unknown>) => void): void => {
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) mutate(qualityShard(receipt));
        return receipt;
      });
    };
    const refusedIds: Array<[RegExp, unknown]> = [
      [/critical acceptance case IDs must be a string array/, "bad"],
      [/critical acceptance case IDs must be a string array/, [1]],
      [/critical acceptance case IDs must be a string array/, [""]],
      [/critical acceptance case IDs must be a string array/, [{ length: 1 }]],
      [/duplicate critical acceptance case id policy-selection-and-result-completeness/, [...ids, ids[0]]],
      [/undeclared critical acceptance case id extra/, [...ids, "extra"]],
    ];
    for (const [pattern, criticalCaseIds] of refusedIds) {
      reset((shard) => {
        shard.criticalCaseIds = criticalCaseIds;
      });
      expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern, kind: "critical-survivor" });
    }
  });

  test("enforces slow shard metadata, counts, weights, deadlines, and optional fields", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture, (_index, receipt) => {
      const shard = qualityShard(receipt);
      shard.totalMutants = 10;
      shard.excluded = 0;
      delete shard.ownedBytes;
      delete shard.wave;
      delete receipt.exitCode;
      const results = receipt.results as Array<Record<string, unknown>>;
      results.push({ gate: "G8", status: "pass" });
      return receipt;
    });
    await expectSlowPass(fixture);

    const cases: Array<{ pattern: RegExp; mutate: (shard: Record<string, unknown>) => void }> = [
      { pattern: /shardWeights null disagrees/, mutate: (shard) => setNested(shard, "shardWeights", null) },
      { pattern: /shardWeights \[1\] disagrees/, mutate: (shard) => setNested(shard, "shardWeights", [1]) },
      {
        pattern: /totalMutants disagrees with quality\.shard counts/,
        mutate: (shard) => setNested(shard, "totalMutants", 11),
      },
      { pattern: /excluded disagrees with quality\.shard counts/, mutate: (shard) => setNested(shard, "excluded", 1) },
      {
        pattern: /deadlineMs must be strictly below 3600000/,
        mutate: (shard) => setNested(shard, "deadlineMs", 60 * 60_000),
      },
      {
        pattern: /quality\.shard\.notMeasured must be sorted and unique/,
        mutate: (shard) => setNested(shard, "notMeasured", ["src/z.ts", "src/a.ts"]),
      },
    ];
    for (const entry of cases) {
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) entry.mutate(qualityShard(receipt));
        return receipt;
      });
      expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern: entry.pattern });
    }

    for (const pattern of [/exactly one passing G6/i]) {
      for (const results of [
        [{ gate: "G8", status: "pass" }],
        [
          { gate: "G6", status: "pass" },
          { gate: "G6", status: "pass" },
        ],
        [{ gate: "G6", status: "n/a" }],
      ]) {
        writeSlowShards(fixture, (index, receipt) => {
          if (index === 1) setNested(receipt, "results", results);
          return receipt;
        });
        expectSlowRefusal(await runSlowMergeCli(fixture), fixture, { pattern });
      }
    }

    const verdictCases: Array<{
      verdict: string;
      results: Array<Record<string, unknown>>;
      stderr: string;
    }> = [
      {
        verdict: "fail",
        results: [
          { gate: "G8", status: "pass", reason: "earlier pass" },
          { gate: "G6", status: "fail", kind: "incomplete-report", reason: "shard timed out" },
        ],
        stderr: "G6: slow merge incomplete: slow shard 1 failed or cancelled: shard timed out\n",
      },
      {
        verdict: "fail",
        results: [{ gate: "G6", status: "deferred", reason: "waiting capacity" }],
        stderr: "G6: slow merge incomplete: slow shard 1 failed or cancelled: waiting capacity\n",
      },
      {
        verdict: "pass",
        results: [{ gate: "G6", status: "pass" }],
        stderr: "G6: slow merge incomplete: slow shard 1 must record verdict partial-feedback, not pass: pass\n",
      },
    ];
    for (const entry of verdictCases) {
      writeSlowShards(fixture, (index, receipt) => {
        if (index === 1) {
          setNested(receipt, "verdict", entry.verdict);
          setNested(receipt, "results", entry.results);
        }
        return receipt;
      });
      const result = await runSlowMergeCli(fixture);
      expectSlowRefusal(result, fixture, { pattern: /verdict|failed or cancelled/i });
      expect(result.stderr).toBe(entry.stderr);
    }
  });
});

describe("superman gate slow-merge mutation coverage provenance and git behavior", () => {
  test("enforces ownership partitions, runtime fingerprints, tightening lists, and tool consensus", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "tightening" });
    const shard0Owned = (fixture.partition.shards[0] as MutationShardPartition["shards"][number]).files;
    const shard1Owned = (fixture.partition.shards[1] as MutationShardPartition["shards"][number]).files;
    const swapA = shard0Owned[0] as string;
    const swapB = shard1Owned[0] as string;
    const swapped0 = [...shard0Owned.filter((file) => file !== swapA), swapB].sort();
    const swapped1 = [...shard1Owned.filter((file) => file !== swapB), swapA].sort();
    writeSlowShards(fixture, (index, receipt) => {
      const shard = qualityShard(receipt);
      const owned = index === 0 ? swapped0 : swapped1;
      setNested(shard, "ownedFiles", owned);
      setNested(shard, "changedOwnedFiles", fixture.expectedChanged.filter((file) => owned.includes(file)).sort());
      setNested(shard, "newOwnedFiles", fixture.expectedAdded.filter((file) => owned.includes(file)).sort());
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /ownedFiles do not match the recomputed/,
    });

    writeSlowShards(fixture, (index, receipt) => {
      if (index !== 1) return receipt;
      const shard = qualityShard(receipt);
      const original = shard.notMeasured as string[];
      const truncated = original.slice(0, -1);
      setNested(shard, "notMeasured", truncated);
      const results = receipt.results as Array<Record<string, unknown>>;
      setNested(results[0] as Record<string, unknown>, "notMeasured", [...truncated]);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /notMeasured does not complement ownedFiles/,
    });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) setNested(runtimeIdentityOf(receipt), "typescript", "5.9.3");
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /runtimeIdentity profile disagrees with shard 0/,
    });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        setNested(qualityShard(receipt), "changedOwnedFiles", ["src/b.ts", "src/a.ts"]);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /changedOwnedFiles must be sorted and unique/,
    });

    writeSlowShards(fixture, (index, receipt) => {
      if (index === 1) {
        setNested(qualityShard(receipt), "newOwnedFiles", ["src/new.ts", "src/a.ts"]);
      }
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /newOwnedFiles must be sorted and unique/,
    });

    const ownerNew = fixture.partition.shards.findIndex((shard) => shard.files.includes("src/new.ts"));
    const otherOwner = ownerNew === 0 ? 1 : 0;
    writeSlowShards(fixture, (index, receipt) => {
      if (index === otherOwner) setNested(qualityShard(receipt), "newOwnedFiles", ["src/new.ts"]);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /newOwnedFiles contains unowned file src\/new\.ts/,
    });

    const ownerOwned = (fixture.partition.shards[ownerNew] as MutationShardPartition["shards"][number]).files;
    const ownedNotNew = ownerOwned.find((file) => file !== "src/new.ts") as string;
    writeSlowShards(fixture, (index, receipt) => {
      if (index === ownerNew) setNested(qualityShard(receipt), "newOwnedFiles", [ownedNotNew]);
      return receipt;
    });
    expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /newOwnedFiles contains unexpected new file/,
    });

    const toolsFixture = setupSlowFixture({ k: 2, scenario: "tightening" });
    writeSlowShards(toolsFixture, (index, receipt) => {
      const tools = receipt.tools as Record<string, unknown>;
      if (index === 0) tools.trivy = "0.77.0";
      if (index === 1) tools.trivy = "0.76.0";
      return receipt;
    });
    await expectSlowPass(toolsFixture);
  });

  test("orders missing tightening provenance deterministically from repository trees", async () => {
    const before = {
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 2;\n",
      "src/c.ts": "export const c = 3;\n",
    };
    const after = {
      "src/a.ts": "export const a = 1;\nexport const aa = 2;\n",
      "src/b.ts": "export const b = 2;\nexport const bb = 3;\n",
      "src/c.ts": "export const c = 3;\n",
      "src/new-a.ts": "export const na = 4;\n",
      "src/new-b.ts": "export const nb = 5;\n",
    };
    const fixture = setupSlowFixture({
      k: 2,
      scenario: "tightening",
      sourcesBefore: before,
      sourcesAfter: after,
      expectedChanged: ["src/a.ts", "src/b.ts"],
      expectedAdded: ["src/new-a.ts", "src/new-b.ts"],
    });
    const rule = (items: string[]): FakeGitRule[] => [
      { match: `ls-tree -r --name-only -z ${fixture.sha}`, nulItems: items },
    ];
    writeSlowShards(fixture, (_index, receipt) => {
      setNested(qualityShard(receipt), "changedOwnedFiles", []);
      return receipt;
    });
    const changedEnv = fakeGitEnv(
      fixture.env,
      rule(["src/b.ts", "src/new-b.ts", "src/new-a.ts", "src/a.ts", "src/c.ts"]),
    );
    expectSlowRefusal(await runSlowMergeCli(fixture, { env: changedEnv }), fixture, {
      pattern: /tightening changedOwnedFiles incomplete; missing src\/a\.ts, src\/b\.ts$/m,
    });

    writeSlowShards(fixture, (_index, receipt) => {
      setNested(qualityShard(receipt), "newOwnedFiles", []);
      return receipt;
    });
    const addedEnv = fakeGitEnv(
      fixture.env,
      rule(["src/new-b.ts", "src/new-a.ts", "src/a.ts", "src/b.ts", "src/c.ts"]),
    );
    expectSlowRefusal(await runSlowMergeCli(fixture, { env: addedEnv }), fixture, {
      pattern: /tightening newOwnedFiles incomplete; missing src\/new-a\.ts, src\/new-b\.ts$/m,
    });
  });

  test("derives the tightening base from merge-base and refuses git failures", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "tightening" });
    writeSlowShards(fixture);
    const evaluatedBase = fakeGitEnv(fixture.env, [{ match: "merge-base", stdout: `${fixture.sha}\n` }]);
    expectSlowRefusal(await runSlowMergeCli(fixture, { env: evaluatedBase }), fixture, {
      pattern: /contains unexpected (?:changed|new) file/,
    });
    const failedBase = fakeGitEnv(fixture.env, [{ match: "merge-base", stdout: "ignored\n", status: 1 }]);
    expectSlowRefusal(await runSlowMergeCli(fixture, { env: failedBase }), fixture, {
      pattern: /merge-base could not be resolved/,
      kind: "incomplete-report",
    });
    const whitespaceBase = fakeGitEnv(fixture.env, [{ match: "merge-base", stdout: " \n" }]);
    expectSlowRefusal(await runSlowMergeCli(fixture, { env: whitespaceBase }), fixture, {
      pattern: /merge-base could not be resolved/,
      kind: "incomplete-report",
    });
    const overflowBase = fakeGitEnv(fixture.env, [{ match: "merge-base", overflow: true }]);
    const overflow = await runSlowMergeCli(fixture, { env: overflowBase });
    expect(overflow.code).toBe(2);
    expect(overflow.stderr).toMatch(/gate slow-merge: git merge-base: spawn git ENOBUFS/);
    expect(overflow.receipt).toBeUndefined();
  });

  test("refuses policy load failures, tool-error inspection, and unwanted tightening derivation", async () => {
    const missingProfiles = setupSlowFixture({
      k: 2,
      scenario: "proposed",
      sharedOverrides: { ".superman/ci/execution-profiles.json": null },
    });
    writeSlowShards(missingProfiles);
    const receipt = expectSlowRefusal(await runSlowMergeCli(missingProfiles), missingProfiles, {
      pattern: /execution-profiles\.json is missing/,
      kind: "policy-refusal",
    });
    expect(receipt).toMatchObject({
      baseSha: missingProfiles.baseSha,
      headSha: missingProfiles.sha,
      branch: missingProfiles.branch,
    });

    const inspectionFixture = setupSlowFixture({ k: 2, scenario: "proposed" });
    writeSlowShards(inspectionFixture);
    const failedTreeEnv = fakeGitEnv(inspectionFixture.env, [{ match: "ls-tree -r -z", status: 1 }]);
    const inspectionFailure = await runSlowMergeCli(inspectionFixture, { env: failedTreeEnv });
    expect(inspectionFailure.code).toBe(2);
    expect(inspectionFailure.stderr).toMatch(/gate slow-merge: G6: failed to read Git tree at /);
    expect(inspectionFailure.receipt).toBeUndefined();

    const proposedFixture = setupSlowFixture({ k: 2, scenario: "proposed" });
    writeSlowShards(proposedFixture);
    const diffEnv = fakeGitEnv(proposedFixture.env, [{ match: "diff --name-only", status: 1 }]);
    await expectSlowPass(proposedFixture, { env: diffEnv });
  });
});

describe("superman gate slow-merge mutation coverage runtime and CLI", () => {
  test("refuses unsupported own runtime platforms while preserving process globals", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    const savedPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    const savedArch = Object.getOwnPropertyDescriptor(process, "arch");
    try {
      Object.defineProperty(process, "platform", { value: "aix", configurable: true });
      Object.defineProperty(process, "arch", { value: "ppc64", configurable: true });
      expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
        pattern: /runtime platform aix-ppc64 is not a supported self-hosted leg/,
        kind: "policy-refusal",
      });
    } finally {
      if (savedPlatform) Object.defineProperty(process, "platform", savedPlatform);
      if (savedArch) Object.defineProperty(process, "arch", savedArch);
    }
  });

  test("refuses own deno runtime without a probed node version", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    const binDir = mkdtempSync(join(tmpdir(), "superman-slow-bad-node-"));
    tempDirs.push(binDir);
    const fakeNode = join(binDir, "node");
    writeFileSync(fakeNode, "#!/bin/sh\nexit 1\n", "utf8");
    chmodSync(fakeNode, 0o755);
    const result = await withFakeDenoRuntime(() =>
      runSlowMergeCli(fixture, { env: { ...fixture.env, SUPERMAN_NODE_BIN: fakeNode } }),
    );
    expectSlowRefusal(result, fixture, {
      pattern: /own runtimeIdentity requires real nodeHost evidence/,
      kind: "policy-refusal",
    });
  });

  test("treats each GitHub CI signal independently and resolves the push branch without HEAD_REF", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    const signals: Array<Record<string, string | undefined>> = [
      { GITHUB_ACTIONS: "true" },
      { GITHUB_EVENT_PATH: "/nonexistent/event.json" },
      { GITHUB_EVENT_NAME: "pull_request" },
      { GITHUB_EVENT_NAME: "push" },
    ];
    for (const signal of signals) {
      expectSlowRefusal(await runSlowMergeCli(fixture, { env: { ...fixture.env, ...signal } }), fixture, {
        pattern: /missing CI pull-request identity evidence/,
        kind: "policy-refusal",
      });
    }

    const pushFixture = setupSlowFixture({ k: 2, branch: "main", scenario: "proposed" });
    writeSlowShards(pushFixture);
    detachHead(pushFixture.cwd);
    const defaultDetachedEnv: Record<string, string | undefined> = {
      ...pushFixture.env,
      HEAD_REF: undefined,
      GITHUB_HEAD_REF: undefined,
      GITHUB_REF: "refs/heads/main",
    };
    const pushReceipt = expectSlowRefusal(
      await runSlowMergeCli(pushFixture, {
        env: {
          ...defaultDetachedEnv,
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "push",
          GITHUB_SHA: pushFixture.sha,
        },
      }),
      pushFixture,
      { pattern: /cannot classify PR kind: branch "main"/, kind: "policy-refusal" },
    );
    expect(pushReceipt).toMatchObject({
      baseSha: pushFixture.baseSha,
      headSha: pushFixture.sha,
      branch: "main",
    });

    const nonPushReceipt = expectSlowRefusal(
      await runSlowMergeCli(pushFixture, {
        env: { ...defaultDetachedEnv, GITHUB_EVENT_NAME: "workflow_dispatch" },
      }),
      pushFixture,
      { pattern: /cannot classify PR kind: Unknown PR kind for branch ""/ },
    );
    expect(nonPushReceipt.branch).toBeUndefined();

    const headRefFixture = setupSlowFixture({ k: 2, scenario: "proposed" });
    writeSlowShards(headRefFixture);
    detachHead(headRefFixture.cwd);
    await expectSlowPass(headRefFixture, {
      env: { ...headRefFixture.env, GITHUB_HEAD_REF: undefined },
    });
  });

  test("reports positive elapsed durations for success and failure receipts", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    let reads = 0;
    const receipt = await expectSlowPass(fixture, {
      now: () => {
        reads += 1;
        return reads === 1 ? FIXED_NOW_MS : FIXED_NOW_MS + 2500;
      },
    });
    expect(receipt.durationMs).toBe(2500);
    expect(receipt.startedAt).toBe(new Date(FIXED_NOW_MS).toISOString());

    const failing = setupSlowFixture({ k: 2 });
    writeSlowShards(failing);
    rmSync(join(failing.shardsDir, "g6-slow-shard-1.json"));
    reads = 0;
    const failure = await runSlowMergeCli(failing, {
      now: () => {
        reads += 1;
        return reads === 1 ? FIXED_NOW_MS : FIXED_NOW_MS + 3500;
      },
    });
    const failedReceipt = expectSlowRefusal(failure, failing, { pattern: /missing shard 1 of 2/ });
    expect(failedReceipt.durationMs).toBe(3500);
    expect(failedReceipt.startedAt).toBe(new Date(FIXED_NOW_MS).toISOString());
  });

  test("turns receipt write failures into exit code 2 for success and failure receipts", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    let successCalls = 0;
    const successResult = await runSlowMergeCli(fixture, {
      now: () => {
        successCalls += 1;
        if (successCalls === 2) mkdirSync(slowMergedPath(fixture), { recursive: true });
        return FIXED_NOW_MS + 1000;
      },
    });
    expect(successResult.code).toBe(2);
    expect(successResult.stdout).toBe("");
    expect(successResult.stderr).toMatch(/gate slow-merge: cannot write receipt: /);
    expect(successResult.receipt).toBeUndefined();

    const failing = setupSlowFixture({ k: 2 });
    writeSlowShards(failing);
    rmSync(join(failing.shardsDir, "g6-slow-shard-1.json"));
    let failureCalls = 0;
    const failureResult = await runSlowMergeCli(failing, {
      now: () => {
        failureCalls += 1;
        if (failureCalls === 2) mkdirSync(slowMergedPath(failing), { recursive: true });
        return FIXED_NOW_MS + 1000;
      },
    });
    expect(failureResult.code).toBe(2);
    expect(failureResult.stdout).toBe("");
    expect(failureResult.stderr).toMatch(/gate slow-merge: cannot write receipt: /);
    expect(failureResult.receipt).toBeUndefined();
  });

  test("rethrows unexpected clock and receipt-path errors to the CLI guard", async () => {
    const fixture = setupSlowFixture({ k: 2 });
    writeSlowShards(fixture);
    let calls = 0;
    const clockFailure = await runSlowMergeCli(fixture, {
      now: () => {
        calls += 1;
        if (calls === 2) throw new Error("clock failure");
        return FIXED_NOW_MS;
      },
    });
    expect(clockFailure.code).toBe(2);
    expect(clockFailure.stdout).toBe("");
    expect(clockFailure.stderr).toBe("gate slow-merge: tool failure\n");
    expect(clockFailure.receipt).toBeUndefined();

    const lockedFixture = setupSlowFixture({ k: 2 });
    writeSlowShards(lockedFixture);
    const lockedDir = join(lockedFixture.cwd, "locked");
    mkdirSync(lockedDir);
    chmodSync(lockedDir, 0o000);
    try {
      const receiptFailure = await run(
        [
          "gate",
          "slow-merge",
          "--base",
          lockedFixture.baseSha,
          "--shards",
          lockedFixture.shardsDir,
          "--expected-shards",
          "2",
          "--receipt",
          "locked/merged.json",
        ],
        { cwd: lockedFixture.cwd, host: nodeHost(), env: lockedFixture.env, now: () => FIXED_NOW_MS },
      );
      expect(receiptFailure.code).toBe(2);
      expect(receiptFailure.stdout).toBe("");
      expect(receiptFailure.stderr).toBe("gate slow-merge: tool failure\n");
      expect(receiptFailure.receipt).toBeUndefined();
    } finally {
      chmodSync(lockedDir, 0o755);
    }
  });

  test("accepts tightening score equal to the candidate floor", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "tightening", candidateRatchetScore: 80 });
    writeSlowShards(fixture);
    const receipt = await expectSlowPass(fixture);
    expect(receipt.quality).toMatchObject({
      lane: "slow",
      mode: "tightening",
      ratchetOk: true,
      score: 80,
    });
  });
});

describe("superman gate slow-merge mutation coverage branch classification and dirty CI identity", () => {
  test("classifies configured ticket templates, chores, unknown branches, and main branches", async () => {
    const configDocument = JSON.parse(
      configTemplate({
        appId: 42,
        appSlug: "acme-agent",
        approver: "octo",
        repo: "acme/widgets",
        requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "g6-slow", app: "github-actions" }],
      }),
    ) as Record<string, unknown>;
    configDocument.branches = { spec: "spec/{slug}", ticket: "ticket/{slug}-{nn}.x" };
    const customTicket = setupSlowFixture({
      k: 2,
      scenario: "tightening",
      branch: "ticket/slow-104.x",
      sharedOverrides: { "superman.config.json": JSON.stringify(configDocument, null, 2) },
    });
    writeSlowShards(customTicket);
    const ticketReceipt = await expectSlowPass(customTicket);
    expect(ticketReceipt.prKind).toBe("ticket");

    const chore = setupSlowFixture({ k: 2, scenario: "tightening", branch: "chore/skills-abc" });
    writeSlowShards(chore);
    const choreReceipt = await expectSlowPass(chore);
    expect(choreReceipt.prKind).toBe("chore");

    const unknown = setupSlowFixture({ k: 2, scenario: "tightening", branch: "feature/unknown" });
    writeSlowShards(unknown);
    expectSlowRefusal(await runSlowMergeCli(unknown), unknown, {
      pattern: /cannot classify PR kind: Unknown PR kind for branch "feature\/unknown"/,
      kind: "policy-refusal",
    });

    const main = setupSlowFixture({ k: 2, scenario: "proposed", branch: "main" });
    writeSlowShards(main);
    expectSlowRefusal(await runSlowMergeCli(main), main, {
      pattern: /cannot classify PR kind: branch "main"/,
      kind: "policy-refusal",
    });
  });

  test("updates dirty-before-merge identity and PR kind from CI evidence", async () => {
    const fixture = setupSlowFixture({ k: 2, scenario: "proposed", ci: true });
    writeSlowShards(fixture);
    writeFileSync(join(fixture.cwd, "dirty-before-ci.txt"), "dirty", "utf8");
    const receipt = expectSlowRefusal(await runSlowMergeCli(fixture), fixture, {
      pattern: /checkout dirty before merge/,
      kind: "policy-refusal",
    });
    expect(receipt).toMatchObject({
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      testedMergeSha: fixture.sha,
      evaluatedSha: fixture.sha,
      branch: fixture.branch,
      prKind: fixture.prKind,
      inputIntegrity: {
        status: "fail",
        scope: "whole-tree",
        reason: "whole-tree dirty before merge",
      },
    });
  });
});
