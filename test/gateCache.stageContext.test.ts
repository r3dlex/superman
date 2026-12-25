import { chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { computeAffectedPolicyHash } from "../src/affected/safetyLedger.ts";
import type { AffectedReceiptBlock } from "../src/affected/types.ts";
import { recordConfirmedStalePass } from "../src/cache/eligibility.ts";
import { hashBytes, serializeCanonicalCacheKey } from "../src/cache/key.ts";
import { isStageGateCacheActive, prepareStageGateCache, resolveRepoSafetyLedger } from "../src/cache/stageContext.ts";
import {
  buildDefaultExecutionIdentity,
  buildDefaultRuntimeIdentity,
  buildUnitKeyInput,
  type PrepareStageCacheParams,
  resolveBundledCheckerVersion,
  resolveNodeToolHostDigest,
  resolveRuntimeChannel,
} from "../src/cache/stageInputs.ts";
import type { ExecHost } from "../src/exec.ts";
import { affectedTestConfig, writeValidSafetyLedger } from "./support/affectedEnv.ts";
import { healthyLedger, sha, writeFixtureFile } from "./support/gateCacheFixtures.ts";
import { cleanupStageCacheDirs, createEmptyGitRepo, makeFastGitHost } from "./support/gateCacheStageHarness.ts";

const tempDirs: string[] = [];
const sharedDirs: string[] = [];
const defaultFastHost = makeFastGitHost();

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  cleanupStageCacheDirs(tempDirs);
});

afterAll(() => {
  cleanupStageCacheDirs(sharedDirs);
});

function makeParams(dir: string, overrides: Partial<PrepareStageCacheParams> = {}): PrepareStageCacheParams {
  return {
    root: dir,
    scanRoot: dir,
    stage: "pre-pr",
    baseSha: "1".repeat(40),
    evaluatedSha: "2".repeat(40),
    branch: "ticket/demo",
    baseBranch: "main",
    candidateFiles: ["src/a.ts", "test/a.test.ts"],
    policyTools: { tsrs: "7.1.0-rc.4", deno: "2.9.9", vitest: "5.1.2", biome: "2.6.11", knip: "6.43.0" },
    policyInputs: ["b.json", "a.json"],
    host: defaultFastHost,
    env: {},
    now: () => new Date("2026-12-15T12:00:00Z"),
    gitTarget: { host: defaultFastHost, env: {} },
    sysProbe: {
      release: () => "6.8.0",
      cpus: () => [{ model: "Test CPU" }],
      libc: () => "glibc-2.39",
      version: () => "Darwin Kernel",
      virtualization: () => "bare-metal",
    },
    ...overrides,
  };
}

