import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { type RunResult, run } from "../../src/cli.ts";
import { canonicalProfileHash, type ExecutionProfile } from "../../src/gates/executionProfiles.ts";
import { type MutationShardPartition, partitionMutationCorpus } from "../../src/gates/mutationShard.ts";
import type { NightlyMergeOutcome } from "../../src/gates/mutationShardMerge.ts";
import { readSchema, validateSchema } from "../../src/schema.ts";
import { configTemplate } from "../../src/templates/config.ts";
import { nodeHost } from "./execHost.ts";

export const tempDirs: string[] = [];

export const BASE_SHA = "1".repeat(40);
export const HEAD_SHA = "2".repeat(40);
export const FIXED_NOW_MS = Date.parse("2026-12-21T12:00:00.000Z");
export const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_AUTHOR_NAME: "tester",
  GIT_AUTHOR_EMAIL: "tester@example.com",
  GIT_COMMITTER_NAME: "tester",
  GIT_COMMITTER_EMAIL: "tester@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

export const CRITICAL_CASES = [
  { id: "policy-selection-and-result-completeness", module: "src/a.ts", case: "test/c1.test.ts", runner: "vitest" },
  { id: "hbm-artifact-identity-and-receipt-safety", module: "src/a.ts", case: "test/c2.test.ts", runner: "vitest" },
  { id: "policy-preflight-and-tool-routing", module: "src/a.ts", case: "test/c3.test.ts", runner: "vitest" },
  { id: "coverage-inventory-and-floor-safety", module: "src/a.ts", case: "test/c4.test.ts", runner: "vitest" },
  { id: "duplication-and-mutation-evidence", module: "src/a.ts", case: "test/c5.test.ts", runner: "vitest" },
  { id: "protected-path-and-traceability-policy", module: "src/a.ts", case: "test/c6.test.ts", runner: "vitest" },
  { id: "approval-and-credential-boundaries", module: "src/a.ts", case: "test/c7.test.ts", runner: "vitest" },
  { id: "path-and-process-safety", module: "src/a.ts", case: "test/c8.test.ts", runner: "vitest" },
];

export const RUNTIME_BIN_SHA: Record<string, string> = {
  "darwin-arm64": "1".repeat(64),
  "linux-x64": "2".repeat(64),
  "linux-arm64": "3".repeat(64),
};
export const RUNTIME_CONFIG_SHA = "4".repeat(64);
export const DENORT_BINARY_SHA = "5".repeat(64);
export const SUPERMAN_BINARY_SHA = "6".repeat(64);
export const SUPERMAN_RECIPE_SHA = "7".repeat(64);
const ARCHIVE_SHA = "8".repeat(64);

export function toolAssetsDocument(): Record<string, unknown> {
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

export type ShardCounts = {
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

export type ProfileFixture = { profile: ExecutionProfile; runnerId: number; runnerName: string };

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

export type Fixture = {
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

export function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
}

export function setupFixture(options?: FixtureOptions): Fixture {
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

export function gitCommitFiles(cwd: string, paths: readonly string[]): string {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("add", "-A", "--", ...paths);
  git("commit", "-m", "policy change");
  return git("rev-parse", "HEAD");
}

export function cloneCounts(index: number, overrides?: Partial<ShardCounts>): ShardCounts {
  const base = DEFAULT_COUNTS[index % DEFAULT_COUNTS.length] as ShardCounts;
  return { ...base, ...overrides };
}

export function expectedShardScore(counts: ShardCounts): number {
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

export function buildShardReceipt(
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

export function writeShardDirectory(
  fixture: Fixture,
  receipts: ReadonlyMap<string, unknown> | readonly unknown[],
): string {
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

export function writeDefaultShards(
  fixture: Fixture,
  mutate?: (index: number, receipt: Record<string, unknown>) => Record<string, unknown> | undefined,
): Record<string, unknown>[] {
  const receipts = Array.from({ length: fixture.k }, (_, index) => buildShardReceipt(fixture, index));
  const next = mutate ? receipts.map((receipt, index) => mutate(index, receipt) ?? receipt) : receipts;
  writeShardDirectory(fixture, next);
  return next;
}

export function mergeArgs(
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

export async function runMerge(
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

export function mergedReceiptPath(fixture: Fixture): string {
  return join(realpathSync(fixture.cwd), ".superman-ci", "merged.json");
}

export function readMergedReceipt(fixture: Fixture): Record<string, unknown> {
  return JSON.parse(readFileSync(mergedReceiptPath(fixture), "utf8")) as Record<string, unknown>;
}

export function expectSchemaValid(receipt: unknown): void {
  expect(validateSchema(receipt, readSchema("receipt"))).toEqual([]);
}

type FailureExpectation = {
  pattern?: RegExp;
  kind?: string;
  receipt?: boolean;
};

export function expectMergeRefusal(
  result: RunResult | NightlyMergeOutcome,
  fixture: Fixture,
  expected?: FailureExpectation,
) {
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

export function setNested(record: Record<string, unknown>, key: string, value: unknown): void {
  record[key] = value;
}

export function qualityShard(receipt: Record<string, unknown>): Record<string, unknown> {
  return (receipt.quality as { shard: Record<string, unknown> }).shard;
}

export function countsOf(receipt: Record<string, unknown>): Record<string, number> {
  return qualityShard(receipt).counts as Record<string, number>;
}

export function executionIdentityOf(receipt: Record<string, unknown>): Record<string, unknown> {
  return receipt.executionIdentity as Record<string, unknown>;
}

export function runtimeIdentityOf(receipt: Record<string, unknown>): Record<string, unknown> {
  return receipt.runtimeIdentity as Record<string, unknown>;
}

export function cleanupMutationShardMergeFixtures(): void {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}
