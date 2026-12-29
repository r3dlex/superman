import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { AffectedReceiptBlock } from "../src/affected/types.ts";
import { hashBytes } from "../src/cache/key.ts";
import { buildDefaultExecutionIdentity } from "../src/cache/stageInputs.ts";
import { canonicalProfileHash } from "../src/gates/executionProfiles.ts";
import { runStageGate } from "../src/gates/gateRunner.ts";
import { computeQualityInputsHash } from "../src/gates/stageMutation.ts";
import { type Call, responderHost } from "./support/execHost.ts";
import { sha } from "./support/gateCacheFixtures.ts";
import {
  cleanupStageCacheDirs,
  countJsonFiles,
  createStageCacheRepo,
  FIXED_STAGE_NOW,
  installCheckerBins,
  makeHybridHost,
  makeStandardToolRows,
  readHeadSha,
  runStageQuality,
  stageGitIn,
  stageTestEnv,
  writeRepoFile,
} from "./support/gateCacheStageHarness.ts";

const dirs: string[] = [];
let clearNoCacheLedgerTemplate: (() => void) | undefined;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function commitStageCacheDuplicationRatchet(cwd: string): Promise<string> {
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
    readGitBlob: async (_sha, rel) => (existsSync(join(cwd, rel)) ? readFileSync(join(cwd, rel), "utf8") : undefined),
  });
  if (!hashRes.ok) throw new Error(hashRes.reason);
  writeRepoFile(
    cwd,
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 0, qualityInputsHash: hashRes.hash }),
  );
  stageGitIn(cwd, "add", "superman.ratchet.json");
  stageGitIn(cwd, "commit", "--amend", "--no-edit");
  return readHeadSha(cwd);
}

afterAll(() => {
  clearNoCacheLedgerTemplate?.();
  cleanupStageCacheDirs(dirs);
});

