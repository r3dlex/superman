import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { canonicalProfileHash, type ExecutionProfile } from "../src/gates/executionProfiles.ts";
import { partitionMutationCorpus } from "../src/gates/mutationShard.ts";
import { runNightlyMerge } from "../src/gates/mutationShardMerge.ts";
import { createReceipt, formatCiAnnotations, formatCiArtifactName, writeReceipt } from "../src/receipt.ts";
import { readSchema, validateSchema } from "../src/schema.ts";
import { configTemplate } from "../src/templates/config.ts";
import { nodeHost } from "./support/execHost.ts";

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

describe("nightly corpus merge aggregate receipt schema", () => {
  test("emits a gate.nightly aggregate receipt that validates against the receipt schema", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-receipt-nightly-merge-"));
    dirs.push(cwd);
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
    const write = (rel: string, content: string) => {
      const full = join(cwd, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content, "utf8");
    };
    const profileBase: Omit<ExecutionProfile, "profileHash"> = {
      id: "darwin-arm64-shard",
      platform: "macos-arm64",
      runnerGroup: "default",
      runsOn: ["self-hosted", "macOS", "ARM64"],
      trustProfile: "nightly-shard",
      available: true,
      environmentKind: "existing-native",
      jobs: ["nightly-g6-shard"],
      os: "macos",
      arch: "arm64",
      runnerGroupId: 1,
      approvedRunners: [{ id: 201, name: "runner-darwin-arm64" }],
      nativeInventory: { recordedAt: "2026-12-20T00:00:00Z", host: "fixture-host", runnerVersion: "2.334.0" },
      access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
    };
    const profile: ExecutionProfile = { ...profileBase, profileHash: canonicalProfileHash(profileBase) };
    const sources: Record<string, string> = {
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 2;\n",
    };
    write(
      "superman.config.json",
      configTemplate({
        appId: 42,
        appSlug: "acme-agent",
        approver: "octo",
        repo: "acme/widgets",
        requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "nightly-corpus-merge", app: "github-actions" }],
      }),
    );
    write(
      ".superman/ci/bootstrap.json",
      JSON.stringify({
        version: 1,
        tools: { stryker: "10.1.1", typescript: "5.9.3", node: "26" },
        policyInputs: [],
        quality: { mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], critical: [] } },
      }),
    );
    write(".superman/ci/execution-profiles.json", JSON.stringify({ version: 1, profiles: [profile] }));
    const archiveSha = "8".repeat(64);
    const runtimeConfigSha = "4".repeat(64);
    const binarySha = "1".repeat(64);
    write(
      ".superman/ci/tool-assets.json",
      JSON.stringify({
        deno: {
          version: "2.9.9",
          status: "accepted",
          approval: "gate1#1",
          entrypoint: "src/main.ts",
          digests: [
            {
              name: "runtime-config",
              path: ".superman/deno-bootstrap/runtime-config.json",
              sha256: runtimeConfigSha,
            },
          ],
          "darwin-arm64": {
            url: "https://github.com/denoland/deno/releases/download/v2.9.9/deno-aarch64-apple-darwin.zip",
            sha256: archiveSha,
            binarySha256: binarySha,
            status: "accepted",
            approval: "gate1#1",
          },
        },
        denort: {
          version: "2.9.9",
          status: "accepted",
          approval: "gate1#1",
          "darwin-arm64": {
            url: "https://github.com/denoland/deno/releases/download/v2.9.9/denort-aarch64-apple-darwin.zip",
            sha256: archiveSha,
            binarySha256: "5".repeat(64),
            status: "accepted",
            approval: "gate1#1",
          },
        },
        superman: {
          version: "0.0.0",
          status: "accepted",
          approval: "gate1#1",
          "darwin-arm64": {
            url: "https://github.com/r3dlex/superman/releases/download/v0.0.0/superman-darwin-arm64.zip",
            sha256: archiveSha,
            binarySha256: "6".repeat(64),
            buildRecipeSha256: "7".repeat(64),
            status: "accepted",
            approval: "gate1#1",
          },
        },
      }),
    );
    write(".superman/ci/mutation-dispositions.json", JSON.stringify({ version: 1, dispositions: [] }));
    write(
      "superman.ratchet.json",
      JSON.stringify({ jscpdPct: 0, mutationScore: 0, qualityInputsHash: "f".repeat(64) }),
    );
    for (const [rel, content] of Object.entries(sources)) write(rel, content);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv, stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "-b", "main");
    git("add", ".");
    git("commit", "-m", "init");
    const sha = git("rev-parse", "HEAD");
    const scope = Object.keys(sources).sort();
    const sizes = new Map(scope.map((file) => [file, Buffer.byteLength(sources[file] as string, "utf8")]));
    const partition = partitionMutationCorpus({ evaluatedSha: sha, scope, blobSizes: sizes, shardCount: 1 });
    if (!partition.ok) throw new Error(partition.reason);
    const counts = {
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
    };
    const shard = partition.partition.shards[0] as (typeof partition.partition.shards)[number];
    write(
      ".superman-ci/shards/shard-0.json",
      JSON.stringify({
        schema: "superman.receipt/1",
        kind: "gate.nightly",
        stage: "nightly",
        scope: ["G6"],
        satisfiesFullBar: false,
        repo: "acme/widgets",
        baseSha: BASE,
        headSha: HEAD,
        testedMergeSha: sha,
        evaluatedSha: sha,
        branch: "main",
        tools: { superman: "0.0.0", deno: "2.9.9", node: "v26.14.0", stryker: "10.1.1", typescript: "5.9.3" },
        results: [
          {
            gate: "G6",
            status: "pass",
            toolVersion: "10.1.1",
            score: 100,
            rawCounts: counts,
            notMeasured: [],
          },
        ],
        inputIntegrity: { status: "pass", scope: "whole-tree" },
        executionIdentity: {
          stage: "gate.nightly",
          runId: 42,
          attempt: 1,
          leg: shard.leg,
          platform: profile.platform,
          os: profile.os,
          arch: profile.arch,
          artifactName: `superman-receipt-42-1-${sha}-${shard.leg}`,
          workflow: ".github/workflows/ci.yml",
          job: "nightly-g6-shard",
          runnerName: "runner-darwin-arm64",
          runnerEnvironment: "self-hosted",
          access: { tokenPermission: "read-only", persistedCredentials: false, privilegedSecrets: false },
          profileId: profile.id,
          profileHash: profile.profileHash,
          trustProfile: profile.trustProfile,
          environmentKind: profile.environmentKind,
          runnerGroup: profile.runnerGroup,
          runsOn: profile.runsOn,
          runnerId: 201,
          runnerGroupId: profile.runnerGroupId,
          nativeInventory: profile.nativeInventory,
        },
        runtimeIdentity: {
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
          executableSha256: binarySha,
          nodeHost: { version: "v26.14.0", nodeDenoGlobal: "undefined" },
          digests: { "runtime-config": runtimeConfigSha },
          launchFlags: ["--no-prompt", "--no-config", "--no-lock", "--no-npm", "--no-remote"],
        },
        quality: {
          lane: "corpus",
          shard: {
            algorithm: "lpt-blob-bytes/1",
            shardIndex: 0,
            shardCount: 1,
            leg: shard.leg,
            wave: shard.wave,
            partitionDigest: partition.partition.partitionDigest,
            ownedFiles: shard.files,
            notMeasured: [],
            ownedBytes: shard.totalBytes,
            criticalCases: [],
            dryRunSkipped: true,
            counts,
            mutationScore: 100,
          },
        },
        feedback: "partial",
        exitCode: 0,
        verdict: "pass",
        startedAt: "2026-12-21T00:00:00.000Z",
        durationMs: 1000,
      }),
    );
    const result = await runNightlyMerge({
      cwd,
      shards: ".superman-ci/shards",
      expectedShards: 1,
      receipt: ".superman-ci/merged.json",
      host: nodeHost(),
      env: {
        ...gitEnv,
        GITHUB_RUN_ID: "42",
        GITHUB_RUN_ATTEMPT: "1",
        SUPERMAN_JOB: "nightly-corpus-merge",
        RUNNER_NAME: "runner-merge",
      },
      now: () => new Date("2026-12-21T12:00:00.000Z"),
    });
    expect(result.code, result.stderr).toBe(0);
    const merged = JSON.parse(readFileSync(join(cwd, ".superman-ci", "merged.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(validateSchema(merged, readSchema("receipt"))).toEqual([]);
    expect(merged).toMatchObject({
      schema: "superman.receipt/1",
      kind: "gate.nightly",
      stage: "nightly",
      verdict: "pass",
      satisfiesFullBar: true,
      exitCode: 0,
      evaluatedSha: sha,
      testedMergeSha: sha,
      inputIntegrity: { status: "pass", scope: "whole-tree" },
    });
    expect(merged.results).toEqual([expect.objectContaining({ gate: "G6", status: "pass", score: 100 })]);
    expect(merged.quality).toMatchObject({
      lane: "corpus",
      partitionDigest: partition.partition.partitionDigest,
      shardCount: 1,
      score: 100,
      mutationScore: 100,
      totalMutants: 2,
      ratchet: { floor: 0, ok: true },
    });
  });
});
