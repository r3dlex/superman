import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { createRemoteCacheReader } from "../src/cache/remoteTransport.ts";
import { type PublishRemoteCacheParams, publishRemoteCacheEntry } from "../src/cache/remoteWriter.ts";
import { buildDefaultExecutionIdentity } from "../src/cache/stageInputs.ts";
import type { GateCacheEntry } from "../src/cache/types.ts";
import { applyProfileIdentity, loadExecutionProfiles } from "../src/gates/executionProfiles.ts";
import { buildExecutionIdentity } from "../src/gates/stageQuality.ts";
import { createReceipt } from "../src/receipt.ts";
import { cleanAffectedEnv } from "./support/affectedEnv.ts";
import { nodeHost } from "./support/execHost.ts";
import { healthyLedger, makeEd25519Keys, sha } from "./support/gateCacheFixtures.ts";

function makeMainEntry(overrides: Partial<GateCacheEntry> = {}): GateCacheEntry {
  return {
    schema: "superman.gate-cache-entry/1",
    key: sha("1"),
    innerKeyDigest: sha("1"),
    gate: "G3",
    target: "repo:knip",
    tier: "remote",
    namespace: "main",
    producerRefKind: "main",
    producerBranch: "main",
    producerSha: "a".repeat(40),
    producerRunId: "run-900",
    producerAttempt: 1,
    corpusScope: "full-corpus",
    repo: "r3dlex/superman",
    recordedAt: "2026-12-16T12:00:00.000Z",
    result: { status: "pass", toolVersion: "6.43.0" },
    ...overrides,
  };
}

function makeValidPublishParams(
  keys: { publicKeyPem: string; privateKeyPem: string },
  overrides: Partial<PublishRemoteCacheParams> = {},
): PublishRemoteCacheParams {
  const artifactDigest = `sha256-${createHash("sha256").update('{"ok":true}').digest("hex")}`;
  return {
    config: {
      url: "https://cache.example.test/bucket",
      bucketPrefix: "superman",
      publicKey: keys.publicKeyPem,
    },
    writerContext: {
      role: "cache-writer",
      executionClass: "data-only-writer",
      environmentName: "superman-cache-write",
      eventName: "push",
      projectHooksDisabled: true,
      sourceExecutionDisabled: true,
    },
    env: {
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      SUPERMAN_JOB_ROLE: "cache-writer",
      SUPERMAN_REMOTE_CACHE_WRITE_ACCESS_KEY_ID: "AKIAWRITEEXAMPLE",
      SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: "secret-write-example",
      SUPERMAN_REMOTE_CACHE_SIGNING_KEY: keys.privateKeyPem,
    },
    entry: makeMainEntry(),
    safetyLedger: healthyLedger(),
    expectedRun: {
      repo: "r3dlex/superman",
      baseBranch: "main",
      runId: "run-900",
      attempt: 1,
      commitSha: "a".repeat(40),
      ref: "refs/heads/main",
      eventName: "push",
      artifactDigest,
    },
    actualArtifactDigest: artifactDigest,
    producerReceipt: {
      schema: "superman.receipt/1",
      kind: "gate.ci",
      repo: "r3dlex/superman",
      branch: "main",
      headSha: "a".repeat(40),
      testedMergeSha: "a".repeat(40),
      evaluatedSha: "a".repeat(40),
      verdict: "pass",
      inputIntegrity: { status: "pass", scope: "whole-tree" },
      executionIdentity: {
        runId: "run-900",
        attempt: 1,
        ref: "refs/heads/main",
        eventName: "push",
        repository: "r3dlex/superman",
        platform: "linux-x64",
        profileId: "linux-x64-ci",
        profileHash: sha("b"),
        environmentKind: "existing-native",
      },
      runtimeIdentity: {
        host: "deno",
        version: "2.9.8",
        channel: "stable",
        form: "source",
        executableSha256: "d".repeat(64),
        nodeHost: { version: "v26.15.0", nodeDenoGlobal: "undefined" },
      },
      results: [{ gate: "G3", target: "repo:knip", status: "pass" }],
    },
    producerExecutionIdentity: {
      os: "linux",
      arch: "x64",
      platform: "linux-x64",
      provider: "self-hosted",
      profilePolicyHash: sha("b"),
      runnerSoftware: "actions-runner-2.338.2",
      hostCharacteristics: { kernel: "6.8.0", libc: "glibc-2.39", cpu: "x86_64", virtualization: "none" },
    },
    producerRuntimeIdentity: {
      engine: "deno",
      version: "2.9.8",
      channel: "stable",
      launchForm: "source",
      hostExecutableDigest: sha("d"),
      nodeToolHostVersion: "v26.15.0",
      nodeToolHostDigest: sha("c"),
      realNodeHostVerified: true,
      v8Version: "14.2.231.9",
      bundledCheckerVersion: "5.9.2",
      declarationsDigest: sha("2"),
      effectiveConfigDigest: sha("3"),
      capabilityPolicyDigest: sha("4"),
      envPolicyDigest: sha("5"),
      assetsDigest: sha("6"),
      profileApproved: true,
    },
    approvedProfiles: [
      {
        profileId: "linux-x64-ci",
        profilePolicyHash: sha("b"),
        platform: "linux-x64",
        environmentKind: "existing-native",
      },
    ],
    approvedRuntimes: [
      {
        engine: "deno",
        version: "2.9.8",
        channel: "stable",
        launchForm: "source",
        hostExecutableDigest: sha("d"),
      },
    ],
    operatorSeparation: {
      credentialSeparationVerified: true,
      protectedWriterStorageVerified: true,
      persistentHostLimitsRecorded: true,
    },
    fetchFn: async () => ({ status: 200, headers: new Headers(), text: async () => "" }),
    now: () => new Date("2026-12-16T12:01:00.000Z"),
    ...overrides,
  };
}

