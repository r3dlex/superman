import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { type RunResult, run } from "../src/cli.ts";
import { canonicalProfileHash, type ExecutionProfile } from "../src/gates/executionProfiles.ts";
import { type MutationShardPartition, partitionMutationCorpus } from "../src/gates/mutationShard.ts";
import { type NightlyMergeOutcome, runNightlyMerge } from "../src/gates/mutationShardMerge.ts";
import { responderHost } from "./support/execHost.ts";
import {
  buildShardReceipt,
  CRITICAL_CASES,
  cleanupMutationShardMergeFixtures,
  countsOf,
  DENORT_BINARY_SHA,
  executionIdentityOf,
  expectMergeRefusal,
  expectSchemaValid,
  FIXED_NOW_MS,
  type Fixture,
  gitCommitFiles,
  mergeArgs,
  mergedReceiptPath,
  type ProfileFixture,
  qualityShard,
  RUNTIME_CONFIG_SHA,
  readMergedReceipt,
  rememberingGitHost,
  runMerge,
  runtimeIdentityOf,
  type ShardCounts,
  SUPERMAN_BINARY_SHA,
  SUPERMAN_RECIPE_SHA,
  setNested,
  setupFixture,
  toolAssetsDocument,
  writeDefaultShards,
  writeFile,
  writeShardDirectory,
} from "./support/mutationShardMergeFixtures.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

