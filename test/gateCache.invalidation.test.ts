import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { computeAffectedForRepo } from "../src/affected/model.ts";
import { selectMutationFromChangeModel } from "../src/affected/mutationConsumer.ts";
import type { AffectedReceiptBlock } from "../src/affected/types.ts";
import { clearStalePassLockout, recordConfirmedStalePass } from "../src/cache/eligibility.ts";
import { evictLocalCacheEntries, resolveLocalCacheDirectory } from "../src/cache/store.ts";
import { loadConfig, type SupermanConfig } from "../src/config.ts";
import { runStageGate } from "../src/gates/gateRunner.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { type Call, nodeHost, responderHost } from "./support/execHost.ts";
import { sha } from "./support/gateCacheFixtures.ts";
import {
  countJsonFiles,
  createStageCacheRepo,
  FIXED_STAGE_NOW,
  installCheckerBins,
  makeHybridHost,
  makeStandardToolRows,
  runStageQuality,
  writeRepoFile,
} from "./support/gateCacheStageHarness.ts";

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Policy refusal runtime identity, lockouts, coverage, and full-corpus invalidation", () => {
  it("returns probed runtime identity with nodeHost and digests on policy refusal and preserves dirty input integrity", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(
      dirs,
      {},
      {
        ".superman/deno-bootstrap/runtime-config.json": JSON.stringify({ launchFlags: ["--no-lock"] }),
        ".superman/ci/tool-assets.json": JSON.stringify({
          deno: {
            version: "2.9.8",
            status: "accepted",
            approval: "gate1#1",
            digests: [{ name: "runtime-config", path: ".superman/deno-bootstrap/runtime-config.json" }],
            "darwin-arm64": {
              url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-aarch64-apple-darwin.zip",
              sha256: "a".repeat(64),
              binarySha256: "b".repeat(64),
            },
            "linux-x64": {
              url: "https://github.com/denoland/deno/releases/download/v2.9.8/deno-x86_64-unknown-linux-gnu.zip",
              sha256: "c".repeat(64),
              binarySha256: "d".repeat(64),
            },
          },
        }),
      },
    );
    const headSha = gitIn(cwd, "rev-parse", "HEAD");
    const fakeNode = join(makeTempDir("superman-policy-ref-node-"), "node");
    writeFileSync(fakeNode, "#!/bin/sh\necho v26\n", { mode: 0o755 });
    const globalAny = globalThis as Record<string, unknown>;
    const prevDeno = globalAny.Deno;
    globalAny.Deno = { version: { deno: "2.9.8", v8: "15.8", typescript: "6.0.3" } };
    try {
      const makeProbeHost = () =>
        makeHybridHost(cwd, [
          [
            ({ program, args }: { program: string; args: string[] }) => program === fakeNode && args[0] === "--version",
            { status: 0, stdout: "v26.15.0\n" },
          ],
          [
            ({ program, args }: { program: string; args: string[] }) => program === fakeNode && args[0] === "-p",
            { status: 0, stdout: "undefined\n" },
          ],
          [() => true, { status: 0, stdout: "" }],
        ]);
      const env = cleanAffectedEnv({ SUPERMAN_NODE_BIN: fakeNode });
      const scoped = await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        headSha,
        testedMergeSha: headSha,
        evaluatedSha: headSha,
        branch: "main",
        gate: "G2",
        config: cfg,
        gateCache: { runtimeIdentity: { profileApproved: false } },
        host: makeProbeHost().host,
        env,
        now: FIXED_STAGE_NOW,
      });
      expect(scoped.code).toBe(1);
      expect(scoped.results[0]).toMatchObject({ gate: "G2", kind: "policy-refusal" });
      expect(scoped.stderr).toContain("§5.10");
      expect(scoped.runtimeIdentity.nodeHost).toEqual({ version: "v26.15.0", nodeDenoGlobal: "undefined" });
      expect(scoped.runtimeIdentity.digests).toBeDefined();

      const fullStage = await runStageQuality({
        root: cwd,
        stage: "ci",
        baseSha,
        headSha,
        testedMergeSha: headSha,
        evaluatedSha: headSha,
        branch: "main",
        config: cfg,
        gateCache: { runtimeIdentity: { profileApproved: false } },
        host: makeProbeHost().host,
        env,
        now: FIXED_STAGE_NOW,
      });
      expect(fullStage.results[0]).toMatchObject({ gate: "ci", kind: "policy-refusal" });
      expect(fullStage.runtimeIdentity.nodeHost).toEqual({ version: "v26.15.0", nodeDenoGlobal: "undefined" });
      expect(fullStage.inputIntegrity.status).toBe("pass");

      const origConfig = readFileSync(join(cwd, "superman.config.json"), "utf8");
      writeRepoFile(cwd, "superman.config.json", `${origConfig}\n`);
      try {
        const dirtyRefusal = await runStageQuality({
          root: cwd,
          stage: "pre-pr",
          baseSha,
          headSha,
          testedMergeSha: headSha,
          evaluatedSha: headSha,
          branch: "main",
          gate: "G2",
          config: cfg,
          gateCache: { runtimeIdentity: { profileApproved: false } },
          host: makeProbeHost().host,
          env,
          now: FIXED_STAGE_NOW,
        });
        expect(dirtyRefusal.results[0]).toMatchObject({ gate: "G2", kind: "policy-refusal" });
        expect(dirtyRefusal.inputIntegrity.status).toBe("fail");
      } finally {
        writeRepoFile(cwd, "superman.config.json", origConfig);
      }
    } finally {
      if (prevDeno === undefined) delete globalAny.Deno;
      else globalAny.Deno = prevDeno;
    }
  });

  it("discards buffered cache writes when a mid-run tracked file mutation fails input integrity", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(dirs, {}, {});
    installCheckerBins(cwd, { knip: "#!/bin/sh\n" });
    const cacheDir = makeTempDir("superman-midrun-integrity-");
    const origConfig = readFileSync(join(cwd, "superman.config.json"), "utf8");
    const mutatingHost = makeHybridHost(cwd, [
      [
        ({ args }: { args: string[] }) => args.includes("knip") && args.includes("--version"),
        { status: 0, stdout: "6.43.0\n" },
      ],
      [
        ({ args }: { args: string[] }) => args.includes("knip"),
        () => {
          writeRepoFile(cwd, "superman.config.json", `${origConfig}\n`);
          return { status: 0, stdout: JSON.stringify({ files: [], issues: [] }) };
        },
      ],
      [() => true, { status: 0, stdout: "" }],
    ]);
    const poisoned = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      headSha: baseSha,
      testedMergeSha: baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      gate: "G3",
      config: cfg,
      gateCache: { localCacheDir: cacheDir },
      host: mutatingHost.host,
      env: cleanAffectedEnv(),
      now: FIXED_STAGE_NOW,
    });
    expect(poisoned.inputIntegrity.status).toBe("fail");
    expect(countJsonFiles(cacheDir)).toBe(0);

    writeRepoFile(cwd, "superman.config.json", origConfig);
    const cleanHost = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const cleanRun = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      headSha: baseSha,
      testedMergeSha: baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      gate: "G3",
      config: cfg,
      gateCache: { localCacheDir: cacheDir },
      host: cleanHost.host,
      env: cleanAffectedEnv(),
      now: FIXED_STAGE_NOW,
    });
    expect(cleanRun.code, cleanRun.stderr).toBe(0);
    expect(cleanRun.inputIntegrity.status).toBe("pass");
    expect(cleanHost.calls.filter((c: Call) => c.args.includes("knip") && !c.args.includes("--version"))).toHaveLength(
      1,
    );
    expect(countJsonFiles(cacheDir)).toBe(1);

    const transientCacheDir = makeTempDir("superman-transient-integrity-");
    const baseHybrid = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const dirtyGitHost = responderHost([[() => true, { status: 0, stdout: " M superman.config.json\n" }]], cwd).host;
    let gateInputStatusCalls = 0;
    const transientHost = {
      ...baseHybrid.host,
      Command: class TransientGitCommand {
        private readonly inner: { spawn: () => unknown };
        constructor(
          program: string,
          options: { args: string[]; cwd?: string; env?: Record<string, string>; clearEnv?: boolean },
        ) {
          const isGateInputsStatus =
            program === "git" && options.args.includes("status") && options.args.includes("--");
          if (isGateInputsStatus) gateInputStatusCalls += 1;
          const targetHost = isGateInputsStatus && gateInputStatusCalls === 2 ? dirtyGitHost : baseHybrid.host;
          this.inner = new (targetHost.Command as unknown as new (p: string, o: unknown) => { spawn: () => unknown })(
            program,
            options,
          );
        }
        spawn() {
          return this.inner.spawn();
        }
      } as unknown as ReturnType<typeof nodeHost>["Command"],
    };
    const transientRun = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      headSha: baseSha,
      testedMergeSha: baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      gate: "G3",
      config: cfg,
      gateCache: { localCacheDir: transientCacheDir },
      host: transientHost,
      env: cleanAffectedEnv(),
      now: FIXED_STAGE_NOW,
    });
    expect(transientRun.inputIntegrity.status).toBe("fail");
    expect(countJsonFiles(transientCacheDir)).toBe(0);
  });

  it("discards buffered pre-pr cache writes when a non-gate-input file mutates mid-run", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(dirs, {}, {});
    installCheckerBins(cwd, { knip: "#!/bin/sh\n" });
    const cacheDir = makeTempDir("superman-midrun-src-");
    const mutatingSrcHost = makeHybridHost(cwd, [
      [
        ({ args }: { args: string[] }) => args.includes("knip") && args.includes("--version"),
        { status: 0, stdout: "6.43.0\n" },
      ],
      [
        ({ args }: { args: string[] }) => args.includes("knip"),
        () => {
          writeRepoFile(cwd, "notes/midrun.txt", "dirty mid-run\n");
          return { status: 0, stdout: JSON.stringify({ files: [], issues: [] }) };
        },
      ],
      [() => true, { status: 0, stdout: "" }],
    ]);
    try {
      const out = await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        headSha: baseSha,
        testedMergeSha: baseSha,
        evaluatedSha: baseSha,
        branch: "main",
        gate: "G3",
        config: cfg,
        gateCache: { localCacheDir: cacheDir },
        host: mutatingSrcHost.host,
        env: cleanAffectedEnv(),
        now: FIXED_STAGE_NOW,
      });
      expect(out.inputIntegrity.status).toBe("pass");
      expect(countJsonFiles(cacheDir)).toBe(0);
    } finally {
      rmSync(join(cwd, "notes"), { recursive: true, force: true });
    }
  });

  it("forces uncached full coverage when runtime identity is incomplete", async () => {
    const covPolicy = JSON.stringify({
      version: 1,
      target: 100,
      minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
      inventories: { product: ["src/**/*.ts", "apps/**/*.ts"] },
      exclude: ["**/*.test.ts", "test/**", "vitest.config.ts"],
    });
    const { cwd, baseSha, cfg } = createStageCacheRepo(dirs, {}, { ".superman/ci/coverage.json": covPolicy });
    gitIn(cwd, "checkout", "-b", "ticket/unknown-id-cov");
    writeRepoFile(cwd, "apps/widget/index.ts", "export const w = 2;\n");
    gitIn(cwd, "add", "apps/widget/index.ts");
    gitIn(cwd, "commit", "-m", "edit widget");
    const headSha = gitIn(cwd, "rev-parse", "HEAD");
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });

    const covSummaryPath = join(cwd, ".superman-ci", "coverage-summary.json");
    writeRepoFile(
      cwd,
      ".superman-ci/coverage-summary.json",
      JSON.stringify({
        generatedAt: FIXED_STAGE_NOW().toISOString(),
        reusedFiles: 0,
        inventories: [
          {
            name: "product",
            expectedFiles: ["apps/widget/index.ts", "src/index.ts"],
            reportedFiles: ["apps/widget/index.ts", "src/index.ts"],
            totals: {
              lines: { total: 10, covered: 10, skipped: 0, pct: 100 },
              statements: { total: 10, covered: 10, skipped: 0, pct: 100 },
              branches: { total: 10, covered: 10, skipped: 0, pct: 100 },
              functions: { total: 10, covered: 10, skipped: 0, pct: 100 },
            },
          },
        ],
      }),
    );

    const computed = await computeAffectedForRepo({
      root: cwd,
      config: cfg,
      baseSha,
      host: nodeHost(),
      env: cleanAffectedEnv(),
    });
    expect(computed.ok).toBe(true);
    const model = (computed as { ok: true; model: AffectedReceiptBlock }).model;

    const hUnknown = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const unknownOut = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      headSha,
      testedMergeSha: headSha,
      evaluatedSha: headSha,
      branch: "ticket/unknown-id-cov",
      gate: "G2",
      config: cfg,
      affectedModel: model,
      gateCache: { runtimeIdentity: { launchForm: "compiled" } },
      host: hUnknown.host,
      env: cleanAffectedEnv({ SUPERMAN_COVERAGE_REPORT: covSummaryPath }),
      now: FIXED_STAGE_NOW,
    });
    expect(unknownOut.code, unknownOut.stderr).toBe(0);
    expect(unknownOut.coverage?.actualMode).toBe("uncached-full");
    expect(hUnknown.calls.some((c: Call) => c.args.includes("vitest") && c.args.includes("--no-cache"))).toBe(true);
  });

  it("enforces persistent stale-pass lockout across local cache eviction until cleared with proof", async () => {
    const covPolicy = JSON.stringify({
      version: 1,
      target: 100,
      minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
      inventories: { product: ["src/**/*.ts", "apps/**/*.ts"] },
      exclude: ["**/*.test.ts", "test/**", "vitest.config.ts"],
    });
    const { cwd, baseSha, cfg } = createStageCacheRepo(dirs, {}, { ".superman/ci/coverage.json": covPolicy });
    gitIn(cwd, "checkout", "-b", "ticket/lockout-cov");
    writeRepoFile(cwd, "apps/widget/index.ts", "export const w = 2;\n");
    gitIn(cwd, "add", "apps/widget/index.ts");
    gitIn(cwd, "commit", "-m", "edit widget");
    const headSha = gitIn(cwd, "rev-parse", "HEAD");
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });

    const covSummaryPath = join(cwd, ".superman-ci", "coverage-summary.json");
    writeRepoFile(
      cwd,
      ".superman-ci/coverage-summary.json",
      JSON.stringify({
        generatedAt: FIXED_STAGE_NOW().toISOString(),
        reusedFiles: 0,
        inventories: [
          {
            name: "product",
            expectedFiles: ["apps/widget/index.ts", "src/index.ts"],
            reportedFiles: ["apps/widget/index.ts", "src/index.ts"],
            totals: {
              lines: { total: 10, covered: 10, skipped: 0, pct: 100 },
              statements: { total: 10, covered: 10, skipped: 0, pct: 100 },
              branches: { total: 10, covered: 10, skipped: 0, pct: 100 },
              functions: { total: 10, covered: 10, skipped: 0, pct: 100 },
            },
          },
        ],
      }),
    );

    const computed = await computeAffectedForRepo({
      root: cwd,
      config: cfg,
      baseSha,
      host: nodeHost(),
      env: cleanAffectedEnv(),
    });
    expect(computed.ok).toBe(true);
    const model = (computed as { ok: true; model: AffectedReceiptBlock }).model;

    const localLoc = await resolveLocalCacheDirectory(cwd, { host: nodeHost(), env: cleanAffectedEnv() });
    expect(localLoc.ok).toBe(true);
    if (!localLoc.ok) return;
    recordConfirmedStalePass(localLoc.lockoutsPath, {
      gate: "G2-test",
      inputModelHash: model.modelHash,
      key: sha("1"),
      detectedAt: "2026-12-08T11:00:00.000Z",
      reason: "confirmed stale pass",
    });
    evictLocalCacheEntries(localLoc.dir);
    const hLocked = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const lockedOut = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      headSha,
      testedMergeSha: headSha,
      evaluatedSha: headSha,
      branch: "ticket/lockout-cov",
      gate: "G2",
      config: cfg,
      affectedModel: model,
      host: hLocked.host,
      env: cleanAffectedEnv({ SUPERMAN_COVERAGE_REPORT: covSummaryPath }),
      now: FIXED_STAGE_NOW,
    });
    expect(lockedOut.code, lockedOut.stderr).toBe(0);
    expect(lockedOut.coverage?.actualMode).toBe("uncached-full");
    expect(hLocked.calls.some((c: Call) => c.args.includes("vitest") && c.args.includes("--no-cache"))).toBe(true);

    const cleared = clearStalePassLockout(localLoc.lockoutsPath, {
      gate: "G2-test",
      inputModelHash: model.modelHash,
      reviewedFix: { commitSha: headSha, reviewRef: "PR#21", newInputModelHash: sha("f") },
      invalidationFixtures: ["test/gateCache.invalidation.test.ts"],
      freshUncachedFullEvidence: {
        receiptSha: headSha,
        evaluatedSha: headSha,
        uncachedFull: true,
        verdict: "pass",
        executedAt: "2026-12-08T11:30:00.000Z",
      },
      now: FIXED_STAGE_NOW(),
    });
    expect(cleared.ok).toBe(true);
  });

  const setupUnifiedCoverageFixture = () => {
    const covPolicy = JSON.stringify({
      version: 1,
      target: 100,
      minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
      inventories: { product: ["src/**/*.ts", "apps/**/*.ts"] },
      exclude: ["**/*.test.ts", "test/**", "vitest.config.ts"],
    });
    const { cwd, baseSha, cfg } = createStageCacheRepo(dirs, {}, { ".superman/ci/coverage.json": covPolicy });
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });
    const fullTotals = {
      lines: { total: 10, covered: 10, skipped: 0, pct: 100 },
      statements: { total: 10, covered: 10, skipped: 0, pct: 100 },
      branches: { total: 10, covered: 10, skipped: 0, pct: 100 },
      functions: { total: 10, covered: 10, skipped: 0, pct: 100 },
    };
    const covDir = join(cwd, ".superman-ci", "coverage-deno-run1");
    mkdirSync(join(covDir, "product"), { recursive: true });
    writeFileSync(
      join(covDir, "product", "coverage-final.json"),
      JSON.stringify({ "apps/widget/index.ts": {}, "src/index.ts": {} }),
    );
    const noCacheCfg = structuredClone(cfg);
    if (noCacheCfg.affected?.cache) noCacheCfg.affected.cache.local = false;
    const writeUnified = (execution: "incremental" | "full", cachedFiles: number) => {
      writeFileSync(
        join(covDir, "coverage-receipt.json"),
        JSON.stringify({
          schema: "superman.coverage/1",
          evaluatedSha: baseSha,
          execution,
          cachedFiles,
          verdict: "pass",
          inventories: { product: { files: 2, total: fullTotals } },
          total: fullTotals,
        }),
      );
    };
    const runCovG2 = (opts: Record<string, unknown> = {}) =>
      runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        evaluatedSha: baseSha,
        branch: "main",
        gate: "G2",
        host: makeHybridHost(cwd, makeStandardToolRows(cwd)).host,
        env: cleanAffectedEnv({ SUPERMAN_DENO_BIN: join(cwd, "node_modules", ".bin", "deno") }),
        now: FIXED_STAGE_NOW,
        ...opts,
      });
    return { cfg, noCacheCfg, writeUnified, runCovG2 };
  };

  it("refuses incremental superman.coverage/1 receipt with cachedFiles > 0 when gate cache is active", async () => {
    const { cfg, writeUnified, runCovG2 } = setupUnifiedCoverageFixture();
    writeUnified("incremental", 1);
    const res = await runCovG2({ config: cfg });
    expect(res.code).toBe(1);
    expect(res.results[0]).toMatchObject({ gate: "G2", kind: "policy-refusal" });
    expect(res.results[0]?.reason).toContain("incremental or cached coverage reuse is forbidden");
  });

  it("refuses incremental superman.coverage/1 receipt with zero cachedFiles when gate cache is active", async () => {
    const { cfg, writeUnified, runCovG2 } = setupUnifiedCoverageFixture();
    writeUnified("incremental", 0);
    const res = await runCovG2({ config: cfg });
    expect(res.code).toBe(1);
    expect(res.results[0]).toMatchObject({ gate: "G2", kind: "policy-refusal" });
  });

  it("refuses incremental superman.coverage/1 receipt on nightly stage", async () => {
    const { cfg, writeUnified, runCovG2 } = setupUnifiedCoverageFixture();
    writeUnified("incremental", 0);
    const res = await runCovG2({ stage: "nightly", config: cfg });
    expect(res.code).toBe(1);
    expect(res.results[0]).toMatchObject({
      gate: "G2",
      kind: "policy-refusal",
      reason: "G2: nightly coverage must be uncached full execution",
    });
  });

  it("refuses cached superman.coverage/1 receipt when uncached full execution is required", async () => {
    const { cfg, writeUnified, runCovG2 } = setupUnifiedCoverageFixture();
    writeUnified("full", 1);
    const res = await runCovG2({ config: cfg, gateCache: { runtimeIdentity: { launchForm: "compiled" } } });
    expect(res.code).toBe(1);
    expect(res.results[0]).toMatchObject({ gate: "G2", kind: "policy-refusal" });
    expect(res.results[0]?.reason).toContain("coverage must be uncached full execution");
  });

  it("refuses incremental superman.coverage/1 receipt when G2-coverage is quarantined with cache disabled", async () => {
    const { noCacheCfg, writeUnified, runCovG2 } = setupUnifiedCoverageFixture();
    writeUnified("incremental", 0);
    const res = await runCovG2({
      stage: "ci",
      config: noCacheCfg,
      safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: ["G2-coverage"] },
    });
    expect(res.code).toBe(1);
    expect(res.results[0]).toMatchObject({ gate: "G2", kind: "policy-refusal" });
    expect(res.results[0]?.reason).toContain("G2-coverage is quarantined");
  });

  it("refuses incremental superman.coverage/1 receipt when safety ledger state is unhealthy with cache disabled", async () => {
    const { noCacheCfg, writeUnified, runCovG2 } = setupUnifiedCoverageFixture();
    writeUnified("incremental", 0);
    const res = await runCovG2({
      stage: "ci",
      config: noCacheCfg,
      safetyLedger: { state: "off", selectionMissRate: 0, cacheQuarantines: [] },
    });
    expect(res.code).toBe(1);
    expect(res.results[0]).toMatchObject({ gate: "G2", kind: "policy-refusal" });
    expect(res.results[0]?.reason).toContain("safety ledger state off requires uncached full coverage");
  });

  it("refuses cachedFiles > 0 in superman.coverage/1 receipt on configured stage even when gate cache is disabled", async () => {
    const { noCacheCfg, writeUnified, runCovG2 } = setupUnifiedCoverageFixture();
    writeUnified("incremental", 1);
    const withConfig = await runCovG2({ stage: "ci", config: noCacheCfg });
    expect(withConfig.code).toBe(1);
    expect(withConfig.results[0]).toMatchObject({ gate: "G2", kind: "policy-refusal" });
    expect(withConfig.results[0]?.reason).toContain("incremental or cached coverage reuse is forbidden");

    const withLedgerOnly = await runCovG2({
      stage: "ci",
      safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
    });
    expect(withLedgerOnly.code).toBe(1);
    expect(withLedgerOnly.results[0]).toMatchObject({ gate: "G2", kind: "policy-refusal" });
  });

  it("accepts incremental superman.coverage/1 receipt with zero cachedFiles when cache is disabled and safety ledger is healthy", async () => {
    const { noCacheCfg, writeUnified, runCovG2 } = setupUnifiedCoverageFixture();
    writeUnified("incremental", 0);
    const healthyPass = await runCovG2({
      stage: "ci",
      config: noCacheCfg,
      safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
    });
    expect(healthyPass.code, healthyPass.stderr).toBe(0);

    const noLedgerPass = await runCovG2({ stage: "ci", config: noCacheCfg });
    expect(noLedgerPass.code, noLedgerPass.stderr).toBe(0);
  });

  it("preserves unconfigured direct coverage receipt parsing when config, safetyLedger, and gate cache are all absent", async () => {
    const { writeUnified, runCovG2 } = setupUnifiedCoverageFixture();
    writeUnified("incremental", 1);
    const unconfiguredPass = await runCovG2({ stage: "ci" });
    expect(unconfiguredPass.code, unconfiguredPass.stderr).toBe(0);
  });

  it("accepts full uncached superman.coverage/1 receipt with active gate cache", async () => {
    const { cfg, writeUnified, runCovG2 } = setupUnifiedCoverageFixture();
    writeUnified("full", 0);
    const fullPass = await runCovG2({ config: cfg });
    expect(fullPass.code, fullPass.stderr).toBe(0);
  });

  it("forces fresh uncached G2 execution under coverage policy", async () => {
    const covPolicy = JSON.stringify({
      version: 1,
      target: 100,
      minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
      inventories: { product: ["src/**/*.ts", "apps/**/*.ts"] },
      exclude: ["**/*.test.ts", "test/**", "vitest.config.ts"],
    });
    const { cwd, baseSha } = createStageCacheRepo(dirs, {}, { ".superman/ci/coverage.json": covPolicy });
    gitIn(cwd, "checkout", "-b", "ticket/cov-fresh");
    writeRepoFile(cwd, "apps/widget/index.ts", "export const w = 2;\n");
    gitIn(cwd, "add", "apps/widget/index.ts");
    gitIn(cwd, "commit", "-m", "edit widget");
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });
    const covSummaryPath = join(cwd, ".superman-ci", "coverage-summary.json");
    writeRepoFile(
      cwd,
      ".superman-ci/coverage-summary.json",
      JSON.stringify({
        generatedAt: FIXED_STAGE_NOW().toISOString(),
        reusedFiles: 0,
        inventories: [
          {
            name: "product",
            expectedFiles: ["apps/widget/index.ts", "src/index.ts"],
            reportedFiles: ["apps/widget/index.ts", "src/index.ts"],
            totals: {
              lines: { total: 10, covered: 10, skipped: 0, pct: 100 },
              statements: { total: 10, covered: 10, skipped: 0, pct: 100 },
              branches: { total: 10, covered: 10, skipped: 0, pct: 100 },
              functions: { total: 10, covered: 10, skipped: 0, pct: 100 },
            },
          },
        ],
      }),
    );
    const runCovG2 = async (affected: boolean, label: string) => {
      const h = makeHybridHost(cwd, makeStandardToolRows(cwd));
      const res = await runStageGate({
        cwd,
        stage: "pre-pr",
        base: baseSha,
        gate: "G2",
        affected,
        receipt: `.superman-ci/${label}.json`,
        host: h.host,
        env: cleanAffectedEnv({
          SUPERMAN_COVERAGE_REPORT: covSummaryPath,
          SUPERMAN_DENO_BIN: join(cwd, "node_modules", ".bin", "deno"),
        }),
        now: FIXED_STAGE_NOW,
      });
      return { res, calls: h.calls };
    };
    await runCovG2(true, "cov-aff1");
    const aff2 = await runCovG2(true, "cov-aff2");
    expect(aff2.res.code, aff2.res.stderr).toBe(0);
    expect(aff2.calls.filter((c: Call) => c.args.includes("vitest")).length).toBeGreaterThan(0);
    await runCovG2(false, "cov-full1");
    const full2 = await runCovG2(false, "cov-full2");
    expect(full2.res.code, full2.res.stderr).toBe(0);
    expect(full2.calls.filter((c: Call) => c.args.includes("vitest")).length).toBeGreaterThan(0);
  });

  it("broadens G6 mutation selection fresh when fixture files change", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(dirs, {}, {});
    gitIn(cwd, "checkout", "-b", "ticket/fix-broaden");
    writeRepoFile(cwd, "test/fixtures/data.json", '{"v":2}\n');
    gitIn(cwd, "add", "test/fixtures/data.json");
    gitIn(cwd, "commit", "-m", "fixture change");
    const fixModelRes = await computeAffectedForRepo({
      root: cwd,
      config: cfg,
      baseSha,
      host: nodeHost(),
      env: cleanAffectedEnv(),
    });
    expect(fixModelRes.ok).toBe(true);
    const fixModel = (fixModelRes as { ok: true; model: AffectedReceiptBlock }).model;
    const g6Plan = selectMutationFromChangeModel(fixModel, {
      lane: "normal",
      baseFiles: ["src/index.ts", "apps/widget/index.ts"],
      candidateFiles: ["src/index.ts", "apps/widget/index.ts"],
      productScope: ["src/**/*.ts", "apps/**/*.ts"],
    });
    expect(g6Plan.freshExecutionRequired).toBe(true);
    expect(g6Plan.cacheReuseAllowed).toBe(false);
    expect(g6Plan.broadened).toBe(true);
    expect(g6Plan.broadenedReasons).toContain("unknown-fixture-impact");
  });

  it("invalidates full-mode typecheck and test caches on test, colocated test, non-mutationScope, and schema edits", async () => {
    const { cwd, baseSha } = createStageCacheRepo(
      dirs,
      {
        enabled: false,
        cache: {
          local: true,
          actions: false,
          resetAt: null,
          remote: { url: null, bucketPrefix: "s", publicKey: null },
        },
      },
      {
        "src/colocated.test.ts": "export const c = 1;\n",
        "apps/extra/data.json": '{"v":1}\n',
      },
    );
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });
    gitIn(cwd, "checkout", "-b", "ticket/full-invalidation");
    const runFullG2 = async (label: string) => {
      const h = makeHybridHost(cwd, makeStandardToolRows(cwd));
      const res = await runStageGate({
        cwd,
        stage: "pre-pr",
        base: baseSha,
        gate: "G2",
        receipt: `.superman-ci/${label}.json`,
        host: h.host,
        env: cleanAffectedEnv({ SUPERMAN_DENO_BIN: join(cwd, "node_modules", ".bin", "deno") }),
        now: FIXED_STAGE_NOW,
      });
      return { res, calls: h.calls };
    };
    const r1 = await runFullG2("f1");
    expect(r1.res.code, r1.res.stderr).toBe(0);
    const r1Json = JSON.parse(readFileSync(r1.res.receipt as string, "utf8")) as {
      results: { gate: string; metrics?: { tests?: number } }[];
    };
    expect(r1Json.results.find((r) => r.gate === "G2")?.metrics).toEqual({ tests: 2 });

    const r2 = await runFullG2("f2");
    expect(r2.calls.filter((c: Call) => c.args.includes("tsrs"))).toHaveLength(0);
    expect(r2.calls.filter((c: Call) => c.args.includes("vitest"))).toHaveLength(0);

    for (const [rel, body, expectTsrsMiss] of [
      ["test/widget.test.ts", "export const ok = false;\n", true],
      ["src/colocated.test.ts", "export const c = 2;\n", true],
      ["apps/extra/data.json", '{"v":2}\n', false],
      ["schema/config.v1.json", '{"type":"object","title":"v2"}\n', false],
    ] as const) {
      writeRepoFile(cwd, rel, body);
      gitIn(cwd, "add", rel);
      gitIn(cwd, "commit", "-m", `edit ${rel}`);
      const r = await runFullG2(rel.replace(/[^a-z0-9]/giu, "_"));
      expect(r.res.code, `${rel}: ${r.res.stderr}`).toBe(0);
      expect(r.calls.filter((c: Call) => c.args.includes("vitest")).length, `vitest miss on ${rel}`).toBeGreaterThan(0);
      if (expectTsrsMiss) {
        expect(r.calls.filter((c: Call) => c.args.includes("tsrs")).length, `tsrs miss on ${rel}`).toBeGreaterThan(0);
      }
    }
  });

  it("invalidates full-mode typecheck and test caches on affected.global, env, and capability policy edits", async () => {
    const { cwd, baseSha } = createStageCacheRepo(
      dirs,
      {
        enabled: false,
        global: ["shared/global.json"],
        cache: {
          local: true,
          actions: false,
          resetAt: null,
          remote: { url: null, bucketPrefix: "s", publicKey: null },
        },
      },
      {
        "shared/global.json": '{"v":1}\n',
        ".superman/env.json": '{"allow":["A"]}\n',
        ".superman/capabilities.json": '{"read":["."]}\n',
      },
    );
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });
    gitIn(cwd, "checkout", "-b", "ticket/global-invalidation");
    const runFullG2 = async (label: string) => {
      const h = makeHybridHost(cwd, makeStandardToolRows(cwd));
      const res = await runStageGate({
        cwd,
        stage: "pre-pr",
        base: baseSha,
        gate: "G2",
        receipt: `.superman-ci/${label}.json`,
        host: h.host,
        env: cleanAffectedEnv({ SUPERMAN_DENO_BIN: join(cwd, "node_modules", ".bin", "deno") }),
        now: FIXED_STAGE_NOW,
      });
      return { res, calls: h.calls };
    };
    expect((await runFullG2("g1")).res.code).toBe(0);
    expect((await runFullG2("g2")).calls.filter((c: Call) => c.args.includes("vitest"))).toHaveLength(0);
    for (const [rel, body] of [
      ["shared/global.json", '{"v":2}\n'],
      [".superman/env.json", '{"allow":["A","B"]}\n'],
      [".superman/capabilities.json", '{"read":[".","/etc"]}\n'],
    ] as const) {
      writeRepoFile(cwd, rel, body);
      gitIn(cwd, "add", rel);
      gitIn(cwd, "commit", "-m", `edit ${rel}`);
      const r = await runFullG2(rel.replace(/[^a-z0-9]/giu, "_"));
      expect(r.res.code, `${rel}: ${r.res.stderr}`).toBe(0);
      expect(r.calls.filter((c: Call) => c.args.includes("tsrs")).length, `tsrs miss on ${rel}`).toBeGreaterThan(0);
      expect(r.calls.filter((c: Call) => c.args.includes("vitest")).length, `vitest miss on ${rel}`).toBeGreaterThan(0);
    }
  });

  it("invalidates project-scoped typecheck when a referenced library changes", async () => {
    const { cwd, baseSha } = createStageCacheRepo(
      dirs,
      {
        typecheck: {
          mode: "verified-projects",
          projects: [
            {
              id: "lib",
              root: "packages/lib",
              match: ["packages/lib/**"],
              command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/lib/tsconfig.json"],
            },
            {
              id: "app",
              root: "packages/app",
              match: ["packages/app/**"],
              references: ["lib"],
              command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
            },
          ],
        },
        globs: [
          {
            match: "packages/lib/**",
            target: "projects:lib",
            test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"],
          },
          {
            match: "packages/app/**",
            target: "projects:app",
            test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"],
          },
        ],
      },
      {
        "packages/lib/tsconfig.json": '{"compilerOptions":{"composite":true}}\n',
        "packages/lib/src/types.ts": "export type Num = number;\n",
        "packages/lib/src/types.d.ts": "export type Num = number;\n",
        "packages/app/tsconfig.json": '{"references":[{"path":"../lib"}]}\n',
        "packages/app/src/index.ts": 'import type { Num } from "../../lib/src/types.ts"; export const n: Num = 1;\n',
      },
    );
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });
    gitIn(cwd, "checkout", "-b", "ticket/proj-ref");
    writeRepoFile(
      cwd,
      "packages/app/src/index.ts",
      'import type { Num } from "../../lib/src/types.ts"; export const n: Num = 2;\n',
    );
    gitIn(cwd, "add", "packages/app/src/index.ts");
    gitIn(cwd, "commit", "-m", "edit app");
    const projCfg = loadConfig(cwd).config as SupermanConfig;
    const makeProjectModel = (headSha: string): AffectedReceiptBlock => ({
      mode: "affected",
      base: baseSha,
      head: headSha,
      evaluatedSha: headSha,
      snapshotHash: sha("a"),
      modelHash: sha("b"),
      changedFiles: [{ path: "packages/app/src/index.ts", status: "M" }],
      providers: [{ id: "projects", version: "1", precision: "project", confidence: "exact" }],
      targets: [
        {
          id: "projects:app",
          provider: "projects",
          kind: "ordinary",
          files: ["packages/app/src/index.ts"],
          reasons: ["changed"],
          commands: {
            typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
            test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"],
          },
          identities: {},
        },
      ],
      forceFull: null,
      typecheckFallback: null,
      safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
      execution: {
        selectionMode: "affected",
        cacheReuseAllowed: true,
        uncachedFullRequired: false,
        completeScopeGates: ["G5"],
        freshOnlyGates: ["G6"],
      },
      runtimeIdentity: {
        engine: "node",
        version: process.versions.node,
        channel: "stable",
        form: "source",
        inputHashes: {},
      },
      criticalAcceptance: {
        outsideOrdinarySelection: true,
        cacheReuseAllowed: false,
        policyProtected: true,
        cases: [],
      },
    });
    const runDirectProj = async (headSha: string) => {
      const h = makeHybridHost(cwd, makeStandardToolRows(cwd));
      const res = await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        headSha,
        testedMergeSha: headSha,
        evaluatedSha: headSha,
        branch: "ticket/proj-ref",
        gate: "G2",
        config: projCfg,
        affectedModel: makeProjectModel(headSha),
        host: h.host,
        env: cleanAffectedEnv({ SUPERMAN_DENO_BIN: join(cwd, "node_modules", ".bin", "deno") }),
        now: FIXED_STAGE_NOW,
      });
      return { res, calls: h.calls };
    };
    const head1 = gitIn(cwd, "rev-parse", "HEAD");
    expect(
      (await runDirectProj(head1)).calls.filter((c: Call) => c.args.includes("packages/app/tsconfig.json")),
    ).toHaveLength(1);
    expect(
      (await runDirectProj(head1)).calls.filter((c: Call) => c.args.includes("packages/app/tsconfig.json")),
    ).toHaveLength(0);
    writeRepoFile(cwd, "packages/lib/src/types.ts", "export type Num = string;\n");
    writeRepoFile(cwd, "packages/lib/src/types.d.ts", "export type Num = string;\n");
    gitIn(cwd, "add", "packages/lib/src/types.ts", "packages/lib/src/types.d.ts");
    gitIn(cwd, "commit", "-m", "edit lib");
    const head2 = gitIn(cwd, "rev-parse", "HEAD");
    expect(
      (await runDirectProj(head2)).calls.filter((c: Call) => c.args.includes("packages/app/tsconfig.json")).length,
    ).toBeGreaterThan(0);
  });

  it("invalidates ts:project typecheck cache when referenced library source, .d.mts, or .d.cts files change", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(
      dirs,
      {},
      {
        "packages/lib/tsconfig.json": '{"compilerOptions":{"composite":true}}\n',
        "packages/lib/src/types.ts": "export type Val = number;\n",
        "packages/lib/src/esm.d.mts": "export type Esm = number;\n",
        "packages/lib/src/cjs.d.cts": "export type Cjs = number;\n",
        "packages/app/tsconfig.json": '{"references":[{"path":"../lib"}]}\n',
        "packages/app/src/index.ts": 'import type { Val } from "../../lib/src/types.ts"; export const v: Val = 1;\n',
      },
    );
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });
    gitIn(cwd, "checkout", "-b", "ticket/ts-project-ref");
    const cacheDir = makeTempDir("superman-ts-proj-cache-");
    const makeTsProjectModel = (headSha: string): AffectedReceiptBlock => ({
      mode: "affected",
      base: baseSha,
      head: headSha,
      evaluatedSha: headSha,
      snapshotHash: sha("a"),
      modelHash: sha("b"),
      changedFiles: [{ path: "packages/app/src/index.ts", status: "M" }],
      providers: [{ id: "ts", version: "1", precision: "project", confidence: "exact" }],
      targets: [
        {
          id: "ts:project:app",
          provider: "ts",
          kind: "ordinary",
          files: ["packages/app/src/index.ts"],
          reasons: ["changed"],
          commands: {
            typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
            test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"],
          },
          identities: {},
        },
      ],
      forceFull: null,
      typecheckFallback: null,
      safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
      execution: {
        selectionMode: "affected",
        cacheReuseAllowed: true,
        uncachedFullRequired: false,
        completeScopeGates: ["G5"],
        freshOnlyGates: ["G6"],
      },
      runtimeIdentity: {
        engine: "node",
        version: process.versions.node,
        channel: "stable",
        form: "source",
        inputHashes: {},
      },
      criticalAcceptance: {
        outsideOrdinarySelection: true,
        cacheReuseAllowed: false,
        policyProtected: true,
        cases: [],
      },
    });
    const runTsProj = async (headSha: string) => {
      const h = makeHybridHost(cwd, makeStandardToolRows(cwd));
      const res = await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        headSha,
        testedMergeSha: headSha,
        evaluatedSha: headSha,
        branch: "ticket/ts-project-ref",
        gate: "G2",
        config: cfg,
        affectedModel: makeTsProjectModel(headSha),
        gateCache: { localCacheDir: cacheDir },
        host: h.host,
        env: cleanAffectedEnv({ SUPERMAN_DENO_BIN: join(cwd, "node_modules", ".bin", "deno") }),
        now: FIXED_STAGE_NOW,
      });
      return { res, tsrsRuns: h.calls.filter((c: Call) => c.args.includes("packages/app/tsconfig.json")) };
    };

    const head1 = gitIn(cwd, "rev-parse", "HEAD");
    expect((await runTsProj(head1)).tsrsRuns).toHaveLength(1);
    expect((await runTsProj(head1)).tsrsRuns).toHaveLength(0);

    for (const [rel, content] of [
      ["packages/lib/src/types.ts", "export type Val = string;\n"],
      ["packages/lib/src/esm.d.mts", "export type Esm = string;\n"],
      ["packages/lib/src/cjs.d.cts", "export type Cjs = string;\n"],
    ] as const) {
      writeRepoFile(cwd, rel, content);
      gitIn(cwd, "add", rel);
      gitIn(cwd, "commit", "-m", `edit ${rel}`);
      const nextHead = gitIn(cwd, "rev-parse", "HEAD");
      const out = await runTsProj(nextHead);
      expect(out.res.code, out.res.stderr).toBe(0);
      expect(out.tsrsRuns, `expected miss on ${rel}`).toHaveLength(1);
    }
  });

  it("loads common Git metadata lockouts even when only the Actions cache tier is enabled", async () => {
    const actDir = makeTempDir("superman-act-lockout-");
    const { cwd: actRepo, baseSha: actBase } = createStageCacheRepo(
      dirs,
      {
        cache: {
          local: false,
          actions: true,
          resetAt: null,
          remote: { url: null, bucketPrefix: "s", publicKey: null },
        },
      },
      {},
    );
    installCheckerBins(actRepo, { knip: "#!/bin/sh\n" });
    const runActG3 = async (label: string) => {
      const h = makeHybridHost(actRepo, makeStandardToolRows(actRepo));
      const res = await runStageGate({
        cwd: actRepo,
        stage: "pre-pr",
        base: actBase,
        gate: "G3",
        receipt: `.superman-ci/${label}.json`,
        host: h.host,
        env: cleanAffectedEnv({ SUPERMAN_ACTIONS_CACHE_DIR: actDir }),
        now: FIXED_STAGE_NOW,
      });
      return { res, calls: h.calls };
    };
    expect((await runActG3("a1")).res.code).toBe(0);
    expect((await runActG3("a2")).calls.filter((c: Call) => c.args.includes("knip"))).toHaveLength(0);
    const commonGit = gitIn(actRepo, "rev-parse", "--path-format=absolute", "--git-common-dir");
    recordConfirmedStalePass(join(commonGit, "superman", "cache", "lockouts.json"), {
      gate: "G3",
      inputModelHash: sha("1"),
      key: sha("2"),
      detectedAt: "2026-12-08T00:00:00.000Z",
      reason: "confirmed stale G3 pass",
    });
    expect((await runActG3("a3")).calls.filter((c: Call) => c.args.includes("knip")).length).toBeGreaterThan(0);
  });

  it("invalidates full repo:typecheck cache when a non-TypeScript source file changes", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(
      dirs,
      {},
      {
        "Cargo.toml": '[workspace]\nmembers = ["crates/app"]\n',
        "crates/app/src/lib.rs": "pub fn answer() -> u32 { 1 }\n",
      },
    );
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });
    const cacheDir = makeTempDir("superman-non-ts-tc-");
    const runFullG2 = async (headSha: string) => {
      const h = makeHybridHost(cwd, makeStandardToolRows(cwd));
      const res = await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        headSha,
        testedMergeSha: headSha,
        evaluatedSha: headSha,
        branch: "ticket/rust-tc",
        gate: "G2",
        config: cfg,
        gateCache: { localCacheDir: cacheDir },
        host: h.host,
        env: cleanAffectedEnv({ SUPERMAN_DENO_BIN: join(cwd, "node_modules", ".bin", "deno") }),
        now: FIXED_STAGE_NOW,
      });
      return { res, tsrsRuns: h.calls.filter((c: Call) => c.args.includes("tsrs")) };
    };
    expect((await runFullG2(baseSha)).tsrsRuns).toHaveLength(1);
    expect((await runFullG2(baseSha)).tsrsRuns).toHaveLength(0);
    writeRepoFile(cwd, "crates/app/src/lib.rs", "pub fn answer() -> u32 { 2 }\n");
    gitIn(cwd, "add", "crates/app/src/lib.rs");
    gitIn(cwd, "commit", "-m", "edit rust source");
    const nextSha = gitIn(cwd, "rev-parse", "HEAD");
    const afterEdit = await runFullG2(nextSha);
    expect(afterEdit.res.code, afterEdit.res.stderr).toBe(0);
    expect(afterEdit.tsrsRuns).toHaveLength(1);
  });

  it("invalidates both project-scoped and full repo:typecheck caches when a TypeScript-imported JSON module changes", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(
      dirs,
      {},
      {
        "src/data/values.json": '{"count":1}\n',
        "apps/widget/index.ts": 'import data from "../../src/data/values.json"; export const c = data.count;\n',
      },
    );
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });
    const cacheDir = makeTempDir("superman-json-module-tc-");
    const runFullG2 = async (headSha: string) => {
      const h = makeHybridHost(cwd, makeStandardToolRows(cwd));
      const res = await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        headSha,
        testedMergeSha: headSha,
        evaluatedSha: headSha,
        branch: "ticket/json-tc",
        gate: "G2",
        config: cfg,
        gateCache: { localCacheDir: cacheDir },
        host: h.host,
        env: cleanAffectedEnv({ SUPERMAN_DENO_BIN: join(cwd, "node_modules", ".bin", "deno") }),
        now: FIXED_STAGE_NOW,
      });
      return { res, tsrsRuns: h.calls.filter((c: Call) => c.args.includes("tsrs")) };
    };
    const makeProjModel = (headSha: string): AffectedReceiptBlock => ({
      mode: "affected",
      base: baseSha,
      head: headSha,
      evaluatedSha: headSha,
      snapshotHash: sha("j"),
      modelHash: sha("k"),
      changedFiles: [{ path: "apps/widget/index.ts", status: "M" }],
      providers: [{ id: "projects", version: "1", precision: "project", confidence: "exact" }],
      targets: [
        {
          id: "projects:widget",
          provider: "projects",
          kind: "ordinary",
          files: ["apps/widget/index.ts"],
          reasons: ["changed"],
          commands: {
            typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "apps/widget/tsconfig.json"],
            test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"],
          },
          identities: {},
        },
      ],
      forceFull: null,
      typecheckFallback: null,
      safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
      execution: {
        selectionMode: "affected",
        cacheReuseAllowed: true,
        uncachedFullRequired: false,
        completeScopeGates: ["G5"],
        freshOnlyGates: ["G6"],
      },
      runtimeIdentity: {
        engine: "node",
        version: process.versions.node,
        channel: "stable",
        form: "source",
        inputHashes: {},
      },
      criticalAcceptance: {
        outsideOrdinarySelection: true,
        cacheReuseAllowed: false,
        policyProtected: true,
        cases: [],
      },
    });
    const runProjG2 = async (headSha: string) => {
      const h = makeHybridHost(cwd, makeStandardToolRows(cwd));
      const res = await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        headSha,
        testedMergeSha: headSha,
        evaluatedSha: headSha,
        branch: "ticket/json-tc",
        gate: "G2",
        config: cfg,
        affectedModel: makeProjModel(headSha),
        gateCache: { localCacheDir: cacheDir },
        host: h.host,
        env: cleanAffectedEnv({ SUPERMAN_DENO_BIN: join(cwd, "node_modules", ".bin", "deno") }),
        now: FIXED_STAGE_NOW,
      });
      return { res, tsrsRuns: h.calls.filter((c: Call) => c.args.includes("apps/widget/tsconfig.json")) };
    };

    expect((await runFullG2(baseSha)).tsrsRuns).toHaveLength(1);
    expect((await runFullG2(baseSha)).tsrsRuns).toHaveLength(0);
    expect((await runProjG2(baseSha)).tsrsRuns).toHaveLength(1);
    expect((await runProjG2(baseSha)).tsrsRuns).toHaveLength(0);

    writeRepoFile(cwd, "src/data/values.json", '{"count":2}\n');
    gitIn(cwd, "add", "src/data/values.json");
    gitIn(cwd, "commit", "-m", "edit imported json module");
    const nextSha = gitIn(cwd, "rev-parse", "HEAD");
    expect((await runFullG2(nextSha)).tsrsRuns).toHaveLength(1);
    expect((await runProjG2(nextSha)).tsrsRuns).toHaveLength(1);
  });

  it("invalidates affected rust:app G2-test cache when a workspace dependency crate file changes", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(
      dirs,
      {},
      {
        "crates/core/src/lib.rs": "pub fn val() -> u32 { 1 }\n",
        "crates/app/src/lib.rs": "pub fn run() -> u32 { core::val() }\n",
      },
    );
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });
    const cacheDir = makeTempDir("superman-rust-dep-test-");
    const makeRustModel = (headSha: string): AffectedReceiptBlock => ({
      mode: "affected",
      base: baseSha,
      head: headSha,
      evaluatedSha: headSha,
      snapshotHash: sha("r"),
      modelHash: sha("s"),
      changedFiles: [{ path: "crates/app/src/lib.rs", status: "M" }],
      providers: [{ id: "rust", version: "1", precision: "package", confidence: "exact" }],
      targets: [
        {
          id: "rust:app",
          provider: "rust",
          kind: "ordinary",
          files: ["crates/app/src/lib.rs"],
          reasons: ["changed"],
          commands: {
            typecheck: ["pnpm", "exec", "tsrs", "--noEmit"],
            test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"],
          },
          identities: {},
        },
      ],
      forceFull: null,
      typecheckFallback: null,
      safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
      execution: {
        selectionMode: "affected",
        cacheReuseAllowed: true,
        uncachedFullRequired: false,
        completeScopeGates: ["G5"],
        freshOnlyGates: ["G6"],
      },
      runtimeIdentity: {
        engine: "node",
        version: process.versions.node,
        channel: "stable",
        form: "source",
        inputHashes: {},
      },
      criticalAcceptance: {
        outsideOrdinarySelection: true,
        cacheReuseAllowed: false,
        policyProtected: true,
        cases: [],
      },
    });
    const runRust = async (headSha: string) => {
      const h = makeHybridHost(cwd, makeStandardToolRows(cwd));
      const res = await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        headSha,
        testedMergeSha: headSha,
        evaluatedSha: headSha,
        branch: "ticket/rust-dep",
        gate: "G2",
        config: cfg,
        affectedModel: makeRustModel(headSha),
        gateCache: { localCacheDir: cacheDir },
        host: h.host,
        env: cleanAffectedEnv({ SUPERMAN_DENO_BIN: join(cwd, "node_modules", ".bin", "deno") }),
        now: FIXED_STAGE_NOW,
      });
      return { res, testRuns: h.calls.filter((c: Call) => c.args.includes("vitest")) };
    };
    expect((await runRust(baseSha)).testRuns).toHaveLength(1);
    expect((await runRust(baseSha)).testRuns).toHaveLength(0);
    writeRepoFile(cwd, "crates/core/src/lib.rs", "pub fn val() -> u32 { 2 }\n");
    gitIn(cwd, "add", "crates/core/src/lib.rs");
    gitIn(cwd, "commit", "-m", "edit rust workspace dependency crate");
    const nextSha = gitIn(cwd, "rev-parse", "HEAD");
    const afterEdit = await runRust(nextSha);
    expect(afterEdit.res.code, afterEdit.res.stderr).toBe(0);
    expect(afterEdit.testRuns).toHaveLength(1);
  });

  it("invalidates affected elixir:web G2-test cache when an umbrella dependency app file changes", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(
      dirs,
      {},
      {
        "apps/core/lib/core.ex": "defmodule Core, do: def val, do: 1\n",
        "apps/web/lib/web.ex": "defmodule Web, do: def run, do: Core.val()\n",
      },
    );
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });
    const cacheDir = makeTempDir("superman-elixir-dep-test-");
    const makeElixirModel = (headSha: string): AffectedReceiptBlock => ({
      mode: "affected",
      base: baseSha,
      head: headSha,
      evaluatedSha: headSha,
      snapshotHash: sha("e"),
      modelHash: sha("f"),
      changedFiles: [{ path: "apps/web/lib/web.ex", status: "M" }],
      providers: [{ id: "elixir", version: "1", precision: "package", confidence: "exact" }],
      targets: [
        {
          id: "elixir:web",
          provider: "elixir",
          kind: "ordinary",
          files: ["apps/web/lib/web.ex"],
          reasons: ["changed"],
          commands: {
            typecheck: ["pnpm", "exec", "tsrs", "--noEmit"],
            test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"],
          },
          identities: {},
        },
      ],
      forceFull: null,
      typecheckFallback: null,
      safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
      execution: {
        selectionMode: "affected",
        cacheReuseAllowed: true,
        uncachedFullRequired: false,
        completeScopeGates: ["G5"],
        freshOnlyGates: ["G6"],
      },
      runtimeIdentity: {
        engine: "node",
        version: process.versions.node,
        channel: "stable",
        form: "source",
        inputHashes: {},
      },
      criticalAcceptance: {
        outsideOrdinarySelection: true,
        cacheReuseAllowed: false,
        policyProtected: true,
        cases: [],
      },
    });
    const runElixir = async (headSha: string) => {
      const h = makeHybridHost(cwd, makeStandardToolRows(cwd));
      const res = await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        headSha,
        testedMergeSha: headSha,
        evaluatedSha: headSha,
        branch: "ticket/elixir-dep",
        gate: "G2",
        config: cfg,
        affectedModel: makeElixirModel(headSha),
        gateCache: { localCacheDir: cacheDir },
        host: h.host,
        env: cleanAffectedEnv({ SUPERMAN_DENO_BIN: join(cwd, "node_modules", ".bin", "deno") }),
        now: FIXED_STAGE_NOW,
      });
      return { res, testRuns: h.calls.filter((c: Call) => c.args.includes("vitest")) };
    };
    expect((await runElixir(baseSha)).testRuns).toHaveLength(1);
    expect((await runElixir(baseSha)).testRuns).toHaveLength(0);
    writeRepoFile(cwd, "apps/core/lib/core.ex", "defmodule Core, do: def val, do: 2\n");
    gitIn(cwd, "add", "apps/core/lib/core.ex");
    gitIn(cwd, "commit", "-m", "edit elixir umbrella dependency app");
    const nextSha = gitIn(cwd, "rev-parse", "HEAD");
    const afterEdit = await runElixir(nextSha);
    expect(afterEdit.res.code, afterEdit.res.stderr).toBe(0);
    expect(afterEdit.testRuns).toHaveLength(1);
  });
});
