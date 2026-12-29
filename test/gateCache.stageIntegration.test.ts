import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CACHE_ENTRY_SCHEMA, formatActionsRestorePrefix, resolveLocalCacheDirectory } from "../src/cache/store.ts";
import { loadConfig, type SupermanConfig } from "../src/config.ts";
import { runStageGate } from "../src/gates/gateRunner.ts";
import { computeQualityInputsHash } from "../src/gates/stageMutation.ts";
import { writeValidSafetyLedger } from "./support/affectedEnv.ts";
import type { Call } from "./support/execHost.ts";
import { sha } from "./support/gateCacheFixtures.ts";
import {
  cleanupStageCacheDirs,
  countJsonFiles,
  createStageCacheRepo,
  FIXED_STAGE_NOW,
  installCheckerBins,
  makeFastGitHost,
  makeHybridHost,
  makeStandardToolRows,
  readHeadSha,
  runStageQuality,
  stageGitIn,
  stageTestEnv,
  VITEST_PASS_JSON,
  writeRepoFile,
} from "./support/gateCacheStageHarness.ts";

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  cleanupStageCacheDirs(dirs);
});

describe("Stage gate cache per-target execution and invalidation", () => {
  it("reuses eligible test pass per target with distinct attempt provenance and invalidates on checker or runtime asset change", async () => {
    const { cwd, baseSha } = createStageCacheRepo(dirs, {}, {});
    stageGitIn(cwd, "checkout", "-b", "ticket/cache-target");
    writeRepoFile(cwd, "apps/widget/index.ts", "export const w = 2;\n");
    stageGitIn(cwd, "commit", "-m", "edit widget", "--", "apps/widget/index.ts");
    installCheckerBins(cwd, {
      tsrs: "#!/usr/bin/env node\nconsole.log('tsrs1');\n",
      vitest: "#!/usr/bin/env node\nconsole.log('vitest1');\n",
    });

    const h1 = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const r1 = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      receipt: ".superman-ci/run1.json",
      host: h1.host,
      env: stageTestEnv(cwd, { SUPERMAN_WORKER_ID: "worker-1", GITHUB_RUN_ID: "101" }),
      now: FIXED_STAGE_NOW,
    });
    expect(r1.code, r1.stderr).toBe(0);
    expect(h1.calls.filter((c: Call) => c.args.includes("vitest"))).toHaveLength(1);
    expect(h1.calls.filter((c: Call) => c.args.includes("tsrs"))).toHaveLength(1);

    installCheckerBins(cwd, {
      tsrs: "#!/usr/bin/env node\nconsole.log('tsrs2');\n",
      vitest: "#!/usr/bin/env node\nconsole.log('vitest1');\n",
    });

    const h2 = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const r2 = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      receipt: ".superman-ci/run2.json",
      host: h2.host,
      env: stageTestEnv(cwd, { SUPERMAN_WORKER_ID: "worker-2", GITHUB_RUN_ID: "202" }),
      now: FIXED_STAGE_NOW,
    });
    expect(r2.code, r2.stderr).toBe(0);
    expect(h2.calls.filter((c: Call) => c.args.includes("vitest"))).toHaveLength(0);
    expect(h2.calls.filter((c: Call) => c.args.includes("tsrs"))).toHaveLength(1);

    const receipt2 = JSON.parse(readFileSync(r2.receipt as string, "utf8")) as {
      executionIdentity: Record<string, unknown>;
      results: {
        gate: string;
        target?: string;
        cached?: { tier: string };
        evidence?: Record<string, unknown>;
      }[];
    };
    const testResult = receipt2.results.find((e) => e.gate === "G2-test" && e.target === "projects:widget");
    const tcResult = receipt2.results.find((e) => e.gate === "G2-typecheck" && e.target === "projects:widget");
    expect(testResult?.cached?.tier).toBe("local");
    expect(tcResult?.cached).toBeUndefined();
    expect(receipt2.results.find((e) => e.gate === "G2")?.cached).toBeUndefined();
    expect(receipt2.executionIdentity.runId).toBe(202);
    expect(receipt2.executionIdentity.workerId).toBe("worker-2");
    expect(testResult?.evidence?.cacheAttempt).toMatchObject({
      currentRunId: "202",
      currentWorkerId: "worker-2",
      producerRunId: "101",
      producerWorkerId: "worker-1",
      hit: true,
    });

    writeRepoFile(cwd, "skills/ship/SKILL.md", "# ship v2\n");
    stageGitIn(cwd, "commit", "-m", "edit runtime skill", "--", "skills/ship/SKILL.md");
    const h3 = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const r3 = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      receipt: ".superman-ci/run3.json",
      host: h3.host,
      env: stageTestEnv(cwd, { SUPERMAN_WORKER_ID: "worker-2", GITHUB_RUN_ID: "203" }),
      now: FIXED_STAGE_NOW,
    });
    expect(r3.code, r3.stderr).toBe(0);
    expect(h3.calls.filter((c: Call) => c.args.includes("vitest"))).toHaveLength(1);
  });

  it("writes no local cache entry when a gate fails and re-runs fresh on the next attempt", async () => {
    const { cwd, baseSha } = createStageCacheRepo(dirs, {}, {});
    stageGitIn(cwd, "checkout", "-b", "ticket/cache-fail");
    writeRepoFile(cwd, "apps/widget/index.ts", "export const w = 2;\n");
    stageGitIn(cwd, "commit", "-m", "edit", "--", "apps/widget/index.ts");
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });

    const env = stageTestEnv(cwd);
    const hFail = makeHybridHost(cwd, [
      [({ args }: { args: string[] }) => args.includes("vitest"), { status: 1, stderr: "boom" }],
      [() => true, { status: 0, stdout: "" }],
    ]);
    const rFail = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      receipt: ".superman-ci/f1.json",
      host: hFail.host,
      env,
      now: FIXED_STAGE_NOW,
    });
    expect(rFail.code).toBe(1);
    const localLoc = await resolveLocalCacheDirectory(cwd, { host: makeFastGitHost(cwd), env });
    expect(localLoc.ok).toBe(true);
    if (localLoc.ok) expect(existsSync(join(localLoc.dir, "entries", "G2-test"))).toBe(false);

    const hPass = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const rPass = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      receipt: ".superman-ci/f2.json",
      host: hPass.host,
      env,
      now: FIXED_STAGE_NOW,
    });
    expect(rPass.code, rPass.stderr).toBe(0);
    expect(hPass.calls.filter((c: Call) => c.args.includes("vitest"))).toHaveLength(1);
  });

  for (const [gate, tool] of [
    ["G3", "knip"],
    ["G5", "jscpd"],
    ["G10", "biome"],
  ] as const) {
    it(`caches eligible ${gate} passes locally and bypasses cache on nightly`, async () => {
      const repo = createStageCacheRepo(dirs, {}, {});
      const { cwd } = repo;
      let { baseSha } = repo;
      if (gate === "G5") {
        const tracked = stageGitIn(cwd, "ls-tree", "-r", "--name-only", "-z", "HEAD").split("\0").filter(Boolean);
        const boot = JSON.parse(readFileSync(join(cwd, ".superman/ci/bootstrap.json"), "utf8")) as {
          tools: Record<string, string>;
          quality: { duplication: { corpus: string }; mutation: { scope: string[]; critical: [] } };
        };
        const hashRes = await computeQualityInputsHash({
          root: cwd,
          scanRoot: cwd,
          evaluatedSha: "HEAD",
          baseFiles: tracked,
          candidateFiles: tracked,
          policyInputs: [
            "superman.config.json",
            "superman.ratchet.json",
            ".jscpd.json",
            "biome.json",
            "knip.json",
            "stryker.config.json",
          ],
          hasDeclaredPolicyInputs: false,
          duplicationCorpus: boot.quality.duplication.corpus,
          tools: boot.tools,
          mutationPolicy: boot.quality.mutation,
          readGitBlob: async (_sha, rel) =>
            existsSync(join(cwd, rel)) ? readFileSync(join(cwd, rel), "utf8") : undefined,
        });
        if (!hashRes.ok) throw new Error(hashRes.reason);
        writeRepoFile(
          cwd,
          "superman.ratchet.json",
          JSON.stringify({ jscpdPct: 0, mutationScore: 0, qualityInputsHash: hashRes.hash }),
        );
        stageGitIn(cwd, "add", "superman.ratchet.json");
        stageGitIn(cwd, "commit", "--amend", "--no-edit");
        baseSha = readHeadSha(cwd);
      }
      installCheckerBins(cwd, { knip: "#!/bin/sh\n", jscpd: "#!/bin/sh\n", biome: "#!/bin/sh\n" });
      const env = stageTestEnv(cwd);

      const h1 = makeHybridHost(cwd, makeStandardToolRows(cwd));
      const r1 = await runStageGate({
        cwd,
        stage: "pre-pr",
        base: baseSha,
        gate,
        receipt: `.superman-ci/${gate}-1.json`,
        host: h1.host,
        env,
        now: FIXED_STAGE_NOW,
      });
      expect(r1.code, `${gate} run1: ${r1.stderr}`).toBe(0);
      expect(h1.calls.some((c: Call) => c.args.includes(tool))).toBe(true);

      const h2 = makeHybridHost(cwd, makeStandardToolRows(cwd));
      const r2 = await runStageGate({
        cwd,
        stage: "pre-pr",
        base: baseSha,
        gate,
        receipt: `.superman-ci/${gate}-2.json`,
        host: h2.host,
        env,
        now: FIXED_STAGE_NOW,
      });
      expect(r2.code, `${gate} run2: ${r2.stderr}`).toBe(0);
      expect(h2.calls.some((c: Call) => c.args.includes(tool))).toBe(false);
      const r2Json = JSON.parse(readFileSync(r2.receipt as string, "utf8")) as {
        results: { cached?: { tier: string } }[];
      };
      expect(r2Json.results[0]?.cached?.tier).toBe("local");

      const hNightly = makeHybridHost(cwd, makeStandardToolRows(cwd));
      const rNightly = await runStageGate({
        cwd,
        stage: "nightly",
        base: baseSha,
        gate,
        receipt: `.superman-ci/${gate}-nightly.json`,
        host: hNightly.host,
        env,
        now: FIXED_STAGE_NOW,
      });
      expect(rNightly.code, `${gate} nightly: ${rNightly.stderr}`).toBe(0);
      expect(hNightly.calls.some((c: Call) => c.args.includes(tool))).toBe(true);
      const nightlyJson = JSON.parse(readFileSync(rNightly.receipt as string, "utf8")) as {
        results: { cached?: unknown }[];
      };
      expect(nightlyJson.results[0]?.cached).toBeUndefined();
    });
  }

  it("defeats a cached G3 pass when the safety ledger expires or is removed", async () => {
    const { cwd, baseSha } = createStageCacheRepo(dirs, {}, {});
    installCheckerBins(cwd, { knip: "#!/bin/sh\n" });
    const runG3 = async (label: string, extraEnv: Record<string, string | undefined> = {}) => {
      const h = makeHybridHost(cwd, makeStandardToolRows(cwd));
      const res = await runStageGate({
        cwd,
        stage: "pre-pr",
        base: baseSha,
        gate: "G3",
        receipt: `.superman-ci/${label}.json`,
        host: h.host,
        env: stageTestEnv(cwd, extraEnv),
        now: FIXED_STAGE_NOW,
      });
      return { res, calls: h.calls };
    };
    expect((await runG3("g3-seed")).res.code).toBe(0);
    expect((await runG3("g3-hit")).calls.some((c: Call) => c.args.includes("knip"))).toBe(false);

    const ledgerPath = join(cwd, ".superman-ci", "safety-ledger.json");
    writeFileSync(
      ledgerPath,
      JSON.stringify({
        version: 1,
        repo: "acme/widgets",
        state: "on",
        updatedAt: "2026-12-01T00:00:00.000Z",
        selectionMissRate: 0,
        cacheQuarantines: [],
      }),
      "utf8",
    );
    const expired = await runG3("g3-expired", { SUPERMAN_SAFETY_LEDGER: ledgerPath });
    expect(expired.res.code, expired.res.stderr).toBe(0);
    expect(expired.calls.some((c: Call) => c.args.includes("knip"))).toBe(true);

    rmSync(ledgerPath, { force: true });
    const missing = await runG3("g3-missing");
    expect(missing.res.code, missing.res.stderr).toBe(0);
    expect(missing.calls.some((c: Call) => c.args.includes("knip"))).toBe(true);
    const missingReceipt = JSON.parse(readFileSync(missing.res.receipt as string, "utf8")) as {
      results: { gate: string; evidence?: { cacheAttempt?: { hit?: boolean; permissionReasons?: string[] } } }[];
    };
    const attempt = missingReceipt.results.find((entry) => entry.gate === "G3")?.evidence?.cacheAttempt;
    expect(attempt?.hit).toBe(false);
    expect(attempt?.permissionReasons?.join(";")).toContain("safety ledger file missing");
  });
});