afterAll(() => {
  cleanupMutationShardMergeFixtures();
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

  test("validates G11 absence-only n/a coverage and fallback audit evidence in shard receipts", async () => {
    const fixture = setupFixture({ k: 3 });
    const bootstrap = readJsonRecord(fixture, BOOTSTRAP);
    const expectShardFailure = async (
      mutate: (receipt: Record<string, unknown>) => void,
      message: string,
      options?: PolicyHostOptions,
    ): Promise<void> => {
      writeShardOneMutation(fixture, mutate);
      expectExactFailure(await runPolicy(fixture, options), message);
    };
    const trivyBootstrap = structuredClone(bootstrap);
    setNested(recordAt(trivyBootstrap, "tools"), "trivy", "0.50.0");
    const trivyOptions = { blobs: { [BOOTSTRAP]: JSON.stringify(trivyBootstrap) } };
    const denoBootstrap = structuredClone(bootstrap);
    setNested(recordAt(denoBootstrap, "tools"), "deno", "2.9.9");
    const denoOptions = { blobs: { [BOOTSTRAP]: JSON.stringify(denoBootstrap) } };
    const absenceEntry = {
      gate: "G11",
      status: "n/a",
      reason: "no dependency manifest or lock",
      toolVersion: "0.50.0",
      metrics: {
        findings: 0,
        scanners: ["secret", "misconfig"],
        vulnerableDependency: {
          status: "n/a",
          reason: "no dependency manifest or lock",
          basis: "no-dependency-manifest-or-lock",
        },
      },
    };
    await expectShardFailure(
      (receipt) => {
        (receipt.results as Array<Record<string, unknown>>).push(absenceEntry);
      },
      "G6: nightly corpus merge incomplete: shard 1 missing pinned tool trivy",
      trivyOptions,
    );

    const fallbackEntry = {
      gate: "G11",
      status: "pass",
      toolVersion: "0.76.1",
      metrics: {
        findings: 0,
        scanners: ["secret", "misconfig"],
        fallbackAudit: {
          tool: "deno",
          version: "2.9.8",
          command: ["deno", "audit", "--level=high", "--lock", "deno.lock"],
          lockfile: "deno.lock",
          auditedPackages: 1,
        },
      },
    };
    await expectShardFailure((receipt) => {
      (receipt.results as Array<Record<string, unknown>>).push({
        ...fallbackEntry,
        metrics: {
          ...fallbackEntry.metrics,
          fallbackAudit: { ...fallbackEntry.metrics.fallbackAudit, tool: "trivy" },
        },
      });
    }, "G6: nightly corpus merge incomplete: shard 1: G11 fallback audit tool trivy is not deno");
    await expectShardFailure(
      (receipt) => {
        (receipt.results as Array<Record<string, unknown>>).push(fallbackEntry);
      },
      "G6: nightly corpus merge incomplete: shard 1 G11 fallback audit deno 2.9.8 disagrees with pinned 2.9.9",
      denoOptions,
    );
    await expectShardFailure((receipt) => {
      (receipt.results as Array<Record<string, unknown>>).push(fallbackEntry);
    }, "G6: nightly corpus merge incomplete: shard 1 G11 fallback audit deno 2.9.8 disagrees with pinned 2.9.9");
    await expectShardFailure((receipt) => {
      (receipt.tools as Record<string, unknown>).deno = "2.9.8";
      (receipt.results as Array<Record<string, unknown>>).push(fallbackEntry);
    }, "G6: nightly corpus merge incomplete: shard 1 G11 fallback audit deno 2.9.8 disagrees with pinned 2.9.9");
    await expectShardFailure((receipt) => {
      (receipt.tools as Record<string, unknown>).deno = "2.9.8";
      (receipt.results as Array<Record<string, unknown>>).push({
        ...fallbackEntry,
        metrics: {
          ...fallbackEntry.metrics,
          fallbackAudit: { ...fallbackEntry.metrics.fallbackAudit, version: "2.9.9" },
        },
      });
    }, "G6: nightly corpus merge incomplete: shard 1 tools.deno 2.9.8 disagrees with pinned 2.9.9");
    await expectShardFailure(
      (receipt) => {
        (receipt.tools as Record<string, unknown>).trivy = "0.50.0";
        (receipt.results as Array<Record<string, unknown>>).push(fallbackEntry);
      },
      "G6: nightly corpus merge incomplete: shard 1 G11 toolVersion 0.76.1 disagrees with pinned trivy 0.50.0",
      trivyOptions,
    );
    await expectShardFailure(
      (receipt) => {
        (receipt.tools as Record<string, unknown>).trivy = "0.50.0";
        (receipt.results as Array<Record<string, unknown>>).push({ ...absenceEntry, toolVersion: "0.49.0" });
      },
      "G6: nightly corpus merge incomplete: shard 1 G11 toolVersion 0.49.0 disagrees with pinned trivy 0.50.0",
      trivyOptions,
    );
    writeShardOneMutation(fixture, (receipt) => {
      (receipt.tools as Record<string, unknown>).trivy = "0.50.0";
      (receipt.results as Array<Record<string, unknown>>).push({
        ...fallbackEntry,
        toolVersion: "0.50.0",
        metrics: {
          ...fallbackEntry.metrics,
          fallbackAudit: { ...fallbackEntry.metrics.fallbackAudit, version: "2.9.9" },
        },
      });
    });
    expectExactSuccess(await runPolicy(fixture, trivyOptions));

    writeShardOneMutation(fixture, (receipt) => {
      (receipt.tools as Record<string, unknown>).trivy = "0.50.0";
      (receipt.results as Array<Record<string, unknown>>).push({
        gate: "G11",
        status: "n/a",
        delegatedTo: "linux-x64",
        reason: "delegated",
        toolVersion: "0.49.0",
      });
    });
    expectExactSuccess(await runPolicy(fixture, trivyOptions));

    const toolAssetsDoc = readJsonRecord(fixture, ".superman/ci/tool-assets.json");
    const assetsWithTrivy = structuredClone(toolAssetsDoc);
    setNested(assetsWithTrivy, "trivy", { version: "0.77.0", status: "accepted", approval: "gate1#1" });
    const assetsTrivyOptions = { blobs: { ".superman/ci/tool-assets.json": JSON.stringify(assetsWithTrivy) } };
    await expectShardFailure(
      (receipt) => {
        (receipt.results as Array<Record<string, unknown>>).push(absenceEntry);
      },
      "G6: nightly corpus merge incomplete: shard 1 missing pinned tool trivy",
      assetsTrivyOptions,
    );
    await expectShardFailure(
      () => {},
      "G6: trivy pin disagrees between .superman/ci/bootstrap.json and .superman/ci/tool-assets.json",
      {
        blobs: {
          [BOOTSTRAP]: JSON.stringify(trivyBootstrap),
          ".superman/ci/tool-assets.json": JSON.stringify(assetsWithTrivy),
        },
      },
    );
    const matchingAssetsTrivy = structuredClone(toolAssetsDoc);
    setNested(matchingAssetsTrivy, "trivy", { version: "0.50.0", status: "accepted", approval: "gate1#1" });
    writeShardOneMutation(fixture, (receipt) => {
      (receipt.tools as Record<string, unknown>).trivy = "0.50.0";
      (receipt.results as Array<Record<string, unknown>>).push(absenceEntry);
    });
    expectExactSuccess(
      await runPolicy(fixture, {
        blobs: {
          [BOOTSTRAP]: JSON.stringify(trivyBootstrap),
          ".superman/ci/tool-assets.json": JSON.stringify(matchingAssetsTrivy),
        },
      }),
    );

    writeShardOneMutation(fixture, (receipt) => {
      (receipt.results as Array<Record<string, unknown>>).push({
        ...fallbackEntry,
        metrics: {
          ...fallbackEntry.metrics,
          fallbackAudit: { ...fallbackEntry.metrics.fallbackAudit, version: "2.9.9" },
        },
      });
    });
    expectExactSuccess(await runPolicy(fixture, denoOptions));

    writeShardOneMutation(fixture, (receipt) => {
      (receipt.results as Array<Record<string, unknown>>).push({
        ...fallbackEntry,
        metrics: {
          ...fallbackEntry.metrics,
          fallbackAudit: { ...fallbackEntry.metrics.fallbackAudit, version: "2.9.9" },
        },
      });
    });
    expectExactSuccess(await runPolicy(fixture));
    writeShardOneMutation(fixture, (receipt) => {
      (receipt.results as Array<Record<string, unknown>>).push(absenceEntry);
    });
    expectExactSuccess(await runPolicy(fixture));
    writeShardOneMutation(fixture, (receipt) => {
      (receipt.results as Array<Record<string, unknown>>).push({ gate: "G11", status: "pass" });
    });
    expectExactSuccess(await runPolicy(fixture));
    writeShardOneMutation(fixture, (receipt) => {
      (receipt.results as Array<Record<string, unknown>>).push({
        gate: "G7",
        status: "pass",
        toolVersion: "0.76.1",
        metrics: { scanners: ["secret", "misconfig"] },
      });
    });
    expectExactSuccess(await runPolicy(fixture));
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
      host: rememberingGitHost(),
      env: { ...fixture.targetEnv, SUPERMAN_LEG: envLeg },
    });
    expect(result.code, result.stderr).toBe(0);
    expect(executionIdentityOf(readMergedReceipt(fixture)).leg).toBe(envLeg);
  });
});
