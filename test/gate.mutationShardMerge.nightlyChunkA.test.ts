import { execFileSync, spawn } from "node:child_process";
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
import { afterAll, describe, expect, test, vi } from "vitest";
import type { RunResult } from "../src/cli.ts";
import { type MutationShardPartition, partitionMutationCorpus } from "../src/gates/mutationShard.ts";
import { MAX_SHARD_RECEIPT_BYTES, type NightlyMergeOutcome, runNightlyMerge } from "../src/gates/mutationShardMerge.ts";
import { responderHost } from "./support/execHost.ts";
import {
  BASE_SHA,
  buildShardReceipt,
  cleanupMutationShardMergeFixtures,
  cloneCounts,
  countsOf,
  executionIdentityOf,
  expectedShardScore,
  expectMergeRefusal,
  expectSchemaValid,
  FIXED_NOW_MS,
  type Fixture,
  gitCommitFiles,
  HEAD_SHA,
  mergedReceiptPath,
  type ProfileFixture,
  qualityShard,
  readMergedReceipt,
  rememberingGitHost,
  runMerge,
  runtimeIdentityOf,
  type ShardCounts,
  setNested,
  setupFixture,
  tempDirs,
  writeDefaultShards,
  writeFile,
  writeShardDirectory,
} from "./support/mutationShardMergeFixtures.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

afterAll(() => {
  cleanupMutationShardMergeFixtures();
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
      host: rememberingGitHost(),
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
      host: rememberingGitHost(),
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
      host: rememberingGitHost(),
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
      host: rememberingGitHost(),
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
      host: rememberingGitHost(),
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
        host: rememberingGitHost(),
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