describe("Non-eligible gates, worktree sharing, and Actions namespace isolation", () => {
  const plantPassEntries = (localDir: string, actionsDir: string, gates: readonly string[], shaRef: string) => {
    for (const gate of gates) {
      const entry = {
        schema: CACHE_ENTRY_SCHEMA,
        key: sha("f"),
        innerKeyDigest: sha("f"),
        gate,
        target: "repo",
        tier: "local",
        namespace: "local",
        producerRefKind: "local",
        producerBranch: "main",
        producerSha: shaRef,
        producerRunId: "planted-run",
        producerAttempt: 1,
        corpusScope: "full-corpus",
        repo: "acme/widgets",
        recordedAt: "2026-12-08T00:00:00.000Z",
        result: { status: "pass" },
      };
      mkdirSync(join(localDir, "entries", gate), { recursive: true });
      writeFileSync(join(localDir, "entries", gate, `${"f".repeat(64)}.json`), JSON.stringify(entry));
      const prefix = formatActionsRestorePrefix({
        os: process.platform,
        arch: process.arch,
        namespace: "main",
        gate,
        target: "repo",
      });
      mkdirSync(join(actionsDir, "main", prefix), { recursive: true });
      writeFileSync(
        join(actionsDir, "main", prefix, `${"f".repeat(64)}.json`),
        JSON.stringify({ ...entry, tier: "actions", namespace: "main", producerRefKind: "main" }),
      );
    }
  };

  it("runs G6 fresh despite exact-input planted local and Actions entries and base ratchet provenance, writing zero G6 entries", async () => {
    const actionsDir = makeTempDir("superman-g6-actions-");
    const criticalBootstrap = JSON.stringify({
      policyInputs: ["biome.json"],
      tools: {
        archgate: "0.61.0",
        tsrs: "0.20.1-ts7.1.0-beta",
        vitest: "5.0.5",
        stryker: "10.1.1",
        typescript: "7.1.0-beta",
        trivy: "0.76.1",
      },
      quality: {
        duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
        mutation: {
          scope: ["src/**/*.ts", "!**/*.test.ts"],
          budget: 40,
          critical: [{ id: "crit-1", module: "src/index.ts", case: "test/crit-1.test.ts", runner: "vitest" }],
        },
      },
    });
    const { cwd } = createStageCacheRepo(
      dirs,
      {
        cache: {
          local: true,
          actions: true,
          resetAt: null,
          remote: { url: null, bucketPrefix: "superman", publicKey: null },
        },
      },
      {
        ".superman/ci/bootstrap.json": criticalBootstrap,
        "stryker.config.json": JSON.stringify({
          testRunner: "vitest",
          plugins: ["@stryker-mutator/vitest-runner"],
          incremental: false,
          mutator: { excludedMutations: ["StringLiteral", "ObjectLiteral", "ArrayDeclaration"] },
        }),
        "test/crit-1.test.ts": "export const crit = true;\n",
      },
    );
    const policyFiles = [
      ".gitignore",
      ".jscpd.json",
      ".superman/ci/bootstrap.json",
      "biome.json",
      "pnpm-lock.yaml",
      "stryker.config.json",
      "vitest.config.ts",
    ];
    const policyIdentities = policyFiles.map((rel) => {
      const bytes = readFileSync(join(cwd, rel));
      const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      return [rel, `100644 blob ${oid}\t${rel}\0`];
    });
    const qualityInputsHash = createHash("sha256")
      .update(
        JSON.stringify({
          schema: "superman.bootstrap-quality/3",
          tools: {
            archgate: "0.61.0",
            tsrs: "0.20.1-ts7.1.0-beta",
            vitest: "5.0.5",
            stryker: "10.1.1",
            typescript: "7.1.0-beta",
            trivy: "0.76.1",
          },
          policies: policyIdentities,
          scopes: {
            duplication: ["src/**/*.ts"],
            mutation: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequest: ["src/**/*.ts", "!**/*.test.ts"],
            pullRequestSelection: "changed-files",
          },
          execution: { duplication: "jscpd explicit full corpus", mutation: "stryker inPlace force explicit files" },
          critical: [{ id: "crit-1", module: "src/index.ts", case: "test/crit-1.test.ts", runner: "vitest" }],
          checker: "superman-cli",
          snapshotRunner: "superman-cli",
        }),
      )
      .digest("hex");
    writeRepoFile(
      cwd,
      "superman.ratchet.json",
      JSON.stringify({
        jscpdPct: 0,
        mutationScore: 100,
        qualityInputsHash,
        decision: ".scratch/demo/spec.md#1",
      }),
    );
    stageGitIn(cwd, "add", "superman.ratchet.json");
    stageGitIn(cwd, "commit", "-m", "record base ratchet");
    const baseSha = readHeadSha(cwd);
    writeRepoFile(cwd, "src/index.ts", "export const root = 2;\n");
    stageGitIn(cwd, "commit", "-m", "main edit", "--", "src/index.ts");
    const mainHead = readHeadSha(cwd);
    installCheckerBins(cwd, {
      tsrs: "#!/bin/sh\n",
      vitest: "#!/bin/sh\n",
      stryker: "#!/bin/sh\n",
    });

    const localLoc = await resolveLocalCacheDirectory(cwd, { host: makeFastGitHost(cwd), env: stageTestEnv(cwd) });
    expect(localLoc.ok).toBe(true);
    if (!localLoc.ok) return;
    plantPassEntries(localLoc.dir, actionsDir, ["G6"], mainHead);
    const localCountBefore = countJsonFiles(join(localLoc.dir, "entries", "G6"));
    const actionsCountBefore = countJsonFiles(actionsDir);

    const strykerReport = (snapshotDir: string) => {
      const source = readFileSync(join(snapshotDir, "src/index.ts"), "utf8");
      return JSON.stringify({
        schemaVersion: "1.0",
        framework: { name: "StrykerJS", version: "10.1.1", dependencies: { typescript: "7.1.0-beta" } },
        projectRoot: realpathSync(snapshotDir),
        thresholds: { high: 80, low: 60, break: null },
        config: {
          inPlace: true,
          force: true,
          incremental: false,
          dryRunOnly: false,
          testRunner: "vitest",
          mutate: ["src/index.ts"],
          mutator: { excludedMutations: ["StringLiteral", "ObjectLiteral", "ArrayDeclaration"] },
        },
        testFiles: { "test/crit-1.test.ts": { tests: [{ id: "crit-1", name: "critical" }] } },
        files: {
          "src/index.ts": {
            language: "typescript",
            source,
            mutants: [
              {
                id: "m1",
                mutatorName: "ArithmeticOperator",
                replacement: "3",
                location: { start: { line: 1, column: 20 }, end: { line: 1, column: 21 } },
                status: "Killed",
                killedBy: ["crit-1"],
                testsCompleted: 1,
              },
            ],
          },
        },
      });
    };
    const hG6 = makeHybridHost(cwd, [
      [({ args }: { args: string[] }) => args.includes("vitest"), { status: 0, stdout: `${VITEST_PASS_JSON}\n` }],
      [
        ({ args }: { args: string[] }) => args.includes("stryker") && args.includes("--dryRunOnly"),
        { status: 0, stdout: "Instrumented 1 source file(s) with 1 mutant(s)\n" },
      ],
      [
        ({ args }: { args: string[] }) => args.includes("stryker"),
        ({ cwd: toolCwd }: { cwd?: string }) => {
          const snap = toolCwd ?? cwd;
          mkdirSync(join(snap, ".superman-ci"), { recursive: true });
          writeFileSync(join(snap, ".superman-ci", "mutation.json"), strykerReport(snap), "utf8");
          return { status: 0, stdout: "" };
        },
      ],
      [() => true, { status: 0, stdout: "" }],
    ]);
    const g6Run = await runStageGate({
      cwd,
      stage: "ci",
      base: baseSha,
      gate: "G6",
      affected: true,
      receipt: ".superman-ci/g6-main.json",
      host: hG6.host,
      env: stageTestEnv(cwd, {
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_REF_NAME: "main",
        GITHUB_SHA: mainHead,
        SUPERMAN_ACTIONS_CACHE_DIR: actionsDir,
      }),
      now: FIXED_STAGE_NOW,
    });
    expect(g6Run.code, g6Run.stderr).toBe(0);
    expect(hG6.calls.some((c: Call) => c.args.includes("test/crit-1.test.ts"))).toBe(true);
    expect(
      hG6.calls.some(
        (c: Call) => c.args.includes("stryker") && c.args.includes("run") && !c.args.includes("--dryRunOnly"),
      ),
    ).toBe(true);
    const g6Receipt = JSON.parse(readFileSync(g6Run.receipt as string, "utf8")) as {
      quality?: {
        plantedCacheRejected?: boolean;
        freshExecutionRequired?: boolean;
        cacheReuseAllowed?: boolean;
        faultControlsTriggered?: boolean;
      };
      results: { cached?: unknown }[];
    };
    expect(g6Receipt.quality?.plantedCacheRejected).toBe(true);
    expect(g6Receipt.quality?.freshExecutionRequired).toBe(true);
    expect(g6Receipt.quality?.cacheReuseAllowed).toBe(false);
    expect(g6Receipt.quality?.faultControlsTriggered).toBe(true);
    expect(g6Receipt.results[0]?.cached).toBeUndefined();
    expect(countJsonFiles(join(localLoc.dir, "entries", "G6"))).toBe(localCountBefore);
    expect(countJsonFiles(actionsDir)).toBe(actionsCountBefore);
  });

  it("runs G1, G4, G7, G8, G9, G11, and G12 fresh despite planted local and Actions cache entries", async () => {
    const actionsDir = makeTempDir("superman-nonelig-actions-");
    const { cwd, baseSha, cfg } = createStageCacheRepo(
      dirs,
      {
        cache: {
          local: true,
          actions: true,
          resetAt: null,
          remote: { url: null, bucketPrefix: "superman", publicKey: null },
        },
      },
      {
        ".superman/ci/bootstrap.json": JSON.stringify({
          policyInputs: ["biome.json"],
          tools: {
            archgate: "0.61.0",
            tsrs: "0.20.1-ts7.1.0-beta",
            vitest: "5.0.5",
            knip: "6.43.0",
            jscpd: "5.4.2",
            biome: "2.6.4",
            stryker: "10.1.1",
            typescript: "7.1.0-beta",
            trivy: "0.76.1",
          },
          quality: {
            duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
            mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], budget: 40, critical: [] },
          },
        }),
        "wiki/index.md": "# Wiki\n",
        ".scratch/demo/spec.md": "# Spec\n",
        ".scratch/demo/issues/01-demo.md": "# Demo\n\n**Status:** blocked\n\n**Kind:** knowledge\n",
      },
    );
    stageGitIn(cwd, "checkout", "-b", "ticket/demo-01");
    writeRepoFile(cwd, ".scratch/demo/issues/01-demo.md", "# Demo\n\n**Status:** resolved\n\n**Kind:** knowledge\n");
    stageGitIn(cwd, "commit", "-m", "resolve knowledge ticket", "--", ".scratch/demo/issues/01-demo.md");
    const headSha = readHeadSha(cwd);
    installCheckerBins(cwd, { archgate: "#!/bin/sh\n" });

    const localLoc = await resolveLocalCacheDirectory(cwd, { host: makeFastGitHost(cwd), env: stageTestEnv(cwd) });
    expect(localLoc.ok).toBe(true);
    if (!localLoc.ok) return;
    plantPassEntries(localLoc.dir, actionsDir, ["G1", "G4", "G7", "G8", "G9", "G11", "G12"], headSha);

    const hG1 = makeHybridHost(cwd, [
      [
        ({ args }: { args: string[] }) => args.includes("archgate") && args.includes("--version"),
        { status: 0, stdout: "0.61.0\n" },
      ],
      [
        ({ args }: { args: string[] }) => args.includes("archgate"),
        { status: 0, stdout: JSON.stringify({ pass: true, totalViolations: 0, unarmed: [] }) },
      ],
      [() => true, { status: 0, stdout: "" }],
    ]);
    const g1Run = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G1",
      receipt: ".superman-ci/g1-fresh.json",
      host: hG1.host,
      env: stageTestEnv(cwd, { SUPERMAN_ACTIONS_CACHE_DIR: actionsDir }),
      now: FIXED_STAGE_NOW,
    });
    expect(g1Run.code, g1Run.stderr).toBe(0);
    expect(hG1.calls.some((c: Call) => c.args.includes("archgate") && c.args.includes("check"))).toBe(true);
    expect(
      (JSON.parse(readFileSync(g1Run.receipt as string, "utf8")) as { results: { cached?: unknown }[] }).results[0]
        ?.cached,
    ).toBeUndefined();

    for (const policyGate of ["G4", "G8", "G9"] as const) {
      const policyRun = await runStageGate({
        cwd,
        stage: "pre-pr",
        base: baseSha,
        gate: policyGate,
        receipt: `.superman-ci/${policyGate.toLowerCase()}-fresh.json`,
        host: makeHybridHost(cwd, makeStandardToolRows(cwd)).host,
        env: stageTestEnv(cwd, { SUPERMAN_ACTIONS_CACHE_DIR: actionsDir }),
        now: FIXED_STAGE_NOW,
      });
      expect(policyRun.code, `${policyGate}: ${policyRun.stderr}`).toBe(0);
      const parsed = JSON.parse(readFileSync(policyRun.receipt as string, "utf8")) as {
        results: { gate: string; cached?: unknown }[];
      };
      expect(
        parsed.results.every((r) => r.cached === undefined),
        policyGate,
      ).toBe(true);
    }

    const hG11 = makeHybridHost(cwd, [
      [
        ({ program, args }: { program: string; args: string[] }) => program === "trivy" && args.includes("--version"),
        { status: 0, stdout: "Version: 0.76.1\n" },
      ],
      [
        ({ program }: { program: string }) => program === "trivy",
        {
          status: 0,
          stdout: JSON.stringify({
            CreatedAt: FIXED_STAGE_NOW().toISOString(),
            Results: [],
          }),
        },
      ],
      [() => true, { status: 0, stdout: "" }],
    ]);
    const g11Out = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      evaluatedSha: headSha,
      branch: "ticket/demo-01",
      gate: "G11",
      config: cfg,
      gateCache: { localCacheDir: localLoc.dir, actionsCacheDir: actionsDir },
      host: hG11.host,
      env: stageTestEnv(cwd, { SUPERMAN_ACTIONS_CACHE_DIR: actionsDir }),
      now: FIXED_STAGE_NOW,
    });
    expect(g11Out.code, g11Out.stderr).toBe(0);
    expect(hG11.calls.some((c: Call) => c.program === "trivy" && c.args.includes("fs"))).toBe(true);
    expect(g11Out.results[0]?.cached).toBeUndefined();

    for (const directGate of ["G7", "G12"] as const) {
      const out = await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        evaluatedSha: headSha,
        branch: "ticket/demo-01",
        gate: directGate,
        config: cfg,
        gateCache: { localCacheDir: localLoc.dir, actionsCacheDir: actionsDir },
        host: makeHybridHost(cwd, makeStandardToolRows(cwd)).host,
        env: stageTestEnv(cwd, { SUPERMAN_ACTIONS_CACHE_DIR: actionsDir }),
        now: FIXED_STAGE_NOW,
      });
      expect(out.code).toBe(1);
      expect(out.results[0]).toMatchObject({ gate: directGate, status: "fail", kind: "policy-refusal" });
      expect(out.results[0]?.reason).toContain(directGate);
      expect(out.results[0]?.cached).toBeUndefined();
    }
  });

  it("runs critical acceptance cases fresh on docs-only changes despite planted cache entries", async () => {
    const actionsDir = makeTempDir("superman-crit-actions-");
    const criticalBootstrap = JSON.stringify({
      tools: {
        archgate: "0.61.0",
        tsrs: "0.20.1-ts7.1.0-beta",
        vitest: "5.0.5",
        stryker: "10.1.1",
        typescript: "7.1.0-beta",
        trivy: "0.76.1",
      },
      quality: {
        duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
        mutation: {
          scope: ["src/**/*.ts", "!**/*.test.ts"],
          budget: 40,
          critical: [{ id: "crit-1", module: "src/index.ts", case: "test/crit-1.test.ts", runner: "vitest" }],
        },
      },
    });
    const { cwd, baseSha } = createStageCacheRepo(
      dirs,
      {
        cache: {
          local: true,
          actions: true,
          resetAt: null,
          remote: { url: null, bucketPrefix: "superman", publicKey: null },
        },
      },
      {
        ".superman/ci/bootstrap.json": criticalBootstrap,
        "test/crit-1.test.ts": "export const crit = true;\n",
        "docs/notes.md": "# notes\n",
      },
    );
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });
    const localLoc = await resolveLocalCacheDirectory(cwd, { host: makeFastGitHost(cwd), env: stageTestEnv(cwd) });
    expect(localLoc.ok).toBe(true);
    if (!localLoc.ok) return;
    plantPassEntries(localLoc.dir, actionsDir, ["G2-critical", "critical-acceptance"], baseSha);

    stageGitIn(cwd, "checkout", "-b", "ticket/docs-only");
    writeRepoFile(cwd, "docs/notes.md", "# notes v2\n");
    stageGitIn(cwd, "commit", "-m", "docs only", "--", "docs/notes.md");
    const hDocs = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const docsG2 = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      receipt: ".superman-ci/docs-g2.json",
      host: hDocs.host,
      env: stageTestEnv(cwd, { SUPERMAN_ACTIONS_CACHE_DIR: actionsDir }),
      now: FIXED_STAGE_NOW,
    });
    expect(docsG2.code, docsG2.stderr).toBe(0);
    expect(hDocs.calls.some((c: Call) => c.args.includes("test/crit-1.test.ts"))).toBe(true);
    const docsReceipt = JSON.parse(readFileSync(docsG2.receipt as string, "utf8")) as {
      results: { gate: string; cached?: unknown }[];
    };
    expect(docsReceipt.results.find((r) => r.gate === "G2-critical")?.cached).toBeUndefined();
  });

  it("shares common Git metadata local cache across linked worktrees", async () => {
    const { cwd, baseSha } = createStageCacheRepo(
      dirs,
      {
        cache: {
          local: true,
          actions: false,
          resetAt: null,
          remote: { url: null, bucketPrefix: "superman", publicKey: null },
        },
      },
      {},
    );
    const wtRoot = makeTempDir("superman-wt-parent-");
    const wtDir = join(wtRoot, "lane");
    stageGitIn(cwd, "worktree", "add", wtDir, "-b", "ticket/wt-share");
    expect(statSync(join(wtDir, ".git")).isFile()).toBe(true);
    installCheckerBins(cwd, { knip: "#!/bin/sh\n" });
    installCheckerBins(wtDir, { knip: "#!/bin/sh\n" });
    writeValidSafetyLedger(wtDir, loadConfig(wtDir).config as SupermanConfig, "2026-12-08T00:00:00.000Z");

    const hWt = makeHybridHost(wtDir, makeStandardToolRows(wtDir));
    const wtRun = await runStageGate({
      cwd: wtDir,
      stage: "pre-pr",
      base: baseSha,
      gate: "G3",
      receipt: ".superman-ci/wt-g3.json",
      host: hWt.host,
      env: stageTestEnv(wtDir),
      now: FIXED_STAGE_NOW,
    });
    expect(wtRun.code, wtRun.stderr).toBe(0);
    expect(hWt.calls.some((c: Call) => c.args.includes("knip"))).toBe(true);
    expect(existsSync(join(wtDir, ".git", "superman"))).toBe(false);

    const hSibling = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const siblingRun = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G3",
      receipt: ".superman-ci/sibling-g3.json",
      host: hSibling.host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(siblingRun.code, siblingRun.stderr).toBe(0);
    expect(hSibling.calls.some((c: Call) => c.args.includes("knip"))).toBe(false);
  });

  it("isolates main from PR Actions cache entries and disables flat local tier in CI", async () => {
    const actionsDir = makeTempDir("superman-ns-actions-");
    const { cwd, baseSha, cfg } = createStageCacheRepo(
      dirs,
      {
        cache: {
          local: true,
          actions: true,
          resetAt: null,
          remote: { url: null, bucketPrefix: "superman", publicKey: null },
        },
      },
      {},
    );
    stageGitIn(cwd, "checkout", "-b", "ticket/pr-iso");
    installCheckerBins(cwd, { knip: "#!/bin/sh\n" });

    const hPr = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const prRun = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G3",
      receipt: ".superman-ci/pr-g3.json",
      host: hPr.host,
      env: stageTestEnv(cwd, { SUPERMAN_ACTIONS_CACHE_DIR: actionsDir, SUPERMAN_PR_NUMBER: "55" }),
      now: FIXED_STAGE_NOW,
    });
    expect(prRun.code, prRun.stderr).toBe(0);
    expect(hPr.calls.some((c: Call) => c.args.includes("knip"))).toBe(true);

    const headSha = baseSha;
    const hCiMain = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const ciMain = await runStageQuality({
      root: cwd,
      stage: "ci",
      baseSha,
      headSha,
      testedMergeSha: headSha,
      evaluatedSha: headSha,
      branch: "main",
      leg: "linux-x64",
      gate: "G3",
      config: cfg,
      gateCache: { actionsCacheDir: actionsDir },
      host: hCiMain.host,
      env: stageTestEnv(cwd, {
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_REF_NAME: "main",
        GITHUB_SHA: headSha,
        SUPERMAN_ACTIONS_CACHE_DIR: actionsDir,
      }),
      now: FIXED_STAGE_NOW,
    });
    expect(ciMain.code, ciMain.stderr).toBe(0);
    expect(hCiMain.calls.some((c: Call) => c.args.includes("knip"))).toBe(true);
  });

  it("runs G13 fresh despite planted local and Actions cache pass entries", async () => {
    const actionsDir = makeTempDir("superman-g13-actions-");
    const { cwd, baseSha, cfg } = createStageCacheRepo(
      dirs,
      {
        cache: {
          local: true,
          actions: true,
          resetAt: null,
          remote: { url: null, bucketPrefix: "superman", publicKey: null },
        },
      },
      {
        ".superman/comment-baselines.json": JSON.stringify(
          { version: 1, exclude: ["pnpm-lock.yaml"], directives: [], counts: {} },
          null,
          2,
        ),
      },
    );
    expect(cfg.gates.comments?.enabled).toBe(true);
    stageGitIn(cwd, "checkout", "-b", "ticket/demo-13");
    writeRepoFile(cwd, "src/commented.ts", "// disallowed prose comment\nexport const flagged = 1;\n");
    stageGitIn(cwd, "add", "src/commented.ts");
    stageGitIn(cwd, "commit", "-m", "add commented file");
    const headSha = readHeadSha(cwd);
    expect(headSha).not.toBe(baseSha);

    const localLoc = await resolveLocalCacheDirectory(cwd, { host: makeFastGitHost(cwd), env: stageTestEnv(cwd) });
    expect(localLoc.ok).toBe(true);
    if (!localLoc.ok) return;
    plantPassEntries(localLoc.dir, actionsDir, ["G13"], headSha);

    const g13Run = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G13",
      receipt: ".superman-ci/g13-fresh.json",
      host: makeHybridHost(cwd, makeStandardToolRows(cwd)).host,
      env: stageTestEnv(cwd, { SUPERMAN_ACTIONS_CACHE_DIR: actionsDir }),
      now: FIXED_STAGE_NOW,
    });
    expect(g13Run.code).toBe(1);
    const parsed = JSON.parse(readFileSync(g13Run.receipt as string, "utf8")) as {
      results: { gate: string; status: string; reason?: string; cached?: unknown }[];
    };
    const g13Result = parsed.results.find((r) => r.gate === "G13");
    expect(g13Result?.status).toBe("fail");
    expect(g13Result?.reason).toContain("src/commented.ts");
    expect(g13Result?.cached).toBeUndefined();
  });
});