describe("Remote gate cache writer privilege boundary", () => {
  test("blocks a main build job carrying planted write and signing credentials from entering the writer or issuing PUT", async () => {
    const keys = makeEd25519Keys();
    const requests: { method: string; url: string }[] = [];
    const base = makeValidPublishParams(keys);
    const outcome = await publishRemoteCacheEntry({
      ...base,
      writerContext: {
        role: "build",
        executionClass: "project-execution",
        environmentName: "main-build",
        eventName: "push",
        projectHooksDisabled: false,
        sourceExecutionDisabled: false,
      },
      env: {
        ...base.env,
        SUPERMAN_JOB_ROLE: "build",
        SUPERMAN_SOURCE_EXECUTION: "1",
      },
      fetchFn: async (
        url: string,
        init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
      ) => {
        requests.push({ method: init.method, url });
        return { status: 200, headers: new Headers(), text: async () => "" };
      },
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.kind).toBe("role-refused");
      expect(outcome.reason).toContain("non-writer role");
    }
    expect(requests).toEqual([]);
  });

  test.each([
    {
      label: "non-writer role with valid writer env",
      patch: (base: PublishRemoteCacheParams) => ({
        writerContext: { ...base.writerContext, role: "build" },
      }),
      substr: "non-writer role",
    },
    {
      label: "non-data-only executionClass",
      patch: (base: PublishRemoteCacheParams) => ({
        writerContext: { ...base.writerContext, executionClass: "project-test" },
      }),
      substr: "data-only-writer",
    },
    {
      label: "project hooks enabled",
      patch: (base: PublishRemoteCacheParams) => ({
        writerContext: { ...base.writerContext, projectHooksDisabled: false },
      }),
      substr: "project hooks",
    },
    {
      label: "source execution enabled in context",
      patch: (base: PublishRemoteCacheParams) => ({
        writerContext: { ...base.writerContext, sourceExecutionDisabled: false },
      }),
      substr: "source execution",
    },
    {
      label: "wrong protected environment name",
      patch: (base: PublishRemoteCacheParams) => ({
        writerContext: { ...base.writerContext, environmentName: "production" },
      }),
      substr: "superman-cache-write",
    },
    {
      label: "pull_request writerContext event",
      patch: (base: PublishRemoteCacheParams) => ({
        writerContext: { ...base.writerContext, eventName: "pull_request" },
      }),
      substr: "refuses event",
    },
    {
      label: "non-writer SUPERMAN_JOB_ROLE in env",
      patch: (base: PublishRemoteCacheParams) => ({
        env: { ...base.env, SUPERMAN_JOB_ROLE: "gates" },
      }),
      substr: "SUPERMAN_JOB_ROLE",
    },
    {
      label: "SUPERMAN_SOURCE_EXECUTION=1 in env",
      patch: (base: PublishRemoteCacheParams) => ({
        env: { ...base.env, SUPERMAN_SOURCE_EXECUTION: "1" },
      }),
      substr: "source-execution",
    },
    {
      label: "SUPERMAN_SOURCE_EXECUTION=true in env",
      patch: (base: PublishRemoteCacheParams) => ({
        env: { ...base.env, SUPERMAN_SOURCE_EXECUTION: "true" },
      }),
      substr: "source-execution",
    },
    {
      label: "pull_request GITHUB_EVENT_NAME in env",
      patch: (base: PublishRemoteCacheParams) => ({
        env: { ...base.env, GITHUB_EVENT_NAME: "pull_request" },
      }),
      substr: "not authorized",
    },
    {
      label: "mismatched GITHUB_EVENT_NAME vs writerContext",
      patch: (base: PublishRemoteCacheParams) => ({
        env: { ...base.env, GITHUB_EVENT_NAME: "schedule" },
      }),
      substr: "mismatches",
    },
    {
      label: "non-base branch GITHUB_REF",
      patch: (base: PublishRemoteCacheParams) => ({
        env: { ...base.env, GITHUB_REF: "refs/heads/ticket/demo-01" },
      }),
      substr: "GITHUB_REF must be refs/heads/main",
    },
  ])("refuses writer entry on $label with zero HTTP calls", async ({ patch, substr }) => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const calls: string[] = [];
    const outcome = await publishRemoteCacheEntry({
      ...base,
      ...patch(base),
      fetchFn: async (url: string) => {
        calls.push(url);
        return { status: 200, headers: new Headers(), text: async () => "" };
      },
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.kind).toBe("role-refused");
      expect(outcome.reason).toContain(substr);
    }
    expect(calls).toEqual([]);
  });
});