describe("Stage safety ledger, working-tree integrity, critical-case freshness, and runtime verification", () => {
  it("unifies missing and override safety ledger resolution across affected selection and gate cache", async () => {
    const { cwd, baseSha: affBase } = createStageCacheRepo(
      dirs,
      {
        enabled: true,
        providers: ["glob"],
        globs: [
          { match: "apps/widget/**", target: "widget", test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"] },
        ],
      },
      {},
    );
    stageGitIn(cwd, "checkout", "-b", "ticket/ledger-unify");
    writeRepoFile(cwd, "apps/widget/index.ts", "export const w = 2;\n");
    stageGitIn(cwd, "commit", "-m", "edit widget", "--", "apps/widget/index.ts");
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });

    rmSync(join(cwd, ".superman-ci", "safety-ledger.json"), { force: true });
    const hMissing = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const rMissing = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: affBase,
      gate: "G2",
      affected: true,
      receipt: ".superman-ci/missing.json",
      host: hMissing.host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(rMissing.code, rMissing.stderr).toBe(0);
    const missingJson = JSON.parse(readFileSync(rMissing.receipt as string, "utf8")) as {
      affected?: AffectedReceiptBlock;
    };
    expect(missingJson.affected?.safetyLedger.state).toBe("missing");
    expect(missingJson.affected?.mode).toBe("full");
    expect(hMissing.calls.find((c: Call) => c.args.includes("vitest"))?.args).toContain("--no-cache");

    const hOverride = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const rOverride = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: affBase,
      gate: "G2",
      affected: true,
      safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
      receipt: ".superman-ci/override.json",
      host: hOverride.host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(rOverride.code, rOverride.stderr).toBe(0);
    const overrideJson = JSON.parse(readFileSync(rOverride.receipt as string, "utf8")) as {
      affected?: AffectedReceiptBlock;
    };
    expect(overrideJson.affected?.mode).toBe("affected");
  });

  let noCacheLedgerTemplate: { dir: string; baseSha: string } | undefined;
  clearNoCacheLedgerTemplate = () => {
    noCacheLedgerTemplate = undefined;
  };

  const createNoCacheLedgerRepo = () => {
    if (!noCacheLedgerTemplate) {
      const { cwd, baseSha, cfg } = createStageCacheRepo(
        dirs,
        {
          enabled: true,
          providers: ["glob"],
          globs: [
            {
              match: "apps/widget/**",
              target: "widget",
              test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"],
            },
          ],
          cache: {
            local: false,
            actions: false,
            resetAt: null,
            remote: { url: null, bucketPrefix: "superman", publicKey: null },
          },
        },
        {},
      );
      expect(cfg.affected?.cache?.local).toBe(false);
      stageGitIn(cwd, "checkout", "-b", "ticket/ledger-guards");
      writeRepoFile(cwd, "apps/widget/index.ts", "export const w = 3;\n");
      stageGitIn(cwd, "commit", "-m", "edit widget again", "--", "apps/widget/index.ts");
      installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });
      noCacheLedgerTemplate = { dir: cwd, baseSha };
    }
    const cwd = makeTempDir("superman-nocache-ledger-");
    cpSync(noCacheLedgerTemplate.dir, cwd, { recursive: true });
    return { cwd, baseSha: noCacheLedgerTemplate.baseSha };
  };

  it("classifies an expired SUPERMAN_SAFETY_LEDGER override as untrustworthy when cache is disabled", async () => {
    const { cwd, baseSha } = createNoCacheLedgerRepo();
    const envLedgerPath = join(makeTempDir("superman-env-sl-"), "expired.json");
    writeFileSync(
      envLedgerPath,
      JSON.stringify({
        version: 1,
        repo: "acme/widgets",
        state: "on",
        updatedAt: "2026-12-01T00:00:00.000Z",
        selectionMissRate: 0,
        cacheQuarantines: [],
      }),
    );
    const rEnvLedger = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      receipt: ".superman-ci/env-ledger.json",
      host: makeHybridHost(cwd, makeStandardToolRows(cwd)).host,
      env: stageTestEnv(cwd, { SUPERMAN_SAFETY_LEDGER: envLedgerPath }),
      now: FIXED_STAGE_NOW,
    });
    expect(rEnvLedger.code, rEnvLedger.stderr).toBe(0);
    expect(
      (JSON.parse(readFileSync(rEnvLedger.receipt as string, "utf8")) as { affected?: AffectedReceiptBlock }).affected
        ?.safetyLedger.state,
    ).toBe("untrustworthy");
  });

  it("fails closed to untrustworthy full mode when .superman-ci is a regular file instead of a directory", async () => {
    const { cwd, baseSha } = createNoCacheLedgerRepo();
    rmSync(join(cwd, ".superman-ci"), { recursive: true, force: true });
    writeFileSync(join(cwd, ".superman-ci"), "not-a-dir", "utf8");
    const rEnotdir = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      host: makeHybridHost(cwd, makeStandardToolRows(cwd)).host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(rEnotdir.code, rEnotdir.stderr).toBe(0);
    const enotdirJson = JSON.parse(readFileSync(rEnotdir.receipt as string, "utf8")) as {
      affected?: AffectedReceiptBlock;
    };
    expect(enotdirJson.affected?.safetyLedger.state).toBe("untrustworthy");
    expect(enotdirJson.affected?.mode).toBe("full");
  });

  it("fails closed to untrustworthy full mode when the default safety ledger is a dangling symlink", async () => {
    const { cwd, baseSha } = createNoCacheLedgerRepo();
    rmSync(join(cwd, ".superman-ci"), { recursive: true, force: true });
    mkdirSync(join(cwd, ".superman-ci"), { recursive: true });
    symlinkSync(
      join(makeTempDir("superman-dangling-"), "missing.json"),
      join(cwd, ".superman-ci", "safety-ledger.json"),
    );
    const rDangling = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      host: makeHybridHost(cwd, makeStandardToolRows(cwd)).host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(rDangling.code, rDangling.stderr).toBe(0);
    const danglingJson = JSON.parse(readFileSync(rDangling.receipt as string, "utf8")) as {
      affected?: AffectedReceiptBlock;
    };
    expect(danglingJson.affected?.safetyLedger.state).toBe("untrustworthy");
    expect(danglingJson.affected?.mode).toBe("full");
  });

  it("keeps affected mode with default healthy ledger when gate cache is disabled and no safety ledger file exists", async () => {
    const { cwd, baseSha } = createNoCacheLedgerRepo();
    rmSync(join(cwd, ".superman-ci"), { recursive: true, force: true });
    const res = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      receipt: ".superman-ci/no-ledger-affected.json",
      host: makeHybridHost(cwd, makeStandardToolRows(cwd)).host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(res.code, res.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as {
      affected?: AffectedReceiptBlock;
    };
    expect(receipt.affected?.safetyLedger.state).toBe("on");
    expect(receipt.affected?.mode).toBe("affected");
  });

  it("preserves untrustworthy state when explicit configured providers include a quarantined undetected provider", async () => {
    const { cwd, baseSha } = createStageCacheRepo(
      dirs,
      {
        enabled: true,
        providers: ["glob", "rust"],
        globs: [
          { match: "apps/widget/**", target: "widget", test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"] },
        ],
      },
      {},
    );
    stageGitIn(cwd, "checkout", "-b", "ticket/explicit-provider-q");
    writeRepoFile(cwd, "apps/widget/index.ts", "export const w = 5;\n");
    stageGitIn(cwd, "commit", "-m", "edit widget under rust quarantine", "--", "apps/widget/index.ts");
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });

    const ledgerPath = join(cwd, ".superman-ci", "safety-ledger.json");
    const existingLedger = JSON.parse(readFileSync(ledgerPath, "utf8")) as Record<string, unknown>;
    writeFileSync(ledgerPath, JSON.stringify({ ...existingLedger, providerQuarantines: ["rust"] }));

    const h = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const res = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      receipt: ".superman-ci/explicit-provider-q.json",
      host: h.host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(res.code, res.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as {
      affected?: AffectedReceiptBlock;
    };
    expect(receipt.affected?.safetyLedger.state).toBe("untrustworthy");
    expect(receipt.affected?.mode).toBe("full");
    expect(receipt.affected?.forceFull?.reason).toContain("rust");
    expect(receipt.affected?.typecheckFallback?.reason).toContain("rust");
    expect(receipt.affected?.forceFull?.triggers).toHaveLength(1);
  });

  it("does not duplicate safety-ledger triggers when an already untrustworthy provider quarantine matches detected providers", async () => {
    const { cwd, baseSha } = createStageCacheRepo(
      dirs,
      {
        enabled: true,
        providers: ["glob"],
        globs: [
          { match: "apps/widget/**", target: "widget", test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"] },
        ],
      },
      {},
    );
    stageGitIn(cwd, "checkout", "-b", "ticket/dup-trigger-q");
    writeRepoFile(cwd, "apps/widget/index.ts", "export const w = 6;\n");
    stageGitIn(cwd, "commit", "-m", "edit widget under glob quarantine", "--", "apps/widget/index.ts");
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });

    const ledgerPath = join(cwd, ".superman-ci", "safety-ledger.json");
    const existingLedger = JSON.parse(readFileSync(ledgerPath, "utf8")) as Record<string, unknown>;
    writeFileSync(ledgerPath, JSON.stringify({ ...existingLedger, providerQuarantines: ["glob"] }));

    const res = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      receipt: ".superman-ci/dup-trigger-q.json",
      host: makeHybridHost(cwd, makeStandardToolRows(cwd)).host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(res.code, res.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as {
      affected?: AffectedReceiptBlock;
    };
    expect(receipt.affected?.safetyLedger.state).toBe("untrustworthy");
    expect(receipt.affected?.forceFull?.triggers).toHaveLength(1);
  });

  it("uses fallback full-run reason if safety ledger transitions to off without a reason field during provider recheck", async () => {
    const { cwd, baseSha } = createStageCacheRepo(
      dirs,
      {
        enabled: true,
        providers: "auto",
        globs: [
          { match: "apps/widget/**", target: "widget", test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"] },
        ],
      },
      {},
    );
    stageGitIn(cwd, "checkout", "-b", "ticket/ledger-off-recheck");
    writeRepoFile(cwd, "apps/widget/index.ts", "export const w = 7;\n");
    stageGitIn(cwd, "commit", "-m", "edit widget for ledger off recheck", "--", "apps/widget/index.ts");
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });

    const ledgerPath = join(cwd, ".superman-ci", "safety-ledger.json");
    const existingLedger = JSON.parse(readFileSync(ledgerPath, "utf8")) as Record<string, unknown>;
    const baseHybrid = makeHybridHost(cwd, makeStandardToolRows(cwd));
    let flipped = false;
    const flippingHost = {
      ...baseHybrid.host,
      Command: class FlippingGitCommand {
        private readonly inner: { spawn: () => unknown };
        constructor(
          program: string,
          options: { args: string[]; cwd?: string; env?: Record<string, string>; clearEnv?: boolean },
        ) {
          if (!flipped && program === "git" && options.args.includes("diff")) {
            flipped = true;
            writeFileSync(ledgerPath, JSON.stringify({ ...existingLedger, state: "off" }));
          }
          this.inner = new (
            baseHybrid.host.Command as unknown as new (
              p: string,
              o: unknown,
            ) => { spawn: () => unknown }
          )(program, options);
        }
        spawn() {
          return this.inner.spawn();
        }
      } as unknown as ReturnType<typeof makeHybridHost>["host"]["Command"],
    };
    const res = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      receipt: ".superman-ci/ledger-off-recheck.json",
      host: flippingHost,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(res.code, res.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as {
      affected?: AffectedReceiptBlock;
    };
    expect(receipt.affected?.safetyLedger.state).toBe("off");
    expect(receipt.affected?.mode).toBe("full");
    expect(receipt.affected?.forceFull?.reason).toBe("safety ledger downgraded to untrustworthy");
    expect(receipt.affected?.typecheckFallback?.reason).toBe("safety ledger downgraded to untrustworthy");
  });

  it("enforces providerQuarantines for auto-discovered providers during stage runs", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(
      dirs,
      {
        enabled: true,
        providers: "auto",
        globs: [
          { match: "apps/widget/**", target: "widget", test: ["pnpm", "exec", "vitest", "run", "test/widget.test.ts"] },
        ],
      },
      {},
    );
    stageGitIn(cwd, "checkout", "-b", "ticket/provider-quarantine");
    writeRepoFile(cwd, "apps/widget/index.ts", "export const w = 4;\n");
    stageGitIn(cwd, "commit", "-m", "edit widget for provider quarantine", "--", "apps/widget/index.ts");
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });

    const ledgerPath = join(cwd, ".superman-ci", "safety-ledger.json");
    const existingLedger = JSON.parse(readFileSync(ledgerPath, "utf8")) as Record<string, unknown>;
    writeFileSync(
      ledgerPath,
      JSON.stringify({
        ...existingLedger,
        providerQuarantines: ["glob", "projects", "ts"],
      }),
    );

    const h = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const res = await runStageGate({
      cwd,
      stage: "pre-pr",
      base: baseSha,
      gate: "G2",
      affected: true,
      receipt: ".superman-ci/provider-quarantine.json",
      host: h.host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(res.code, res.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(res.receipt as string, "utf8")) as {
      affected?: AffectedReceiptBlock;
    };
    expect(cfg.affected?.providers).toBe("auto");
    expect(receipt.affected?.safetyLedger.state).toBe("untrustworthy");
    expect(receipt.affected?.mode).toBe("full");
    expect(receipt.affected?.execution.cacheReuseAllowed).toBe(false);
    expect(receipt.affected?.execution.uncachedFullRequired).toBe(true);
    expect(h.calls.find((c: Call) => c.args.includes("vitest"))?.args).toContain("--no-cache");
  });

  const critBootstrapDoc = JSON.stringify({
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
      mutation: {
        scope: ["src/**/*.ts", "!**/*.test.ts"],
        budget: 40,
        critical: [{ id: "crit-1", module: "src/index.ts", case: "test/crit-1.test.ts", runner: "vitest" }],
      },
    },
  });

  it("prefers active gate cache over legacy cachedPasses lookup", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(
      dirs,
      { enabled: false },
      { ".superman/ci/bootstrap.json": critBootstrapDoc, "test/crit-1.test.ts": "export const crit = true;\n" },
    );
    installCheckerBins(cwd, { knip: "#!/bin/sh\n" });

    let legacyLookups = 0;
    const legacyLookup = {
      lookup: () => {
        legacyLookups += 1;
        return { key: sha("9"), tier: "local" as const, producerSha: baseSha };
      },
    };
    const model: AffectedReceiptBlock = {
      mode: "full",
      base: baseSha,
      head: baseSha,
      evaluatedSha: baseSha,
      snapshotHash: hashBytes("snap"),
      modelHash: hashBytes("model"),
      changedFiles: [],
      providers: [],
      targets: [],
      criticalAcceptance: {
        outsideOrdinarySelection: true,
        cacheReuseAllowed: false,
        policyProtected: true,
        cases: [],
      },
      runtimeIdentity: {
        engine: "node",
        version: process.versions.node,
        channel: "stable",
        form: "source",
        inputHashes: {},
      },
      safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
      forceFull: null,
      typecheckFallback: null,
      execution: {
        selectionMode: "full",
        cacheReuseAllowed: true,
        uncachedFullRequired: false,
        completeScopeGates: ["G5"],
        freshOnlyGates: ["G6"],
      },
    };
    const hG3 = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const rG3 = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      leg: "darwin-arm64",
      gate: "G3",
      config: cfg,
      affectedModel: model,
      cachedPasses: legacyLookup,
      gateCache: { localCacheDir: makeTempDir("superman-prec-") },
      host: hG3.host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(rG3.code, rG3.stderr).toBe(0);
    expect(legacyLookups).toBe(0);
    expect(hG3.calls.filter((c: Call) => c.args.includes("knip") && !c.args.includes("--version"))).toHaveLength(1);
  });

  it("runs bootstrap critical cases fresh even when repo:test hits the local cache", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(
      dirs,
      { enabled: false },
      { ".superman/ci/bootstrap.json": critBootstrapDoc, "test/crit-1.test.ts": "export const crit = true;\n" },
    );
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });

    const g2CacheDir = makeTempDir("superman-crit-g2-");
    const h1 = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const r1 = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      leg: "darwin-arm64",
      gate: "G2",
      config: cfg,
      gateCache: { localCacheDir: g2CacheDir },
      host: h1.host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(r1.code, r1.stderr).toBe(0);
    expect(h1.calls.filter((c: Call) => c.args.includes("vitest"))).toHaveLength(2);

    const h2 = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const r2 = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      leg: "darwin-arm64",
      gate: "G2",
      config: cfg,
      gateCache: { localCacheDir: g2CacheDir },
      host: h2.host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(r2.code, r2.stderr).toBe(0);
    const run2Vitest = h2.calls.filter((c: Call) => c.args.includes("vitest"));
    expect(run2Vitest).toHaveLength(1);
    expect(run2Vitest[0]?.args).toContain("test/crit-1.test.ts");
    expect(r2.results.find((r) => r.gate === "G2-test")?.cached?.tier).toBe("local");
    expect(r2.results.find((r) => r.gate === "G2-critical")?.evidence).toEqual({
      freshOnly: true,
      cacheReuseAllowed: false,
    });
  });

  it("disables cache reads and writes when pre-pr working tree is dirty inside or outside gate-inputs", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(dirs, {}, {});
    installCheckerBins(cwd, { knip: "#!/bin/sh\n", tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });

    const dirtySrcCache = makeTempDir("superman-dirty-src-");
    writeRepoFile(cwd, "src/index.ts", "export const root = 999;\n");
    const hDirtySrc = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const rDirtySrc = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      leg: "darwin-arm64",
      gate: "G2",
      config: cfg,
      gateCache: { localCacheDir: dirtySrcCache },
      host: hDirtySrc.host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(rDirtySrc.code).toBe(1);
    expect(countJsonFiles(join(dirtySrcCache, "entries"))).toBe(0);
    expect(hDirtySrc.calls.find((c: Call) => c.args.includes("vitest"))?.args).toContain("--no-cache");

    stageGitIn(cwd, "checkout", "--", "src/index.ts");
    const seededCache = makeTempDir("superman-dirty-seeded-");
    const rClean = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      leg: "darwin-arm64",
      gate: "G2",
      config: cfg,
      gateCache: { localCacheDir: seededCache },
      host: makeHybridHost(cwd, makeStandardToolRows(cwd)).host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(rClean.code, rClean.stderr).toBe(0);
    expect(countJsonFiles(join(seededCache, "entries"))).toBeGreaterThan(0);

    writeRepoFile(cwd, "vitest.config.ts", "export default { dirty: true };\n");
    const hDirtyOutside = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const rDirtyOutside = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      leg: "darwin-arm64",
      gate: "G2",
      config: cfg,
      gateCache: { localCacheDir: seededCache },
      host: hDirtyOutside.host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(rDirtyOutside.code, rDirtyOutside.stderr).toBe(0);
    expect(hDirtyOutside.calls.find((c: Call) => c.args.includes("vitest"))?.args).toContain("--no-cache");
    stageGitIn(cwd, "checkout", "--", "vitest.config.ts");
  });

  const makeStatusCountingHost = (cwd: string, failStatus: boolean, onStatus: () => void) => {
    const baseHybrid = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const errHost = failStatus
      ? responderHost([[() => true, { status: 128, stderr: "status failed" }]], cwd).host
      : undefined;
    return {
      ...baseHybrid.host,
      Command: class CountingCommand {
        private readonly inner: { spawn: () => unknown };
        constructor(
          program: string,
          options: { args: string[]; cwd?: string; env?: Record<string, string>; clearEnv?: boolean },
        ) {
          const isStatus = program === "git" && options.args[0] === "status";
          if (isStatus) onStatus();
          const targetHost = isStatus && errHost ? errHost : baseHybrid.host;
          this.inner = new (targetHost.Command as unknown as new (p: string, o: unknown) => { spawn: () => unknown })(
            program,
            options,
          );
        }
        spawn() {
          return this.inner.spawn();
        }
      } as unknown as ReturnType<typeof makeHybridHost>["host"]["Command"],
    };
  };

  it("disables cache writes when git status probe fails", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(dirs, {}, {});
    installCheckerBins(cwd, { knip: "#!/bin/sh\n" });
    const statusErrCache = makeTempDir("superman-status-err-");
    await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      leg: "darwin-arm64",
      gate: "G3",
      config: cfg,
      gateCache: { localCacheDir: statusErrCache },
      host: makeStatusCountingHost(cwd, true, () => {}),
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(countJsonFiles(join(statusErrCache, "entries"))).toBe(0);
  });

  it("skips extra whole-tree git status probe on ci stage and when gate cache is inactive", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(dirs, {}, {});
    installCheckerBins(cwd, { knip: "#!/bin/sh\n" });
    let ciStatusCalls = 0;
    await runStageQuality({
      root: cwd,
      stage: "ci",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      leg: "darwin-arm64",
      gate: "G3",
      config: cfg,
      gateCache: { actionsCacheDir: makeTempDir("superman-ci-act-") },
      host: makeStatusCountingHost(cwd, false, () => {
        ciStatusCalls += 1;
      }),
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(ciStatusCalls).toBe(2);

    const noCacheCfg = structuredClone(cfg);
    if (noCacheCfg.affected?.cache) noCacheCfg.affected.cache.local = false;
    let inactiveStatusCalls = 0;
    await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      leg: "darwin-arm64",
      gate: "G3",
      config: noCacheCfg,
      host: makeStatusCountingHost(cwd, false, () => {
        inactiveStatusCalls += 1;
      }),
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(inactiveStatusCalls).toBe(2);
  });

  it("propagates Deno realNodeHostVerified probe into cache identity and invalidates when nodeHost exposes Deno global", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(dirs, {}, {});
    installCheckerBins(cwd, { knip: "#!/bin/sh\n" });
    const fakeNode = join(makeTempDir("superman-deno-node-"), "fake-node");
    writeFileSync(fakeNode, "#!/bin/sh\necho v26\n", { mode: 0o755 });
    const cacheDir = makeTempDir("superman-deno-verified-");
    const globalAny = globalThis as Record<string, unknown>;
    const prevDeno = globalAny.Deno;
    globalAny.Deno = { version: { deno: "2.9.8" } };
    try {
      const makeProbeHost = (nodeGlobal: string) =>
        makeHybridHost(cwd, [
          [
            ({ program, args }: { program: string; args: string[] }) => program === fakeNode && args[0] === "--version",
            { status: 0, stdout: "v26.15.0\n" },
          ],
          [
            ({ program, args }: { program: string; args: string[] }) => program === fakeNode && args[0] === "-p",
            { status: 0, stdout: `${nodeGlobal}\n` },
          ],
          ...makeStandardToolRows(cwd),
        ]);
      const denoEnv = stageTestEnv(cwd, { SUPERMAN_NODE_BIN: fakeNode });
      const h1 = makeProbeHost("undefined");
      await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        evaluatedSha: baseSha,
        branch: "main",
        leg: "darwin-arm64",
        gate: "G3",
        config: cfg,
        gateCache: { localCacheDir: cacheDir },
        host: h1.host,
        env: denoEnv,
        now: FIXED_STAGE_NOW,
      });
      expect(h1.calls.filter((c: Call) => c.args.includes("knip") && !c.args.includes("--version"))).toHaveLength(1);

      const h2 = makeProbeHost("undefined");
      await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        evaluatedSha: baseSha,
        branch: "main",
        leg: "darwin-arm64",
        gate: "G3",
        config: cfg,
        gateCache: { localCacheDir: cacheDir },
        host: h2.host,
        env: denoEnv,
        now: FIXED_STAGE_NOW,
      });
      expect(h2.calls.filter((c: Call) => c.args.includes("knip") && !c.args.includes("--version"))).toHaveLength(0);

      const badCacheDir = makeTempDir("superman-deno-shimmed-");
      const hBad1 = makeProbeHost("object");
      await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        evaluatedSha: baseSha,
        branch: "main",
        leg: "darwin-arm64",
        gate: "G3",
        config: cfg,
        gateCache: { localCacheDir: badCacheDir },
        host: hBad1.host,
        env: denoEnv,
        now: FIXED_STAGE_NOW,
      });
      expect(hBad1.calls.filter((c: Call) => c.args.includes("knip") && !c.args.includes("--version"))).toHaveLength(1);
      expect(countJsonFiles(badCacheDir)).toBe(0);

      const hBad2 = makeProbeHost("object");
      await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        evaluatedSha: baseSha,
        branch: "main",
        leg: "darwin-arm64",
        gate: "G3",
        config: cfg,
        gateCache: { localCacheDir: badCacheDir },
        host: hBad2.host,
        env: denoEnv,
        now: FIXED_STAGE_NOW,
      });
      expect(hBad2.calls.filter((c: Call) => c.args.includes("knip") && !c.args.includes("--version"))).toHaveLength(1);
      expect(countJsonFiles(badCacheDir)).toBe(0);

      const nodeVerifiedCacheDir = makeTempDir("superman-node-verified-");
      await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        evaluatedSha: baseSha,
        branch: "main",
        leg: "darwin-arm64",
        gate: "G3",
        config: cfg,
        gateCache: { localCacheDir: nodeVerifiedCacheDir, runtimeIdentity: { engine: "node" } },
        host: makeProbeHost("undefined").host,
        env: denoEnv,
        now: FIXED_STAGE_NOW,
      });
      const hNodeHit = makeProbeHost("undefined");
      await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        evaluatedSha: baseSha,
        branch: "main",
        leg: "darwin-arm64",
        gate: "G3",
        config: cfg,
        gateCache: { localCacheDir: nodeVerifiedCacheDir, runtimeIdentity: { engine: "node" } },
        host: hNodeHit.host,
        env: denoEnv,
        now: FIXED_STAGE_NOW,
      });
      expect(hNodeHit.calls.filter((c: Call) => c.args.includes("knip") && !c.args.includes("--version"))).toHaveLength(
        0,
      );

      const hNodeBad = makeProbeHost("object");
      await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        evaluatedSha: baseSha,
        branch: "main",
        leg: "darwin-arm64",
        gate: "G3",
        config: cfg,
        gateCache: { localCacheDir: nodeVerifiedCacheDir, runtimeIdentity: { engine: "node" } },
        host: hNodeBad.host,
        env: denoEnv,
        now: FIXED_STAGE_NOW,
      });
      expect(hNodeBad.calls.filter((c: Call) => c.args.includes("knip") && !c.args.includes("--version"))).toHaveLength(
        1,
      );
    } finally {
      if (prevDeno === undefined) delete globalAny.Deno;
      else globalAny.Deno = prevDeno;
    }
  });

  it("misses Actions cache when switching between coexisting execution profiles in execution-profiles.json", async () => {
    const profileABase = {
      id: "linux-img-a",
      platform: "linux-x64",
      runnerGroup: "group-a",
      runsOn: ["ubuntu-24.04"],
      trustProfile: "ci-ephemeral",
      available: true,
      environmentKind: "existing-image" as const,
      jobs: ["gates-a"],
      os: "linux",
      arch: "x64",
      runnerGroupId: 10,
      approvedRunners: [{ name: "runner-a", id: 101 }],
      access: {
        tokenPermission: "read-only" as const,
        persistedCredentials: false as const,
        privilegedSecrets: false as const,
      },
      imageDigest: `sha256:${"1".repeat(64)}`,
      imageProvenance: "ghcr.io/acme/ci@sha256:a",
    };
    const profileBBase = {
      id: "linux-img-b",
      platform: "linux-x64",
      runnerGroup: "group-b",
      runsOn: ["ubuntu-24.04"],
      trustProfile: "ci-ephemeral",
      available: true,
      environmentKind: "existing-image" as const,
      jobs: ["gates-b"],
      os: "linux",
      arch: "x64",
      runnerGroupId: 20,
      approvedRunners: [{ name: "runner-b", id: 202 }],
      access: {
        tokenPermission: "read-only" as const,
        persistedCredentials: false as const,
        privilegedSecrets: false as const,
      },
      imageDigest: `sha256:${"2".repeat(64)}`,
      imageProvenance: "ghcr.io/acme/ci@sha256:b",
    };
    const profilesDoc = JSON.stringify({
      version: 1,
      profiles: [
        { ...profileABase, profileHash: canonicalProfileHash(profileABase) },
        { ...profileBBase, profileHash: canonicalProfileHash(profileBBase) },
      ],
    });
    const bootstrapDoc = JSON.stringify({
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
    });
    const { cwd, baseSha, cfg } = createStageCacheRepo(
      dirs,
      {
        cache: {
          local: false,
          actions: true,
          resetAt: null,
          remote: { url: null, bucketPrefix: "superman", publicKey: null },
        },
      },
      {
        ".superman/ci/bootstrap.json": bootstrapDoc,
        ".superman/ci/execution-profiles.json": profilesDoc,
      },
    );
    installCheckerBins(cwd, { knip: "#!/bin/sh\n" });
    const actionsDir = makeTempDir("superman-profile-switch-");
    const runWithProfile = async (job: string, runner: string, extraGateCache: Record<string, unknown> = {}) => {
      const h = makeHybridHost(cwd, makeStandardToolRows(cwd));
      const res = await runStageQuality({
        root: cwd,
        stage: "ci",
        baseSha,
        evaluatedSha: baseSha,
        branch: "main",
        gate: "G3",
        config: cfg,
        gateCache: { actionsCacheDir: actionsDir, ...extraGateCache },
        host: h.host,
        env: stageTestEnv(cwd, {
          GITHUB_ACTIONS: "true",
          GITHUB_RUN_ID: "501",
          SUPERMAN_JOB: job,
          RUNNER_NAME: runner,
          RUNNER_ENVIRONMENT: "self-hosted",
          SUPERMAN_RUNNER_SOFTWARE: "actions-runner@2.320.0",
          SUPERMAN_HOST_VIRTUALIZATION: "none",
        }),
        now: FIXED_STAGE_NOW,
      });
      return { res, knipRuns: h.calls.filter((c: Call) => c.args.includes("knip") && !c.args.includes("--version")) };
    };
    const firstA = await runWithProfile("gates-a", "runner-a");
    expect(firstA.res.code, firstA.res.stderr).toBe(0);
    expect(firstA.knipRuns).toHaveLength(1);
    const hitA = await runWithProfile("gates-a", "runner-a");
    expect(hitA.res.code, hitA.res.stderr).toBe(0);
    expect(hitA.knipRuns).toHaveLength(0);
    const missB = await runWithProfile("gates-b", "runner-b");
    expect(missB.res.code, missB.res.stderr).toBe(0);
    expect(missB.knipRuns).toHaveLength(1);

    const unmatchedFirst = await runWithProfile("unmatched-job", "runner-a");
    expect(unmatchedFirst.res.code, unmatchedFirst.res.stderr).toBe(0);
    expect(unmatchedFirst.knipRuns).toHaveLength(1);
    const unmatchedEnv = stageTestEnv(cwd, {
      GITHUB_ACTIONS: "true",
      GITHUB_RUN_ID: "501",
      SUPERMAN_JOB: "unmatched-job",
      RUNNER_NAME: "runner-a",
      RUNNER_ENVIRONMENT: "self-hosted",
      SUPERMAN_RUNNER_SOFTWARE: "actions-runner@2.320.0",
      SUPERMAN_HOST_VIRTUALIZATION: "none",
    });
    const expectedUnmatched = buildDefaultExecutionIdentity({
      root: cwd,
      scanRoot: cwd,
      stage: "ci",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      baseBranch: "main",
      candidateFiles: [],
      policyTools: (JSON.parse(bootstrapDoc) as { tools: Record<string, string> }).tools,
      policyInputs: ["biome.json"],
      env: unmatchedEnv,
      now: FIXED_STAGE_NOW,
      gitTarget: { env: unmatchedEnv },
    });
    const unmatchedHit = await runWithProfile("unmatched-job", "runner-a", {
      executionIdentity: { profilePolicyHash: expectedUnmatched.profilePolicyHash },
    });
    expect(unmatchedHit.res.code, unmatchedHit.res.stderr).toBe(0);
    expect(unmatchedHit.knipRuns).toHaveLength(0);
  });

  it("stamps workerId from environment or attempt overrides onto execution identity", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(dirs, { enabled: false }, {});
    installCheckerBins(cwd, { knip: "#!/bin/sh\n" });
    const noCacheCfg = structuredClone(cfg);
    if (noCacheCfg.affected?.cache) noCacheCfg.affected.cache.local = false;

    const g3Env = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      gate: "G3",
      config: noCacheCfg,
      host: makeHybridHost(cwd, makeStandardToolRows(cwd)).host,
      env: stageTestEnv(cwd, { SUPERMAN_WORKER_ID: "env-worker" }),
      now: FIXED_STAGE_NOW,
    });
    expect(g3Env.results[0]?.status).toBe("pass");
    expect((g3Env.executionIdentity as { workerId?: string }).workerId).toBe("env-worker");
    expect(Object.hasOwn((g3Env.results[0]?.evidence as Record<string, unknown>) ?? {}, "cacheAttempt")).toBe(false);

    const g3Opt = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      gate: "G3",
      config: noCacheCfg,
      gateCache: { attempt: { workerId: "opt-worker" } },
      host: makeHybridHost(cwd, makeStandardToolRows(cwd)).host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect((g3Opt.executionIdentity as { workerId?: string }).workerId).toBe("opt-worker");
  });

  it("keeps G5 and G10 uncached without cacheAttempt metadata when gate cache is inactive", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(dirs, { enabled: false }, {});
    installCheckerBins(cwd, { jscpd: "#!/bin/sh\n", biome: "#!/bin/sh\n" });
    const noCacheCfg = structuredClone(cfg);
    if (noCacheCfg.affected?.cache) noCacheCfg.affected.cache.local = false;

    const g5Fail = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      gate: "G5",
      config: noCacheCfg,
      host: makeHybridHost(cwd, makeStandardToolRows(cwd, true)).host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(g5Fail.results[0]?.status).toBe("fail");

    const g10Inact = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      gate: "G10",
      config: noCacheCfg,
      host: makeHybridHost(cwd, makeStandardToolRows(cwd)).host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(g10Inact.results[0]?.status).toBe("pass");
    expect(Object.hasOwn((g10Inact.results[0]?.evidence as Record<string, unknown>) ?? {}, "cacheAttempt")).toBe(false);
  });

  it("propagates scope cache-never bypass reasons for G3, G5, and G10", async () => {
    const { cwd, cfg } = createStageCacheRepo(dirs, { enabled: false }, {});
    const baseSha = await commitStageCacheDuplicationRatchet(cwd);
    installCheckerBins(cwd, { knip: "#!/bin/sh\n", jscpd: "#!/bin/sh\n", biome: "#!/bin/sh\n" });
    const offModel: AffectedReceiptBlock = {
      mode: "full",
      base: baseSha,
      head: baseSha,
      evaluatedSha: baseSha,
      snapshotHash: sha("a"),
      modelHash: sha("b"),
      changedFiles: [],
      providers: [],
      targets: [],
      criticalAcceptance: {
        outsideOrdinarySelection: true,
        cacheReuseAllowed: false,
        policyProtected: true,
        cases: [],
      },
      runtimeIdentity: {
        engine: "node",
        version: process.versions.node,
        channel: "stable",
        form: "source",
        inputHashes: {},
      },
      safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
      forceFull: null,
      typecheckFallback: null,
      execution: {
        selectionMode: "full",
        cacheReuseAllowed: false,
        uncachedFullRequired: false,
        completeScopeGates: ["G5"],
        freshOnlyGates: ["G6"],
      },
    };
    const offCache = makeTempDir("superman-scope-off-");
    for (const gate of ["G3", "G5", "G10"] as const) {
      const rOff = await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        evaluatedSha: baseSha,
        branch: "main",
        gate,
        config: cfg,
        affectedModel: offModel,
        gateCache: { localCacheDir: offCache },
        host: makeHybridHost(cwd, makeStandardToolRows(cwd)).host,
        env: stageTestEnv(cwd),
        now: FIXED_STAGE_NOW,
      });
      expect(rOff.results[0]?.cached).toBeUndefined();
      const attempt = (rOff.results[0]?.evidence as { cacheAttempt?: { permissionReasons?: string[] } })?.cacheAttempt;
      expect(attempt?.permissionReasons?.join(";")).toContain(`${gate} scope disallows cache reuse`);
    }
  });

  it("maps custom baseBranch to the main Actions cache namespace", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(dirs, { enabled: false }, {});
    installCheckerBins(cwd, { knip: "#!/bin/sh\n" });
    const actTrunk = makeTempDir("superman-bb-trunk-");
    await runStageQuality({
      root: cwd,
      stage: "ci",
      baseSha,
      evaluatedSha: baseSha,
      branch: "trunk",
      baseBranch: "trunk",
      gate: "G3",
      config: cfg,
      gateCache: { actionsCacheDir: actTrunk },
      host: makeHybridHost(cwd, makeStandardToolRows(cwd)).host,
      env: stageTestEnv(cwd, {
        GITHUB_ACTIONS: "true",
        RUNNER_ENVIRONMENT: "self-hosted",
        SUPERMAN_RUNNER_SOFTWARE: "actions-runner@2.320.0",
        SUPERMAN_HOST_VIRTUALIZATION: "none",
      }),
      now: FIXED_STAGE_NOW,
    });
    expect(readdirSync(actTrunk)).toEqual(["main"]);
  });

  it("preserves non-vitest nightly test runner arguments without injecting --no-cache", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(dirs, { enabled: false }, {});
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n" });
    const noCacheCfg = structuredClone(cfg);
    if (noCacheCfg.affected?.cache) noCacheCfg.affected.cache.local = false;
    const hNonVitest = makeHybridHost(cwd, makeStandardToolRows(cwd));
    await runStageQuality({
      root: cwd,
      stage: "nightly",
      baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      gate: "G2",
      config: noCacheCfg,
      testArgv: ["node", "--test"],
      host: hNonVitest.host,
      env: stageTestEnv(cwd),
      now: FIXED_STAGE_NOW,
    });
    expect(hNonVitest.calls.find((c: Call) => c.program === "node")?.args).toEqual(["--test"]);
  });

  it("executes active cached G5 and G10 passes when affected scopes are omitted", async () => {
    const { cwd, cfg } = createStageCacheRepo(dirs, { enabled: false }, {});
    const baseSha = await commitStageCacheDuplicationRatchet(cwd);
    installCheckerBins(cwd, { jscpd: "#!/bin/sh\n", biome: "#!/bin/sh\n" });
    const noScopeCache = makeTempDir("superman-noscope-g5g10-");
    for (const gate of ["G5", "G10"] as const) {
      const rActive = await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        evaluatedSha: baseSha,
        branch: "main",
        gate,
        config: cfg,
        gateCache: { localCacheDir: noScopeCache },
        host: makeHybridHost(cwd, makeStandardToolRows(cwd)).host,
        env: stageTestEnv(cwd),
        now: FIXED_STAGE_NOW,
      });
      expect(rActive.results[0]?.status).toBe("pass");
    }
  });

  it("binds configured paths.tests files only to G2-test cache keys without invalidating G2-typecheck", async () => {
    const { cwd, baseSha, cfg } = createStageCacheRepo(
      dirs,
      {},
      { "specs/extra.test.ts": "export const extra = 1;\n" },
    );
    installCheckerBins(cwd, { tsrs: "#!/bin/sh\n", vitest: "#!/bin/sh\n" });

    const customTestCfg = structuredClone(cfg);
    customTestCfg.paths.tests = ["specs/**/*.test.ts", "test/**/*.test.ts"];
    customTestCfg.paths.testSupport = [];
    const affectedModel: AffectedReceiptBlock = {
      mode: "affected",
      base: baseSha,
      head: baseSha,
      evaluatedSha: baseSha,
      snapshotHash: sha("a"),
      modelHash: sha("b"),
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
    };
    const cacheDir = makeTempDir("superman-g2-testfiles-");
    const runAff = async (headSha: string) => {
      const h = makeHybridHost(cwd, makeStandardToolRows(cwd));
      const res = await runStageQuality({
        root: cwd,
        stage: "pre-pr",
        baseSha,
        headSha,
        testedMergeSha: headSha,
        evaluatedSha: headSha,
        branch: "main",
        gate: "G2",
        config: customTestCfg,
        affectedModel: { ...affectedModel, head: headSha, evaluatedSha: headSha },
        gateCache: { localCacheDir: cacheDir },
        host: h.host,
        env: stageTestEnv(cwd),
        now: FIXED_STAGE_NOW,
      });
      return { res, calls: h.calls };
    };
    const first = await runAff(baseSha);
    expect(first.res.code, first.res.stderr).toBe(0);
    writeRepoFile(cwd, "specs/extra.test.ts", "export const extra = 2;\n");
    stageGitIn(cwd, "commit", "-m", "edit specs test outside testSupport", "--", "specs/extra.test.ts");
    const afterSpecSha = readHeadSha(cwd);
    const second = await runAff(afterSpecSha);
    expect(second.res.code, second.res.stderr).toBe(0);
    expect(second.calls.filter((c: Call) => c.args.includes("tsrs"))).toHaveLength(0);
    expect(second.calls.filter((c: Call) => c.args.includes("vitest"))).toHaveLength(1);
  });

  it("applies Vitest --no-cache under coverage policy only when gate cache or affected scope is active", async () => {
    const covPolicy = JSON.stringify({
      version: 1,
      target: 100,
      minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
      inventories: { product: ["src/**/*.ts", "apps/**/*.ts"] },
      exclude: ["**/*.test.ts", "test/**", "specs/**", "vitest.config.ts"],
    });
    const { cwd, baseSha, cfg } = createStageCacheRepo(dirs, {}, { ".superman/ci/coverage.json": covPolicy });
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
    const noCacheCfg = structuredClone(cfg);
    if (noCacheCfg.affected?.cache) noCacheCfg.affected.cache.local = false;

    const hInactiveNoScope = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const rInactiveNoScope = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      headSha: baseSha,
      testedMergeSha: baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      gate: "G2",
      config: noCacheCfg,
      host: hInactiveNoScope.host,
      env: stageTestEnv(cwd, { SUPERMAN_COVERAGE_REPORT: covSummaryPath }),
      now: FIXED_STAGE_NOW,
    });
    expect(rInactiveNoScope.code, rInactiveNoScope.stderr).toBe(0);
    expect(hInactiveNoScope.calls.find((c: Call) => c.args.includes("vitest"))?.args).not.toContain("--no-cache");

    const affectedModel: AffectedReceiptBlock = {
      mode: "affected",
      base: baseSha,
      head: baseSha,
      evaluatedSha: baseSha,
      snapshotHash: sha("a"),
      modelHash: sha("b"),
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
    };
    const hInactiveWithScope = makeHybridHost(cwd, makeStandardToolRows(cwd));
    const rInactiveWithScope = await runStageQuality({
      root: cwd,
      stage: "pre-pr",
      baseSha,
      headSha: baseSha,
      testedMergeSha: baseSha,
      evaluatedSha: baseSha,
      branch: "main",
      gate: "G2",
      config: noCacheCfg,
      affectedModel,
      host: hInactiveWithScope.host,
      env: stageTestEnv(cwd, { SUPERMAN_COVERAGE_REPORT: covSummaryPath }),
      now: FIXED_STAGE_NOW,
    });
    expect(rInactiveWithScope.code, rInactiveWithScope.stderr).toBe(0);
    expect(hInactiveWithScope.calls.find((c: Call) => c.args.includes("vitest"))?.args).toContain("--no-cache");
  });
});