describe("Stage execution and runtime cache identities", () => {
  it("resolves bundled checker version from override, runtime versions, and policy tools in precedence order", () => {
    expect(resolveBundledCheckerVersion("custom", { typescript: "7.1.1" }, { typescript: "6.0.0" })).toBe("custom");
    expect(resolveBundledCheckerVersion(undefined, { typescript: "7.1.1" }, { typescript: "6.0.3" })).toBe("6.0.3");
    expect(resolveBundledCheckerVersion(undefined, { typescript: "7.1.1", tsrs: "7.1.0" }, {})).toBe("7.1.1");
    expect(resolveBundledCheckerVersion(undefined, { tsrs: "7.1.0" }, {})).toBe("7.1.0");
    expect(resolveBundledCheckerVersion(undefined, {}, { amaro: "1.2.3" })).toBe("1.2.3");
    expect(resolveBundledCheckerVersion(undefined, {}, {})).toBe("");
  });

  it("resolves runtime channel from override, model channel, env, and semver patterns", () => {
    expect(resolveRuntimeChannel("custom", "model", "2.9.9", { SUPERMAN_RUNTIME_CHANNEL: "env" })).toBe("custom");
    expect(resolveRuntimeChannel(undefined, "lts", "2.9.9", { SUPERMAN_RUNTIME_CHANNEL: "env" })).toBe("lts");
    expect(resolveRuntimeChannel(undefined, " ", "2.9.9", { SUPERMAN_RUNTIME_CHANNEL: "nightly" })).toBe("nightly");
    expect(resolveRuntimeChannel(undefined, undefined, " 2.9.9 ", {})).toBe("stable");
    expect(resolveRuntimeChannel(undefined, undefined, "12.34.56", {})).toBe("stable");
    expect(resolveRuntimeChannel(undefined, undefined, "v2.9.9", {})).toBe("");
    expect(resolveRuntimeChannel(undefined, undefined, "2.9.9-RC.1", {})).toBe("rc");
    expect(resolveRuntimeChannel(undefined, undefined, "12.34.56-beta.2", {})).toBe("beta");
    expect(resolveRuntimeChannel(undefined, undefined, "v2.9.9-rc.1", {})).toBe("");
    expect(resolveRuntimeChannel(undefined, undefined, "2.9.9+DeadBeef", {})).toBe("canary");
    expect(resolveRuntimeChannel(undefined, undefined, "12.34.56+abc123", {})).toBe("canary");
    expect(resolveRuntimeChannel(undefined, undefined, "v2.9.9+abc", {})).toBe("");
    expect(resolveRuntimeChannel(undefined, undefined, "2.9.9+abc-extra", {})).toBe("");
    expect(resolveRuntimeChannel(undefined, undefined, "unparseable", {})).toBe("");
  });

  it("builds execution identity for local and CI environments with deterministic policyHash", () => {
    const dir = makeTempDir("superman-stage-exec-");
    const localA = buildDefaultExecutionIdentity(
      makeParams(dir, { policyInputs: ["z.json", "a.json"], gateCache: { executionIdentity: { os: "linux" } } }),
    );
    const localB = buildDefaultExecutionIdentity(
      makeParams(dir, { policyInputs: ["a.json", "z.json"], gateCache: { executionIdentity: { os: "linux" } } }),
    );
    expect(localA.provider).toBe("local");
    expect(localA.runnerSoftware).toBe("local-runner");
    expect(localA.platform).toBe(`linux-${process.arch}`);
    expect(localA.profilePolicyHash).toBe(localB.profilePolicyHash);
    expect(localA.hostCharacteristics).toEqual({
      kernel: "6.8.0",
      libc: "glibc-2.39",
      cpu: "Test CPU",
      virtualization: "bare-metal",
    });

    const ciMissing = buildDefaultExecutionIdentity(
      makeParams(dir, {
        stage: "ci",
        env: {},
        sysProbe: {
          release: () => "6.8.0",
          cpus: () => [{ model: "CI CPU" }],
          libc: () => undefined,
          virtualization: () => "kvm",
        },
      }),
    );
    expect(ciMissing.provider).toBe("");
    expect(ciMissing.runnerSoftware).toBe("");
    expect("libc" in ciMissing.hostCharacteristics).toBe(false);
    expect("nativeToolInventoryHash" in ciMissing.hostCharacteristics).toBe(false);
    expect("imageIdentity" in ciMissing).toBe(false);

    const ciFull = buildDefaultExecutionIdentity(
      makeParams(dir, {
        stage: "pre-pr",
        env: {
          GITHUB_ACTIONS: "true",
          RUNNER_ENVIRONMENT: "self-hosted",
          SUPERMAN_RUNNER_SOFTWARE: "2.334.0",
          ImageOS: "ubuntu24",
          ImageVersion: "2026.12",
        },
        gateCache: {
          executionIdentity: {
            os: "linux",
            arch: "x64",
            platform: "linux-x64",
            hostCharacteristics: {
              kernel: "6.8.0",
              cpu: "Test CPU",
              virtualization: "bare-metal",
              nativeToolInventoryHash: sha("9"),
            },
          },
        },
      }),
    );
    expect(ciFull.provider).toBe("self-hosted");
    expect(ciFull.runnerSoftware).toBe("2.334.0");
    expect(ciFull.imageIdentity).toMatchObject({ version: "2026.12" });
    expect(ciFull.imageIdentity?.digest).toMatch(/^sha256-[0-9a-f]{64}$/u);
    expect(ciFull.hostCharacteristics.nativeToolInventoryHash).toBe(sha("9"));

    writeFixtureFile(
      dir,
      ".superman/ci/execution-profiles.json",
      JSON.stringify({ version: 1, profiles: [{ id: "p1" }] }),
    );
    writeFixtureFile(dir, ".superman/ci/extra-policy.json", JSON.stringify({ rule: "v1" }));
    const profParams = makeParams(dir, { policyInputs: [".superman/ci/extra-policy.json"] });
    const prof1 = buildDefaultExecutionIdentity(profParams);
    writeFixtureFile(
      dir,
      ".superman/ci/execution-profiles.json",
      JSON.stringify({ version: 1, profiles: [{ id: "p2" }] }),
    );
    const prof2 = buildDefaultExecutionIdentity(profParams);
    expect(prof2.profilePolicyHash).not.toBe(prof1.profilePolicyHash);
    writeFixtureFile(dir, ".superman/ci/extra-policy.json", JSON.stringify({ rule: "v2" }));
    const prof3 = buildDefaultExecutionIdentity(profParams);
    expect(prof3.profilePolicyHash).not.toBe(prof2.profilePolicyHash);
    const prof4 = buildDefaultExecutionIdentity({
      ...profParams,
      policyInputs: [".superman/ci/extra-policy.json", ".superman/ci/missing.json"],
    });
    expect(prof4.profilePolicyHash).not.toBe(prof3.profilePolicyHash);
  });

  it("binds matched CI execution profile fields into profilePolicyHash, imageIdentity, and nativeToolInventoryHash", () => {
    const dir = makeTempDir("superman-stage-matched-profile-");
    const envWithImage = { GITHUB_ACTIONS: "true", ImageOS: "ubuntu24", ImageVersion: "2026.12" };
    const imageProfile = buildDefaultExecutionIdentity(
      makeParams(dir, {
        stage: "ci",
        env: envWithImage,
        matchedExecutionProfile: {
          profileId: "linux-container",
          profileHash: sha("1"),
          environmentKind: "existing-image",
          imageDigest: sha("2"),
          imageProvenance: "ghcr.io/org/img",
        },
      }),
    );
    expect(imageProfile.imageIdentity).toEqual({ digest: sha("2"), version: "2026.12" });

    const imageProfileNoEnvVer = buildDefaultExecutionIdentity(
      makeParams(dir, {
        stage: "ci",
        env: { GITHUB_ACTIONS: "true" },
        matchedExecutionProfile: {
          profileId: "linux-container",
          profileHash: sha("1"),
          environmentKind: "existing-image",
          imageDigest: sha("2"),
        },
      }),
    );
    expect(imageProfileNoEnvVer.imageIdentity).toEqual({ digest: sha("2") });

    const imageProfileBlankDigest = buildDefaultExecutionIdentity(
      makeParams(dir, {
        stage: "ci",
        env: { GITHUB_ACTIONS: "true", ImageOS: "ubuntu24" },
        matchedExecutionProfile: {
          profileId: "linux-container",
          profileHash: sha("1"),
          environmentKind: "existing-image",
          imageDigest: "",
        },
      }),
    );
    expect(imageProfileBlankDigest.imageIdentity?.digest).toMatch(/^sha256-[0-9a-f]{64}$/u);

    const nativeProfile = buildDefaultExecutionIdentity(
      makeParams(dir, {
        stage: "ci",
        env: envWithImage,
        matchedExecutionProfile: {
          profileId: "macos-native",
          profileHash: sha("3"),
          environmentKind: "existing-native",
          nativeInventory: { brew: "4.5.0", clang: "16.0" },
        },
      }),
    );
    expect("imageIdentity" in nativeProfile).toBe(false);
    expect(nativeProfile.hostCharacteristics.nativeToolInventoryHash).toMatch(/^sha256-[0-9a-f]{64}$/u);
    expect(nativeProfile.profilePolicyHash).not.toBe(imageProfile.profilePolicyHash);

    const nativeWithOverride = buildDefaultExecutionIdentity(
      makeParams(dir, {
        stage: "ci",
        env: envWithImage,
        gateCache: { executionIdentity: { imageIdentity: { digest: sha("9") } } },
        matchedExecutionProfile: {
          profileId: "macos-native",
          profileHash: sha("3"),
          environmentKind: "existing-native",
        },
      }),
    );
    expect(nativeWithOverride.imageIdentity).toEqual({ digest: sha("9") });
  });

  it("propagates Deno hostRuntimeVersions for v8 and bundled typescript into default runtime identity", () => {
    const dir = makeTempDir("superman-stage-deno-vers-");
    const globalObj = globalThis as unknown as { Deno?: unknown };
    const prevDeno = globalObj.Deno;
    globalObj.Deno = { version: { deno: "2.9.9", v8: "15.1.2", typescript: "5.9.9" } };
    try {
      const rt = buildDefaultRuntimeIdentity(makeParams(dir, { realNodeHostVerified: true }), []);
      expect(rt.engine).toBe("deno");
      expect(rt.version).toBe("2.9.9");
      expect(rt.v8Version).toBe("15.1.2");
      expect(rt.bundledCheckerVersion).toBe("5.9.9");
    } finally {
      if (prevDeno === undefined) delete globalObj.Deno;
      else globalObj.Deno = prevDeno;
    }
  });

  it("resolves nodeToolHostDigest under Deno, ignores bare relative SUPERMAN_NODE_BIN, and propagates realNodeHostVerified", () => {
    const dir = makeTempDir("superman-stage-node-digest-");
    const fakeNode = writeFixtureFile(dir, "node", "#!/bin/sh\necho v1\n");
    chmodSync(fakeNode, 0o755);
    const d1 = resolveNodeToolHostDigest("deno", undefined, { SUPERMAN_NODE_BIN: fakeNode });
    expect(d1).toBe(hashBytes("#!/bin/sh\necho v1\n"));
    writeFixtureFile(dir, "node", "#!/bin/sh\necho v2\n");
    const d2 = resolveNodeToolHostDigest("deno", undefined, { SUPERMAN_NODE_BIN: fakeNode });
    expect(d2).toBe(hashBytes("#!/bin/sh\necho v2\n"));
    expect(d2).not.toBe(d1);
    expect(resolveNodeToolHostDigest("deno", undefined, { PATH: dir })).toBe(d2);
    expect(resolveNodeToolHostDigest("deno", undefined, { SUPERMAN_NODE_BIN: "node", PATH: dir })).toBe(d2);
    expect(resolveNodeToolHostDigest("deno", undefined, { SUPERMAN_NODE_BIN: "package.json", PATH: "" })).toBe("");
    expect(resolveNodeToolHostDigest("deno", undefined, { PATH: "" })).toBe("");
    expect(resolveNodeToolHostDigest("deno", undefined, { SUPERMAN_NODE_BIN: join(dir, "missing"), PATH: dir })).toBe(
      "",
    );
    expect(resolveNodeToolHostDigest("node", undefined, { SUPERMAN_NODE_BIN: fakeNode })).toBeUndefined();
    expect(resolveNodeToolHostDigest("node", sha("a"), { SUPERMAN_NODE_BIN: fakeNode })).toBe(sha("a"));

    const rtDeno = buildDefaultRuntimeIdentity(
      makeParams(dir, {
        realNodeHostVerified: true,
        gateCache: { runtimeIdentity: { engine: "deno" } },
        env: { SUPERMAN_NODE_BIN: fakeNode },
      }),
      [],
    );
    expect(rtDeno.nodeToolHostDigest).toBe(d2);
    expect(rtDeno.realNodeHostVerified).toBe(true);

    const rtOverridden = buildDefaultRuntimeIdentity(
      makeParams(dir, {
        realNodeHostVerified: true,
        gateCache: { runtimeIdentity: { realNodeHostVerified: false } },
      }),
      [],
    );
    expect(rtOverridden.realNodeHostVerified).toBe(false);

    const rtUnset = buildDefaultRuntimeIdentity(makeParams(dir), []);
    expect(Object.hasOwn(rtUnset, "realNodeHostVerified")).toBe(false);
    expect(Object.hasOwn(rtUnset, "nodeToolHostDigest")).toBe(false);

    const rtLaunchOverride = buildDefaultRuntimeIdentity(
      makeParams(dir, { gateCache: { runtimeIdentity: { launchForm: "compiled" } } }),
      [],
    );
    expect(rtLaunchOverride.launchForm).toBe("compiled");

    writeFixtureFile(dir, "DENO.JSON", '{"upper":true}\n');
    const rtUpper = buildDefaultRuntimeIdentity(makeParams(dir), ["DENO.JSON"]);
    expect(rtUpper.effectiveConfigDigest).toMatch(/^sha256-[0-9a-f]{64}$/u);
    expect(rtUpper.effectiveConfigDigest).not.toBe(
      buildDefaultRuntimeIdentity(makeParams(dir), []).effectiveConfigDigest,
    );
  });

  it("hashes on-disk runtime files and preserves standalone compiled identity overrides", () => {
    const dir = makeTempDir("superman-stage-rt-disk-");
    writeFixtureFile(dir, ".superman/types.d.ts", "export type T = string;\n");
    writeFixtureFile(dir, "deno.json", "{}\n");
    writeFixtureFile(dir, ".superman/permissions.json", "{}\n");
    writeFixtureFile(dir, ".superman/env.json", "{}\n");
    writeFixtureFile(dir, "skills/guide.md", "# skill\n");
    const candidates = [
      ".superman/types.d.ts",
      "deno.json",
      ".superman/permissions.json",
      ".superman/env.json",
      "skills/guide.md",
    ];
    const standaloneHost = {
      execPath: () => join(dir, "deno.json"),
      build: { standalone: true },
    } as unknown as ExecHost;
    const fromDisk = buildDefaultRuntimeIdentity(
      makeParams(dir, {
        host: standaloneHost,
        gateCache: {
          runtimeIdentity: {
            nodeToolHostVersion: "v26.14.0",
            nodeToolHostDigest: sha("a"),
            realNodeHostVerified: true,
            compiledIdentity: {
              denortDigest: sha("d"),
              compilerDigest: sha("c"),
              buildInputsDigest: sha("b"),
              artifactDigest: sha("a"),
            },
            profileApproved: true,
          },
        },
      }),
      candidates,
    );
    expect(fromDisk.launchForm).toBe("compiled");
    expect(fromDisk.hostExecutableDigest).toMatch(/^sha256-[0-9a-f]{64}$/u);
    expect(fromDisk.declarationsDigest).toMatch(/^sha256-[0-9a-f]{64}$/u);
    expect(fromDisk.effectiveConfigDigest).toMatch(/^sha256-[0-9a-f]{64}$/u);
    expect(fromDisk.capabilityPolicyDigest).toMatch(/^sha256-[0-9a-f]{64}$/u);
    expect(fromDisk.envPolicyDigest).toMatch(/^sha256-[0-9a-f]{64}$/u);
    expect(fromDisk.assetsDigest).toMatch(/^sha256-[0-9a-f]{64}$/u);
    expect(fromDisk.nodeToolHostVersion).toBe("v26.14.0");
    expect(fromDisk.nodeToolHostDigest).toBe(sha("a"));
    expect(fromDisk.realNodeHostVerified).toBe(true);
    expect(fromDisk.compiledIdentity).toEqual({
      denortDigest: sha("d"),
      compilerDigest: sha("c"),
      buildInputsDigest: sha("b"),
      artifactDigest: sha("a"),
    });
    expect(fromDisk.profileApproved).toBe(true);
  });

  it("propagates precomputed runtime hashes from the affected model", () => {
    const dir = makeTempDir("superman-stage-rt-model-");
    const affectedModel = {
      runtimeIdentity: {
        engine: "deno",
        version: "2.9.9",
        channel: "stable",
        form: "source",
        executableHash: sha("e"),
        nodeToolHostVersion: "v26.14.0",
        inputHashes: {
          declaration: sha("1"),
          config: sha("2"),
          capabilityPolicy: sha("3"),
          envPolicy: sha("4"),
          buildAsset: sha("5"),
        },
      },
    } as unknown as AffectedReceiptBlock;
    const fromModel = buildDefaultRuntimeIdentity(makeParams(dir, { affectedModel }), ["missing-deno.json"]);
    expect(fromModel.engine).toBe("deno");
    expect(fromModel.version).toBe("2.9.9");
    expect(fromModel.channel).toBe("stable");
    expect(fromModel.launchForm).toBe("source");
    expect(fromModel.hostExecutableDigest).toBe(sha("e"));
    expect(fromModel.nodeToolHostVersion).toBe("v26.14.0");
    expect(fromModel.declarationsDigest).toBe(sha("1"));
    expect(fromModel.effectiveConfigDigest).toBe(sha("2"));
    expect(fromModel.capabilityPolicyDigest).toBe(sha("3"));
    expect(fromModel.envPolicyDigest).toBe(sha("4"));
    expect(fromModel.assetsDigest).toBe(sha("5"));
  });

  it("leaves hostExecutableDigest and effectiveConfigDigest empty when host executable or config files are unreadable", () => {
    const dir = makeTempDir("superman-stage-rt-missing-");
    writeFixtureFile(dir, "deno.json", "{}\n");
    const missingDisk = buildDefaultRuntimeIdentity(
      makeParams(dir, {
        host: { execPath: () => join(dir, "missing-bin"), build: { standalone: false } } as unknown as ExecHost,
      }),
      ["deno.json", "missing/deno.json"],
    );
    expect(missingDisk.launchForm).toBe("source");
    expect(missingDisk.hostExecutableDigest).toBe("");
    expect(missingDisk.effectiveConfigDigest).toBe("");
  });
});