describe("Dedicated verified main and nightly remote cache writer", () => {
  test("publishes a SigV4-signed Ed25519 envelope on main push and round-trips cleanly through the remote reader", async () => {
    const keys = makeEd25519Keys();
    const stored = new Map<string, string>();
    const putHeaders: Record<string, string>[] = [];
    const base = makeValidPublishParams(keys, {
      fetchFn: async (
        url: string,
        init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
      ) => {
        expect(init.method).toBe("PUT");
        putHeaders.push(init.headers);
        stored.set(url, init.body ?? "");
        return { status: 299, headers: new Headers(), text: async () => "" };
      },
    });

    const published = await publishRemoteCacheEntry(base);
    expect(published.ok).toBe(true);
    if (!published.ok) return;
    expect(published.objectKey).toBe(`superman/v1/r3dlex/superman/ac/${sha("1")}.json`);
    expect(putHeaders[0]?.authorization).toContain(
      "AWS4-HMAC-SHA256 Credential=AKIAWRITEEXAMPLE/20261216/auto/s3/aws4_request",
    );
    expect(putHeaders[0]?.["x-amz-content-sha256"]).toMatch(/^[0-9a-f]{64}$/u);

    const reader = createRemoteCacheReader({
      config: base.config,
      publicRead: true,
      fetchFn: async (url: string) => {
        const body = stored.get(url);
        if (!body) return { status: 404, headers: new Headers(), text: async () => "" };
        return { status: 200, headers: new Headers(), text: async () => body };
      },
    });
    const readBack = await reader({
      key: sha("1"),
      gate: "G3",
      target: "repo:knip",
      repo: "r3dlex/superman",
      consumerRefKind: "pr",
      corpusScope: "full-corpus",
    });
    expect(readBack.hit).toBe(true);
    if (readBack.hit) expect(readBack.entry).toEqual(base.entry);
  });

  test("publishes using default clock and default timeout when optional timing fields are omitted", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const outcome = await publishRemoteCacheEntry({
      ...base,
      now: undefined,
      timeoutMs: undefined,
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishes a genuine createReceipt gate.ci receipt produced on main push", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const receipt = createReceipt({
      kind: "gate.ci",
      stage: "ci",
      repo: "r3dlex/superman",
      branch: "main",
      baseSha: "9".repeat(40),
      headSha: "a".repeat(40),
      testedMergeSha: "a".repeat(40),
      evaluatedSha: "a".repeat(40),
      verdict: "pass",
      inputIntegrity: { status: "pass", scope: "whole-tree" },
      executionIdentity: base.producerReceipt.executionIdentity as Record<string, unknown>,
      runtimeIdentity: base.producerReceipt.runtimeIdentity as Record<string, unknown>,
      results: [{ gate: "G3", target: "repo:knip", status: "pass" }],
      startedAt: "2026-12-16T12:00:00.000Z",
      durationMs: 120,
    });
    const outcome = await publishRemoteCacheEntry({
      ...base,
      producerReceipt: receipt as unknown as Record<string, unknown>,
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishes a genuine createReceipt gate.nightly receipt produced on schedule", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const receipt = createReceipt({
      kind: "gate.nightly",
      stage: "nightly",
      repo: "r3dlex/superman",
      branch: "main",
      baseSha: "9".repeat(40),
      headSha: "a".repeat(40),
      testedMergeSha: "a".repeat(40),
      evaluatedSha: "a".repeat(40),
      verdict: "pass",
      inputIntegrity: { status: "pass", scope: "whole-tree" },
      executionIdentity: {
        ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
        eventName: "schedule",
      },
      runtimeIdentity: base.producerReceipt.runtimeIdentity as Record<string, unknown>,
      results: [{ gate: "G3", target: "repo:knip", status: "pass" }],
      startedAt: "2026-12-16T12:00:00.000Z",
      durationMs: 120,
    });
    const outcome = await publishRemoteCacheEntry({
      ...base,
      writerContext: { ...base.writerContext, eventName: "schedule" },
      env: { ...base.env, GITHUB_EVENT_NAME: "schedule" },
      expectedRun: { ...base.expectedRun, eventName: "schedule" },
      producerReceipt: receipt as unknown as Record<string, unknown>,
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishes verified nightly schedule G2-test entry under an existing-image profile with sha256: image digest", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const colonImageDigest = `sha256:${"7".repeat(64)}`;
    const outcome = await publishRemoteCacheEntry({
      ...base,
      writerContext: { ...base.writerContext, eventName: "schedule" },
      env: { ...base.env, GITHUB_EVENT_NAME: "schedule" },
      entry: makeMainEntry({ gate: "G2-test", target: "projects:app", corpusScope: "target-scope" }),
      expectedRun: { ...base.expectedRun, eventName: "schedule" },
      producerReceipt: {
        ...base.producerReceipt,
        kind: "gate.nightly",
        executionIdentity: {
          ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
          eventName: "schedule",
          profileId: "linux-x64-img",
          environmentKind: "existing-image",
          imageDigest: colonImageDigest,
        },
        results: [
          { gate: "G2", status: "pass" },
          { gate: "G2-test", target: "projects:app", status: "pass" },
        ],
      },
      producerExecutionIdentity: {
        ...base.producerExecutionIdentity,
        imageIdentity: { digest: sha("7") },
      },
      approvedProfiles: [
        {
          profileId: "linux-x64-img",
          profilePolicyHash: sha("b"),
          platform: "linux-x64",
          environmentKind: "existing-image",
          imageDigest: colonImageDigest,
        },
      ],
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishes when optional consumer runtime and execution identities match producer identities", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const outcome = await publishRemoteCacheEntry({
      ...base,
      consumerExecutionIdentity: { ...base.producerExecutionIdentity },
      consumerRuntimeIdentity: { ...base.producerRuntimeIdentity },
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishes G2-test entry when receipt reports fresh aggregate G2 pass alongside non-G2-prefixed gates and non-string gate values", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const outcome = await publishRemoteCacheEntry({
      ...base,
      entry: makeMainEntry({ gate: "G2-test", target: "repo:test", corpusScope: "full-corpus" }),
      producerReceipt: {
        ...base.producerReceipt,
        results: [
          { gate: 123, status: "pass" },
          { gate: "xG2-", status: "pass" },
          { gate: "G2", status: "pass" },
        ],
      },
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishes G2-typecheck entry when receipt reports fresh aggregate G2 pass without per-target sub-results", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const outcome = await publishRemoteCacheEntry({
      ...base,
      entry: makeMainEntry({ gate: "G2-typecheck", target: "repo:typecheck", corpusScope: "full-corpus" }),
      producerReceipt: {
        ...base.producerReceipt,
        results: [{ gate: "G2", status: "pass" }],
      },
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishes when producer receipt records numeric executionIdentity runId", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const outcome = await publishRemoteCacheEntry({
      ...base,
      entry: makeMainEntry({ producerRunId: "900" }),
      expectedRun: { ...base.expectedRun, runId: "900" },
      producerReceipt: {
        ...base.producerReceipt,
        executionIdentity: {
          ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
          runId: 900,
        },
      },
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishes when approved profile declares explicit raw 64-hex profileHash matching receipt executionIdentity", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const outcome = await publishRemoteCacheEntry({
      ...base,
      approvedProfiles: base.approvedProfiles.map((profile: PublishRemoteCacheParams["approvedProfiles"][number]) => ({
        ...profile,
        profileHash: "c".repeat(64),
      })),
      producerReceipt: {
        ...base.producerReceipt,
        executionIdentity: {
          ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
          profileHash: "c".repeat(64),
        },
      },
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishes when producer receipt uses cache-schema runtimeIdentity field aliases", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const outcome = await publishRemoteCacheEntry({
      ...base,
      producerReceipt: {
        ...base.producerReceipt,
        runtimeIdentity: {
          engine: "deno",
          version: "2.9.8",
          launchForm: "source",
          hostExecutableDigest: sha("d"),
        },
      },
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishes when fresh passing result records matching evidence.cacheAttempt key", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const outcome = await publishRemoteCacheEntry({
      ...base,
      producerReceipt: {
        ...base.producerReceipt,
        results: [
          {
            gate: "G3",
            target: "repo:knip",
            status: "pass",
            evidence: { cacheAttempt: { hit: false, key: sha("1") } },
          },
        ],
      },
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishes when fresh passing result omits evidence.cacheAttempt key", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const outcome = await publishRemoteCacheEntry({
      ...base,
      producerReceipt: {
        ...base.producerReceipt,
        results: [{ gate: "G3", target: "repo:knip", status: "pass", evidence: { cacheAttempt: { hit: false } } }],
      },
    });
    expect(outcome.ok).toBe(true);
  });

  test("cancels PUT response body stream after successful publish", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    let cancelled = false;
    const responseStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const outcome = await publishRemoteCacheEntry({
      ...base,
      fetchFn: async () => ({
        status: 200,
        headers: new Headers(),
        body: responseStream,
        text: async () => "{}",
      }),
    });
    expect(outcome.ok).toBe(true);
    expect(cancelled).toBe(true);
  });

  test("does not throw unhandled when PUT response body.cancel rejects", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const responseStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
        controller.close();
      },
      cancel() {
        return Promise.reject(new Error("cancel rejected"));
      },
    });
    const outcome = await publishRemoteCacheEntry({
      ...base,
      fetchFn: async () => ({
        status: 200,
        headers: new Headers(),
        body: responseStream,
        text: async () => "{}",
      }),
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishes targeted G3 pass when another G3 target in the receipt is n/a", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const outcome = await publishRemoteCacheEntry({
      ...base,
      producerReceipt: {
        ...base.producerReceipt,
        results: [
          { gate: "G3", target: "other:target", status: "n/a", reason: "not applicable" },
          { gate: "G3", target: "repo:knip", status: "pass" },
        ],
      },
    });
    expect(outcome.ok).toBe(true);
  });

  test("publishes macOS arm64 receipt using buildExecutionIdentity, applyProfileIdentity, and darwin-arm64 buildDefaultExecutionIdentity", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const profiles = loadExecutionProfiles(process.cwd());
    const macEnv = {
      GITHUB_ACTIONS: "true",
      GITHUB_RUN_ID: "900",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_REPOSITORY: "r3dlex/superman",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      SUPERMAN_JOB: "bootstrap (macos-15)",
      RUNNER_NAME: "r3dlex-mbp-arm64-1",
    };
    const receiptExec = buildExecutionIdentity("ci", "a".repeat(40), "macos-arm64", macEnv);
    applyProfileIdentity(receiptExec, profiles, macEnv);
    receiptExec.platform = "macos-arm64";
    receiptExec.os = "macos";
    receiptExec.arch = "arm64";

    const producerExec = buildDefaultExecutionIdentity({
      root: process.cwd(),
      scanRoot: process.cwd(),
      stage: "ci",
      baseSha: "9".repeat(40),
      evaluatedSha: "a".repeat(40),
      branch: "main",
      baseBranch: "main",
      safetyLedger: healthyLedger(),
      policyTools: {},
      policyInputs: [],
      candidateFiles: [],
      env: macEnv,
      now: () => new Date("2026-12-16T12:00:00.000Z"),
      gitTarget: { host: nodeHost(), env: cleanAffectedEnv() },
      gateCache: {
        executionIdentity: {
          os: "darwin",
          arch: "arm64",
          provider: "self-hosted",
          runnerSoftware: "actions-runner-2.334.0",
          hostCharacteristics: { kernel: "24.3.0", cpu: "Apple M3", virtualization: "none" },
        },
      },
    });
    expect(producerExec.platform).toBe("darwin-arm64");
    expect(receiptExec.platform).toBe("macos-arm64");

    const mbpProfile = profiles.find((profile) => profile.id === "darwin-arm64-mbp");
    expect(mbpProfile).toBeDefined();
    if (!mbpProfile) return;

    const outcome = await publishRemoteCacheEntry({
      ...base,
      entry: makeMainEntry({ producerRunId: "900" }),
      expectedRun: { ...base.expectedRun, runId: "900" },
      producerExecutionIdentity: producerExec,
      producerReceipt: {
        ...base.producerReceipt,
        executionIdentity: receiptExec,
      },
      approvedProfiles: [
        {
          profileId: mbpProfile.id,
          profilePolicyHash: producerExec.profilePolicyHash,
          profileHash: mbpProfile.profileHash,
          platform: mbpProfile.platform,
          environmentKind: mbpProfile.environmentKind,
        },
      ],
    });
    expect(outcome.ok).toBe(true);
  });

  test("selects the matching approved profile by profileId when multiple profiles share the same platform", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const outcome = await publishRemoteCacheEntry({
      ...base,
      producerExecutionIdentity: {
        ...base.producerExecutionIdentity,
        os: "darwin",
        arch: "arm64",
        platform: "darwin-arm64",
        hostCharacteristics: { kernel: "24.3.0", cpu: "Apple M2", virtualization: "none" },
      },
      producerReceipt: {
        ...base.producerReceipt,
        executionIdentity: {
          ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
          platform: "macos-arm64",
          profileId: "darwin-arm64-mini",
          profileHash: "2".repeat(64),
        },
      },
      approvedProfiles: [
        {
          profileId: "darwin-arm64-mbp",
          profilePolicyHash: sha("b"),
          profileHash: "1".repeat(64),
          platform: "macos-arm64",
          environmentKind: "existing-native",
        },
        {
          profileId: "darwin-arm64-mini",
          profilePolicyHash: sha("b"),
          profileHash: "2".repeat(64),
          platform: "macos-arm64",
          environmentKind: "existing-native",
        },
      ],
    });
    expect(outcome.ok).toBe(true);
  });

  test.each([
    { gate: "G3" as const, target: "repo:knip" },
    { gate: "G5" as const, target: "repo:jscpd" },
    { gate: "G10" as const, target: "repo:biome" },
  ])(
    "publishes canonical $gate target $target when receipt reports fresh untargeted $gate pass without targeted sub-results",
    async ({ gate, target }) => {
      const keys = makeEd25519Keys();
      const base = makeValidPublishParams(keys);
      const outcome = await publishRemoteCacheEntry({
        ...base,
        entry: makeMainEntry({ gate, target, corpusScope: "full-corpus" }),
        producerReceipt: {
          ...base.producerReceipt,
          results: ["ignored-non-object", { gate: "G1", target: "repo:g1", status: "pass" }, { gate, status: "pass" }],
        },
      });
      expect(outcome.ok).toBe(true);
    },
  );

  test("refuses to publish G6 pass entries even with valid provenance and signing credentials", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const out = await publishRemoteCacheEntry({
      ...base,
      entry: makeMainEntry({ gate: "G6" as unknown as "G3", target: "repo:mutation" }),
      producerReceipt: { ...base.producerReceipt, results: [{ gate: "G6", status: "pass" }] },
    });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.kind).toBe("eligibility-refused");
      expect(out.reason).toContain("G6 mutation never");
    }
  });

  test("refuses to publish entries for gates quarantined in the safety ledger", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const out = await publishRemoteCacheEntry({
      ...base,
      safetyLedger: healthyLedger({ cacheQuarantines: ["G3"] }),
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.kind).toBe("eligibility-refused");
  });

  test("refuses to publish entries when safety ledger state is untrustworthy", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const out = await publishRemoteCacheEntry({
      ...base,
      safetyLedger: healthyLedger({ state: "untrustworthy", reason: "ledger stale" }),
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.kind).toBe("eligibility-refused");
  });

  test.each<{
    label: string;
    patch: (base: PublishRemoteCacheParams) => Partial<PublishRemoteCacheParams>;
    substr: string;
  }>([
    {
      label: "missing operator credential separation evidence",
      patch: (base) => ({
        operatorSeparation: { ...base.operatorSeparation, credentialSeparationVerified: false },
      }),
      substr: "operator credential-separation",
    },
    {
      label: "missing protected writer storage evidence",
      patch: (base) => ({
        operatorSeparation: { ...base.operatorSeparation, protectedWriterStorageVerified: false },
      }),
      substr: "protected storage",
    },
    {
      label: "missing persistent-host limits record",
      patch: (base) => ({
        operatorSeparation: { ...base.operatorSeparation, persistentHostLimitsRecorded: false },
      }),
      substr: "persistent-host",
    },
    {
      label: "blank expectedRun repo",
      patch: (base) => ({
        entry: { ...base.entry, repo: "" },
        expectedRun: { ...base.expectedRun, repo: "" },
      }),
      substr: "incomplete",
    },
    {
      label: "blank expectedRun baseBranch",
      patch: (base) => ({
        env: { ...base.env, GITHUB_REF: "refs/heads/" },
        expectedRun: { ...base.expectedRun, baseBranch: "" },
      }),
      substr: "incomplete",
    },
    {
      label: "blank expectedRun runId",
      patch: (base) => ({
        expectedRun: { ...base.expectedRun, runId: "" },
      }),
      substr: "incomplete",
    },
    {
      label: "invalid expectedRun attempt",
      patch: (base) => ({
        expectedRun: { ...base.expectedRun, attempt: 0 },
      }),
      substr: "positive integer",
    },
    {
      label: "invalid expectedRun commitSha",
      patch: (base) => ({
        expectedRun: { ...base.expectedRun, commitSha: "bad" },
      }),
      substr: "commitSha is invalid",
    },
    {
      label: "mismatched expectedRun eventName vs writerContext even when write credentials are absent",
      patch: (base) => ({
        expectedRun: { ...base.expectedRun, eventName: "schedule" as const },
        env: { ...base.env, SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: undefined },
      }),
      substr: "eventName mismatches writerContext.eventName",
    },
    {
      label: "invalid expectedRun eventName pull_request even when write credentials are absent",
      patch: (base) => ({
        expectedRun: { ...base.expectedRun, eventName: "pull_request" as unknown as "push" },
        env: { ...base.env, SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: undefined },
      }),
      substr: "eventName mismatches writerContext.eventName",
    },
    {
      label: "wrong producer ref",
      patch: (base) => ({
        expectedRun: { ...base.expectedRun, ref: "refs/heads/feature" },
      }),
      substr: "does not match refs/heads/main",
    },
    {
      label: "invalid actualArtifactDigest format",
      patch: () => ({ actualArtifactDigest: "not-a-digest" }),
      substr: "valid sha256 digest",
    },
    {
      label: "mismatched artifactDigest",
      patch: () => ({ actualArtifactDigest: sha("e") }),
      substr: "artifact digest mismatch",
    },
    {
      label: "wrong entry tier",
      patch: (base) => ({ entry: { ...base.entry, tier: "actions" as const } }),
      substr: "expected remote",
    },
    {
      label: "wrong entry producerBranch",
      patch: (base) => ({ entry: { ...base.entry, producerBranch: "release" } }),
      substr: "producerBranch",
    },
    {
      label: "wrong entry producerSha",
      patch: (base) => ({ entry: { ...base.entry, producerSha: "f".repeat(40) } }),
      substr: "expected producing run",
    },
    {
      label: "wrong entry producerRunId",
      patch: (base) => ({ entry: { ...base.entry, producerRunId: "other-run" } }),
      substr: "expected producing run",
    },
    {
      label: "wrong entry producerAttempt",
      patch: (base) => ({ entry: { ...base.entry, producerAttempt: 2 } }),
      substr: "expected producing run",
    },
    {
      label: "invalid producer receipt schema",
      patch: (base) => ({ producerReceipt: { ...base.producerReceipt, schema: "other/1" } }),
      substr: "passing-verdict",
    },
    {
      label: "invalid producer receipt kind gate.pre-pr",
      patch: (base) => ({ producerReceipt: { ...base.producerReceipt, kind: "gate.pre-pr" } }),
      substr: "passing-verdict",
    },
    {
      label: "gate.nightly receipt kind on push event",
      patch: (base) => ({ producerReceipt: { ...base.producerReceipt, kind: "gate.nightly" } }),
      substr: "passing-verdict",
    },
    {
      label: "gate.ci receipt kind on schedule event",
      patch: (base) => ({
        writerContext: { ...base.writerContext, eventName: "schedule" },
        env: { ...base.env, GITHUB_EVENT_NAME: "schedule" },
        expectedRun: { ...base.expectedRun, eventName: "schedule" as const },
        producerReceipt: {
          ...base.producerReceipt,
          kind: "gate.ci",
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            eventName: "schedule",
          },
        },
      }),
      substr: "passing-verdict",
    },
    {
      label: "mismatched producer receipt branch",
      patch: (base) => ({ producerReceipt: { ...base.producerReceipt, branch: "feature" } }),
      substr: "passing-verdict",
    },
    {
      label: "pull_request prKind on producer receipt",
      patch: (base) => ({ producerReceipt: { ...base.producerReceipt, prKind: "ticket" } }),
      substr: "passing-verdict",
    },
    {
      label: "missing testedMergeSha on receipt",
      patch: (base) => ({ producerReceipt: { ...base.producerReceipt, testedMergeSha: undefined } }),
      substr: "passing-verdict",
    },
    {
      label: "synthetic merge testedMergeSha",
      patch: (base) => ({ producerReceipt: { ...base.producerReceipt, testedMergeSha: "c".repeat(40) } }),
      substr: "passing-verdict",
    },
    {
      label: "missing producer receipt executionIdentity",
      patch: (base) => ({ producerReceipt: { ...base.producerReceipt, executionIdentity: undefined } }),
      substr: "missing executionIdentity",
    },
    {
      label: "receipt exec runId mismatch",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            runId: "other-run",
          },
        },
      }),
      substr: "executionIdentity mismatches",
    },
    {
      label: "receipt exec non-scalar runId",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            runId: { toString: () => "run-900" },
          },
        },
      }),
      substr: "executionIdentity mismatches",
    },
    {
      label: "receipt exec attempt mismatch",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            attempt: 2,
          },
        },
      }),
      substr: "executionIdentity mismatches",
    },
    {
      label: "receipt exec ref mismatch",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            ref: "refs/heads/other",
          },
        },
      }),
      substr: "executionIdentity mismatches",
    },
    {
      label: "receipt exec eventName mismatch",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            eventName: "schedule",
          },
        },
      }),
      substr: "executionIdentity mismatches",
    },
    {
      label: "receipt exec platform mismatch",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            platform: "darwin-arm64",
          },
        },
      }),
      substr: "executionIdentity mismatches",
    },
    {
      label: "missing receipt exec platform",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            platform: undefined,
          },
        },
      }),
      substr: "executionIdentity mismatches",
    },
    {
      label: "missing receipt exec repository",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            repository: undefined,
          },
        },
      }),
      substr: "repository mismatches",
    },
    {
      label: "receipt exec repository mismatch",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            repository: "other/repo",
          },
        },
      }),
      substr: "repository mismatches",
    },
    {
      label: "missing receipt exec profileId",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            profileId: undefined,
          },
        },
      }),
      substr: "profileId mismatches",
    },
    {
      label: "receipt exec profileId mismatch",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            profileId: "other-profile",
          },
        },
      }),
      substr: "approved profile set",
    },
    {
      label: "absent policy receipt profileHash",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            profileHash: undefined,
          },
        },
      }),
      substr: "profileHash mismatches",
    },
    {
      label: "missing receipt environmentKind",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            environmentKind: undefined,
          },
        },
      }),
      substr: "environmentKind mismatches",
    },
    {
      label: "receipt environmentKind mismatch",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            environmentKind: "existing-image",
          },
        },
      }),
      substr: "environmentKind mismatches",
    },
    {
      label: "unexpected native imageDigest",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            imageDigest: `sha256:${"7".repeat(64)}`,
          },
        },
      }),
      substr: "imageDigest is unexpected",
    },
    {
      label: "missing imageDigest on image profile",
      patch: (base) => ({
        producerExecutionIdentity: {
          ...base.producerExecutionIdentity,
          imageIdentity: { digest: sha("7") },
        },
        approvedProfiles: [
          {
            profileId: "linux-x64-img",
            profilePolicyHash: sha("b"),
            platform: "linux-x64",
            environmentKind: "existing-image" as const,
            imageDigest: `sha256:${"7".repeat(64)}`,
          },
        ],
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            profileId: "linux-x64-img",
            environmentKind: "existing-image",
            imageDigest: undefined,
          },
        },
      }),
      substr: "imageDigest mismatches",
    },
    {
      label: "mismatched imageDigest on image profile",
      patch: (base) => ({
        producerExecutionIdentity: {
          ...base.producerExecutionIdentity,
          imageIdentity: { digest: sha("7") },
        },
        approvedProfiles: [
          {
            profileId: "linux-x64-img",
            profilePolicyHash: sha("b"),
            platform: "linux-x64",
            environmentKind: "existing-image" as const,
            imageDigest: `sha256:${"7".repeat(64)}`,
          },
        ],
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            profileId: "linux-x64-img",
            environmentKind: "existing-image",
            imageDigest: `sha256:${"8".repeat(64)}`,
          },
        },
      }),
      substr: "imageDigest mismatches",
    },
    {
      label: "receipt exec profileHash mismatch",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            profileHash: sha("e"),
          },
        },
      }),
      substr: "profileHash mismatches",
    },
    {
      label: "receipt exec non-string profileHash",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            profileHash: { toString: () => "b".repeat(64) },
          },
        },
      }),
      substr: "profileHash mismatches",
    },
    {
      label: "extra leading character in profileHash",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            profileHash: `x${"b".repeat(64)}`,
          },
        },
      }),
      substr: "profileHash mismatches",
    },
    {
      label: "extra trailing character in profileHash",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            profileHash: `${"b".repeat(64)}x`,
          },
        },
      }),
      substr: "profileHash mismatches",
    },
    {
      label: "malformed approved profileHash",
      patch: (base) => ({
        approvedProfiles: base.approvedProfiles.map(
          (profile: PublishRemoteCacheParams["approvedProfiles"][number]) => ({
            ...profile,
            profileHash: "not-a-digest",
          }),
        ),
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            profileHash: "not-a-digest",
          },
        },
      }),
      substr: "profileHash mismatches",
    },
    {
      label: "absent explicit receipt profileHash",
      patch: (base) => ({
        approvedProfiles: base.approvedProfiles.map(
          (profile: PublishRemoteCacheParams["approvedProfiles"][number]) => ({
            ...profile,
            profileHash: "c".repeat(64),
          }),
        ),
        producerReceipt: {
          ...base.producerReceipt,
          executionIdentity: {
            ...(base.producerReceipt.executionIdentity as Record<string, unknown>),
            profileHash: undefined,
          },
        },
      }),
      substr: "profileHash mismatches",
    },
    {
      label: "missing receipt runtimeIdentity",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: undefined,
        },
      }),
      substr: "missing runtimeIdentity",
    },
    {
      label: "empty receipt runtimeIdentity",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: {},
        },
      }),
      substr: "runtimeIdentity mismatches",
    },
    {
      label: "non-object receipt runtimeIdentity",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: "deno-2.9.8",
        },
      }),
      substr: "missing runtimeIdentity",
    },
    {
      label: "receipt runtime allowAll true",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: {
            ...(base.producerReceipt.runtimeIdentity as Record<string, unknown>),
            allowAll: true,
          },
        },
      }),
      substr: "allowAll",
    },
    {
      label: "receipt runtime channel mismatch",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: {
            ...(base.producerReceipt.runtimeIdentity as Record<string, unknown>),
            channel: "canary",
          },
        },
      }),
      substr: "channel mismatches",
    },
    {
      label: "non-object receipt nodeHost",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: {
            ...(base.producerReceipt.runtimeIdentity as Record<string, unknown>),
            nodeHost: "invalid",
          },
        },
      }),
      substr: "real-Node verification",
    },
    {
      label: "shimmed receipt nodeHost",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: {
            ...(base.producerReceipt.runtimeIdentity as Record<string, unknown>),
            nodeHost: { version: "v26.15.0", nodeDenoGlobal: "object" },
          },
        },
      }),
      substr: "real-Node verification",
    },
    {
      label: "missing receipt runtime host",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: {
            ...(base.producerReceipt.runtimeIdentity as Record<string, unknown>),
            host: undefined,
          },
        },
      }),
      substr: "runtimeIdentity mismatches",
    },
    {
      label: "missing receipt runtime version",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: {
            ...(base.producerReceipt.runtimeIdentity as Record<string, unknown>),
            version: undefined,
          },
        },
      }),
      substr: "runtimeIdentity mismatches",
    },
    {
      label: "missing receipt runtime form",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: {
            ...(base.producerReceipt.runtimeIdentity as Record<string, unknown>),
            form: undefined,
          },
        },
      }),
      substr: "runtimeIdentity mismatches",
    },
    {
      label: "missing receipt runtime digest",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: {
            ...(base.producerReceipt.runtimeIdentity as Record<string, unknown>),
            executableSha256: undefined,
          },
        },
      }),
      substr: "runtimeIdentity mismatches",
    },
    {
      label: "receipt runtime host mismatch",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: {
            ...(base.producerReceipt.runtimeIdentity as Record<string, unknown>),
            host: "node",
          },
        },
      }),
      substr: "runtimeIdentity mismatches",
    },
    {
      label: "receipt runtime engine mismatch",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: {
            engine: "node",
            version: "2.9.8",
            launchForm: "source",
            hostExecutableDigest: sha("d"),
          },
        },
      }),
      substr: "runtimeIdentity mismatches",
    },
    {
      label: "receipt runtime version mismatch",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: {
            ...(base.producerReceipt.runtimeIdentity as Record<string, unknown>),
            version: "2.9.9",
          },
        },
      }),
      substr: "runtimeIdentity mismatches",
    },
    {
      label: "receipt runtime form mismatch",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: {
            ...(base.producerReceipt.runtimeIdentity as Record<string, unknown>),
            form: "compiled",
          },
        },
      }),
      substr: "runtimeIdentity mismatches",
    },
    {
      label: "receipt runtime launchForm mismatch",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: {
            engine: "deno",
            version: "2.9.8",
            launchForm: "compiled",
            hostExecutableDigest: sha("d"),
          },
        },
      }),
      substr: "runtimeIdentity mismatches",
    },
    {
      label: "receipt runtime executableSha256 mismatch",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: {
            ...(base.producerReceipt.runtimeIdentity as Record<string, unknown>),
            executableSha256: "e".repeat(64),
          },
        },
      }),
      substr: "runtimeIdentity mismatches",
    },
    {
      label: "receipt runtime digest mismatch",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          runtimeIdentity: {
            engine: "deno",
            version: "2.9.8",
            launchForm: "source",
            hostExecutableDigest: sha("e"),
          },
        },
      }),
      substr: "runtimeIdentity mismatches",
    },
    {
      label: "mismatched producer receipt repo",
      patch: (base) => ({ producerReceipt: { ...base.producerReceipt, repo: "other/repo" } }),
      substr: "passing-verdict",
    },
    {
      label: "mismatched producer receipt headSha",
      patch: (base) => ({ producerReceipt: { ...base.producerReceipt, headSha: "b".repeat(40) } }),
      substr: "passing-verdict",
    },
    {
      label: "mismatched producer receipt evaluatedSha",
      patch: (base) => ({ producerReceipt: { ...base.producerReceipt, evaluatedSha: "b".repeat(40) } }),
      substr: "passing-verdict",
    },
    {
      label: "failing producer receipt verdict",
      patch: (base) => ({ producerReceipt: { ...base.producerReceipt, verdict: "fail" } }),
      substr: "passing-verdict",
    },
    {
      label: "missing producer receipt inputIntegrity",
      patch: (base) => ({ producerReceipt: { ...base.producerReceipt, inputIntegrity: undefined } }),
      substr: "inputIntegrity",
    },
    {
      label: "failing producer receipt inputIntegrity",
      patch: (base) => ({
        producerReceipt: { ...base.producerReceipt, inputIntegrity: { status: "fail", scope: "whole-tree" } },
      }),
      substr: "inputIntegrity",
    },
    {
      label: "non-array producer receipt results",
      patch: (base) => ({ producerReceipt: { ...base.producerReceipt, results: "invalid" } }),
      substr: "lacks fresh passing result",
    },
    {
      label: "contradicting fail on unrelated gate",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          results: [
            { gate: "G1", status: "fail" },
            { gate: "G3", target: "repo:knip", status: "pass" },
          ],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "contradicting deferred result on pass",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          results: [
            { gate: "G6", status: "deferred", reason: "slow lane" },
            { gate: "G3", target: "repo:knip", status: "pass" },
          ],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "n/a targeted G3 result",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          results: [{ gate: "G3", target: "repo:knip", status: "n/a", reason: "skipped" }],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "n/a untargeted G3 result",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          results: [{ gate: "G3", status: "n/a", reason: "skipped" }],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "n/a aggregate G2 result",
      patch: (base) => ({
        entry: makeMainEntry({ gate: "G2-test", target: "projects:app", corpusScope: "target-scope" }),
        producerReceipt: {
          ...base.producerReceipt,
          results: [
            { gate: "G2", status: "n/a", reason: "skipped" },
            { gate: "G2-test", target: "projects:app", status: "pass" },
          ],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "untargeted G3 with other targeted G3",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          results: [
            { gate: "G3", target: "other:target", status: "pass" },
            { gate: "G3", status: "pass" },
          ],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "non-canonical untargeted G3 target",
      patch: (base) => ({
        entry: makeMainEntry({ gate: "G3", target: "projects:custom", corpusScope: "full-corpus" }),
        producerReceipt: {
          ...base.producerReceipt,
          results: [{ gate: "G3", status: "pass" }],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "non-canonical untargeted G5 target",
      patch: (base) => ({
        entry: makeMainEntry({ gate: "G5", target: "projects:custom", corpusScope: "full-corpus" }),
        producerReceipt: {
          ...base.producerReceipt,
          results: [{ gate: "G5", status: "pass" }],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "non-canonical untargeted G10 target",
      patch: (base) => ({
        entry: makeMainEntry({ gate: "G10", target: "projects:custom", corpusScope: "full-corpus" }),
        producerReceipt: {
          ...base.producerReceipt,
          results: [{ gate: "G10", status: "pass" }],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "cached-only targeted G3 result in producer receipt",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          results: [{ gate: "G3", target: "repo:knip", status: "pass", cached: { key: sha("1"), tier: "actions" } }],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "cached-only untargeted G3 result in producer receipt",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          results: [{ gate: "G3", status: "pass", cached: { key: sha("1"), tier: "actions" } }],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "different target G3 result in producer receipt",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          results: [{ gate: "G3", target: "other:target", status: "pass" }],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "failing targeted G3 result in producer receipt",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          results: [{ gate: "G3", target: "repo:knip", status: "fail" }],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "mixed failing and passing duplicate targeted G3 results in producer receipt",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          results: [
            { gate: "G3", target: "repo:knip", status: "fail" },
            { gate: "G3", target: "repo:knip", status: "pass" },
          ],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "untargeted failing G3 result in producer receipt",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          results: [{ gate: "G3", status: "fail" }],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "only unrelated gate pass in producer receipt",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          results: [{ gate: "G1", status: "pass" }],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "failing G2 aggregate with passing G2-test target sub-result",
      patch: (base) => ({
        entry: makeMainEntry({ gate: "G2-test", target: "projects:app", corpusScope: "target-scope" }),
        producerReceipt: {
          ...base.producerReceipt,
          results: [
            { gate: "G2", status: "fail" },
            { gate: "G2-test", target: "projects:app", status: "pass" },
          ],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "missing G2 aggregate pass for G2-test entry",
      patch: (base) => ({
        entry: makeMainEntry({ gate: "G2-test", target: "projects:app", corpusScope: "target-scope" }),
        producerReceipt: {
          ...base.producerReceipt,
          results: [{ gate: "G2-test", target: "projects:app", status: "pass" }],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "cached G2 aggregate pass for G2-test entry",
      patch: (base) => ({
        entry: makeMainEntry({ gate: "G2-test", target: "projects:app", corpusScope: "target-scope" }),
        producerReceipt: {
          ...base.producerReceipt,
          results: [
            { gate: "G2", status: "pass", cached: { key: sha("1"), tier: "actions" } },
            { gate: "G2-test", target: "projects:app", status: "pass" },
          ],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "failing G2-test target sub-result despite G2 pass",
      patch: (base) => ({
        entry: makeMainEntry({ gate: "G2-test", target: "projects:app", corpusScope: "target-scope" }),
        producerReceipt: {
          ...base.producerReceipt,
          results: [
            { gate: "G2", status: "pass" },
            { gate: "G2-test", target: "projects:app", status: "fail" },
          ],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "different gate sharing the same target name",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          results: [{ gate: "G10", target: "repo:knip", status: "pass" }],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "mixed cached and fresh duplicate G2",
      patch: (base) => ({
        entry: makeMainEntry({ gate: "G2-test", target: "projects:app", corpusScope: "target-scope" }),
        producerReceipt: {
          ...base.producerReceipt,
          results: [
            { gate: "G2", status: "pass", cached: { key: sha("1"), tier: "actions" } },
            { gate: "G2", status: "pass" },
            { gate: "G2-test", target: "projects:app", status: "pass" },
          ],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "mixed failing and passing duplicate G2 aggregate results",
      patch: (base) => ({
        entry: makeMainEntry({ gate: "G2-test", target: "projects:app", corpusScope: "target-scope" }),
        producerReceipt: {
          ...base.producerReceipt,
          results: [
            { gate: "G2", status: "fail" },
            { gate: "G2", status: "pass" },
            { gate: "G2-test", target: "projects:app", status: "pass" },
          ],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "aggregate G2 pass with evidence.cacheAttempt.hit true",
      patch: (base) => ({
        entry: makeMainEntry({ gate: "G2-test", target: "repo:test", corpusScope: "full-corpus" }),
        producerReceipt: {
          ...base.producerReceipt,
          results: [{ gate: "G2", status: "pass", evidence: { cacheAttempt: { hit: true } } }],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "unexecuted aggregate G2-test repo:test target when other G2 sub-results exist in receipt",
      patch: (base) => ({
        entry: makeMainEntry({ gate: "G2-test", target: "repo:test", corpusScope: "full-corpus" }),
        producerReceipt: {
          ...base.producerReceipt,
          results: [
            { gate: "G2", status: "pass" },
            { gate: "G2-test", target: "projects:other", status: "pass" },
          ],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "mixed failing and passing duplicate G2-test sub-results",
      patch: (base) => ({
        entry: makeMainEntry({ gate: "G2-test", target: "projects:app", corpusScope: "target-scope" }),
        producerReceipt: {
          ...base.producerReceipt,
          results: [
            { gate: "G2", status: "pass" },
            { gate: "G2-test", target: "projects:app", status: "fail" },
            { gate: "G2-test", target: "projects:app", status: "pass" },
          ],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "non-aggregate G2-test target when receipt only has aggregate G2 pass",
      patch: (base) => ({
        entry: makeMainEntry({ gate: "G2-test", target: "projects:app", corpusScope: "target-scope" }),
        producerReceipt: {
          ...base.producerReceipt,
          results: [{ gate: "G2", status: "pass" }],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "non-aggregate G2-typecheck target when receipt only has aggregate G2 pass",
      patch: (base) => ({
        entry: makeMainEntry({ gate: "G2-typecheck", target: "projects:app", corpusScope: "target-scope" }),
        producerReceipt: {
          ...base.producerReceipt,
          results: [{ gate: "G2", status: "pass" }],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "G3 result with evidence.cacheAttempt.hit true",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          results: [{ gate: "G3", target: "repo:knip", status: "pass", evidence: { cacheAttempt: { hit: true } } }],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "G3 result with evidence.cacheAttempt.key mismatching entry key",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          results: [
            {
              gate: "G3",
              target: "repo:knip",
              status: "pass",
              evidence: { cacheAttempt: { hit: false, key: sha("e") } },
            },
          ],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "mixed failing and passing duplicate untargeted G3 results",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          results: [
            { gate: "G3", status: "fail" },
            { gate: "G3", status: "pass" },
          ],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "failing untargeted G3 alongside passing targeted G3 result",
      patch: (base) => ({
        producerReceipt: {
          ...base.producerReceipt,
          results: [
            { gate: "G3", status: "fail" },
            { gate: "G3", target: "repo:knip", status: "pass" },
          ],
        },
      }),
      substr: "lacks fresh passing result",
    },
    {
      label: "unverified Deno Node host in producer runtime identity",
      patch: (base) => ({
        producerRuntimeIdentity: { ...base.producerRuntimeIdentity, realNodeHostVerified: false },
      }),
      substr: "deno shim",
    },
    {
      label: "missing profileApproved on producer runtime identity",
      patch: (base) => ({
        producerRuntimeIdentity: { ...base.producerRuntimeIdentity, profileApproved: undefined },
      }),
      substr: "profile approval",
    },
    {
      label: "unapproved runtime engine",
      patch: (base) => ({
        approvedRuntimes: base.approvedRuntimes.map((item: PublishRemoteCacheParams["approvedRuntimes"][number]) => ({
          ...item,
          engine: "node" as const,
        })),
      }),
      substr: "approved runtime set",
    },
    {
      label: "unapproved runtime version",
      patch: (base) => ({
        approvedRuntimes: base.approvedRuntimes.map((item: PublishRemoteCacheParams["approvedRuntimes"][number]) => ({
          ...item,
          version: "2.9.9",
        })),
      }),
      substr: "approved runtime set",
    },
    {
      label: "unapproved runtime channel",
      patch: (base) => ({
        approvedRuntimes: base.approvedRuntimes.map((item: PublishRemoteCacheParams["approvedRuntimes"][number]) => ({
          ...item,
          channel: "canary",
        })),
      }),
      substr: "approved runtime set",
    },
    {
      label: "unapproved runtime launchForm",
      patch: (base) => ({
        approvedRuntimes: base.approvedRuntimes.map((item: PublishRemoteCacheParams["approvedRuntimes"][number]) => ({
          ...item,
          launchForm: "compiled" as const,
        })),
      }),
      substr: "approved runtime set",
    },
    {
      label: "unapproved runtime hostExecutableDigest",
      patch: (base) => ({
        approvedRuntimes: base.approvedRuntimes.map((item: PublishRemoteCacheParams["approvedRuntimes"][number]) => ({
          ...item,
          hostExecutableDigest: sha("e"),
        })),
      }),
      substr: "approved runtime set",
    },
    {
      label: "unapproved profilePolicyHash",
      patch: (base) => ({
        approvedProfiles: base.approvedProfiles.map((item: PublishRemoteCacheParams["approvedProfiles"][number]) => ({
          ...item,
          profilePolicyHash: sha("e"),
        })),
      }),
      substr: "approved profile set",
    },
    {
      label: "unapproved profile platform",
      patch: (base) => ({
        approvedProfiles: base.approvedProfiles.map((item: PublishRemoteCacheParams["approvedProfiles"][number]) => ({
          ...item,
          platform: "darwin-arm64",
        })),
      }),
      substr: "approved profile set",
    },
    {
      label: "existing-image profile without configured imageDigest",
      patch: () => ({
        approvedProfiles: [
          {
            profileId: "linux-x64-ci",
            profilePolicyHash: sha("b"),
            platform: "linux-x64",
            environmentKind: "existing-image",
          },
        ],
      }),
      substr: "approved profile set",
    },
    {
      label: "existing-image profile with missing producer imageIdentity",
      patch: () => ({
        approvedProfiles: [
          {
            profileId: "linux-x64-ci",
            profilePolicyHash: sha("b"),
            platform: "linux-x64",
            environmentKind: "existing-image",
            imageDigest: sha("7"),
          },
        ],
      }),
      substr: "approved profile set",
    },
    {
      label: "existing-image profile with mismatched producer imageIdentity digest",
      patch: (base) => ({
        producerExecutionIdentity: { ...base.producerExecutionIdentity, imageIdentity: { digest: sha("8") } },
        approvedProfiles: [
          {
            profileId: "linux-x64-ci",
            profilePolicyHash: sha("b"),
            platform: "linux-x64",
            environmentKind: "existing-image",
            imageDigest: sha("7"),
          },
        ],
      }),
      substr: "approved profile set",
    },
    {
      label: "invented imageIdentity on existing-native profile",
      patch: (base) => ({
        producerExecutionIdentity: { ...base.producerExecutionIdentity, imageIdentity: { digest: sha("8") } },
      }),
      substr: "approved profile set",
    },
    {
      label: "unapproved consumer runtime identity missing profileApproved",
      patch: (base) => ({
        consumerRuntimeIdentity: { ...base.producerRuntimeIdentity, profileApproved: false },
      }),
      substr: "consumer runtime identity lacks explicit profile approval",
    },
    {
      label: "invalid consumer runtime identity failing stage identity validation",
      patch: (base) => ({
        consumerRuntimeIdentity: { ...base.producerRuntimeIdentity, realNodeHostVerified: false },
      }),
      substr: "deno shim",
    },
    {
      label: "mismatched consumer runtime channel",
      patch: (base) => ({
        consumerRuntimeIdentity: { ...base.producerRuntimeIdentity, channel: "canary" },
      }),
      substr: "consumer runtime identity mismatches",
    },
    {
      label: "mismatched consumer runtime bundledCheckerVersion",
      patch: (base) => ({
        consumerRuntimeIdentity: { ...base.producerRuntimeIdentity, bundledCheckerVersion: "5.9.9" },
      }),
      substr: "consumer runtime identity mismatches",
    },
    {
      label: "mismatched consumer runtime nodeToolHostDigest",
      patch: (base) => ({
        consumerRuntimeIdentity: { ...base.producerRuntimeIdentity, nodeToolHostDigest: sha("e") },
      }),
      substr: "consumer runtime identity mismatches",
    },
    {
      label: "invalid consumer execution identity failing stage identity validation",
      patch: (base) => ({
        consumerExecutionIdentity: {
          ...base.producerExecutionIdentity,
          hostCharacteristics: { ...base.producerExecutionIdentity.hostCharacteristics, libc: undefined },
        },
      }),
      substr: "libc",
    },
    {
      label: "mismatched consumer execution hostCharacteristics kernel",
      patch: (base) => ({
        consumerExecutionIdentity: {
          ...base.producerExecutionIdentity,
          hostCharacteristics: { ...base.producerExecutionIdentity.hostCharacteristics, kernel: "6.9.0" },
        },
      }),
      substr: "consumer execution identity mismatches",
    },
    {
      label: "mismatched consumer runtime engine",
      patch: (base) => ({
        consumerRuntimeIdentity: { ...base.producerRuntimeIdentity, engine: "node" as const },
      }),
      substr: "consumer runtime identity mismatches",
    },
    {
      label: "mismatched consumer runtime version",
      patch: (base) => ({
        consumerRuntimeIdentity: { ...base.producerRuntimeIdentity, version: "2.9.9" },
      }),
      substr: "consumer runtime identity mismatches",
    },
    {
      label: "mismatched consumer runtime launchForm",
      patch: (base) => ({
        consumerRuntimeIdentity: {
          ...base.producerRuntimeIdentity,
          launchForm: "compiled" as const,
          compiledIdentity: {
            denortDigest: sha("1"),
            compilerDigest: sha("2"),
            buildInputsDigest: sha("3"),
            artifactDigest: sha("4"),
          },
        },
      }),
      substr: "consumer runtime identity mismatches",
    },
    {
      label: "mismatched consumer runtime hostExecutableDigest",
      patch: (base) => ({
        consumerRuntimeIdentity: { ...base.producerRuntimeIdentity, hostExecutableDigest: sha("e") },
      }),
      substr: "consumer runtime identity mismatches",
    },
    {
      label: "mismatched consumer execution platform",
      patch: (base) => ({
        consumerExecutionIdentity: { ...base.producerExecutionIdentity, platform: "linux-arm64" },
      }),
      substr: "consumer execution identity mismatches",
    },
    {
      label: "mismatched consumer execution profilePolicyHash",
      patch: (base) => ({
        consumerExecutionIdentity: { ...base.producerExecutionIdentity, profilePolicyHash: sha("e") },
      }),
      substr: "consumer execution identity mismatches",
    },
    {
      label: "mismatched consumer execution imageIdentity",
      patch: (base) => ({
        consumerExecutionIdentity: { ...base.producerExecutionIdentity, imageIdentity: { digest: sha("7") } },
      }),
      substr: "consumer execution identity mismatches",
    },
    {
      label: "unsafe bucketPrefix",
      patch: (base) => ({
        config: { ...base.config, bucketPrefix: "../escape" },
      }),
      substr: "unsafe segments",
    },
  ])("blocks signing and upload on $label", async ({ patch, substr }) => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const calls: string[] = [];
    const outcome = await publishRemoteCacheEntry({
      ...base,
      ...patch(base),
      fetchFn: async (url: string) => {
        calls.push(url);
        return { status: 200, headers: new Headers(), text: async () => "" };
      },
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.kind).toBe("provenance-refused");
      expect(outcome.reason).toContain(substr);
    }
    expect(calls).toEqual([]);
  });

  test.each<{
    label: string;
    patch: (base: PublishRemoteCacheParams, otherPriv: string) => Partial<PublishRemoteCacheParams>;
    expectedReason: string;
  }>([
    {
      label: "non-https remote URL",
      patch: (base) => ({ config: { ...base.config, url: "http://plain.test" } }),
      expectedReason: "remote cache url must use https",
    },
    {
      label: "missing remote publicKey",
      patch: (base) => ({ config: { ...base.config, publicKey: null } }),
      expectedReason: "remote cache publicKey is not configured",
    },
    {
      label: "missing write credentials",
      patch: (base) => ({ env: { ...base.env, SUPERMAN_REMOTE_CACHE_WRITE_SECRET_ACCESS_KEY: undefined } }),
      expectedReason: "remote cache write credentials are missing",
    },
    {
      label: "missing signing key",
      patch: (base) => ({ env: { ...base.env, SUPERMAN_REMOTE_CACHE_SIGNING_KEY: undefined } }),
      expectedReason: "remote cache signing key is not configured",
    },
    {
      label: "mismatched signing key",
      patch: (base, otherPriv) => ({ env: { ...base.env, SUPERMAN_REMOTE_CACHE_SIGNING_KEY: otherPriv } }),
      expectedReason: "remote cache signing key does not match configured publicKey",
    },
  ])("returns credential-missing on $label", async ({ patch, expectedReason }) => {
    const keysA = makeEd25519Keys();
    const keysB = makeEd25519Keys();
    const base = makeValidPublishParams(keysA);
    const out = await publishRemoteCacheEntry({ ...base, ...patch(base, keysB.privateKeyPem) });
    expect(out).toEqual({ ok: false, kind: "credential-missing", reason: expectedReason });
  });

  test("returns transport-error without throwing when writer clock yields an invalid Date", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const out = await publishRemoteCacheEntry({
      ...base,
      now: () => new Date(Number.NaN),
    });
    expect(out).toEqual({
      ok: false,
      kind: "transport-error",
      reason: "remote cache writer timestamp is invalid",
    });
  });

  test("returns transport-error without throwing when SigV4 PUT signing fails", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const flakyDate = new Date("2026-12-16T12:01:00.000Z");
    let calls = 0;
    flakyDate.getTime = () => {
      calls += 1;
      return calls === 1 ? Date.parse("2026-12-16T12:01:00.000Z") : Number.NaN;
    };
    const out = await publishRemoteCacheEntry({
      ...base,
      now: () => flakyDate,
    });
    expect(out).toEqual({
      ok: false,
      kind: "transport-error",
      reason: "failed signing remote cache PUT request",
    });
  });

  test("returns transport-error on network error during remote cache PUT", async () => {
    const keys = makeEd25519Keys();
    const base = makeValidPublishParams(keys);
    const netErr = await publishRemoteCacheEntry({
      ...base,
      fetchFn: async () => {
        throw new Error("socket hang up");
      },
    });
    expect(netErr).toEqual({
      ok: false,
      kind: "transport-error",
      reason: "remote cache network failure: socket hang up",
    });
  });

  test.each([199, 300, 302, 500])(
    "returns transport-error when PUT receives non-2xx HTTP status %i",
    async (status) => {
      const keys = makeEd25519Keys();
      const base = makeValidPublishParams(keys);
      const res = await publishRemoteCacheEntry({
        ...base,
        fetchFn: async () => ({ status, headers: new Headers(), text: async () => "err" }),
      });
      expect(res).toEqual({
        ok: false,
        kind: "transport-error",
        reason: `remote cache PUT failed with HTTP ${status}`,
      });
    },
  );
});