describe("buildUnitKeyInput", () => {
  const buildUnitDirFixture = (bucket: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "superman-stage-unit-"));
    bucket.push(dir);
    writeFixtureFile(dir, "src/a.ts", "export const a = 1;\n");
    writeFixtureFile(dir, "test/a.test.ts", "export {};\n");
    writeFixtureFile(dir, "test/helper.ts", "export {};\n");
    writeFixtureFile(dir, "fixtures/data.txt", "fixture\n");
    writeFixtureFile(dir, "package.json", "{}\n");
    writeFixtureFile(dir, "Cargo.lock", "# cargo\n");
    writeFixtureFile(dir, "mix.lock", "%{}\n");
    writeFixtureFile(dir, ".gitignore", "dist/\n");
    writeFixtureFile(dir, ".ignore", "tmp/\n");
    writeFixtureFile(dir, "biome.json", "{}\n");
    writeFixtureFile(dir, "global/policy.json", "{}\n");
    writeFixtureFile(dir, "schema/receipt.json", "{}\n");
    writeFixtureFile(dir, "assets/extra.txt", "asset\n");
    writeFixtureFile(dir, "assets/non-import.txt", "non-import\n");
    writeFixtureFile(dir, ".superman/ci/tool-assets.json", JSON.stringify({ customTool: { version: "1.0.0" } }));
    const customBin = writeFixtureFile(dir, "bin/customTool", "#!/bin/sh\necho custom-v1\n");
    const config = affectedTestConfig({ global: ["global/**"] });
    const candidates = [
      "src/a.ts",
      "test/a.test.ts",
      "test/helper.ts",
      "fixtures/data.txt",
      "package.json",
      "Cargo.lock",
      "mix.lock",
      ".gitignore",
      ".ignore",
      "biome.json",
      "global/policy.json",
      "schema/receipt.json",
    ];
    const params = makeParams(dir, {
      config,
      candidateFiles: candidates,
      gateCache: {
        checkerDigests: { vitest: sha("c"), deno: sha("d") },
        checkerPaths: { customTool: customBin },
      },
    });
    const identities = {
      executionIdentity: buildDefaultExecutionIdentity(params),
      runtimeIdentity: buildDefaultRuntimeIdentity(params, candidates),
    };
    return { dir, customBin, config, candidates, params, identities };
  };
  let sharedUnitFixture: ReturnType<typeof buildUnitDirFixture> | undefined;
  afterAll(() => {
    sharedUnitFixture = undefined;
  });
  const getReadOnlyUnitFixture = () => {
    if (!sharedUnitFixture) sharedUnitFixture = buildUnitDirFixture(sharedDirs);
    return sharedUnitFixture;
  };
  const setupUnitDir = () => buildUnitDirFixture(tempDirs);

  it("collects G2-test sources, tests, fixtures, lockfiles, configs, and runtime assets", () => {
    const { candidates, params, identities } = getReadOnlyUnitFixture();
    const g2Test = buildUnitKeyInput(
      {
        gate: "G2-test",
        target: "repo:test",
        argv: ["pnpm", "exec", "/opt/bin/vitest", "run"],
        sourceFiles: ["src/a.ts"],
        testFiles: ["test/a.test.ts"],
        runtimeAssets: ["assets/extra.txt"],
        nonImportInputs: ["assets/non-import.txt"],
        extraTools: ["deno"],
        comparisonInputs: { corpusScope: "full-corpus" },
      },
      params,
      candidates,
      identities,
    );
    expect(g2Test.checkerIdentity).toEqual({ name: "vitest", version: "5.1.2", contentDigest: sha("c") });
    expect(g2Test.comparisonInputs.corpusFilesDigest).toBeUndefined();
    expect(Object.keys(g2Test.tools).sort()).toEqual(["deno", "vitest"]);
    expect(g2Test.inputs.complete).toBe(true);
    expect(Object.keys(g2Test.inputs.fixtures)).toEqual(["fixtures/data.txt"]);
    expect(Object.keys(g2Test.inputs.tests).sort()).toEqual(["test/a.test.ts", "test/helper.ts"]);
    expect(Object.keys(g2Test.inputs.dependencies).sort()).toEqual(["Cargo.lock", "mix.lock", "package.json"]);
    expect(Object.keys(g2Test.inputs.configFiles).sort()).toEqual(["biome.json", "global/policy.json"]);
    expect(Object.keys(g2Test.inputs.runtimeAssets).sort()).toEqual([
      "assets/extra.txt",
      "assets/non-import.txt",
      "schema/receipt.json",
    ]);
  });

  it("computes G5 corpusFilesDigest and binds .gitignore and .ignore into G5 configFiles", () => {
    const { candidates, params, identities } = getReadOnlyUnitFixture();
    const g5Key = buildUnitKeyInput(
      {
        gate: "G5",
        target: "repo:duplication",
        argv: ["customTool", "--check"],
        sourceFiles: ["src/a.ts"],
        comparisonInputs: { corpusScope: "full-corpus" },
      },
      params,
      candidates,
      identities,
    );
    expect(g5Key.checkerIdentity.name).toBe("customTool");
    expect(g5Key.checkerIdentity.version).toBe("1.0.0");
    expect(g5Key.inputs.fixtures).toEqual({});
    expect(g5Key.inputs.tests).toEqual({});
    expect(Object.keys(g5Key.inputs.configFiles).sort()).toEqual([
      ".gitignore",
      ".ignore",
      "biome.json",
      "global/policy.json",
    ]);
    expect(g5Key.comparisonInputs.corpusFilesDigest).toMatch(/^sha256-[0-9a-f]{64}$/u);

    const upperDir = makeTempDir("superman-stage-g5-upper-");
    writeFixtureFile(upperDir, ".GITIGNORE", "out/\n");
    writeFixtureFile(upperDir, "src/a.ts", "export const a = 1;\n");
    writeFixtureFile(upperDir, "node_modules/.bin/customTool", "#!/bin/sh\n");
    const upperParams = makeParams(upperDir, { policyTools: { customTool: "1.0.0" } });
    const upperG5 = buildUnitKeyInput(
      {
        gate: "G5",
        target: "repo:duplication",
        argv: ["customTool", "--check"],
        sourceFiles: ["src/a.ts"],
        comparisonInputs: { corpusScope: "full-corpus" },
      },
      upperParams,
      [".GITIGNORE", "src/a.ts"],
      identities,
    );
    expect(Object.keys(upperG5.inputs.configFiles)).toContain(".GITIGNORE");
  });

  it("hashes explicit argv paths directly and distinguishes pnpm exec deno from standalone deno", () => {
    const { dir, candidates, identities } = setupUnitDir();
    const directTool = writeFixtureFile(dir, "tools/customTool", "#!/bin/sh\necho direct-v1\n");
    writeFixtureFile(dir, "node_modules/.bin/customTool", "#!/bin/sh\necho node-modules-other\n");
    const explicitParams = makeParams(dir, {
      policyTools: { customTool: "1.0.0", deno: "2.9.9" },
      candidateFiles: candidates,
      env: { PATH: "" },
    });
    const relInvoked = buildUnitKeyInput(
      {
        gate: "G3",
        target: "repo:direct",
        argv: ["./tools/customTool", "--check"],
        sourceFiles: ["src/a.ts"],
        comparisonInputs: { corpusScope: "full-corpus" },
      },
      explicitParams,
      candidates,
      identities,
    );
    expect(relInvoked.inputs.complete).toBe(true);
    expect(relInvoked.checkerIdentity.contentDigest).toBe(hashBytes("#!/bin/sh\necho direct-v1\n"));

    const pnpmExecExplicit = buildUnitKeyInput(
      {
        gate: "G3",
        target: "repo:direct-pnpm",
        argv: ["pnpm", "exec", directTool, "--check"],
        sourceFiles: ["src/a.ts"],
        comparisonInputs: { corpusScope: "full-corpus" },
      },
      explicitParams,
      candidates,
      identities,
    );
    expect(pnpmExecExplicit.inputs.complete).toBe(true);
    expect(pnpmExecExplicit.checkerIdentity.contentDigest).toBe(relInvoked.checkerIdentity.contentDigest);

    writeFixtureFile(dir, "node_modules/.bin/deno", "#!/bin/sh\necho local-deno\n");
    const pnpmExecDeno = buildUnitKeyInput(
      {
        gate: "G2-typecheck",
        target: "repo:deno-pnpm",
        argv: ["pnpm", "exec", "deno", "check"],
        sourceFiles: ["src/a.ts"],
        comparisonInputs: { corpusScope: "full-corpus" },
      },
      explicitParams,
      candidates,
      identities,
    );
    expect(pnpmExecDeno.inputs.complete).toBe(true);
    expect(pnpmExecDeno.checkerIdentity.contentDigest).toBe(hashBytes("#!/bin/sh\necho local-deno\n"));
  });

  it("a changed value misses the cache of the gates that hand the declared name on, and of no other gate", () => {
    const { candidates, config, params, identities } = getReadOnlyUnitFixture();
    const declaring = { ...config, gates: { ...config.gates, env: ["DECLARED_SETTING"] } };
    const gates = ["G2-typecheck", "G2-test", "G3", "G5", "G10"] as const;
    const keysWith = (env: Record<string, string>) =>
      gates.map((gate) =>
        serializeCanonicalCacheKey(
          buildUnitKeyInput(
            {
              gate,
              target: "repo:any",
              argv: ["customTool"],
              sourceFiles: ["src/a.ts"],
              comparisonInputs: { corpusScope: "full-corpus" },
            },
            { ...params, config: declaring, env },
            candidates,
            identities,
          ),
        ),
      );
    const gatesMissing = (before: Record<string, string>, after: Record<string, string>) => {
      const known = keysWith(before);
      return keysWith(after).flatMap((key, index) => (key === known[index] ? [] : [gates[index]]));
    };

    expect(gatesMissing({ DECLARED_SETTING: "one" }, { DECLARED_SETTING: "two" })).toEqual([
      "G2-typecheck",
      "G2-test",
      "G3",
    ]);
    expect(gatesMissing({}, { DECLARED_SETTING: "one" })).toEqual(["G2-typecheck", "G2-test", "G3"]);
    expect(gatesMissing({ CALLER_SETTING: "one" }, { CALLER_SETTING: "two" })).toEqual([]);
    expect(gatesMissing({ LANG: "C" }, { LANG: "de_DE.UTF-8" })).toEqual([...gates]);
  });

  it("marks unit inputs incomplete when checker versions, checker digests, or source files are missing", () => {
    const { dir, candidates, params, identities } = getReadOnlyUnitFixture();
    const missingVersion = buildUnitKeyInput(
      {
        gate: "G3",
        target: "repo:knip",
        argv: ["unknown-checker"],
        sourceFiles: ["src/a.ts"],
        comparisonInputs: { corpusScope: "full-corpus" },
      },
      params,
      candidates,
      identities,
    );
    expect(missingVersion.inputs.complete).toBe(false);
    expect(missingVersion.inputs.incompleteReason).toBe("unknown pinned version for checker tool unknown-checker");
    expect(missingVersion.checkerIdentity).toEqual({ name: "unknown-checker", version: "", contentDigest: "" });

    const missingDigest = buildUnitKeyInput(
      {
        gate: "G10",
        target: "repo:biome",
        argv: ["biome", "ci"],
        sourceFiles: ["src/a.ts"],
        comparisonInputs: { corpusScope: "full-corpus" },
      },
      makeParams(dir, { env: { PATH: "" } }),
      candidates,
      identities,
    );
    expect(missingDigest.inputs.complete).toBe(false);
    expect(missingDigest.inputs.incompleteReason).toBe("unknown checker content digest for biome");

    const unreadableSource = buildUnitKeyInput(
      {
        gate: "G5",
        target: "repo:duplication",
        argv: ["customTool"],
        sourceFiles: ["src/missing.ts"],
        extraTools: ["missing-extra"],
        comparisonInputs: { corpusScope: "full-corpus" },
      },
      params,
      candidates,
      identities,
    );
    expect(unreadableSource.inputs.complete).toBe(false);
    expect(unreadableSource.inputs.incompleteReason).toBe("unknown pinned version for checker tool missing-extra");
    expect(unreadableSource.comparisonInputs.corpusFilesDigest).toBeUndefined();

    const unreadableOnly = buildUnitKeyInput(
      {
        gate: "G2-typecheck",
        target: "repo:typecheck",
        argv: ["customTool"],
        sourceFiles: ["src/missing.ts"],
        comparisonInputs: { corpusScope: "full-corpus" },
      },
      params,
      candidates,
      identities,
    );
    expect(unreadableOnly.inputs.complete).toBe(false);
    expect(unreadableOnly.inputs.incompleteReason).toBe("unreadable input file(s): src/missing.ts");
  });

  it("extracts primary tool names cleanly across pnpm exec and non-pnpm argv forms", () => {
    const { dir, candidates, identities } = getReadOnlyUnitFixture();
    const pnpmShort = buildUnitKeyInput(
      {
        gate: "G3",
        target: "repo:pnpm",
        argv: ["pnpm", "exec"],
        sourceFiles: ["src/a.ts"],
        comparisonInputs: { corpusScope: "full-corpus" },
      },
      makeParams(dir, { gateCache: {} }),
      candidates,
      identities,
    );
    expect(pnpmShort.checkerIdentity.name).toBe("pnpm");

    const pnpmOther = buildUnitKeyInput(
      {
        gate: "G3",
        target: "repo:pnpm",
        argv: ["pnpm", "test", "vitest"],
        sourceFiles: ["src/a.ts"],
        comparisonInputs: { corpusScope: "full-corpus" },
      },
      makeParams(dir, { gateCache: {} }),
      candidates,
      identities,
    );
    expect(pnpmOther.checkerIdentity.name).toBe("pnpm");

    const nonPnpmExec = buildUnitKeyInput(
      {
        gate: "G3",
        target: "repo:npm",
        argv: ["npm", "exec", "vitest"],
        sourceFiles: ["src/a.ts"],
        comparisonInputs: { corpusScope: "full-corpus" },
      },
      makeParams(dir, { gateCache: {} }),
      candidates,
      identities,
    );
    expect(nonPnpmExec.checkerIdentity.name).toBe("npm");
  });

  it("matches uppercase dependency, config, global, fixture, test-support, and runtime-asset filenames case-insensitively", () => {
    const { identities } = getReadOnlyUnitFixture();
    const dir = makeTempDir("superman-stage-upper-");
    writeFixtureFile(dir, "src/a.ts", "export const a = 1;\n");
    writeFixtureFile(dir, "PACKAGE.JSON", "{}\n");
    writeFixtureFile(dir, "BIOME.JSON", "{}\n");
    writeFixtureFile(dir, "GLOBAL/UPPER.JSON", "{}\n");
    writeFixtureFile(dir, "FIXTURES/UPPER.TXT", "f\n");
    writeFixtureFile(dir, "CUSTOM/SUP.TS", "export {};\n");
    writeFixtureFile(dir, "SCHEMA/UPPER.JSON", "{}\n");
    const upperCandidates = [
      "src/a.ts",
      "PACKAGE.JSON",
      "BIOME.JSON",
      "GLOBAL/UPPER.JSON",
      "FIXTURES/UPPER.TXT",
      "CUSTOM/SUP.TS",
      "SCHEMA/UPPER.JSON",
    ];
    const customCfg = affectedTestConfig({ global: ["global/**"] });
    customCfg.paths.testSupport = ["custom/**"];
    const upperKey = buildUnitKeyInput(
      {
        gate: "G2-test",
        target: "repo:test",
        argv: ["vitest", "run"],
        sourceFiles: ["src/a.ts"],
        comparisonInputs: { corpusScope: "full-corpus" },
      },
      makeParams(dir, {
        config: customCfg,
        candidateFiles: upperCandidates,
        gateCache: { checkerDigests: { vitest: sha("c") } },
      }),
      upperCandidates,
      identities,
    );
    expect(Object.keys(upperKey.inputs.dependencies)).toContain("PACKAGE.JSON");
    expect(Object.keys(upperKey.inputs.configFiles)).toContain("BIOME.JSON");
    expect(Object.keys(upperKey.inputs.configFiles)).toContain("GLOBAL/UPPER.JSON");
    expect(Object.keys(upperKey.inputs.fixtures)).toContain("FIXTURES/UPPER.TXT");
    expect(Object.keys(upperKey.inputs.tests)).toContain("CUSTOM/SUP.TS");
    expect(Object.keys(upperKey.inputs.runtimeAssets)).toContain("SCHEMA/UPPER.JSON");
  });

  it("handles null tool-assets.json and omitted config or affected blocks gracefully", () => {
    const { identities } = getReadOnlyUnitFixture();
    const dir = makeTempDir("superman-stage-omitted-");
    writeFixtureFile(dir, ".superman/ci/tool-assets.json", "null");
    writeFixtureFile(dir, "src/a.ts", "export const a = 1;\n");
    writeFixtureFile(dir, "test/support-default.ts", "export const s = 1;\n");
    const candidates = ["src/a.ts", "test/support-default.ts"];

    const nullToolRes = buildUnitKeyInput(
      {
        gate: "G3",
        target: "repo:missing",
        argv: ["not-in-policy"],
        sourceFiles: ["src/a.ts"],
        comparisonInputs: { corpusScope: "full-corpus" },
      },
      makeParams(dir, { config: undefined }),
      candidates,
      identities,
    );
    expect(nullToolRes.inputs.incompleteReason).toBe("unknown pinned version for checker tool not-in-policy");

    const noAffectedCfg = affectedTestConfig();
    delete noAffectedCfg.affected;
    const noAffKey = buildUnitKeyInput(
      {
        gate: "G2-test",
        target: "repo:test",
        argv: ["vitest", "run"],
        sourceFiles: ["src/a.ts"],
        comparisonInputs: { corpusScope: "full-corpus" },
      },
      makeParams(dir, {
        config: noAffectedCfg,
        candidateFiles: candidates,
        gateCache: { checkerDigests: { vitest: sha("c") } },
      }),
      candidates,
      identities,
    );
    expect(noAffKey.inputs.complete).toBe(true);

    const noConfigKey = buildUnitKeyInput(
      {
        gate: "G2-test",
        target: "repo:test",
        argv: ["vitest", "run"],
        sourceFiles: ["src/a.ts"],
        comparisonInputs: { corpusScope: "full-corpus" },
      },
      makeParams(dir, {
        config: undefined,
        candidateFiles: candidates,
        gateCache: { checkerDigests: { vitest: sha("c") } },
      }),
      candidates,
      identities,
    );
    expect(noConfigKey.inputs.complete).toBe(true);
    expect(Object.keys(noConfigKey.inputs.tests)).toContain("test/support-default.ts");
  });

  it("changes unit policyHash when configured gate settings change", () => {
    const { identities } = getReadOnlyUnitFixture();
    const dir = makeTempDir("superman-stage-gatepol-");
    writeFixtureFile(dir, "src/a.ts", "export const a = 1;\n");
    const customGatesCfg = affectedTestConfig();
    customGatesCfg.gates = { G2: { timeoutSeconds: 120 } } as unknown as typeof customGatesCfg.gates;
    const altGatesCfg = affectedTestConfig();
    altGatesCfg.gates = { G2: { timeoutSeconds: 240 } } as unknown as typeof altGatesCfg.gates;
    const buildWith = (config: ReturnType<typeof affectedTestConfig>) =>
      buildUnitKeyInput(
        {
          gate: "G2-test",
          target: "repo:test",
          argv: ["vitest", "run"],
          sourceFiles: ["src/a.ts"],
          comparisonInputs: { corpusScope: "full-corpus" },
        },
        makeParams(dir, {
          config,
          candidateFiles: ["src/a.ts"],
          gateCache: { checkerDigests: { vitest: sha("c") } },
        }),
        ["src/a.ts"],
        identities,
      );
    expect(buildWith(customGatesCfg).policyHash).not.toBe(buildWith(altGatesCfg).policyHash);
  });
});

describe("prepareStageGateCache", () => {
  it("returns inactive context when local, actions, and runtime cache options are all disabled", async () => {
    const dir = makeTempDir("superman-stage-inactive-");
    const ctx = await prepareStageGateCache(makeParams(dir));
    expect(ctx).toEqual({ active: false, stageUncachedFullRequired: false });
  });

  it("activates local cache only on pre-pr, resolves git common metadata dir, and executes cached units", async () => {
    const repo = createEmptyGitRepo("superman-stage-local-", tempDirs);
    writeFixtureFile(repo, "src/a.ts", "export const a = 1;\n");
    const config = affectedTestConfig({ cache: { local: true, actions: false, resetAt: null } });
    let execCount = 0;
    const baseParams = makeParams(repo, {
      stage: "pre-pr",
      config,
      candidateFiles: ["src/a.ts"],
      safetyLedger: healthyLedger(),
      gateCache: {
        checkerDigests: { biome: sha("b") },
        runtimeIdentity: {
          engine: "deno",
          version: "2.9.9",
          channel: "stable",
          launchForm: "source",
          hostExecutableDigest: sha("f"),
          nodeToolHostDigest: sha("e"),
          realNodeHostVerified: true,
          v8Version: "15.8",
          bundledCheckerVersion: "6.0.3",
          declarationsDigest: sha("1"),
          effectiveConfigDigest: sha("2"),
          capabilityPolicyDigest: sha("3"),
          envPolicyDigest: sha("4"),
          assetsDigest: sha("5"),
          profileApproved: true,
        },
      },
    });
    const ctx = await prepareStageGateCache(baseParams);
    expect(ctx.active).toBe(true);
    if (!ctx.active) return;
    expect(ctx.localDir).toContain(".git");
    expect(ctx.stageUncachedFullRequired).toBe(false);
    expect(ctx.policyRefusal).toBeUndefined();

    const unit = {
      gate: "G10" as const,
      target: "repo:biome",
      argv: ["biome", "ci"],
      sourceFiles: ["src/a.ts"],
      comparisonInputs: { corpusScope: "full-corpus" as const },
    };
    const first = await ctx.runUnit(unit, async () => {
      execCount += 1;
      return { gate: "G10", status: "pass" };
    });
    const beforeCommit = await ctx.runUnit(unit, async () => {
      execCount += 1;
      return { gate: "G10", status: "pass" };
    });
    ctx.commitPendingWrites();
    const second = await ctx.runUnit(unit, async () => {
      execCount += 1;
      return { gate: "G10", status: "pass" };
    });
    expect(first.hit).toBe(false);
    expect(beforeCommit.hit).toBe(false);
    expect(second.hit).toBe(true);
    expect(execCount).toBe(2);

    const ciLocalDisabled = await prepareStageGateCache(
      makeParams(repo, {
        stage: "ci",
        config: affectedTestConfig({ cache: { local: true, actions: true } }),
        env: {
          RUNNER_ENVIRONMENT: "self-hosted",
          SUPERMAN_RUNNER_SOFTWARE: "2.334.0",
          GITHUB_RUN_ID: "42",
          GITHUB_RUN_ATTEMPT: "3",
          SUPERMAN_WORKER_ID: "w-7",
          SUPERMAN_ACTIONS_CACHE_DIR: join(repo, ".actions-cache"),
        },
        safetyLedger: healthyLedger(),
        gateCache: {
          localCacheDir: join(repo, ".ignored-in-ci"),
          checkerDigests: { biome: sha("b") },
          runtimeIdentity: { profileApproved: false },
        },
      }),
    );
    expect(ciLocalDisabled.active).toBe(true);
    if (!ciLocalDisabled.active) return;
    expect(ciLocalDisabled.localDir).toBeUndefined();
    expect(ciLocalDisabled.actionsDir).toBe(join(repo, ".actions-cache"));
    expect(ciLocalDisabled.policyRefusal).toBe("missing required runtime/profile approval (§5.10)");
  });

  it("forces uncached full execution when local cache resolution fails, lockouts are unreadable, or G2 is locked out", async () => {
    const nonGit = makeTempDir("superman-stage-nongit-");
    const nonGitCtx = await prepareStageGateCache(
      makeParams(nonGit, {
        stage: "pre-pr",
        config: affectedTestConfig({ cache: { local: true } }),
        safetyLedger: healthyLedger(),
      }),
    );
    expect(nonGitCtx.active).toBe(true);
    if (!nonGitCtx.active) return;
    expect(nonGitCtx.stageUncachedFullRequired).toBe(true);
    expect(nonGitCtx.stageUncachedFullReason).toContain("Git metadata");

    const corruptDir = makeTempDir("superman-stage-corrupt-lockout-");
    writeFixtureFile(corruptDir, "lockouts.json", "{bad-json");
    const corruptCtx = await prepareStageGateCache(
      makeParams(corruptDir, {
        stage: "pre-pr",
        safetyLedger: healthyLedger(),
        gateCache: { localCacheDir: corruptDir },
      }),
    );
    expect(corruptCtx.active).toBe(true);
    if (!corruptCtx.active) return;
    expect(corruptCtx.stageUncachedFullRequired).toBe(true);
    expect(corruptCtx.stageUncachedFullReason).toContain("lockout");

    const lockedDir = makeTempDir("superman-stage-locked-");
    recordConfirmedStalePass(join(lockedDir, "lockouts.json"), {
      gate: "G2-typecheck",
      inputModelHash: sha("1"),
      key: sha("a"),
      detectedAt: "2026-12-15T11:00:00Z",
      reason: "stale typecheck pass",
    });
    const lockedCtx = await prepareStageGateCache(
      makeParams(lockedDir, {
        stage: "pre-pr",
        safetyLedger: healthyLedger(),
        gateCache: { localCacheDir: lockedDir },
      }),
    );
    expect(lockedCtx.active).toBe(true);
    if (!lockedCtx.active) return;
    expect(lockedCtx.stageUncachedFullRequired).toBe(true);
    expect(lockedCtx.stageUncachedFullReason).toContain("stale typecheck pass");
  });

  it("binds safety ledger resolution to missResetAt, cache.resetAt, and omitted affected.cache", async () => {
    const fixedNow = () => new Date("2026-12-08T12:00:00.000Z");
    const runWithConfig = async (patch: Record<string, unknown>, omitCache = false) => {
      const dir = makeTempDir("superman-stage-ledger-bind-");
      writeFixtureFile(dir, "src/a.ts", "export const a = 1;\n");
      const cfg = affectedTestConfig({
        missResetAt: null,
        cache: {
          local: true,
          actions: false,
          resetAt: null,
          remote: { url: null, bucketPrefix: "s", publicKey: null },
        },
        ...patch,
      });
      if (omitCache && cfg.affected) delete cfg.affected.cache;
      writeValidSafetyLedger(dir, cfg, "2026-12-08T00:00:00.000Z");
      const localDir = makeTempDir("superman-stage-ledger-local-");
      const ctx = await prepareStageGateCache(
        makeParams(dir, {
          stage: "pre-pr",
          config: cfg,
          candidateFiles: ["src/a.ts"],
          now: fixedNow,
          gateCache: {
            localCacheDir: localDir,
            checkerDigests: { knip: sha("a") },
            runtimeIdentity: {
              engine: "deno",
              version: "2.9.9",
              channel: "stable",
              launchForm: "source",
              hostExecutableDigest: sha("b"),
              nodeToolHostDigest: sha("e"),
              realNodeHostVerified: true,
              v8Version: "15.8",
              bundledCheckerVersion: "6.0.3",
              declarationsDigest: sha("1"),
              effectiveConfigDigest: sha("2"),
              capabilityPolicyDigest: sha("3"),
              envPolicyDigest: sha("4"),
              assetsDigest: sha("5"),
              profileApproved: true,
            },
          },
        }),
      );
      expect(ctx.active).toBe(true);
      if (!ctx.active) throw new Error("expected active");
      const unit = {
        gate: "G3" as const,
        target: "repo:knip",
        argv: ["pnpm", "exec", "knip"],
        sourceFiles: ["src/a.ts"],
        comparisonInputs: { corpusScope: "full-corpus" as const },
      };
      const first = await ctx.runUnit(unit, async () => ({ gate: "G3", status: "pass" }));
      ctx.commitPendingWrites();
      const second = await ctx.runUnit(unit, async () => ({ gate: "G3", status: "pass" }));
      return { first, second, policyHash: computeAffectedPolicyHash(cfg.affected) };
    };

    const withMiss = await runWithConfig({ missResetAt: "2026-12-07T00:00:00.000Z" });
    expect(withMiss.first.hit).toBe(false);
    expect(withMiss.second.hit).toBe(true);

    const withCacheReset = await runWithConfig({
      cache: {
        local: true,
        actions: false,
        resetAt: "2026-12-07T00:00:00.000Z",
        remote: { url: null, bucketPrefix: "s", publicKey: null },
      },
    });
    expect(withCacheReset.first.hit).toBe(false);
    expect(withCacheReset.second.hit).toBe(true);

    const withOmittedCache = await runWithConfig({}, true);
    expect(withOmittedCache.first.hit).toBe(false);
    expect(withOmittedCache.second.hit).toBe(true);
  });

  it("reports stage gate cache activation across pre-pr, ci, config, and Actions env overrides", () => {
    const dir = makeTempDir("superman-stage-flags-");
    expect(isStageGateCacheActive({ stage: "pre-pr", env: {} })).toBe(false);
    expect(
      isStageGateCacheActive({
        stage: "pre-pr",
        config: affectedTestConfig({ cache: { local: true, actions: false, resetAt: null } }),
        env: {},
      }),
    ).toBe(true);
    expect(
      isStageGateCacheActive({
        stage: "ci",
        config: affectedTestConfig({ cache: { local: true, actions: false, resetAt: null } }),
        env: {},
      }),
    ).toBe(false);
    expect(
      isStageGateCacheActive({
        stage: "ci",
        config: affectedTestConfig({ cache: { local: false, actions: true, resetAt: null } }),
        env: {},
      }),
    ).toBe(true);
    const cfgWithoutAffected = affectedTestConfig();
    delete cfgWithoutAffected.affected;
    expect(isStageGateCacheActive({ stage: "pre-pr", config: cfgWithoutAffected, env: {} })).toBe(false);
    expect(isStageGateCacheActive({ stage: "ci", env: { SUPERMAN_ACTIONS_CACHE_DIR: dir } })).toBe(true);
  });

  it("reads runId, attempt, and workerId from CI environment variables when config is absent", async () => {
    const dir = makeTempDir("superman-stage-attempt-env-");
    const noCfgActions = await prepareStageGateCache(
      makeParams(dir, {
        stage: "ci",
        config: undefined,
        safetyLedger: undefined,
        env: {
          SUPERMAN_ACTIONS_CACHE_DIR: dir,
          GITHUB_RUN_ID: "77",
          GITHUB_RUN_ATTEMPT: "2",
          SUPERMAN_WORKER_ID: "env-w77",
        },
      }),
    );
    expect(noCfgActions.active).toBe(true);
    if (noCfgActions.active) {
      expect(noCfgActions.localDir).toBeUndefined();
      const bypassOut = await noCfgActions.runUnit(
        {
          gate: "G3",
          target: "repo:knip",
          argv: ["knip"],
          sourceFiles: ["src/a.ts"],
          comparisonInputs: { corpusScope: "full-corpus" },
          bypassCacheReason: "unit bypass",
        },
        async () => ({ gate: "G3", status: "pass" }),
      );
      expect(
        (
          bypassOut.result.evidence as {
            cacheAttempt?: { currentRunId?: string; currentAttempt?: number; currentWorkerId?: string };
          }
        )?.cacheAttempt,
      ).toMatchObject({
        currentRunId: "77",
        currentAttempt: 2,
        currentWorkerId: "env-w77",
      });
    }
  });

  it("sanitizes fractional and non-positive GITHUB_RUN_ATTEMPT values to 1 and preserves global lockout reasons on empty unit bypass", async () => {
    const repoForCi = createEmptyGitRepo("superman-stage-ci-act-", tempDirs);
    const ciActOnly = await prepareStageGateCache(
      makeParams(repoForCi, {
        stage: "ci",
        config: affectedTestConfig({ cache: { local: false, actions: true, resetAt: null } }),
        safetyLedger: healthyLedger(),
        env: { GITHUB_RUN_ATTEMPT: "2.5" },
      }),
    );
    expect(ciActOnly.active).toBe(true);
    if (ciActOnly.active) {
      expect(ciActOnly.localDir).toBeUndefined();
      const attemptOut = await ciActOnly.runUnit(
        {
          gate: "G3",
          target: "repo:knip",
          argv: ["knip"],
          sourceFiles: [],
          comparisonInputs: { corpusScope: "full-corpus" },
          bypassCacheReason: "check attempt",
        },
        async () => ({ gate: "G3", status: "pass" }),
      );
      expect(
        (attemptOut.result.evidence as { cacheAttempt?: { currentAttempt?: number } })?.cacheAttempt,
      ).toMatchObject({ currentAttempt: 1 });
      expect(attemptOut.permissionReasons.join(";")).toContain("check attempt");
    }

    const dir = makeTempDir("superman-stage-zero-att-");
    const zeroAttemptCtx = await prepareStageGateCache(
      makeParams(dir, {
        stage: "pre-pr",
        safetyLedger: healthyLedger(),
        dirtyWorkingTreeReason: "dirty lockout preserved",
        gateCache: { localCacheDir: dir },
        env: { GITHUB_RUN_ATTEMPT: "0" },
      }),
    );
    if (zeroAttemptCtx.active) {
      const zeroOut = await zeroAttemptCtx.runUnit(
        {
          gate: "G3",
          target: "repo:knip",
          argv: ["knip"],
          sourceFiles: [],
          comparisonInputs: { corpusScope: "full-corpus" },
          bypassCacheReason: "",
        },
        async () => ({ gate: "G3", status: "pass" }),
      );
      expect(
        (zeroOut.result.evidence as { cacheAttempt?: { currentAttempt?: number } })?.cacheAttempt?.currentAttempt,
      ).toBe(1);
      expect(zeroOut.permissionReasons.join(";")).toContain("dirty lockout preserved");
    }
  });

  it("prefers explicit attempt provenance overrides over CI environment variables", async () => {
    const dir = makeTempDir("superman-stage-attempt-ov-");
    const overrideAttemptCtx = await prepareStageGateCache(
      makeParams(dir, {
        stage: "pre-pr",
        safetyLedger: healthyLedger(),
        gateCache: {
          localCacheDir: dir,
          attempt: { runId: "override-run", attempt: 4, workerId: "override-w" },
        },
        env: { GITHUB_RUN_ID: "env-run", GITHUB_RUN_ATTEMPT: "1", SUPERMAN_WORKER_ID: "env-w" },
      }),
    );
    if (overrideAttemptCtx.active) {
      const ovOut = await overrideAttemptCtx.runUnit(
        {
          gate: "G3",
          target: "repo:knip",
          argv: ["knip"],
          sourceFiles: [],
          comparisonInputs: { corpusScope: "full-corpus" },
          bypassCacheReason: "check override",
        },
        async () => ({ gate: "G3", status: "pass" }),
      );
      expect(
        (
          ovOut.result.evidence as {
            cacheAttempt?: { currentRunId?: string; currentAttempt?: number; currentWorkerId?: string };
          }
        )?.cacheAttempt,
      ).toMatchObject({
        currentRunId: "override-run",
        currentAttempt: 4,
        currentWorkerId: "override-w",
      });
    }
  });

  it("reports missing state when resolving repo safety ledger in an empty directory", () => {
    const dir = makeTempDir("superman-stage-missing-ledger-");
    const missingLedger = resolveRepoSafetyLedger({
      root: dir,
      repo: "acme/widgets",
      now: () => new Date("2026-12-08T12:00:00Z"),
      env: {},
    });
    expect(missingLedger.state).toBe("missing");
  });

  it("forces uncached full checks when working tree is dirty or safety ledger is unhealthy", async () => {
    const dir = makeTempDir("superman-stage-dirty-ledger-");
    const dirtyCtx = await prepareStageGateCache(
      makeParams(dir, {
        stage: "pre-pr",
        safetyLedger: healthyLedger(),
        dirtyWorkingTreeReason: "working tree is dirty; gate cache read/write disabled",
        gateCache: { localCacheDir: dir },
      }),
    );
    expect(dirtyCtx.active).toBe(true);
    if (dirtyCtx.active) {
      expect(dirtyCtx.stageUncachedFullRequired).toBe(true);
      expect(dirtyCtx.stageUncachedFullReason).toBe("working tree is dirty; gate cache read/write disabled");
    }

    const offLedgerWithReason = await prepareStageGateCache(
      makeParams(dir, {
        stage: "pre-pr",
        safetyLedger: healthyLedger({ state: "off", reason: "ledger paused" }),
        gateCache: { localCacheDir: dir },
      }),
    );
    expect(offLedgerWithReason.active).toBe(true);
    if (offLedgerWithReason.active) {
      expect(offLedgerWithReason.stageUncachedFullRequired).toBe(true);
      expect(offLedgerWithReason.stageUncachedFullReason).toBe("ledger paused");
    }

    const offLedgerDefaultReason = await prepareStageGateCache(
      makeParams(dir, {
        stage: "pre-pr",
        safetyLedger: { state: "quarantined", selectionMissRate: 0, cacheQuarantines: [] },
        gateCache: { localCacheDir: dir },
      }),
    );
    expect(offLedgerDefaultReason.active).toBe(true);
    if (offLedgerDefaultReason.active) {
      expect(offLedgerDefaultReason.stageUncachedFullRequired).toBe(true);
      expect(offLedgerDefaultReason.stageUncachedFullReason).toBe(
        "safety ledger state quarantined forces uncached full checks",
      );
    }
  });

  const completeRuntimeOverride = {
    engine: "node" as const,
    version: "26.0.0",
    channel: "stable" as const,
    launchForm: "source" as const,
    hostExecutableDigest: sha("f"),
    v8Version: "15.8",
    bundledCheckerVersion: "6.0.3",
    declarationsDigest: sha("1"),
    effectiveConfigDigest: sha("2"),
    capabilityPolicyDigest: sha("3"),
    envPolicyDigest: sha("4"),
    assetsDigest: sha("5"),
    profileApproved: true,
  };

  it.each(["G2-test", "G2-typecheck", "G2-coverage"] as const)(
    "forces uncached full checks when safety ledger quarantines %s",
    async (qGate) => {
      const dir = makeTempDir("superman-stage-qgate-");
      const qCtx = await prepareStageGateCache(
        makeParams(dir, {
          stage: "pre-pr",
          safetyLedger: healthyLedger({ cacheQuarantines: [qGate] }),
          gateCache: { localCacheDir: dir, runtimeIdentity: completeRuntimeOverride },
        }),
      );
      expect(qCtx.active).toBe(true);
      if (qCtx.active) {
        expect(qCtx.stageUncachedFullRequired).toBe(true);
        expect(qCtx.stageUncachedFullReason).toContain(qGate);
      }
    },
  );

  it("forces uncached full checks when G2-coverage or G2-test has an active stale-pass lockout", async () => {
    const covLockDir = makeTempDir("superman-stage-covlock-");
    recordConfirmedStalePass(join(covLockDir, "lockouts.json"), {
      gate: "G2-coverage",
      inputModelHash: sha("1"),
      key: sha("2"),
      detectedAt: "2026-12-08T00:00:00.000Z",
      reason: "stale coverage pass",
    });
    const covLockCtx = await prepareStageGateCache(
      makeParams(covLockDir, {
        stage: "pre-pr",
        safetyLedger: healthyLedger(),
        gateCache: { localCacheDir: covLockDir, runtimeIdentity: completeRuntimeOverride },
      }),
    );
    expect(covLockCtx.active).toBe(true);
    if (covLockCtx.active) {
      expect(covLockCtx.stageUncachedFullRequired).toBe(true);
      expect(covLockCtx.stageUncachedFullReason).toContain("stale coverage pass");
    }

    const testLockDir = makeTempDir("superman-stage-testlock-");
    recordConfirmedStalePass(join(testLockDir, "lockouts.json"), {
      gate: "G2-test",
      inputModelHash: sha("1"),
      key: sha("2"),
      detectedAt: "2026-12-08T00:00:00.000Z",
      reason: "stale test pass",
    });
    const testLockCtx = await prepareStageGateCache(
      makeParams(testLockDir, {
        stage: "pre-pr",
        config: { ...affectedTestConfig(), affected: undefined },
        safetyLedger: healthyLedger(),
        gateCache: { localCacheDir: testLockDir, runtimeIdentity: completeRuntimeOverride },
      }),
    );
    expect(testLockCtx.active).toBe(true);
    if (testLockCtx.active) {
      expect(testLockCtx.stageUncachedFullRequired).toBe(true);
      expect(testLockCtx.stageUncachedFullReason).toContain("stale test pass");
    }
  });

  it("forces uncached full checks when safety ledger quarantines configured or model-discovered providers", async () => {
    const provDir = makeTempDir("superman-stage-prov-q-");
    const provCfg = affectedTestConfig({ providers: ["ts"] });
    writeFixtureFile(
      provDir,
      ".superman-ci/safety-ledger.json",
      JSON.stringify({
        version: 1,
        repo: provCfg.forge.repo,
        state: "on",
        updatedAt: "2026-12-08T00:00:00.000Z",
        selectionMissRate: 0,
        cacheQuarantines: [],
        providerQuarantines: ["ts"],
        policyHash: computeAffectedPolicyHash(provCfg.affected),
        missResetAt: null,
        cacheResetAt: null,
      }),
    );
    const provFromConfig = await prepareStageGateCache(
      makeParams(provDir, {
        stage: "pre-pr",
        config: provCfg,
        now: () => new Date("2026-12-08T12:00:00.000Z"),
        gateCache: { localCacheDir: provDir },
      }),
    );
    expect(provFromConfig.active).toBe(true);
    if (provFromConfig.active) {
      expect(provFromConfig.stageUncachedFullRequired).toBe(true);
      expect(provFromConfig.stageUncachedFullReason).toContain("quarantines active provider: ts");
    }

    const provAutoCfg = affectedTestConfig({ providers: "auto" });
    writeFixtureFile(
      provDir,
      ".superman-ci/safety-ledger.json",
      JSON.stringify({
        version: 1,
        repo: provAutoCfg.forge.repo,
        state: "on",
        updatedAt: "2026-12-08T00:00:00.000Z",
        selectionMissRate: 0,
        cacheQuarantines: [],
        providers: { ts: "quarantined" },
        policyHash: computeAffectedPolicyHash(provAutoCfg.affected),
        missResetAt: null,
        cacheResetAt: null,
      }),
    );
    const provFromModel = await prepareStageGateCache(
      makeParams(provDir, {
        stage: "pre-pr",
        config: provAutoCfg,
        affectedModel: {
          providers: [{ id: "ts", version: "1", precision: "file", confidence: "exact" }],
        } as unknown as PrepareStageCacheParams["affectedModel"],
        now: () => new Date("2026-12-08T12:00:00.000Z"),
        gateCache: { localCacheDir: provDir },
      }),
    );
    expect(provFromModel.active).toBe(true);
    if (provFromModel.active) {
      expect(provFromModel.stageUncachedFullRequired).toBe(true);
      expect(provFromModel.stageUncachedFullReason).toContain("provider ts is not active");
    }
  });
});
